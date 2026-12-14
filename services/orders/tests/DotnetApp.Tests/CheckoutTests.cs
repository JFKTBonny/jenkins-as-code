using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Xunit;

namespace DotnetApp.Tests;

public sealed class CheckoutTests : IDisposable
{
    private readonly ShopFactory _shop = new();
    private readonly HttpClient _client;

    public CheckoutTests() => _client = _shop.CreateClient();

    public void Dispose()
    {
        _client.Dispose();
        _shop.Dispose();
    }

    internal static object Body(string customer = "cust-1", string token = "tok_ok", params (Guid Id, int Qty)[] items) => new
    {
        customerRef = customer,
        paymentToken = token,
        shipping = new { name = "Ama Mensah", city = "Accra", country = "Ghana" },
        items = (items.Length == 0 ? [(ShopFactory.Shea, 2), (ShopFactory.Djembe, 1), (ShopFactory.Shea, 1)] : items)
            .Select(i => new { productId = i.Id, quantity = i.Qty }),
    };

    internal static async Task<HttpResponseMessage> PostOrderAsync(HttpClient client, object body, string key = "key-00000001")
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/orders") { Content = JsonContent.Create(body) };
        request.Headers.Add("Idempotency-Key", key);
        return await client.SendAsync(request);
    }

    [Fact]
    public async Task HealthReadyIndexAndHeaders()
    {
        var health = await _client.GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, health.StatusCode);
        Assert.Equal("nosniff", health.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Contains("READY", await _client.GetStringAsync("/ready"));
        Assert.Contains("orders", await _client.GetStringAsync("/"));
    }

    [Fact]
    public async Task PlacesAnOrderWithCurrentPricesAndQueuesBothMessages()
    {
        var response = await PostOrderAsync(_client, Body());
        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        var order = (await response.Content.ReadFromJsonAsync<OrderDto>(Json.Options))!;
        Assert.Equal(OrderStatus.PendingPayment, order.Status);
        Assert.Equal(3 * 1290 + 14900, order.TotalCents);
        Assert.Equal(2, order.Items.Count); // the two shea lines are merged
        Assert.Equal("Accra", order.Shipping.City);
        Assert.Equal($"/orders/{order.Id}", response.Headers.Location!.ToString());

        var (reservedFor, items) = Assert.Single(_shop.Inventory.Reservations);
        Assert.Equal(order.Id, reservedFor);
        Assert.Equal(3, items.Single(i => i.ProductId == ShopFactory.Shea).Quantity);

        var outbox = await _shop.WithDbAsync(db => db.Outbox.OrderBy(m => m.Destination).ToListAsync());
        Assert.Equal(2, outbox.Count);
        var placed = JsonSerializer.Deserialize<OrderEvent>(outbox[0].Payload, Json.Options)!;
        Assert.Equal(("kafka", "orders.events", "OrderPlaced"), (outbox[0].Destination, outbox[0].Topic, placed.Type));
        Assert.Equal(order.Id.ToString(), outbox[0].Key);
        var payment = JsonSerializer.Deserialize<PaymentRequestMessage>(outbox[1].Payload, Json.Options)!;
        Assert.Equal(("rabbitmq", "payment.request"), (outbox[1].Destination, outbox[1].Topic));
        Assert.Equal((order.Id, order.TotalCents, "tok_ok"), (payment.OrderId, payment.AmountCents, payment.PaymentToken));
    }

    [Fact]
    public async Task TheSameIdempotencyKeyReturnsTheSameOrder()
    {
        var first = await (await PostOrderAsync(_client, Body())).Content.ReadFromJsonAsync<OrderDto>(Json.Options);
        var again = await PostOrderAsync(_client, Body());
        Assert.Equal(HttpStatusCode.Accepted, again.StatusCode);
        Assert.Equal(first!.Id, (await again.Content.ReadFromJsonAsync<OrderDto>(Json.Options))!.Id);
        Assert.Single(_shop.Inventory.Reservations);
        Assert.Equal(2, await _shop.WithDbAsync(db => db.Outbox.CountAsync()));

        var stolen = await PostOrderAsync(_client, Body(customer: "someone-else"));
        Assert.Equal(HttpStatusCode.Conflict, stolen.StatusCode);
    }

    [Fact]
    public async Task InvalidOrdersAreRefused()
    {
        var empty = await PostOrderAsync(_client, new { customerRef = "", items = Array.Empty<object>() }, key: "short");
        Assert.Equal(HttpStatusCode.BadRequest, empty.StatusCode);
        var details = (await empty.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("details");
        Assert.Equal(7, details.GetArrayLength());

        var tooMany = await PostOrderAsync(_client, Body(items: [(ShopFactory.Shea, 6), (ShopFactory.Shea, 6)]));
        Assert.Equal(HttpStatusCode.BadRequest, tooMany.StatusCode);

        var badItem = await PostOrderAsync(_client, Body(items: [(Guid.Empty, 1)]));
        Assert.Equal(HttpStatusCode.BadRequest, badItem.StatusCode);

        using var noBody = new HttpRequestMessage(HttpMethod.Post, "/orders")
        {
            Content = new StringContent("null", System.Text.Encoding.UTF8, "application/json"),
        };
        Assert.Equal(HttpStatusCode.BadRequest, (await _client.SendAsync(noBody)).StatusCode);
        Assert.Empty(_shop.Inventory.Reservations);
    }

    [Fact]
    public async Task UnknownProductsAndMissingStockAreConflicts()
    {
        var unknown = Guid.NewGuid();
        var response = await PostOrderAsync(_client, Body(items: [(unknown, 1)]));
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Contains(unknown.ToString(), await response.Content.ReadAsStringAsync());

        _shop.Inventory.ShortOf = ShopFactory.Djembe;
        response = await PostOrderAsync(_client, Body(), key: "key-00000002");
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Contains("insufficient stock", await response.Content.ReadAsStringAsync());
        Assert.Equal(0, await _shop.WithDbAsync(db => db.Orders.CountAsync()));
    }

    [Fact]
    public async Task ADownDependencyIsA503()
    {
        _shop.Catalog.Down = true;
        var response = await PostOrderAsync(_client, Body());
        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
    }

    [Fact]
    public async Task ListsGetsAndCountsOrders()
    {
        var mine = await (await PostOrderAsync(_client, Body())).Content.ReadFromJsonAsync<OrderDto>(Json.Options);
        await PostOrderAsync(_client, Body(customer: "cust-2"), key: "key-00000002");

        Assert.Equal(HttpStatusCode.OK, (await _client.GetAsync($"/orders/{mine!.Id}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await _client.GetAsync($"/orders/{Guid.NewGuid()}")).StatusCode);

        var my = await _client.GetFromJsonAsync<List<OrderDto>>("/orders?customerRef=cust-1", Json.Options);
        Assert.Equal(mine.Id, Assert.Single(my!).Id);
        var recent = await _client.GetFromJsonAsync<List<OrderDto>>("/orders?limit=500", Json.Options);
        Assert.Equal(2, recent!.Count);

        await _shop.Get<PaymentResultsConsumer>().HandleAsync(PaymentResultTests.Result(mine.Id, "APPROVED"), default);
        var stats = (await _client.GetFromJsonAsync<OrderStats>("/orders/stats", Json.Options))!;
        Assert.Equal(2, stats.TotalOrders);
        Assert.Equal(1, stats.ByStatus[OrderStatus.Paid]);
        Assert.Equal(mine.TotalCents, stats.RevenueCents);
        Assert.Equal(mine.TotalCents, stats.AverageBasketCents);
        Assert.Equal(2, stats.OrdersToday);
        Assert.Equal(7, stats.Last7Days.Count);
        Assert.Equal(mine.TotalCents, stats.Last7Days[^1].RevenueCents);
    }

    [Fact]
    public async Task StatsOfAnEmptyShop()
    {
        var stats = (await _client.GetFromJsonAsync<OrderStats>("/orders/stats", Json.Options))!;
        Assert.Equal(0, stats.AverageBasketCents);
        Assert.All(stats.Last7Days, d => Assert.Equal(0, d.Orders));
    }
}
