using Microsoft.EntityFrameworkCore;

namespace DotnetApp;

/// <summary>Chooses the database provider. Postgres by default; the tests swap in SQLite.</summary>
public interface IDatabaseConfigurer
{
    void Configure(DbContextOptionsBuilder options);
}

public sealed class NpgsqlConfigurer(IConfiguration config) : IDatabaseConfigurer
{
    public void Configure(DbContextOptionsBuilder options) =>
        options.UseNpgsql(config.GetConnectionString("Orders"));
}

public static partial class Startup
{
    public static IServiceCollection AddShop(this IServiceCollection services, IConfiguration config)
    {
        services.AddSingleton(TimeProvider.System);
        services.AddSingleton<IDatabaseConfigurer, NpgsqlConfigurer>();
        services.AddDbContext<OrdersDb>((sp, options) => sp.GetRequiredService<IDatabaseConfigurer>().Configure(options));
        services.AddScoped<CheckoutService>();
        services.AddScoped<PaymentResultHandler>();
        services.AddHttpClient<ICatalogClient, CatalogClient>(c =>
        {
            c.BaseAddress = ServiceUrl(config, "Services:Catalog");
            c.Timeout = TimeSpan.FromSeconds(5);
        });
        services.AddHttpClient<IInventoryClient, InventoryClient>(c =>
        {
            c.BaseAddress = ServiceUrl(config, "Services:Inventory");
            c.Timeout = TimeSpan.FromSeconds(5);
        });
        services.AddSingleton<RabbitConnection>();
        services.AddSingleton<IMessageBus, BrokerBus>();
        services.AddSingleton<OutboxRelay>();
        services.AddSingleton<PendingOrderSweeper>();
        services.AddSingleton<PaymentResultsConsumer>();
        // The tests set Messaging:Enabled=false and drive these by hand
        if (config.GetValue("Messaging:Enabled", true))
        {
            services.AddHostedService(sp => sp.GetRequiredService<OutboxRelay>());
            services.AddHostedService(sp => sp.GetRequiredService<PendingOrderSweeper>());
            services.AddHostedService(sp => sp.GetRequiredService<PaymentResultsConsumer>());
        }
        return services;
    }

    /// <summary>Service addresses come from configuration (compose, Kubernetes): no defaults to get wrong.</summary>
    internal static Uri ServiceUrl(IConfiguration config, string key) =>
        Uri.TryCreate(config[key], UriKind.Absolute, out var uri)
            ? uri
            : throw new InvalidOperationException($"{key} must be set to the service's base URL");

    /// <summary>
    /// Creates the schema if the database is empty, retrying while Postgres
    /// starts. EnsureCreated, not migrations: fine for a demo whose schema
    /// is created once; adding EF migrations is on the roadmap.
    /// </summary>
    public static async Task EnsureDatabaseAsync(IServiceProvider services, CancellationToken ct, int maxAttempts = 30, TimeSpan? retryDelay = null)
    {
        var log = services.GetRequiredService<ILoggerFactory>().CreateLogger("Startup");
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                await using var scope = services.CreateAsyncScope();
                await scope.ServiceProvider.GetRequiredService<OrdersDb>().Database.EnsureCreatedAsync(ct);
                return;
            }
            catch (Exception e) when (attempt < maxAttempts && e is not OperationCanceledException)
            {
                LogWaiting(log, attempt);
                await Task.Delay(retryDelay ?? TimeSpan.FromSeconds(2), ct);
            }
        }
    }

    [LoggerMessage(Level = LogLevel.Warning, Message = "waiting for the database (attempt {Attempt})")]
    private static partial void LogWaiting(ILogger logger, int attempt);
}
