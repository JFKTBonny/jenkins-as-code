using System.Text.Json;
using Microsoft.EntityFrameworkCore;

namespace DotnetApp;

public enum ResultOutcome { Applied, AlreadySettled, UnknownOrder, Invalid }

/// <summary>
/// Applies a payment.result: the order becomes PAID or CANCELLED, and the
/// matching event is queued in the outbox, in one transaction. A result for
/// an order that is no longer pending (duplicate delivery, or the order
/// already timed out) changes nothing.
/// </summary>
public sealed class PaymentResultHandler(OrdersDb db, TimeProvider clock)
{
    public async Task<ResultOutcome> HandleAsync(string body, CancellationToken ct)
    {
        PaymentResultMessage? msg;
        try
        {
            msg = JsonSerializer.Deserialize<PaymentResultMessage>(body, Json.Options);
        }
        catch (JsonException)
        {
            return ResultOutcome.Invalid;
        }
        if (msg?.OrderId is not { } orderId || msg.Status is not ("APPROVED" or "DECLINED"))
        {
            return ResultOutcome.Invalid;
        }
        var approved = msg.Status == "APPROVED";
        var reason = approved ? null : Truncate(msg.Reason ?? "declined", 40);
        return await SettleAsync(db, clock, orderId, approved ? OrderStatus.Paid : OrderStatus.Cancelled, reason, ct);
    }

    /// <summary>Moves a PENDING_PAYMENT order to its final state and queues the event. Also used by the sweeper.</summary>
    internal static async Task<ResultOutcome> SettleAsync(
        OrdersDb db, TimeProvider clock, Guid orderId, string status, string? reason, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        var now = clock.GetUtcNow().UtcDateTime;
        // Conditional update: only a pending order moves, so two results
        // (or a result and the timeout) can never both settle it.
        var changed = await db.Orders
            .Where(o => o.Id == orderId && o.Status == OrderStatus.PendingPayment)
            .ExecuteUpdateAsync(s => s
                .SetProperty(o => o.Status, status)
                .SetProperty(o => o.PaymentReason, reason)
                .SetProperty(o => o.UpdatedAt, now), ct);
        if (changed == 0)
        {
            var exists = await db.Orders.AnyAsync(o => o.Id == orderId, ct);
            return exists ? ResultOutcome.AlreadySettled : ResultOutcome.UnknownOrder;
        }
        var order = await db.Orders.Include(o => o.Items).AsNoTracking().FirstAsync(o => o.Id == orderId, ct);
        db.Outbox.Add(Outbox.Event(status == OrderStatus.Paid ? "OrderPaid" : "OrderCancelled", order, now));
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        return ResultOutcome.Applied;
    }

    private static string Truncate(string s, int max) => s.Length <= max ? s : s[..max];
}
