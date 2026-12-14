using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace DotnetApp.Tests;

public sealed class PaymentResultTests : IDisposable
{
    private readonly ShopFactory _shop = new();
    private readonly HttpClient _client;

    public PaymentResultTests() => _client = _shop.CreateClient();

    public void Dispose()
    {
        _client.Dispose();
        _shop.Dispose();
    }

    internal static string Result(Guid orderId, string status, string? reason = null) =>
        JsonSerializer.Serialize(new { messageId = Guid.NewGuid(), orderId, paymentId = Guid.NewGuid(), status, reason });

    private async Task<OrderDto> PlaceAsync(string key = "key-00000001") =>
        (await (await CheckoutTests.PostOrderAsync(_client, CheckoutTests.Body(), key)).Content.ReadFromJsonAsync<OrderDto>(Json.Options))!;

    private Task<ResultOutcome> HandleAsync(string body) => _shop.WithDbAsync(db =>
        new PaymentResultHandler(db, _shop.Clock).HandleAsync(body, default));

    private Task<List<string>> EventTypesAsync() => _shop.WithDbAsync(async db =>
        (await db.Outbox.Where(m => m.Destination == Outbox.Kafka).OrderBy(m => m.CreatedAt).ToListAsync())
        .Select(m => JsonSerializer.Deserialize<OrderEvent>(m.Payload, Json.Options)!.Type).ToList());

    [Fact]
    public async Task ApprovedPaysTheOrderOnce()
    {
        var order = await PlaceAsync();
        Assert.Equal(ResultOutcome.Applied, await HandleAsync(Result(order.Id, "APPROVED")));
        Assert.Equal(ResultOutcome.AlreadySettled, await HandleAsync(Result(order.Id, "APPROVED")));
        Assert.Equal(ResultOutcome.AlreadySettled, await HandleAsync(Result(order.Id, "DECLINED")));

        var paid = await _client.GetFromJsonAsync<OrderDto>($"/orders/{order.Id}", Json.Options);
        Assert.Equal(OrderStatus.Paid, paid!.Status);
        Assert.Null(paid.PaymentReason);
        Assert.Equal(["OrderPlaced", "OrderPaid"], await EventTypesAsync());
    }

    [Fact]
    public async Task DeclinedCancelsTheOrderAndReleasesTheStock()
    {
        var order = await PlaceAsync();
        Assert.Equal(ResultOutcome.Applied, await HandleAsync(Result(order.Id, "DECLINED", "insufficient_funds")));
        var cancelled = await _client.GetFromJsonAsync<OrderDto>($"/orders/{order.Id}", Json.Options);
        Assert.Equal((OrderStatus.Cancelled, "insufficient_funds"), (cancelled!.Status, cancelled.PaymentReason));
        // OrderCancelled is what makes inventory give the units back
        Assert.Equal(["OrderPlaced", "OrderCancelled"], await EventTypesAsync());

        var other = await PlaceAsync("key-00000002");
        await HandleAsync(Result(other.Id, "DECLINED", new string('x', 60)));
        var truncated = await _client.GetFromJsonAsync<OrderDto>($"/orders/{other.Id}", Json.Options);
        Assert.Equal(40, truncated!.PaymentReason!.Length);
    }

    [Theory]
    [InlineData("not json")]
    [InlineData("null")]
    [InlineData("{\"orderId\":null,\"status\":\"APPROVED\"}")]
    [InlineData("{\"orderId\":\"a0000000-0000-4000-8000-000000000001\",\"status\":\"MAYBE\"}")]
    public async Task InvalidResultsAreRejected(string body)
    {
        Assert.Equal(ResultOutcome.Invalid, await HandleAsync(body));
    }

    [Fact]
    public async Task AResultForAnUnknownOrderChangesNothing()
    {
        Assert.Equal(ResultOutcome.UnknownOrder, await HandleAsync(Result(Guid.NewGuid(), "APPROVED")));
    }

    [Fact]
    public async Task TheConsumerReportsOutcomesAndFailures()
    {
        var order = await PlaceAsync();
        var consumer = _shop.Get<PaymentResultsConsumer>();
        Assert.Equal(ResultOutcome.Applied, await consumer.HandleAsync(Result(order.Id, "APPROVED"), default));

        var broken = new ServiceCollection()
            .AddScoped<PaymentResultHandler>(_ => throw new InvalidOperationException("database down"))
            .BuildServiceProvider();
        var failing = new PaymentResultsConsumer(_shop.Get<RabbitConnection>(), broken.GetRequiredService<IServiceScopeFactory>(),
            NullLogger<PaymentResultsConsumer>.Instance);
        Assert.Null(await failing.HandleAsync(Result(order.Id, "APPROVED"), default));
    }
}
