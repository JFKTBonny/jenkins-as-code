using Microsoft.EntityFrameworkCore;

namespace DotnetApp;

public sealed record DayRevenue(string Day, long RevenueCents, int Orders);

public sealed record OrderStats(
    int TotalOrders,
    Dictionary<string, int> ByStatus,
    long RevenueCents,
    long AverageBasketCents,
    int OrdersToday,
    IReadOnlyList<DayRevenue> Last7Days);

public static class OrderEndpoints
{
    public static void Map(WebApplication app)
    {
        app.MapGet("/", () => Results.Ok(new { service = "orders", docs = "/orders" }));
        app.MapGet("/health", () => Results.Ok(new { status = "UP" }));
        app.MapGet("/ready", async (OrdersDb db, CancellationToken ct) =>
            await db.Database.CanConnectAsync(ct)
                ? Results.Ok(new { status = "READY" })
                : Results.Json(new { status = "DATABASE_DOWN" }, statusCode: 503));

        app.MapPost("/orders", async (CheckoutRequest? request, HttpRequest http, CheckoutService checkout, CancellationToken ct) =>
        {
            if (request is null)
            {
                return Results.BadRequest(new { error = "body required" });
            }
            var result = await checkout.PlaceAsync(request, http.Headers["Idempotency-Key"].FirstOrDefault(), ct);
            return result.Status switch
            {
                CheckoutStatus.Accepted => Results.Accepted($"/orders/{result.Order!.Id}", OrderDto.From(result.Order)),
                CheckoutStatus.Invalid => Results.BadRequest(new { error = "invalid order", details = result.Errors }),
                CheckoutStatus.UnknownProduct => Results.Conflict(new { error = "unknown product", productId = result.ProductId }),
                CheckoutStatus.OutOfStock => Results.Conflict(new { error = "insufficient stock", productId = result.ProductId }),
                CheckoutStatus.KeyReused => Results.Conflict(new { error = "Idempotency-Key already used" }),
                _ => Results.Json(new { error = "a service the checkout needs is unavailable, try again" }, statusCode: 503),
            };
        });

        app.MapGet("/orders/{id:guid}", async (Guid id, OrdersDb db, CancellationToken ct) =>
            await db.Orders.Include(o => o.Items).AsNoTracking().FirstOrDefaultAsync(o => o.Id == id, ct) is { } order
                ? Results.Ok(OrderDto.From(order))
                : Results.NotFound(new { error = "not found" }));

        // ?customerRef=… for "my orders"; without it, the most recent orders (back-office)
        app.MapGet("/orders", async (string? customerRef, int? limit, OrdersDb db, CancellationToken ct) =>
        {
            var take = Math.Clamp(limit ?? 20, 1, 100);
            var query = db.Orders.Include(o => o.Items).AsNoTracking();
            if (!string.IsNullOrEmpty(customerRef))
            {
                query = query.Where(o => o.CustomerRef == customerRef);
            }
            var orders = await query.OrderByDescending(o => o.CreatedAt).Take(take).ToListAsync(ct);
            return Results.Ok(orders.Select(OrderDto.From));
        });

        app.MapGet("/orders/stats", async (OrdersDb db, TimeProvider clock, CancellationToken ct) =>
            Results.Ok(await StatsAsync(db, clock.GetUtcNow().UtcDateTime, ct)));
    }

    internal static async Task<OrderStats> StatsAsync(OrdersDb db, DateTime now, CancellationToken ct)
    {
        var byStatus = await db.Orders.GroupBy(o => o.Status)
            .Select(g => new { g.Key, Count = g.Count() })
            .ToDictionaryAsync(g => g.Key, g => g.Count, ct);
        // Sums run in memory: SQLite (tests) cannot SUM a long in SQL through EF, and the shop is small
        var paid = await db.Orders.Where(o => o.Status == OrderStatus.Paid)
            .Select(o => new { o.TotalCents, o.CreatedAt })
            .ToListAsync(ct);
        var today = now.Date;
        var since = today.AddDays(-6);
        var recent = await db.Orders.Where(o => o.CreatedAt >= since)
            .Select(o => new { o.Status, o.TotalCents, o.CreatedAt })
            .ToListAsync(ct);
        var days = Enumerable.Range(0, 7).Select(i => since.AddDays(i)).Select(d => new DayRevenue(
            d.ToString("yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture),
            recent.Where(o => o.CreatedAt.Date == d && o.Status == OrderStatus.Paid).Sum(o => o.TotalCents),
            recent.Count(o => o.CreatedAt.Date == d))).ToList();
        var revenue = paid.Sum(o => o.TotalCents);
        return new OrderStats(
            byStatus.Values.Sum(),
            byStatus,
            revenue,
            paid.Count == 0 ? 0 : revenue / paid.Count,
            recent.Count(o => o.CreatedAt.Date == today),
            days);
    }
}
