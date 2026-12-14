using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;

namespace DotnetApp;

public enum CheckoutStatus { Accepted, Invalid, UnknownProduct, OutOfStock, KeyReused, Unavailable }

public sealed record CheckoutResult(CheckoutStatus Status, Order? Order = null, IReadOnlyList<string>? Errors = null, Guid? ProductId = null);

/// <summary>
/// Places an order: current prices from catalog, stock held by inventory,
/// then the order and its two outbox messages (payment.request and
/// OrderPlaced) saved in one transaction.
/// </summary>
public sealed partial class CheckoutService(
    OrdersDb db, ICatalogClient catalog, IInventoryClient inventory, TimeProvider clock, ILogger<CheckoutService> log)
{
    public const int MaxLines = 20;
    public const int MaxQuantity = 10;

    [GeneratedRegex("^[A-Za-z0-9_-]{8,64}$")]
    private static partial Regex KeyPattern();

    public async Task<CheckoutResult> PlaceAsync(CheckoutRequest request, string? idempotencyKey, CancellationToken ct)
    {
        var errors = Validate(request, idempotencyKey);
        if (errors.Count > 0)
        {
            return new CheckoutResult(CheckoutStatus.Invalid, Errors: errors);
        }

        // The same key again (a retried click or request): answer with the first order
        var existing = await FindByKeyAsync(idempotencyKey!, ct);
        if (existing is not null)
        {
            return existing.CustomerRef == request.CustomerRef
                ? new CheckoutResult(CheckoutStatus.Accepted, existing)
                : new CheckoutResult(CheckoutStatus.KeyReused);
        }

        var lines = request.Items!
            .GroupBy(i => i.ProductId)
            .Select(g => new CheckoutItem(g.Key, g.Sum(i => i.Quantity)))
            .ToList();
        if (lines.Any(l => l.Quantity > MaxQuantity))
        {
            return new CheckoutResult(CheckoutStatus.Invalid, Errors: [$"at most {MaxQuantity} of each product"]);
        }

        try
        {
            var products = (await catalog.GetProductsAsync(lines.Select(l => l.ProductId).ToList(), ct))
                .ToDictionary(p => p.Id);
            var missing = lines.FirstOrDefault(l => !products.ContainsKey(l.ProductId));
            if (missing is not null)
            {
                return new CheckoutResult(CheckoutStatus.UnknownProduct, ProductId: missing.ProductId);
            }

            var orderId = Guid.NewGuid();
            var reservation = await inventory.ReserveAsync(orderId, lines, ct);
            if (reservation.Status == ReservationStatus.OutOfStock)
            {
                return new CheckoutResult(CheckoutStatus.OutOfStock, ProductId: reservation.ShortProductId);
            }

            var order = BuildOrder(orderId, request, idempotencyKey!, lines, products);
            db.Orders.Add(order);
            db.Outbox.Add(PaymentRequest(order, request.PaymentToken!));
            db.Outbox.Add(Outbox.Event("OrderPlaced", order, clock.GetUtcNow().UtcDateTime));
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException)
            {
                // Two requests with the same key raced and the other one was saved
                // first: answer with it. This one's reservation is never paid and
                // expires on its own.
                db.ChangeTracker.Clear();
                var winner = await FindByKeyAsync(idempotencyKey!, ct);
                if (winner is null)
                {
                    throw;
                }
                return new CheckoutResult(CheckoutStatus.Accepted, winner);
            }
            LogPlaced(log, order.Id, order.TotalCents);
            return new CheckoutResult(CheckoutStatus.Accepted, order);
        }
        catch (DependencyException e)
        {
            LogDependencyDown(log, e.Message);
            return new CheckoutResult(CheckoutStatus.Unavailable);
        }
    }

    internal static List<string> Validate(CheckoutRequest r, string? key)
    {
        var errors = new List<string>();
        if (key is null || !KeyPattern().IsMatch(key))
        {
            errors.Add("Idempotency-Key header: 8-64 characters, letters, digits, - or _");
        }
        if (string.IsNullOrWhiteSpace(r.CustomerRef) || r.CustomerRef.Length > 64)
        {
            errors.Add("customerRef is required (at most 64 characters)");
        }
        if (r.Items is null || r.Items.Count == 0 || r.Items.Count > MaxLines)
        {
            errors.Add($"items must hold 1 to {MaxLines} lines");
        }
        else if (r.Items.Any(i => i.ProductId == Guid.Empty || i.Quantity < 1 || i.Quantity > MaxQuantity))
        {
            errors.Add($"each item needs a productId and a quantity from 1 to {MaxQuantity}");
        }
        if (string.IsNullOrWhiteSpace(r.PaymentToken) || r.PaymentToken.Length > 64)
        {
            errors.Add("paymentToken is required");
        }
        RequireText(errors, "shipping.name", r.Shipping?.Name, 80);
        RequireText(errors, "shipping.city", r.Shipping?.City, 80);
        RequireText(errors, "shipping.country", r.Shipping?.Country, 56);
        return errors;
    }

    private static void RequireText(List<string> errors, string field, string? value, int max)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Trim().Length > max)
        {
            errors.Add($"{field} is required (at most {max} characters)");
        }
    }

    private Task<Order?> FindByKeyAsync(string key, CancellationToken ct) =>
        db.Orders.Include(o => o.Items).AsNoTracking().FirstOrDefaultAsync(o => o.IdempotencyKey == key, ct);

    private Order BuildOrder(Guid id, CheckoutRequest r, string key, List<CheckoutItem> lines, Dictionary<Guid, ProductInfo> products)
    {
        var now = clock.GetUtcNow().UtcDateTime;
        return new Order
        {
            Id = id,
            CustomerRef = r.CustomerRef!,
            IdempotencyKey = key,
            Status = OrderStatus.PendingPayment,
            Currency = "EUR",
            ShippingName = r.Shipping!.Name!.Trim(),
            ShippingCity = r.Shipping.City!.Trim(),
            ShippingCountry = r.Shipping.Country!.Trim(),
            CreatedAt = now,
            UpdatedAt = now,
            Items = lines.Select(l => new OrderItem
            {
                OrderId = id,
                ProductId = l.ProductId,
                Name = products[l.ProductId].Name,
                Emoji = products[l.ProductId].Emoji,
                UnitPriceCents = products[l.ProductId].PriceCents,
                Quantity = l.Quantity,
            }).ToList(),
            TotalCents = lines.Sum(l => (long)products[l.ProductId].PriceCents * l.Quantity),
        };
    }

    private OutboxMessage PaymentRequest(Order order, string token)
    {
        var message = new PaymentRequestMessage(Guid.NewGuid(), order.Id, order.TotalCents, order.Currency, token);
        return new OutboxMessage
        {
            Id = message.MessageId,
            Destination = Outbox.RabbitMq,
            Topic = "payment.request",
            Key = order.Id.ToString(),
            Payload = Json.Serialize(message),
            CreatedAt = clock.GetUtcNow().UtcDateTime,
        };
    }

    [LoggerMessage(Level = LogLevel.Information, Message = "order {OrderId} placed, {TotalCents} cents")]
    private static partial void LogPlaced(ILogger logger, Guid orderId, long totalCents);

    [LoggerMessage(Level = LogLevel.Warning, Message = "checkout refused: {Reason}")]
    private static partial void LogDependencyDown(ILogger logger, string reason);
}

public static class Outbox
{
    public const string RabbitMq = "rabbitmq";
    public const string Kafka = "kafka";
    public const string OrdersTopic = "orders.events";

    /// <summary>An orders.events message for the order's current items.</summary>
    public static OutboxMessage Event(string type, Order order, DateTime now)
    {
        var ev = new OrderEvent(Guid.NewGuid(), type, now, order.Id,
            order.Items.Select(i => new EventItem(i.ProductId, i.Quantity)).ToList());
        return new OutboxMessage
        {
            Id = ev.EventId,
            Destination = Kafka,
            Topic = OrdersTopic,
            Key = order.Id.ToString(),
            Payload = Json.Serialize(ev),
            CreatedAt = now,
        };
    }
}
