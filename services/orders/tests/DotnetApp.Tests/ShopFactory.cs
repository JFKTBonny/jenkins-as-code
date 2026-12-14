using System.Collections.Concurrent;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace DotnetApp.Tests;

/// <summary>
/// Hosts the real app with SQLite in memory instead of Postgres and fakes in
/// place of catalog, inventory and the brokers. One instance per test.
/// </summary>
public sealed class ShopFactory : WebApplicationFactory<Program>
{
    public static readonly Guid Shea = Guid.Parse("a0000000-0000-4000-8000-000000000011");
    public static readonly Guid Djembe = Guid.Parse("a0000000-0000-4000-8000-000000000016");

    private readonly SqliteConnection _sqlite = new("DataSource=:memory:");

    public FakeCatalog Catalog { get; } = new();
    public FakeInventory Inventory { get; } = new();
    public FakeBus Bus { get; } = new();
    public MutableClock Clock { get; } = new(new DateTimeOffset(2026, 12, 14, 10, 0, 0, TimeSpan.Zero));

    public ShopFactory()
    {
        _sqlite.Open(); // the in-memory database lives as long as this connection
    }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseSetting("Messaging:Enabled", "false");
        builder.ConfigureTestServices(services =>
        {
            services.Replace(ServiceDescriptor.Singleton<IDatabaseConfigurer>(new SqliteConfigurer(_sqlite)));
            services.RemoveAll<ICatalogClient>();
            services.RemoveAll<IInventoryClient>();
            services.AddSingleton<ICatalogClient>(Catalog);
            services.AddSingleton<IInventoryClient>(Inventory);
            services.Replace(ServiceDescriptor.Singleton<IMessageBus>(Bus));
            services.Replace(ServiceDescriptor.Singleton<TimeProvider>(Clock));
        });
    }

    public T Get<T>() where T : notnull => Services.GetRequiredService<T>();

    public async Task<TResult> WithDbAsync<TResult>(Func<OrdersDb, Task<TResult>> work)
    {
        await using var scope = Services.CreateAsyncScope();
        return await work(scope.ServiceProvider.GetRequiredService<OrdersDb>());
    }

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        if (disposing)
        {
            _sqlite.Dispose();
        }
    }

    private sealed class SqliteConfigurer(SqliteConnection connection) : IDatabaseConfigurer
    {
        public void Configure(DbContextOptionsBuilder options) => options.UseSqlite(connection);
    }
}

public sealed class FakeCatalog : ICatalogClient
{
    public Dictionary<Guid, ProductInfo> Products { get; } = new()
    {
        [ShopFactory.Shea] = new(ShopFactory.Shea, "Raw shea butter, 250 g", "🧴", 1290, "EUR"),
        [ShopFactory.Djembe] = new(ShopFactory.Djembe, "Djembe drum, hand-carved", "🥁", 14900, "EUR"),
    };

    public bool Down { get; set; }

    public Task<IReadOnlyList<ProductInfo>> GetProductsAsync(IReadOnlyCollection<Guid> ids, CancellationToken ct)
    {
        if (Down)
        {
            throw new DependencyException("catalog unavailable");
        }
        IReadOnlyList<ProductInfo> found = ids.Where(Products.ContainsKey).Select(id => Products[id]).ToList();
        return Task.FromResult(found);
    }
}

public sealed class FakeInventory : IInventoryClient
{
    public ConcurrentBag<(Guid OrderId, IReadOnlyList<CheckoutItem> Items)> Reservations { get; } = [];
    public Guid? ShortOf { get; set; }

    public Task<ReservationOutcome> ReserveAsync(Guid orderId, IReadOnlyList<CheckoutItem> items, CancellationToken ct)
    {
        if (ShortOf is { } id && items.Any(i => i.ProductId == id))
        {
            return Task.FromResult(new ReservationOutcome(ReservationStatus.OutOfStock, id));
        }
        Reservations.Add((orderId, items));
        return Task.FromResult(new ReservationOutcome(ReservationStatus.Reserved));
    }
}

public sealed class FakeBus : IMessageBus
{
    public List<OutboxMessage> Published { get; } = [];
    public int FailNext { get; set; }

    public Task PublishAsync(OutboxMessage message, CancellationToken ct)
    {
        if (FailNext > 0)
        {
            FailNext--;
            throw new InvalidOperationException("broker down");
        }
        Published.Add(message);
        return Task.CompletedTask;
    }
}

public sealed class MutableClock(DateTimeOffset now) : TimeProvider
{
    public DateTimeOffset Now { get; set; } = now;

    public override DateTimeOffset GetUtcNow() => Now;
}
