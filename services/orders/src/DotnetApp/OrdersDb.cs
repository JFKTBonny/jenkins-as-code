using Microsoft.EntityFrameworkCore;

namespace DotnetApp;

public static class OrderStatus
{
    public const string PendingPayment = "PENDING_PAYMENT";
    public const string Paid = "PAID";
    public const string Cancelled = "CANCELLED";
}

public sealed class Order
{
    public Guid Id { get; set; }
    /// <summary>Opaque reference to the shopper's session, set by the gateway (a hash, never the cookie).</summary>
    public string CustomerRef { get; set; } = "";
    public string IdempotencyKey { get; set; } = "";
    public string Status { get; set; } = OrderStatus.PendingPayment;
    public long TotalCents { get; set; }
    public string Currency { get; set; } = "EUR";
    public string ShippingName { get; set; } = "";
    public string ShippingCity { get; set; } = "";
    public string ShippingCountry { get; set; } = "";
    public string? PaymentReason { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }
    public List<OrderItem> Items { get; set; } = [];
}

public sealed class OrderItem
{
    public long Id { get; set; }
    public Guid OrderId { get; set; }
    public Guid ProductId { get; set; }
    public string Name { get; set; } = "";
    public string Emoji { get; set; } = "";
    public int UnitPriceCents { get; set; }
    public int Quantity { get; set; }
}

/// <summary>
/// A message waiting to be published. It is written in the same transaction
/// as the order change it announces, so a crash between "saved" and
/// "published" loses nothing: the relay publishes it on the next pass.
/// </summary>
public sealed class OutboxMessage
{
    public Guid Id { get; set; }
    /// <summary>"rabbitmq" (routing key in Topic) or "kafka" (topic in Topic, key in Key).</summary>
    public string Destination { get; set; } = "";
    public string Topic { get; set; } = "";
    public string Key { get; set; } = "";
    public string Payload { get; set; } = "";
    public DateTime CreatedAt { get; set; }
    public DateTime? SentAt { get; set; }
    public int Attempts { get; set; }
}

public sealed class OrdersDb(DbContextOptions<OrdersDb> options) : DbContext(options)
{
    public DbSet<Order> Orders => Set<Order>();
    public DbSet<OrderItem> OrderItems => Set<OrderItem>();
    public DbSet<OutboxMessage> Outbox => Set<OutboxMessage>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<Order>(e =>
        {
            e.ToTable("orders");
            e.Property(o => o.CustomerRef).HasMaxLength(64);
            e.Property(o => o.IdempotencyKey).HasMaxLength(64);
            e.HasIndex(o => o.IdempotencyKey).IsUnique();
            e.HasIndex(o => o.CustomerRef);
            e.HasIndex(o => new { o.Status, o.CreatedAt });
            e.Property(o => o.Status).HasMaxLength(20);
            e.Property(o => o.Currency).HasMaxLength(3);
            e.Property(o => o.ShippingName).HasMaxLength(80);
            e.Property(o => o.ShippingCity).HasMaxLength(80);
            e.Property(o => o.ShippingCountry).HasMaxLength(56);
            e.Property(o => o.PaymentReason).HasMaxLength(40);
            e.HasMany(o => o.Items).WithOne().HasForeignKey(i => i.OrderId).OnDelete(DeleteBehavior.Cascade);
        });
        modelBuilder.Entity<OrderItem>(e =>
        {
            e.ToTable("order_items");
            e.Property(i => i.Name).HasMaxLength(120);
            e.Property(i => i.Emoji).HasMaxLength(16);
        });
        modelBuilder.Entity<OutboxMessage>(e =>
        {
            e.ToTable("outbox");
            e.Property(m => m.Destination).HasMaxLength(16);
            e.Property(m => m.Topic).HasMaxLength(64);
            e.Property(m => m.Key).HasMaxLength(64);
            e.HasIndex(m => new { m.SentAt, m.CreatedAt });
        });
    }
}
