package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"
)

const maxBodyBytes = 10 << 10 // 10 KB

var securityHeaders = map[string]string{
	"X-Content-Type-Options":       "nosniff",
	"X-Frame-Options":              "DENY",
	"Content-Security-Policy":      "default-src 'none'; frame-ancestors 'none'",
	"Referrer-Policy":              "no-referrer",
	"Cache-Control":                "no-store",
	"Cross-Origin-Resource-Policy": "same-origin",
	"Permissions-Policy":           "geolocation=(), camera=(), microphone=()",
}

// Config holds what the handlers need besides the store.
type Config struct {
	// AdminToken guards POST /stock/{id}/restock. Empty closes it.
	AdminToken string
	// ReservationTTL is how long a reservation holds stock without a payment.
	ReservationTTL time.Duration
	Now            func() time.Time
}

type api struct {
	store Store
	cfg   Config
}

// NewRouter wires the routes (Go 1.22+ method-aware patterns) and middleware.
func NewRouter(store Store, cfg Config) http.Handler {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	a := &api{store: store, cfg: cfg}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"service": "inventory", "docs": "/stock"})
	})
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "UP"})
	})
	mux.HandleFunc("GET /ready", a.ready)
	mux.HandleFunc("GET /stock", a.listStock)
	mux.HandleFunc("GET /stock/{productId}", a.getStock)
	mux.HandleFunc("POST /stock/{productId}/restock", a.restock)
	mux.HandleFunc("POST /reservations", a.reserve)
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusNotFound, "not found")
	})
	return withSecurityHeaders(mux)
}

func (a *api) ready(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := a.store.Ping(ctx); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "DATABASE_DOWN"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "READY"})
}

func (a *api) listStock(w http.ResponseWriter, r *http.Request) {
	stock, err := a.store.ListStock(r.Context())
	if err != nil {
		internalError(w, "list stock", err)
		return
	}
	writeJSON(w, http.StatusOK, stock)
}

func (a *api) getStock(w http.ResponseWriter, r *http.Request) {
	id := strings.ToLower(r.PathValue("productId"))
	if !isUUID(id) {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	st, err := a.store.GetStock(r.Context(), id)
	switch {
	case errors.Is(err, ErrNotFound):
		writeError(w, http.StatusNotFound, "not found")
	case err != nil:
		internalError(w, "get stock", err)
	default:
		writeJSON(w, http.StatusOK, st)
	}
}

func (a *api) restock(w http.ResponseWriter, r *http.Request) {
	if !a.isAdmin(r) {
		writeError(w, http.StatusForbidden, "admin token required")
		return
	}
	id := strings.ToLower(r.PathValue("productId"))
	if !isUUID(id) {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	var body struct {
		Quantity int `json:"quantity"`
	}
	if !decode(w, r, &body) {
		return
	}
	if body.Quantity < 1 || body.Quantity > 10000 {
		writeError(w, http.StatusBadRequest, "quantity must be between 1 and 10000")
		return
	}
	st, err := a.store.Restock(r.Context(), id, body.Quantity)
	if err != nil {
		internalError(w, "restock", err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (a *api) reserve(w http.ResponseWriter, r *http.Request) {
	var body struct {
		OrderID string `json:"orderId"`
		Items   []Item `json:"items"`
	}
	if !decode(w, r, &body) {
		return
	}
	orderID := strings.ToLower(body.OrderID)
	if !isUUID(orderID) {
		writeError(w, http.StatusBadRequest, "orderId must be a UUID")
		return
	}
	items, err := normalizeItems(body.Items)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	res, created, err := a.store.Reserve(r.Context(), orderID, items, a.cfg.Now().Add(a.cfg.ReservationTTL).UTC())
	var short *InsufficientStockError
	switch {
	case errors.As(err, &short):
		writeJSON(w, http.StatusConflict, map[string]string{"error": "insufficient stock", "productId": short.ProductID})
	case err != nil:
		internalError(w, "reserve", err)
	case created:
		w.Header().Set("Location", "/reservations/"+res.OrderID)
		writeJSON(w, http.StatusCreated, res)
	default:
		writeJSON(w, http.StatusOK, res) // the same order asked again: idempotent
	}
}

// isAdmin compares the X-Admin-Token header in constant time.
func (a *api) isAdmin(r *http.Request) bool {
	got := r.Header.Get("X-Admin-Token")
	return a.cfg.AdminToken != "" && subtle.ConstantTimeCompare([]byte(got), []byte(a.cfg.AdminToken)) == 1
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		writeError(w, http.StatusBadRequest, "bad request")
		return false
	}
	return true
}

func withSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for k, v := range securityHeaders {
			w.Header().Set(k, v)
		}
		next.ServeHTTP(w, r)
	})
}

func internalError(w http.ResponseWriter, what string, err error) {
	log.Printf("%s: %v", what, err)
	writeError(w, http.StatusInternalServerError, "internal error")
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		log.Printf("write response: %v", err)
	}
}
