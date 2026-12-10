// Command inventory is a sample Tasks API for the DevSecOps pipeline.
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

	srv := newServer(":"+strconv.Itoa(port), NewTaskStore())

	go func() {
		log.Printf("inventory listening on port %d", port) // #nosec G706 -- port is a validated integer, not free text
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("server error: %v", err)
		}
	}()

	// Graceful shutdown for Kubernetes rolling updates
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		log.Printf("shutdown error: %v", err)
	}
}

// newServer sets explicit timeouts (gosec G112/G114: no unbounded http.ListenAndServe).
func newServer(addr string, store *TaskStore) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           NewRouter(store),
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
