// Command inventory keeps the Afro Market stock: reservations for orders
// waiting for their payment, settled by the orders.events Kafka topic.
package main

import (
	"context"
	"errors"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/segmentio/kafka-go"
)

func main() {
	healthcheck := flag.Bool("healthcheck", false, "probe /health and exit 0 if healthy (used by Docker HEALTHCHECK)")
	flag.Parse()

	port, err := listenPort(os.Getenv("PORT"))
	if err != nil {
		log.Fatal(err)
	}

	if *healthcheck {
		os.Exit(probe(healthURL(port)))
	}

	cfg, err := loadConfig(os.Getenv)
	if err != nil {
		log.Fatal(err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	pool, err := pgxpool.New(ctx, cfg.DatabaseURL)
	if err != nil {
		log.Fatalf("database config: %v", err)
	}
	defer pool.Close()
	store := NewPgStore(pgxDB{pool})
	if err := waitFor(ctx, "postgres", func(c context.Context) error { return store.Migrate(c) }); err != nil {
		log.Fatal(err)
	}

	reader := kafka.NewReader(kafka.ReaderConfig{
		Brokers:     cfg.KafkaBrokers,
		GroupID:     "inventory",
		Topic:       "orders.events",
		StartOffset: kafka.FirstOffset,
		MaxWait:     time.Second,
		// Rebalance when partitions are added to the topic. (It does not help
		// when the topic is missing at start: see waitForTopic.)
		WatchPartitionChanges:  true,
		PartitionWatchInterval: 5 * time.Second,
	})
	defer reader.Close()
	fetch := func(c context.Context) (Message, error) {
		m, err := reader.FetchMessage(c)
		return Message{Value: m.Value, Commit: func(c context.Context) error { return reader.CommitMessages(c, m) }}, err
	}
	// Join the consumer group only once the topic exists: a kafka-go reader
	// that joins before orders.events is created gets 0 partitions and never
	// consumes. Seen on Kubernetes, where nothing makes inventory wait for
	// kafka-init as compose does. The HTTP API starts meanwhile.
	go func() {
		waitForTopic(ctx, cfg.KafkaBrokers[0], "orders.events", 5*time.Second)
		RunConsumer(ctx, store, fetch, 2*time.Second)
	}()
	go RunExpiry(ctx, store, 30*time.Second, time.Now)

	srv := newServer(":"+strconv.Itoa(port), NewRouter(store, Config{
		AdminToken:     cfg.AdminToken,
		ReservationTTL: cfg.ReservationTTL,
	}))

	go func() {
		log.Printf("inventory listening on port %d", port) // #nosec G706 -- port is a validated integer, not free text
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("server error: %v", err)
		}
	}()

	// Graceful shutdown for Kubernetes rolling updates
	<-ctx.Done()

	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdown); err != nil {
		log.Printf("shutdown error: %v", err)
	}
}

// newServer sets explicit timeouts (gosec G112/G114: no unbounded http.ListenAndServe).
func newServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    1 << 16,
	}
}

// listenPort parses PORT (default 8080). Accepting only a number keeps
// environment text out of the probe URL and the logs (gosec G704/G706).
func listenPort(raw string) (int, error) {
	if raw == "" {
		return 8080, nil
	}
	port, err := strconv.Atoi(raw)
	if err != nil || port < 1 || port > 65535 {
		return 0, errors.New("PORT must be a number between 1 and 65535")
	}
	return port, nil
}

// healthURL is the loopback address the container HEALTHCHECK probes.
func healthURL(port int) string {
	return "http://127.0.0.1:" + strconv.Itoa(port) + "/health"
}

// probe returns a process exit code: 0 when url answers 200, otherwise 1.
func probe(url string) int {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	// The only caller outside tests passes healthURL(port): a fixed loopback
	// address with a validated integer port, so there is no SSRF.
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil) // #nosec G704 -- loopback health URL
	if err != nil {
		return 1
	}
	resp, err := http.DefaultClient.Do(req) // #nosec G704 -- loopback health URL
	if err != nil {
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

// waitForTopic returns once topic has partitions on the broker, or when ctx
// ends. A missing topic is a normal state at start-up (the topic Job may not
// have run yet), so it waits instead of failing.
func waitForTopic(ctx context.Context, broker, topic string, every time.Duration) {
	dialer := &kafka.Dialer{Timeout: 5 * time.Second}
	for ctx.Err() == nil {
		conn, err := dialer.DialContext(ctx, "tcp", broker)
		if err == nil {
			var partitions []kafka.Partition
			partitions, err = conn.ReadPartitions(topic)
			_ = conn.Close()
			if err == nil && len(partitions) > 0 {
				log.Printf("kafka topic %s ready (%d partitions)", topic, len(partitions)) // #nosec G706 -- fixed topic name and a count
				return
			}
			if err == nil {
				err = errors.New("topic does not exist yet")
			}
		}
		log.Printf("waiting for kafka topic %s: %v", topic, err) // #nosec G706 -- fixed topic name and a client error
		sleep(ctx, every)
	}
}
