using System.Net.Http.Json;
using Microsoft.EntityFrameworkCore;
using Xunit;

namespace DotnetApp.Tests;

public sealed class BackgroundTests : IDisposable
{
    private readonly ShopFactory _shop = new();
    private readonly HttpClient _client;

    public BackgroundTests() => _client = _shop.CreateClient();

    public void Dispose()
    {
        _client.Dispose();
        _shop.Dispose();
    }

    private async Task<OrderDto> PlaceAsync(string key) =>
        (await (await CheckoutTests.PostOrderAsync(_client, CheckoutTests.Body(), key)).Content.ReadFromJsonAsync<OrderDto>(Json.Options))!;

    [Fact]
    public async Task TheRelayPublishesInOrderAndMarksRowsSent()
    {
        await PlaceAsync("key-00000001");
        var relay = _shop.Get<OutboxRelay>();
        Assert.Equal(2, await relay.PublishPendingAsync(default));
        Assert.Equal(0, await relay.PublishPendingAsync(default));
        Assert.Equal(2, _shop.Bus.Published.Count);
        Assert.Equal(0, await _shop.WithDbAsync(db => db.Outbox.CountAsync(m => m.SentAt == null)));
    }

    [Fact]
    public async Task ABrokerFailureStopsThePassAndRetriesLater()
    {
        await PlaceAsync("key-00000001");
        _shop.Bus.FailNext = 1;
        var relay = _shop.Get<OutboxRelay>();
        Assert.Equal(0, await relay.PublishPendingAsync(default));
        Assert.Empty(_shop.Bus.Published);
        Assert.Equal(1, await _shop.WithDbAsync(db => db.Outbox.MaxAsync(m => m.Attempts)));
        Assert.Equal(2, await relay.PublishPendingAsync(default));
    }

    [Fact]
    public async Task TheRelayRunsOnItsOwn()
    {
        await PlaceAsync("key-00000001");
        var relay = _shop.Get<OutboxRelay>();
        await relay.StartAsync(default);
        for (var i = 0; i < 50 && _shop.Bus.Published.Count < 2; i++)
        {
            await Task.Delay(100);
        }
        await relay.StopAsync(default);
        Assert.Equal(2, _shop.Bus.Published.Count);
    }

    [Fact]
    public async Task TheSweeperCancelsOrdersWhosePaymentNeverCame()
    {
        var old = await PlaceAsync("key-00000001");
        _shop.Clock.Now += TimeSpan.FromMinutes(8);
        var recent = await PlaceAsync("key-00000002");
        _shop.Clock.Now += TimeSpan.FromMinutes(3);

        var sweeper = _shop.Get<PendingOrderSweeper>();
        Assert.Equal(1, await sweeper.SweepAsync(default));
        Assert.Equal(0, await sweeper.SweepAsync(default));

        var cancelled = await _client.GetFromJsonAsync<OrderDto>($"/orders/{old.Id}", Json.Options);
        Assert.Equal((OrderStatus.Cancelled, "payment_timeout"), (cancelled!.Status, cancelled.PaymentReason));
        var pending = await _client.GetFromJsonAsync<OrderDto>($"/orders/{recent.Id}", Json.Options);
        Assert.Equal(OrderStatus.PendingPayment, pending!.Status);

        await sweeper.StartAsync(default);
        await sweeper.StopAsync(default);
    }
}
