package main

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"sort"
	"time"
)

//go:embed schema.sql
var schemaSQL string

// Row is one result row.
type Row interface{ Scan(dest ...any) error }

// Conn runs SQL, on the pool or inside a transaction.
type Conn interface {
	Exec(ctx context.Context, sql string, args ...any) (rowsAffected int64, err error)
	QueryRow(ctx context.Context, sql string, args ...any) Row
	QueryEach(ctx context.Context, sql string, args []any, each func(Row) error) error
}

// DB is what PgStore needs from Postgres. pgxDB implements it on a pgx pool;
// the tests use a scripted fake.
type DB interface {
	Conn
	Ping(ctx context.Context) error
	// InTx runs fn in a transaction: committed when fn returns nil, rolled back otherwise.
	InTx(ctx context.Context, fn func(Conn) error) error
}

// errNoRows is returned by Row.Scan when the query found nothing.
var errNoRows = errors.New("no rows")

// errShort aborts the reservation transaction; Reserve turns it into an InsufficientStockError.
type errShort struct{ productID string }

func (e errShort) Error() string { return "short: " + e.productID }

// PgStore keeps stock and reservations in Postgres. Every value is a bound
// parameter; no SQL is built from input.
type PgStore struct{ db DB }

// NewPgStore returns a store on db. Call Migrate once at start-up.
func NewPgStore(db DB) *PgStore { return &PgStore{db: db} }

// Migrate creates the tables if needed and seeds the stock of new products.
func (s *PgStore) Migrate(ctx context.Context) error {
	_, err := s.db.Exec(ctx, schemaSQL)
	return err
}

func (s *PgStore) Ping(ctx context.Context) error { return s.db.Ping(ctx) }

func (s *PgStore) ListStock(ctx context.Context) ([]Stock, error) {
	list := []Stock{}
	err := s.db.QueryEach(ctx, `SELECT product_id::text, available, reserved FROM stock ORDER BY product_id`, nil,
		func(row Row) error {
			var st Stock
			if err := row.Scan(&st.ProductID, &st.Available, &st.Reserved); err != nil {
				return err
			}
			list = append(list, st)
			return nil
		})
	if err != nil {
		return nil, err
	}
	return list, nil
}

func (s *PgStore) GetStock(ctx context.Context, productID string) (Stock, error) {
	st := Stock{ProductID: productID}
	err := s.db.QueryRow(ctx, `SELECT available, reserved FROM stock WHERE product_id = $1`, productID).
		Scan(&st.Available, &st.Reserved)
	if errors.Is(err, errNoRows) {
		return Stock{}, ErrNotFound
	}
	return st, err
}

func (s *PgStore) Restock(ctx context.Context, productID string, quantity int) (Stock, error) {
	st := Stock{ProductID: productID}
	err := s.db.QueryRow(ctx, `
		INSERT INTO stock (product_id, available) VALUES ($1, $2)
		ON CONFLICT (product_id) DO UPDATE
		   SET available = stock.available + EXCLUDED.available, updated_at = now()
		RETURNING available, reserved`, productID, quantity).Scan(&st.Available, &st.Reserved)
	return st, err
}

