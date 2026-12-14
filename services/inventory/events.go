package main

import (
	"context"
	"encoding/json"
	"log"
	"time"
)

// Outcome of handling one orders.events message.
type Outcome string

const (
	OutcomeApplied   Outcome = "applied"
	OutcomeDuplicate Outcome = "duplicate"
	OutcomeIgnored   Outcome = "ignored"
	OutcomeInvalid   Outcome = "invalid"
)

type orderEvent struct {
	EventID string `json:"eventId"`
	Type    string `json:"type"`
	OrderID string `json:"orderId"`
}

// eventStatus maps the event types inventory reacts to onto reservation states.
var eventStatus = map[string]string{
	"OrderPaid":      StatusCommitted,
	"OrderCancelled": StatusReleased,
}

// HandleOrderEvent applies one message. An error means "try again later"
// (the database failed); invalid messages are reported, not retried.
func HandleOrderEvent(ctx context.Context, store Store, value []byte) (Outcome, error) {
	var ev orderEvent
	if err := json.Unmarshal(value, &ev); err != nil || !isUUID(ev.EventID) || ev.Type == "" {
		return OutcomeInvalid, nil
	}
	status, known := eventStatus[ev.Type]
	if !known {
		return OutcomeIgnored, nil // OrderPlaced, or a type added later
	}
	if !isUUID(ev.OrderID) {
		return OutcomeInvalid, nil
	}
	applied, err := store.ApplyOrderEvent(ctx, ev.EventID, ev.OrderID, status)
	if err != nil {
		return "", err
	}
	if !applied {
		return OutcomeDuplicate, nil
	}
	return OutcomeApplied, nil
}

// Message is what the consumer loop needs from a Kafka message.
type Message struct {
	Value  []byte
	Commit func(ctx context.Context) error
}

// RunConsumer reads messages until ctx ends. A message is committed only
// after it was handled, so a crash replays it, and the store deduplicates it.
// A database error retries the same message after retryDelay.
func RunConsumer(ctx context.Context, store Store, fetch func(context.Context) (Message, error), retryDelay time.Duration) {
	for ctx.Err() == nil {
		msg, err := fetch(ctx)
		if err != nil {
			if ctx.Err() == nil {
				log.Printf("kafka fetch: %v", err)
				sleep(ctx, retryDelay)
			}
			continue
		}
		for ctx.Err() == nil {
			outcome, err := HandleOrderEvent(ctx, store, msg.Value)
			if err == nil {
				if outcome == OutcomeInvalid {
					log.Print("skipping an invalid orders.events message")
				}
				break
			}
			log.Printf("handle order event: %v (retrying)", err)
			sleep(ctx, retryDelay)
		}
		if ctx.Err() == nil {
			if err := msg.Commit(ctx); err != nil {
				log.Printf("kafka commit: %v", err)
			}
		}
	}
}

// RunExpiry releases expired reservations every interval until ctx ends.
func RunExpiry(ctx context.Context, store Store, interval time.Duration, now func() time.Time) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			n, err := store.ExpireDue(ctx, now())
			if err != nil {
				log.Printf("expire reservations: %v", err)
			} else if n > 0 {
				log.Printf("released %d expired reservations", n)
			}
		}
	}
}

func sleep(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}
