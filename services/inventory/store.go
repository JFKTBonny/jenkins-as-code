package main

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"
)

// Reservation states. A reservation starts HELD; the order's outcome then
// COMMITs it (paid) or RELEASEs it (cancelled), or it EXPIREs.
const (
	StatusHeld      = "HELD"
	StatusCommitted = "COMMITTED"
	StatusReleased  = "RELEASED"
	StatusExpired   = "EXPIRED"
)

// Stock is one product's quantities. available can be sold; reserved is
// held for orders that are waiting for their payment.
type Stock struct {
	ProductID string `json:"productId"`
	Available int    `json:"available"`
	Reserved  int    `json:"reserved"`
}

// Item is one line of a reservation.
type Item struct {
	ProductID string `json:"productId"`
	Quantity  int    `json:"quantity"`
}

// Reservation holds stock for one order until it is paid, cancelled or expires.
type Reservation struct {
	OrderID   string    `json:"orderId"`
	Status    string    `json:"status"`
	ExpiresAt time.Time `json:"expiresAt"`
	Items     []Item    `json:"items,omitempty"`
}

var (
	// ErrNotFound means the product or reservation does not exist.
	ErrNotFound = errors.New("not found")
)

// InsufficientStockError names the first product that cannot be reserved.
type InsufficientStockError struct{ ProductID string }

func (e *InsufficientStockError) Error() string {
	return "insufficient stock for product " + e.ProductID
}

// Store is everything the HTTP handlers, the event consumer and the expiry
// job need. PgStore implements it on Postgres; tests use a fake.
type Store interface {
	Ping(ctx context.Context) error
	ListStock(ctx context.Context) ([]Stock, error)
	GetStock(ctx context.Context, productID string) (Stock, error)
	Restock(ctx context.Context, productID string, quantity int) (Stock, error)
	// Reserve holds every item or none. created is false when a reservation
	// for orderID already existed (idempotent retry): that one is returned.
	Reserve(ctx context.Context, orderID string, items []Item, expiresAt time.Time) (res Reservation, created bool, err error)
	// ApplyOrderEvent settles a HELD reservation (COMMITTED or RELEASED) once
	// per eventID. applied is false for a duplicate event.
	ApplyOrderEvent(ctx context.Context, eventID, orderID, status string) (applied bool, err error)
	// ExpireDue releases HELD reservations whose time is up; returns how many.
	ExpireDue(ctx context.Context, now time.Time) (int, error)
}

var uuidPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// isUUID accepts the canonical 36-character form only.
func isUUID(s string) bool {
	return uuidPattern.MatchString(s)
}

// normalizeItems validates the lines of a reservation and merges duplicate
// products, so each product is locked and updated once.
func normalizeItems(items []Item) ([]Item, error) {
	if len(items) == 0 || len(items) > 50 {
		return nil, errors.New("items must hold 1 to 50 lines")
	}
	merged := make(map[string]int, len(items))
	order := make([]string, 0, len(items))
	for _, it := range items {
		id := strings.ToLower(it.ProductID)
		if !isUUID(id) {
			return nil, errors.New("productId must be a UUID")
		}
		if it.Quantity < 1 || it.Quantity > 100 {
			return nil, errors.New("quantity must be between 1 and 100")
		}
		if _, seen := merged[id]; !seen {
			order = append(order, id)
		}
		merged[id] += it.Quantity
	}
	out := make([]Item, 0, len(order))
	for _, id := range order {
		out = append(out, Item{ProductID: id, Quantity: merged[id]})
	}
	return out, nil
}
