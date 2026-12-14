using System.Text.Json;

namespace DotnetApp;

public sealed record CheckoutItem(Guid ProductId, int Quantity);

public sealed record Shipping(string? Name, string? City, string? Country);

public sealed record CheckoutRequest(string? CustomerRef, List<CheckoutItem>? Items, string? PaymentToken, Shipping? Shipping);

public sealed record OrderItemDto(Guid ProductId, string Name, string Emoji, int UnitPriceCents, int Quantity);

public sealed record OrderDto(
    Guid Id,
    string CustomerRef,
    string Status,
    long TotalCents,
    string Currency,
    Shipping Shipping,
    string? PaymentReason,
    DateTime CreatedAt,
    DateTime UpdatedAt,
    IReadOnlyList<OrderItemDto> Items)
{
    public static OrderDto From(Order o) => new(
        o.Id, o.CustomerRef, o.Status, o.TotalCents, o.Currency,
        new Shipping(o.ShippingName, o.ShippingCity, o.ShippingCountry),
        o.PaymentReason, o.CreatedAt, o.UpdatedAt,
        o.Items.Select(i => new OrderItemDto(i.ProductId, i.Name, i.Emoji, i.UnitPriceCents, i.Quantity)).ToList());
}

/// <summary>payment.request (RabbitMQ), see docs/ecommerce-architecture.md.</summary>
public sealed record PaymentRequestMessage(Guid MessageId, Guid OrderId, long AmountCents, string Currency, string PaymentToken);

/// <summary>payment.result (RabbitMQ).</summary>
public sealed record PaymentResultMessage(Guid? MessageId, Guid? OrderId, Guid? PaymentId, string? Status, string? Reason);

public sealed record EventItem(Guid ProductId, int Quantity);

/// <summary>An event on orders.events (Kafka), keyed by orderId.</summary>
public sealed record OrderEvent(Guid EventId, string Type, DateTime OccurredAt, Guid OrderId, IReadOnlyList<EventItem> Items);

public static class Json
{
    /// <summary>camelCase on the wire, like every other service.</summary>
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    public static string Serialize<T>(T value) => JsonSerializer.Serialize(value, Options);
}
