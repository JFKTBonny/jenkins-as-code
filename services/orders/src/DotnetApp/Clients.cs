using System.Net;
using System.Net.Http.Json;

namespace DotnetApp;

public sealed record ProductInfo(Guid Id, string Name, string Emoji, int PriceCents, string Currency);

public enum ReservationStatus { Reserved, OutOfStock }

public sealed record ReservationOutcome(ReservationStatus Status, Guid? ShortProductId = null);

/// <summary>Raised when a service the checkout depends on cannot answer.</summary>
public sealed class DependencyException(string message, Exception? inner = null) : Exception(message, inner);

public interface ICatalogClient
{
    Task<IReadOnlyList<ProductInfo>> GetProductsAsync(IReadOnlyCollection<Guid> ids, CancellationToken ct);
}

public interface IInventoryClient
{
    Task<ReservationOutcome> ReserveAsync(Guid orderId, IReadOnlyList<CheckoutItem> items, CancellationToken ct);
}

public sealed class CatalogClient(HttpClient http) : ICatalogClient
{
    public async Task<IReadOnlyList<ProductInfo>> GetProductsAsync(IReadOnlyCollection<Guid> ids, CancellationToken ct)
    {
        var query = Uri.EscapeDataString(string.Join(',', ids));
        try
        {
            var products = await http.GetFromJsonAsync<List<ProductInfo>>($"products?ids={query}", Json.Options, ct);
            return products ?? [];
        }
        catch (HttpRequestException e)
        {
            throw new DependencyException("catalog unavailable", e);
        }
    }
}

public sealed class InventoryClient(HttpClient http) : IInventoryClient
{
    private sealed record ShortResponse(Guid? ProductId);

    public async Task<ReservationOutcome> ReserveAsync(Guid orderId, IReadOnlyList<CheckoutItem> items, CancellationToken ct)
    {
        HttpResponseMessage response;
        try
        {
            response = await http.PostAsJsonAsync("reservations", new { orderId, items }, Json.Options, ct);
        }
        catch (HttpRequestException e)
        {
            throw new DependencyException("inventory unavailable", e);
        }
        using (response)
        {
            if (response.StatusCode == HttpStatusCode.Conflict)
            {
                var body = await response.Content.ReadFromJsonAsync<ShortResponse>(Json.Options, ct);
                return new ReservationOutcome(ReservationStatus.OutOfStock, body?.ProductId);
            }
            if (!response.IsSuccessStatusCode)
            {
                throw new DependencyException($"inventory answered {(int)response.StatusCode}");
            }
            return new ReservationOutcome(ReservationStatus.Reserved);
        }
    }
}
