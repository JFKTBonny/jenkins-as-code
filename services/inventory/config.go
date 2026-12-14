package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"
)

type settings struct {
	DatabaseURL    string
	KafkaBrokers   []string
	AdminToken     string
	ReservationTTL time.Duration
}

// loadConfig reads the environment. The database URL carries the password,
// so it is never logged.
func loadConfig(getenv func(string) string) (settings, error) {
	s := settings{
		DatabaseURL:    getenv("INVENTORY_DB_URL"),
		AdminToken:     getenv("INTERNAL_API_TOKEN"),
		ReservationTTL: 15 * time.Minute,
	}
	if s.DatabaseURL == "" {
		return settings{}, errors.New("INVENTORY_DB_URL is required")
	}
	brokers := getenv("KAFKA_BOOTSTRAP_SERVERS")
	if brokers == "" {
		brokers = "localhost:9092"
	}
	s.KafkaBrokers = strings.Split(brokers, ",")
	if raw := getenv("RESERVATION_TTL"); raw != "" {
		ttl, err := time.ParseDuration(raw)
		if err != nil || ttl < time.Minute {
			return settings{}, errors.New("RESERVATION_TTL must be a duration of at least 1m")
		}
		s.ReservationTTL = ttl
	}
	return s, nil
}

// waitFor retries step (with a growing pause) until it succeeds or ctx ends:
// in compose, Postgres may still be starting when inventory starts.
func waitFor(ctx context.Context, what string, step func(context.Context) error) error {
	delay := 500 * time.Millisecond
	for attempt := 1; ; attempt++ {
		err := step(ctx)
		if err == nil {
			return nil
		}
		if attempt >= 30 || ctx.Err() != nil {
			return fmt.Errorf("%s not reachable after %d attempts: %w", what, attempt, err)
		}
		log.Printf("waiting for %s (attempt %d)", what, attempt) // #nosec G706 -- fixed text and a counter
		sleep(ctx, delay)
		delay = min(delay*2, 5*time.Second)
	}
}
