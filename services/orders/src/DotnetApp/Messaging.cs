using System.Text;
using Confluent.Kafka;
using RabbitMQ.Client;
using RabbitMQ.Client.Events;

namespace DotnetApp;

/// <summary>RabbitMQ names and arguments shared with payments (app/worker.py): both declare the same topology.</summary>
public static class RabbitTopology
{
    public const string Exchange = "payments";
    public const string ResultQueue = "orders.payment-results";

    public static readonly Dictionary<string, object?> WorkQueueArgs = new()
    {
        ["x-queue-type"] = "quorum",
        ["x-dead-letter-exchange"] = "payments.dlx",
        ["x-delivery-limit"] = 5,
    };

    public static async Task DeclareAsync(IChannel ch, CancellationToken ct)
    {
        await ch.ExchangeDeclareAsync(Exchange, ExchangeType.Direct, durable: true, cancellationToken: ct);
        await ch.ExchangeDeclareAsync("payments.dlx", ExchangeType.Fanout, durable: true, cancellationToken: ct);
        await ch.QueueDeclareAsync("payments.dead-letter", durable: true, exclusive: false, autoDelete: false, cancellationToken: ct);
        await ch.QueueBindAsync("payments.dead-letter", "payments.dlx", "", cancellationToken: ct);
        foreach (var (queue, key) in new[] { ("payments.requests", "payment.request"), (ResultQueue, "payment.result") })
        {
            await ch.QueueDeclareAsync(queue, durable: true, exclusive: false, autoDelete: false, arguments: WorkQueueArgs, cancellationToken: ct);
            await ch.QueueBindAsync(queue, Exchange, key, cancellationToken: ct);
        }
    }
}

/// <summary>
/// One RabbitMQ connection for the process, opened on first use and
/// reopened after a failure. Wiring only: exercised by scripts/ecommerce-e2e.sh.
/// </summary>
public sealed class RabbitConnection(IConfiguration config) : IAsyncDisposable
{
    private readonly SemaphoreSlim _lock = new(1, 1);
    private IConnection? _connection;

    public async Task<IConnection> GetAsync(CancellationToken ct)
    {
        await _lock.WaitAsync(ct);
        try
        {
            if (_connection is not { IsOpen: true })
            {
                var factory = new ConnectionFactory { Uri = new Uri(config["RabbitMQ:Url"] ?? "amqp://localhost/shop") };
                _connection = await factory.CreateConnectionAsync("orders", ct);
            }
            return _connection;
        }
        finally
        {
            _lock.Release();
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (_connection is not null)
        {
            await _connection.DisposeAsync();
        }
        _lock.Dispose();
    }
}

/// <summary>Sends outbox rows: RabbitMQ with publisher confirms, Kafka with acks=all and idempotence.</summary>
public sealed class BrokerBus(RabbitConnection rabbit, IConfiguration config) : IMessageBus, IDisposable
{
    private readonly IProducer<string, string> _kafka = new ProducerBuilder<string, string>(new ProducerConfig
    {
        BootstrapServers = config["Kafka:BootstrapServers"] ?? "localhost:9092",
        Acks = Acks.All,
        EnableIdempotence = true,
        MessageTimeoutMs = 10_000,
    }).Build();

    private IChannel? _channel;

    public async Task PublishAsync(OutboxMessage message, CancellationToken ct)
    {
        if (message.Destination == Outbox.Kafka)
        {
            await _kafka.ProduceAsync(message.Topic, new Message<string, string> { Key = message.Key, Value = message.Payload }, ct);
            return;
        }
        if (_channel is not { IsOpen: true })
        {
            var connection = await rabbit.GetAsync(ct);
            _channel = await connection.CreateChannelAsync(new CreateChannelOptions(true, true), ct);
            await RabbitTopology.DeclareAsync(_channel, ct);
        }
        var props = new BasicProperties
        {
            ContentType = "application/json",
            DeliveryMode = DeliveryModes.Persistent,
            MessageId = message.Id.ToString(),
        };
        // Throws unless the broker confirms the message and could route it
        await _channel.BasicPublishAsync(RabbitTopology.Exchange, message.Topic, true, props, Encoding.UTF8.GetBytes(message.Payload), ct);
    }

    public void Dispose()
    {
        _kafka.Flush(TimeSpan.FromSeconds(5));
        _kafka.Dispose();
        _channel?.Dispose();
    }
}

/// <summary>
/// Consumes orders.payment-results. A message is acknowledged only after its
/// transaction committed; an invalid one is rejected to the dead-letter queue;
/// a failure requeues it (the quorum queue dead-letters it after 5 tries).
/// </summary>
public sealed partial class PaymentResultsConsumer(
    RabbitConnection rabbit, IServiceScopeFactory scopes, ILogger<PaymentResultsConsumer> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                var connection = await rabbit.GetAsync(stoppingToken);
                await using var channel = await connection.CreateChannelAsync(cancellationToken: stoppingToken);
                await RabbitTopology.DeclareAsync(channel, stoppingToken);
                await channel.BasicQosAsync(0, 10, false, stoppingToken);
                var consumer = new AsyncEventingBasicConsumer(channel);
                consumer.ReceivedAsync += (_, delivery) => OnDeliveryAsync(channel, delivery, stoppingToken);
                await channel.BasicConsumeAsync(RabbitTopology.ResultQueue, false, consumer, stoppingToken);
                LogConsuming(log);
                while (channel.IsOpen && !stoppingToken.IsCancellationRequested)
                {
                    await Task.Delay(1000, stoppingToken);
                }
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                LogUnavailable(log, e.GetType().Name);
                await Task.Delay(3000, stoppingToken);
            }
        }
    }

    /// <summary>Acks, rejects (dead-letter) or requeues one delivery.</summary>
    internal async Task OnDeliveryAsync(IChannel channel, BasicDeliverEventArgs delivery, CancellationToken ct)
    {
        var outcome = await HandleAsync(Encoding.UTF8.GetString(delivery.Body.Span), ct);
        if (outcome is null)
        {
            await channel.BasicNackAsync(delivery.DeliveryTag, false, true, ct);
        }
        else if (outcome == ResultOutcome.Invalid)
        {
            await channel.BasicRejectAsync(delivery.DeliveryTag, false, ct);
        }
        else
        {
            await channel.BasicAckAsync(delivery.DeliveryTag, false, ct);
        }
    }

    /// <summary>Handles one body; null means "failed, requeue".</summary>
    internal async Task<ResultOutcome?> HandleAsync(string body, CancellationToken ct)
    {
        try
        {
            await using var scope = scopes.CreateAsyncScope();
            var outcome = await scope.ServiceProvider.GetRequiredService<PaymentResultHandler>().HandleAsync(body, ct);
            LogHandled(log, outcome);
            return outcome;
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            LogFailed(log, e);
            return null;
        }
    }

    [LoggerMessage(Level = LogLevel.Information, Message = "consuming orders.payment-results")]
    private static partial void LogConsuming(ILogger logger);

    [LoggerMessage(Level = LogLevel.Warning, Message = "rabbitmq unavailable ({Error}), retrying in 3 s")]
    private static partial void LogUnavailable(ILogger logger, string error);

    [LoggerMessage(Level = LogLevel.Information, Message = "payment.result: {Outcome}")]
    private static partial void LogHandled(ILogger logger, ResultOutcome outcome);

    [LoggerMessage(Level = LogLevel.Error, Message = "payment.result failed, requeueing")]
    private static partial void LogFailed(ILogger logger, Exception e);
}
