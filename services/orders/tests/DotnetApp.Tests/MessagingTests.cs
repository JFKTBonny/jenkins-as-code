using System.Reflection;
using System.Text;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using RabbitMQ.Client;
using RabbitMQ.Client.Events;
using Xunit;

namespace DotnetApp.Tests;

/// <summary>An IChannel that records the calls made on it and answers with completed tasks.</summary>
public class RecordingChannel : DispatchProxy
{
    public List<(string Method, object?[] Args)> Calls { get; } = [];

    public static (IChannel Channel, RecordingChannel Recorder) Create()
    {
        var channel = Create<IChannel, RecordingChannel>();
        return (channel, (RecordingChannel)(object)channel);
    }

    public IEnumerable<string> Names => Calls.Select(c => c.Method);

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
    {
        Calls.Add((targetMethod!.Name, args ?? []));
        var type = targetMethod.ReturnType;
        if (type == typeof(Task))
        {
            return Task.CompletedTask;
        }
        if (type == typeof(ValueTask))
        {
            return ValueTask.CompletedTask;
        }
        if (type.IsGenericType && type.GetGenericTypeDefinition() == typeof(Task<>))
        {
            var result = type.GetGenericArguments()[0];
            var value = result.IsValueType ? Activator.CreateInstance(result) : null;
            return typeof(Task).GetMethod(nameof(Task.FromResult))!.MakeGenericMethod(result).Invoke(null, [value]);
        }
        return type.IsValueType && type != typeof(void) ? Activator.CreateInstance(type) : null;
    }
}

public sealed class MessagingTests : IDisposable
{
    private readonly ShopFactory _shop = new();
    private readonly HttpClient _client;

    public MessagingTests() => _client = _shop.CreateClient();

    public void Dispose()
    {
        _client.Dispose();
        _shop.Dispose();
    }

    [Fact]
    public async Task TopologyMatchesThePaymentsWorker()
    {
        var (channel, recorder) = RecordingChannel.Create();
        await RabbitTopology.DeclareAsync(channel, default);
        var queues = recorder.Calls.Where(c => c.Method == nameof(IChannel.QueueDeclareAsync)).ToList();
        Assert.Equal(["payments.dead-letter", "payments.requests", "orders.payment-results"], queues.Select(q => (string)q.Args[0]!));
        var args = (IDictionary<string, object?>)queues[2].Args[4]!;
        Assert.Equal(5, args["x-delivery-limit"]);
        Assert.Equal("quorum", args["x-queue-type"]);
        Assert.Equal(2, recorder.Calls.Count(c => c.Method == nameof(IChannel.ExchangeDeclareAsync)));
    }

    private static BasicDeliverEventArgs Delivery(string body) =>
        new("tag", 42, false, "payments", "payment.result", new BasicProperties(), Encoding.UTF8.GetBytes(body));

    [Fact]
    public async Task DeliveriesAreAckedRejectedOrRequeued()
    {
        var consumer = _shop.Get<PaymentResultsConsumer>();
        var (channel, recorder) = RecordingChannel.Create();

        await consumer.OnDeliveryAsync(channel, Delivery(PaymentResultTests.Result(Guid.NewGuid(), "APPROVED")), default);
        await consumer.OnDeliveryAsync(channel, Delivery("garbage"), default);
        Assert.Equal([nameof(IChannel.BasicAckAsync), nameof(IChannel.BasicRejectAsync)], recorder.Names);
        Assert.Equal(42UL, recorder.Calls[0].Args[0]);
        Assert.Equal(false, recorder.Calls[1].Args[1]); // no requeue: dead-letter queue

        var broken = new ServiceCollection()
            .AddScoped<PaymentResultHandler>(_ => throw new InvalidOperationException("database down"))
            .BuildServiceProvider();
        var failing = new PaymentResultsConsumer(_shop.Get<RabbitConnection>(), broken.GetRequiredService<IServiceScopeFactory>(),
            NullLogger<PaymentResultsConsumer>.Instance);
        await failing.OnDeliveryAsync(channel, Delivery("{}"), default);
        Assert.Equal(nameof(IChannel.BasicNackAsync), recorder.Calls[^1].Method);
        Assert.Equal(true, recorder.Calls[^1].Args[2]); // requeue
    }

    [Fact]
    public async Task TheConsumerKeepsRetryingWhileRabbitMqIsDown()
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["RabbitMQ:Url"] = "amqp://u:p@127.0.0.1:1/shop" })
            .Build();
        await using var rabbit = new RabbitConnection(config);
        var consumer = new PaymentResultsConsumer(rabbit, _shop.Get<IServiceScopeFactory>(), NullLogger<PaymentResultsConsumer>.Instance);
        await consumer.StartAsync(default);
        await Task.Delay(300);
        await consumer.StopAsync(default);
        await Assert.ThrowsAnyAsync<Exception>(() => rabbit.GetAsync(default));
    }

    [Fact]
    public void ServiceUrlsMustBeConfigured()
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["Services:Catalog"] = "http://catalog:8080/" })
            .Build();
        Assert.Equal("catalog", Startup.ServiceUrl(config, "Services:Catalog").Host);
        Assert.Throws<InvalidOperationException>(() => Startup.ServiceUrl(config, "Services:Inventory"));
    }

    [Fact]
    public async Task StartupRetriesUntilTheDatabaseAnswers()
    {
        var services = new ServiceCollection()
            .AddLogging()
            .AddDbContext<OrdersDb>(o => o.UseSqlite("Data Source=/nonexistent-dir/orders.db"))
            .BuildServiceProvider();
        await Assert.ThrowsAsync<SqliteException>(() =>
            Startup.EnsureDatabaseAsync(services, default, maxAttempts: 2, retryDelay: TimeSpan.FromMilliseconds(1)));
        Assert.NotNull(services.GetRequiredService<ILoggerFactory>());
    }
}