// Reserve takes stock in one transaction. The conditional UPDATE
// (available >= quantity) runs under the row lock, so two concurrent orders
// can never both take the last unit: the second one updates no row and the
// whole reservation rolls back. Products are locked in id order, so two
// reservations cannot deadlock each other.
func (s *PgStore) Reserve(ctx context.Context, orderID string, items []Item, expiresAt time.Time) (Reservation, bool, error) {
	sorted := append([]Item(nil), items...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].ProductID < sorted[j].ProductID })

	res := Reservation{OrderID: orderID, Status: StatusHeld, ExpiresAt: expiresAt, Items: sorted}
	created := true
	err := s.db.InTx(ctx, func(tx Conn) error {
		n, err := tx.Exec(ctx, `
			INSERT INTO reservations (order_id, status, expires_at) VALUES ($1, 'HELD', $2)
			ON CONFLICT (order_id) DO NOTHING`, orderID, expiresAt)
		if err != nil {
			return err
		}
		if n == 0 {
			created = false
			res.Items = nil
			return tx.QueryRow(ctx, `SELECT status, expires_at FROM reservations WHERE order_id = $1`, orderID).
				Scan(&res.Status, &res.ExpiresAt)
		}
		for _, it := range sorted {
			n, err = tx.Exec(ctx, `
				UPDATE stock SET available = available - $2, reserved = reserved + $2, updated_at = now()
				WHERE product_id = $1 AND available >= $2`, it.ProductID, it.Quantity)
			if err != nil {
				return err
			}
			if n == 0 {
				return errShort{it.ProductID} // rolls the whole reservation back
			}
			if _, err = tx.Exec(ctx, `INSERT INTO reservation_items (order_id, product_id, quantity) VALUES ($1, $2, $3)`,
				orderID, it.ProductID, it.Quantity); err != nil {
				return err
			}
		}
		return nil
	})
	var short errShort
	if errors.As(err, &short) {
		return Reservation{}, false, &InsufficientStockError{ProductID: short.productID}
	}
	if err != nil {
		return Reservation{}, false, err
	}
	return res, created, nil
}

func (s *PgStore) ApplyOrderEvent(ctx context.Context, eventID, orderID, status string) (bool, error) {
	applied := false
	err := s.db.InTx(ctx, func(tx Conn) error {
		n, err := tx.Exec(ctx, `INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING`, eventID)
		if err != nil || n == 0 {
			return err // n == 0: a redelivered event, already applied
		}
		applied = true
		return settle(ctx, tx, orderID, status)
	})
	if err != nil {
		return false, err
	}
	return applied, nil
}

func (s *PgStore) ExpireDue(ctx context.Context, now time.Time) (int, error) {
	var due []string
	err := s.db.QueryEach(ctx,
		`SELECT order_id::text FROM reservations WHERE status = 'HELD' AND expires_at <= $1 ORDER BY expires_at LIMIT 100`,
		[]any{now}, func(row Row) error {
			var id string
			err := row.Scan(&id)
			due = append(due, id)
			return err
		})
	if err != nil {
		return 0, err
	}
	for _, orderID := range due {
		if err := s.expireOne(ctx, orderID); err != nil {
			return 0, fmt.Errorf("expire reservation %s: %w", orderID, err)
		}
	}
	return len(due), nil
}

func (s *PgStore) expireOne(ctx context.Context, orderID string) error {
	return s.db.InTx(ctx, func(tx Conn) error { return settle(ctx, tx, orderID, StatusExpired) })
}

// settle moves a HELD reservation to status and adjusts the stock: a
// COMMITTED reservation leaves "reserved" (the units are sold), any other
// outcome gives the units back to "available". A reservation that is not
// HELD any more (already settled, or unknown) is left alone.
func settle(ctx context.Context, tx Conn, orderID, status string) error {
	n, err := tx.Exec(ctx,
		`UPDATE reservations SET status = $2 WHERE order_id = $1 AND status = 'HELD'`, orderID, status)
	if err != nil || n == 0 {
		return err
	}
	if status == StatusCommitted {
		_, err = tx.Exec(ctx, `
			UPDATE stock s SET reserved = s.reserved - ri.quantity, updated_at = now()
			FROM reservation_items ri WHERE ri.order_id = $1 AND s.product_id = ri.product_id`, orderID)
		return err
	}
	_, err = tx.Exec(ctx, `
		UPDATE stock s SET available = s.available + ri.quantity, reserved = s.reserved - ri.quantity, updated_at = now()
		FROM reservation_items ri WHERE ri.order_id = $1 AND s.product_id = ri.product_id`, orderID)
	return err
}
