package main

import (
	"context"
	"errors"
	"sync"
	"time"
)

// fakeStore is an in-memory Store for handler and consumer tests. It
// follows the same rules as PgStore: all-or-nothing reservations,
// idempotent on orderId, events applied once.
type fakeStore struct {
	mu           sync.Mutex
	stock        map[string]*Stock
	reservations map[string]*Reservation
	events       map[string]bool
	err          error // returned by every call when set
}

func newFakeStore(stock map[string]int) *fakeStore {
	f := &fakeStore{stock: map[string]*Stock{}, reservations: map[string]*Reservation{}, events: map[string]bool{}}
	for id, n := range stock {
		f.stock[id] = &Stock{ProductID: id, Available: n}
	}
	return f
}

func (f *fakeStore) Ping(context.Context) error { return f.err }

func (f *fakeStore) ListStock(context.Context) ([]Stock, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	out := make([]Stock, 0, len(f.stock))
	for _, st := range f.stock {
		out = append(out, *st)
	}
	return out, nil
}

func (f *fakeStore) GetStock(_ context.Context, id string) (Stock, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return Stock{}, f.err
	}
	st, ok := f.stock[id]
	if !ok {
		return Stock{}, ErrNotFound
	}
	return *st, nil
}

func (f *fakeStore) Restock(_ context.Context, id string, q int) (Stock, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return Stock{}, f.err
	}
	if f.stock[id] == nil {
		f.stock[id] = &Stock{ProductID: id}
	}
	f.stock[id].Available += q
	return *f.stock[id], nil
}

func (f *fakeStore) Reserve(_ context.Context, orderID string, items []Item, exp time.Time) (Reservation, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return Reservation{}, false, f.err
	}
	if r, ok := f.reservations[orderID]; ok {
		return *r, false, nil
	}
	for _, it := range items {
		if st := f.stock[it.ProductID]; st == nil || st.Available < it.Quantity {
			return Reservation{}, false, &InsufficientStockError{ProductID: it.ProductID}
		}
	}
	for _, it := range items {
		f.stock[it.ProductID].Available -= it.Quantity
		f.stock[it.ProductID].Reserved += it.Quantity
	}
	r := &Reservation{OrderID: orderID, Status: StatusHeld, ExpiresAt: exp, Items: items}
	f.reservations[orderID] = r
	return *r, true, nil
}

func (f *fakeStore) ApplyOrderEvent(_ context.Context, eventID, orderID, status string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return false, f.err
	}
	if f.events[eventID] {
		return false, nil
	}
	f.events[eventID] = true
	f.settle(orderID, status)
	return true, nil
}

func (f *fakeStore) ExpireDue(_ context.Context, now time.Time) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return 0, f.err
	}
	n := 0
	for id, r := range f.reservations {
		if r.Status == StatusHeld && !r.ExpiresAt.After(now) {
			f.settle(id, StatusExpired)
			n++
		}
	}
	return n, nil
}

func (f *fakeStore) settle(orderID, status string) {
	r, ok := f.reservations[orderID]
	if !ok || r.Status != StatusHeld {
		return
	}
	r.Status = status
	for _, it := range r.Items {
		f.stock[it.ProductID].Reserved -= it.Quantity
		if status != StatusCommitted {
			f.stock[it.ProductID].Available += it.Quantity
		}
	}
}

var errDB = errors.New("database is down")
