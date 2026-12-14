package main

import (
	"context"
	"errors"
	"testing"
	"time"
)

// These tests pin the SQL that PgStore sends: the conditional UPDATE that
// prevents overselling, the rollback when an item is short, and the
// once-only event handling. scripts/ecommerce-e2e.sh runs it on real Postgres.

var ctx = context.Background()

func TestPgMigrateAndPing(t *testing.T) {
	store := NewPgStore(newScript(t, step{sql: "CREATE TABLE IF NOT EXISTS stock"}, step{sql: "PING"}))
	if err := store.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if err := store.Ping(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestPgListAndGetStock(t *testing.T) {
	store := NewPgStore(newScript(t,
		step{sql: "SELECT product_id::text, available, reserved FROM stock", rows: [][]any{{shea, 45, 2}, {djembe, 4, 0}}},
		step{sql: "SELECT available, reserved FROM stock WHERE product_id = \\$1", args: []any{shea}, rows: [][]any{{45, 2}}},
		step{sql: "SELECT available, reserved FROM stock", args: []any{djembe}},
		step{sql: "SELECT product_id::text", err: errDB},
		step{sql: "SELECT product_id::text", rows: [][]any{{shea, "not a number", 0}}},
	))
	list, err := store.ListStock(ctx)
	if err != nil || len(list) != 2 || list[1].Available != 4 {
		t.Fatalf("%+v %v", list, err)
	}
	if st, err := store.GetStock(ctx, shea); err != nil || st.Reserved != 2 {
		t.Fatalf("%+v %v", st, err)
	}
	if _, err := store.GetStock(ctx, djembe); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing product: %v", err)
	}
	if _, err := store.ListStock(ctx); err == nil {
		t.Fatal("expected the query error")
	}
	func() {
		defer func() { _ = recover() }() // a bad row type panics in the fake's Scan
		_, _ = store.ListStock(ctx)
	}()
}

func TestPgRestockUpserts(t *testing.T) {
	store := NewPgStore(newScript(t, step{sql: "INSERT INTO stock .* ON CONFLICT \\(product_id\\) DO UPDATE",
		args: []any{djembe, 10}, rows: [][]any{{14, 0}}}))
	if st, err := store.Restock(ctx, djembe, 10); err != nil || st.Available != 14 {
		t.Fatalf("%+v %v", st, err)
	}
}

func TestPgReserveTakesEveryItemInIDOrder(t *testing.T) {
	exp := time.Date(2026, 12, 14, 10, 15, 0, 0, time.UTC)
	store := NewPgStore(newScript(t,
		begin,
		step{sql: "INSERT INTO reservations .* ON CONFLICT \\(order_id\\) DO NOTHING", args: []any{order1, exp}, n: 1},
		// shea (…011) is locked before djembe (…016), whatever the request order
		step{sql: "UPDATE stock SET available = available - \\$2.*WHERE product_id = \\$1 AND available >= \\$2",
			args: []any{shea, 2}, n: 1},
		step{sql: "INSERT INTO reservation_items", args: []any{order1, shea, 2}, n: 1},
		step{sql: "UPDATE stock SET available", args: []any{djembe, 1}, n: 1},
		step{sql: "INSERT INTO reservation_items", args: []any{order1, djembe, 1}, n: 1},
		commit,
	))
	res, created, err := store.Reserve(ctx, order1, []Item{{djembe, 1}, {shea, 2}}, exp)
	if err != nil || !created || res.Status != StatusHeld || res.Items[0].ProductID != shea {
		t.Fatalf("%+v %v %v", res, created, err)
	}
}

func TestPgReserveRollsBackWhenAnItemIsShort(t *testing.T) {
	store := NewPgStore(newScript(t,
		begin,
		step{sql: "INSERT INTO reservations", n: 1},
		step{sql: "UPDATE stock SET available", args: []any{djembe, 5}, n: 0},
		rollback,
	))
	_, _, err := store.Reserve(ctx, order1, []Item{{djembe, 5}}, fixedNow)
	var short *InsufficientStockError
	if !errors.As(err, &short) || short.ProductID != djembe {
		t.Fatalf("got %v", err)
	}
	if short.Error() == "" || (errShort{djembe}).Error() == "" {
		t.Error("errors need a message")
	}
}

func TestPgReserveIsIdempotent(t *testing.T) {
	store := NewPgStore(newScript(t,
		begin,
		step{sql: "INSERT INTO reservations", n: 0},
		step{sql: "SELECT status, expires_at FROM reservations", args: []any{order1}, rows: [][]any{{StatusCommitted, fixedNow}}},
		commit,
	))
	res, created, err := store.Reserve(ctx, order1, []Item{{shea, 1}}, fixedNow)
	if err != nil || created || res.Status != StatusCommitted {
		t.Fatalf("%+v %v %v", res, created, err)
	}
}

func TestPgReserveErrors(t *testing.T) {
	store := NewPgStore(newScript(t,
		step{sql: "BEGIN", err: errDB},
		begin, step{sql: "INSERT INTO reservations", err: errDB}, rollback,
		begin, step{sql: "INSERT INTO reservations", n: 1}, step{sql: "UPDATE stock", err: errDB}, rollback,
		begin, step{sql: "INSERT INTO reservations", n: 1}, step{sql: "UPDATE stock", n: 1},
		step{sql: "INSERT INTO reservation_items", err: errDB}, rollback,
		begin, step{sql: "INSERT INTO reservations", n: 1}, step{sql: "UPDATE stock", n: 1},
		step{sql: "INSERT INTO reservation_items", n: 1}, step{sql: "COMMIT", err: errDB},
	))
	for i := 0; i < 5; i++ {
		if _, _, err := store.Reserve(ctx, order1, []Item{{shea, 1}}, fixedNow); err == nil {
			t.Errorf("case %d: expected an error", i)
		}
	}
}

func TestPgApplyOrderEvent(t *testing.T) {
	store := NewPgStore(newScript(t,
		// Paid: reservation committed, the units leave "reserved"
		begin,
		step{sql: "INSERT INTO processed_events .* ON CONFLICT DO NOTHING", args: []any{ev1}, n: 1},
		step{sql: "UPDATE reservations SET status = \\$2 WHERE order_id = \\$1 AND status = 'HELD'",
			args: []any{order1, StatusCommitted}, n: 1},
		step{sql: "UPDATE stock s SET reserved = s.reserved - ri.quantity", args: []any{order1}, n: 2},
		commit,
		// Duplicate event: nothing else happens
		begin, step{sql: "INSERT INTO processed_events", args: []any{ev1}, n: 0}, commit,
		// Cancelled, but the reservation is no longer HELD: the stock is left alone
		begin,
		step{sql: "INSERT INTO processed_events", args: []any{ev2}, n: 1},
		step{sql: "UPDATE reservations", args: []any{order1, StatusReleased}, n: 0},
		commit,
	))
	if ok, err := store.ApplyOrderEvent(ctx, ev1, order1, StatusCommitted); !ok || err != nil {
		t.Fatalf("paid: %v %v", ok, err)
	}
	if ok, err := store.ApplyOrderEvent(ctx, ev1, order1, StatusCommitted); ok || err != nil {
		t.Fatalf("duplicate: %v %v", ok, err)
	}
	if ok, err := store.ApplyOrderEvent(ctx, ev2, order1, StatusReleased); !ok || err != nil {
		t.Fatalf("late cancel: %v %v", ok, err)
	}
}

func TestPgApplyOrderEventErrors(t *testing.T) {
	store := NewPgStore(newScript(t,
		step{sql: "BEGIN", err: errDB},
		begin, step{sql: "INSERT INTO processed_events", err: errDB}, rollback,
		begin, step{sql: "INSERT INTO processed_events", n: 1}, step{sql: "UPDATE reservations", err: errDB}, rollback,
	))
	for i := 0; i < 3; i++ {
		if _, err := store.ApplyOrderEvent(ctx, ev1, order1, StatusReleased); err == nil {
			t.Errorf("case %d: expected an error", i)
		}
	}
}

func TestPgExpireDueReleasesStock(t *testing.T) {
	store := NewPgStore(newScript(t,
		step{sql: "SELECT order_id::text FROM reservations WHERE status = 'HELD' AND expires_at <= \\$1",
			args: []any{fixedNow}, rows: [][]any{{order1}}},
		begin,
		step{sql: "UPDATE reservations", args: []any{order1, StatusExpired}, n: 1},
		step{sql: "UPDATE stock s SET available = s.available \\+ ri.quantity", args: []any{order1}, n: 1},
		commit,
	))
	if n, err := store.ExpireDue(ctx, fixedNow); n != 1 || err != nil {
		t.Fatalf("%d %v", n, err)
	}
}

func TestPgExpireDueErrors(t *testing.T) {
	store := NewPgStore(newScript(t,
		step{sql: "SELECT order_id::text", err: errDB},
		step{sql: "SELECT order_id::text", rows: [][]any{{order1}}},
		step{sql: "BEGIN", err: errDB},
	))
	for i := 0; i < 2; i++ {
		if _, err := store.ExpireDue(ctx, fixedNow); err == nil {
			t.Errorf("case %d: expected an error", i)
		}
	}
}
