package main

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"
)

func event(eventID, typ, orderID string) []byte {
	return []byte(fmt.Sprintf(`{"eventId":%q,"type":%q,"orderId":%q,"items":[]}`, eventID, typ, orderID))
}

const (
	ev1 = "e0000000-0000-4000-8000-000000000001"
	ev2 = "e0000000-0000-4000-8000-000000000002"
)

func reserved(t *testing.T, store *fakeStore, orderID string, qty int) {
	t.Helper()
	if _, _, err := store.Reserve(context.Background(), orderID, []Item{{ProductID: shea, Quantity: qty}}, fixedNow); err != nil {
		t.Fatal(err)
	}
}

func TestOrderPaidCommitsOnce(t *testing.T) {
	store := newFakeStore(map[string]int{shea: 10})
	reserved(t, store, order1, 3)
	ctx := context.Background()

	if got, err := HandleOrderEvent(ctx, store, event(ev1, "OrderPaid", order1)); err != nil || got != OutcomeApplied {
		t.Fatalf("paid: %v %v", got, err)
	}
	if got, _ := HandleOrderEvent(ctx, store, event(ev1, "OrderPaid", order1)); got != OutcomeDuplicate {
		t.Errorf("redelivery: %v", got)
	}
	// A late cancel for a paid order changes nothing
	if got, _ := HandleOrderEvent(ctx, store, event(ev2, "OrderCancelled", order1)); got != OutcomeApplied {
		t.Errorf("late cancel: %v", got)
	}
	if st, _ := store.GetStock(ctx, shea); st.Available != 7 || st.Reserved != 0 {
		t.Errorf("sold units leave the stock: %+v", st)
	}
}

func TestOrderCancelledReleasesStock(t *testing.T) {
	store := newFakeStore(map[string]int{shea: 10})
	reserved(t, store, order1, 3)
	if got, err := HandleOrderEvent(context.Background(), store, event(ev1, "OrderCancelled", order1)); err != nil || got != OutcomeApplied {
		t.Fatalf("cancel: %v %v", got, err)
	}
	if st, _ := store.GetStock(context.Background(), shea); st.Available != 10 || st.Reserved != 0 {
		t.Errorf("released units are available again: %+v", st)
	}
}

func TestOtherAndInvalidEvents(t *testing.T) {
	store := newFakeStore(nil)
	ctx := context.Background()
	cases := map[string]Outcome{
		string(event(ev1, "OrderPlaced", order1)):  OutcomeIgnored,
		string(event(ev1, "PriceChanged", order1)): OutcomeIgnored,
		"not json": OutcomeInvalid,
		string(event("nope", "OrderPaid", order1)):   OutcomeInvalid,
		string(event(ev1, "", order1)):               OutcomeInvalid,
		string(event(ev1, "OrderPaid", "not-an-id")): OutcomeInvalid,
	}
	for msg, want := range cases {
		if got, err := HandleOrderEvent(ctx, store, []byte(msg)); err != nil || got != want {
			t.Errorf("%s: got %v %v, want %v", msg, got, err, want)
		}
	}
	store.err = errDB
	if _, err := HandleOrderEvent(ctx, store, event(ev1, "OrderPaid", order1)); err == nil {
		t.Error("a database error must be returned, so the message is retried")
	}
}

func TestRunConsumerCommitsAfterHandlingAndRetries(t *testing.T) {
	store := newFakeStore(map[string]int{shea: 10})
	reserved(t, store, order1, 2)
	store.err = errDB // the first attempt fails, the retry succeeds
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var fetches, commits atomic.Int32
	fetch := func(ctx context.Context) (Message, error) {
		switch fetches.Add(1) {
		case 1:
			return Message{}, errors.New("broker not ready")
		case 2:
			return Message{Value: event(ev1, "OrderPaid", order1), Commit: func(context.Context) error {
				commits.Add(1)
				cancel()
				return nil
			}}, nil
		}
		<-ctx.Done()
		return Message{}, ctx.Err()
	}
	go func() {
		time.Sleep(30 * time.Millisecond)
		store.mu.Lock()
		store.err = nil
		store.mu.Unlock()
	}()
	done := make(chan struct{})
	go func() { RunConsumer(ctx, store, fetch, 10*time.Millisecond); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("consumer did not stop")
	}
	if commits.Load() != 1 {
		t.Errorf("commits: %d", commits.Load())
	}
	if st, _ := store.GetStock(context.Background(), shea); st.Reserved != 0 || st.Available != 8 {
		t.Errorf("the event must be applied before the commit: %+v", st)
	}
}

func TestRunConsumerSkipsInvalidMessages(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	calls := 0
	fetch := func(context.Context) (Message, error) {
		calls++
		return Message{Value: []byte("garbage"), Commit: func(context.Context) error {
			cancel()
			return errors.New("commit failed")
		}}, nil
	}
	RunConsumer(ctx, newFakeStore(nil), fetch, time.Millisecond)
	if calls != 1 {
		t.Errorf("fetch calls: %d", calls)
	}
}

func TestRunExpiryReleasesDueReservations(t *testing.T) {
	store := newFakeStore(map[string]int{shea: 10})
	reserved(t, store, order1, 4)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		RunExpiry(ctx, store, 5*time.Millisecond, func() time.Time { return fixedNow.Add(time.Hour) })
		close(done)
	}()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if st, _ := store.GetStock(ctx, shea); st.Available == 10 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("reservation was not released")
		}
		time.Sleep(5 * time.Millisecond)
	}
	store.mu.Lock()
	store.err = errDB // errors are logged, the loop keeps going
	store.mu.Unlock()
	time.Sleep(20 * time.Millisecond)
	cancel()
	<-done
	if got := store.reservations[order1].Status; got != StatusExpired {
		t.Errorf("status: %s", got)
	}
}

func TestLoadConfigAndWaitFor(t *testing.T) {
	env := map[string]string{"INVENTORY_DB_URL": "postgres://x", "KAFKA_BOOTSTRAP_SERVERS": "a:1,b:2", "RESERVATION_TTL": "20m"}
	s, err := loadConfig(func(k string) string { return env[k] })
	if err != nil || len(s.KafkaBrokers) != 2 || s.ReservationTTL != 20*time.Minute {
		t.Fatalf("%+v %v", s, err)
	}
	env["RESERVATION_TTL"] = "5s"
	if _, err := loadConfig(func(k string) string { return env[k] }); err == nil {
		t.Error("a TTL under a minute must be refused")
	}
	delete(env, "RESERVATION_TTL")
	delete(env, "KAFKA_BOOTSTRAP_SERVERS")
	if s, _ := loadConfig(func(k string) string { return env[k] }); s.KafkaBrokers[0] != "localhost:9092" || s.ReservationTTL != 15*time.Minute {
		t.Errorf("defaults: %+v", s)
	}
	if _, err := loadConfig(func(string) string { return "" }); err == nil {
		t.Error("the database URL is required")
	}

	attempts := 0
	err = waitFor(context.Background(), "thing", func(context.Context) error {
		attempts++
		if attempts < 2 {
			return errDB
		}
		return nil
	})
	if err != nil || attempts != 2 {
		t.Errorf("waitFor: %v after %d", err, attempts)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := waitFor(ctx, "thing", func(context.Context) error { return errDB }); err == nil {
		t.Error("waitFor must give up when the context ends")
	}
}
