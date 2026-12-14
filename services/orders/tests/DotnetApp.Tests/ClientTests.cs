using System.Net;
using System.Text;
using Xunit;

namespace DotnetApp.Tests;

public sealed class ClientTests
{
    private sealed class Stub(Func<HttpRequestMessage, HttpResponseMessage> answer) : HttpMessageHandler
    {
        public List<string> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests.Add($"{request.Method} {request.RequestUri!.PathAndQuery} {(request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct))}");
            return answer(request);
        }
    }

    private static HttpResponseMessage Json(HttpStatusCode status, string body) =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private static HttpClient Http(Stub stub) => new(stub) { BaseAddress = new Uri("http://svc/") };

    [Fact]
    public async Task CatalogLooksUpPricesByIds()
    {
        var stub = new Stub(_ => Json(HttpStatusCode.OK,
            $"[{{\"id\":\"{ShopFactory.Shea}\",\"name\":\"Shea\",\"emoji\":\"🧴\",\"priceCents\":1290,\"currency\":\"EUR\",\"soldCount\":3}}]"));
        using var http = Http(stub);
        var products = await new CatalogClient(http).GetProductsAsync([ShopFactory.Shea, ShopFactory.Djembe], default);
        Assert.Equal(1290, Assert.Single(products).PriceCents);
        Assert.StartsWith($"GET /products?ids={ShopFactory.Shea}%2C{ShopFactory.Djembe}", stub.Requests[0]);
    }

    [Fact]
    public async Task CatalogErrorsBecomeDependencyErrors()
    {
        using var http = Http(new Stub(_ => throw new HttpRequestException("refused")));
        await Assert.ThrowsAsync<DependencyException>(() => new CatalogClient(http).GetProductsAsync([ShopFactory.Shea], default));
        using var broken = Http(new Stub(_ => Json(HttpStatusCode.InternalServerError, "{}")));
        await Assert.ThrowsAsync<DependencyException>(() => new CatalogClient(broken).GetProductsAsync([ShopFactory.Shea], default));
    }

    [Fact]
    public async Task InventoryReservesOrReportsTheShortProduct()
    {
        var order = Guid.NewGuid();
        var stub = new Stub(_ => Json(HttpStatusCode.Created, "{}"));
        using var http = Http(stub);
        var ok = await new InventoryClient(http).ReserveAsync(order, [new CheckoutItem(ShopFactory.Shea, 2)], default);
        Assert.Equal(ReservationStatus.Reserved, ok.Status);
        Assert.Contains($"\"orderId\":\"{order}\"", stub.Requests[0]);
        Assert.Contains("\"quantity\":2", stub.Requests[0]);

        using var shortHttp = Http(new Stub(_ => Json(HttpStatusCode.Conflict,
            $"{{\"error\":\"insufficient stock\",\"productId\":\"{ShopFactory.Djembe}\"}}")));
        var refused = await new InventoryClient(shortHttp).ReserveAsync(order, [new CheckoutItem(ShopFactory.Djembe, 9)], default);
        Assert.Equal((ReservationStatus.OutOfStock, ShopFactory.Djembe), (refused.Status, refused.ShortProductId));
    }

    [Fact]
    public async Task InventoryErrorsBecomeDependencyErrors()
    {
        using var down = Http(new Stub(_ => throw new HttpRequestException("refused")));
        await Assert.ThrowsAsync<DependencyException>(() =>
            new InventoryClient(down).ReserveAsync(Guid.NewGuid(), [new CheckoutItem(ShopFactory.Shea, 1)], default));
        using var broken = Http(new Stub(_ => Json(HttpStatusCode.BadGateway, "{}")));
        await Assert.ThrowsAsync<DependencyException>(() =>
            new InventoryClient(broken).ReserveAsync(Guid.NewGuid(), [new CheckoutItem(ShopFactory.Shea, 1)], default));
    }

    [Fact]
    public async Task HealthProbeReturnsAnExitCode()
    {
        Assert.Equal(1, await HealthProbe.RunAsync(HealthProbe.LocalUrl(1)));
        Assert.Equal("http://127.0.0.1:8080/health", HealthProbe.LocalUrl(8080).ToString());
    }
}
