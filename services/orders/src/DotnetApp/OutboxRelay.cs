using Microsoft.EntityFrameworkCore;

namespace DotnetApp;

/// <summary>Publishes to the brokers. RabbitBus and KafkaBus implement it; tests use a fake.</summary>
public interface IMessageBus
{
    Task PublishAsync(OutboxMessage message, CancellationToken ct);
}

/// <summary>
/// Sends outbox rows in the order they were written and marks them sent.
/// At least once: a crash after publishing but before marking sends the row
/// again, and every consumer deduplicates (messageId / eventId / orderId).
/// </summary>
public sealed partial class OutboxRelay(IServiceScopeFactory scopes, IMessageBus bus, TimeProvider clock, ILogger<OutboxRelay> log)
    : BackgroundService
{
    public const int BatchSize = 50;

    /// <summary>One pass over the pending rows. Returns how many were sent.</summary>
    public async Task<int> PublishPendingAsync(CancellationToken ct)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<OrdersDb>();
        var pending = await db.Outbox
            .Where(m => m.SentAt == null)
            .OrderBy(m => m.CreatedAt)
            .Take(BatchSize)
            .ToListAsync(ct);
        var sent = 0;
        foreach (var message in pending)
        {
            try
            {
                await bus.PublishAsync(message, ct);
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                // Keep the order of messages: stop here and retry this one next pass
                message.Attempts++;
                await db.SaveChangesAsync(ct);
                LogPublishFailed(log, message.Destination, message.Topic, e);
                break;
            }
            message.SentAt = clock.GetUtcNow().UtcDateTime;
            message.Attempts++;
            await db.SaveChangesAsync(ct);
            sent++;
        }
        return sent;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(500), clock);
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await PublishPendingAsync(stoppingToken);
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                LogPassFailed(log, e);
            }
        }
    }

    [LoggerMessage(Level = LogLevel.Warning, Message = "publish to {Destination} {Topic} failed, will retry")]
    private static partial void LogPublishFailed(ILogger logger, string destination, string topic, Exception e);

    [LoggerMessage(Level = LogLevel.Error, Message = "outbox pass failed")]
    private static partial void LogPassFailed(ILogger logger, Exception e);
}

/// <summary>
/// Cancels orders whose payment never came back. It runs well before
/// inventory's 15-minute reservation expiry, so a cancelled order's stock is
/// released by its OrderCancelled event rather than by the expiry.
/// </summary>
public sealed partial class PendingOrderSweeper(IServiceScopeFactory scopes, TimeProvider clock, ILogger<PendingOrderSweeper> log)
    : BackgroundService
{
    public static readonly TimeSpan Timeout = TimeSpan.FromMinutes(10);

    public async Task<int> SweepAsync(CancellationToken ct)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<OrdersDb>();
        var cutoff = clock.GetUtcNow().UtcDateTime - Timeout;
        var stale = await db.Orders
            .Where(o => o.Status == OrderStatus.PendingPayment && o.CreatedAt < cutoff)
            .Select(o => o.Id)
            .Take(100)
            .ToListAsync(ct);
        var cancelled = 0;
        foreach (var id in stale)
        {
            if (await PaymentResultHandler.SettleAsync(db, clock, id, OrderStatus.Cancelled, "payment_timeout", ct) == ResultOutcome.Applied)
            {
                cancelled++;
            }
        }
        if (cancelled > 0)
        {
            LogCancelled(log, cancelled);
        }
        return cancelled;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(30), clock);
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await SweepAsync(stoppingToken);
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                LogFailed(log, e);
            }
        }
    }

    [LoggerMessage(Level = LogLevel.Information, Message = "cancelled {Count} orders after the payment timeout")]
    private static partial void LogCancelled(ILogger logger, int count);

    [LoggerMessage(Level = LogLevel.Error, Message = "sweep failed")]
    private static partial void LogFailed(ILogger logger, Exception e);
}
