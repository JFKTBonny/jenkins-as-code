package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	shea   = "a0000000-0000-4000-8000-000000000011"
	djembe = "a0000000-0000-4000-8000-000000000016"
	order1 = "b0000000-0000-4000-8000-000000000001"
	admin  = "test-admin-token"
)

var fixedNow = time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)

func newTestRouter(store Store) http.Handler {
	return NewRouter(store, Config{AdminToken: admin, ReservationTTL: 15 * time.Minute, Now: func() time.Time { return fixedNow }})
}

func do(t *testing.T, h http.Handler, method, path, body string, headers ...string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func decodeBody[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
		t.Fatalf("decode %q: %v", rec.Body.String(), err)
	}
	return v
}

func TestIndexHealthReadyAndHeaders(t *testing.T) {
	store := newFakeStore(nil)
	h := newTestRouter(store)
	for path, want := range map[string]int{"/": 200, "/health": 200, "/ready": 200, "/nope": 404} {
		rec := do(t, h, http.MethodGet, path, "")
		if rec.Code != want {
			t.Errorf("GET %s: got %d, want %d", path, rec.Code, want)
		}
		if rec.Header().Get("X-Content-Type-Options") != "nosniff" || rec.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("GET %s: security headers missing", path)
		}
	}
	store.err = errDB
	if rec := do(t, h, http.MethodGet, "/ready", ""); rec.Code != http.StatusServiceUnavailable {
		t.Errorf("ready with the database down: got %d", rec.Code)
	}
}

func TestStockEndpoints(t *testing.T) {
	store := newFakeStore(map[string]int{shea: 45})
	h := newTestRouter(store)

	list := decodeBody[[]Stock](t, do(t, h, http.MethodGet, "/stock", ""))
	if len(list) != 1 || list[0].Available != 45 {
		t.Fatalf("list: %+v", list)
	}
	st := decodeBody[Stock](t, do(t, h, http.MethodGet, "/stock/"+strings.ToUpper(shea), ""))
	if st.ProductID != shea || st.Available != 45 {
		t.Fatalf("get: %+v", st)
	}
	for _, path := range []string{"/stock/" + djembe, "/stock/not-a-uuid"} {
		if rec := do(t, h, http.MethodGet, path, ""); rec.Code != http.StatusNotFound {
			t.Errorf("GET %s: got %d", path, rec.Code)
		}
	}
	store.err = errDB
	for _, path := range []string{"/stock", "/stock/" + shea} {
		if rec := do(t, h, http.MethodGet, path, ""); rec.Code != http.StatusInternalServerError {
			t.Errorf("GET %s with the database down: got %d", path, rec.Code)
		}
	}
}

func TestRestockNeedsTheAdminToken(t *testing.T) {
	store := newFakeStore(map[string]int{djembe: 4})
	h := newTestRouter(store)
	path := "/stock/" + djembe + "/restock"

	if rec := do(t, h, http.MethodPost, path, `{"quantity":10}`); rec.Code != http.StatusForbidden {
		t.Errorf("no token: got %d", rec.Code)
	}
	if rec := do(t, h, http.MethodPost, path, `{"quantity":10}`, "X-Admin-Token", "wrong"); rec.Code != http.StatusForbidden {
		t.Errorf("wrong token: got %d", rec.Code)
	}
	rec := do(t, h, http.MethodPost, path, `{"quantity":10}`, "X-Admin-Token", admin)
	if st := decodeBody[Stock](t, rec); rec.Code != http.StatusOK || st.Available != 14 {
		t.Errorf("restock: %d %+v", rec.Code, st)
	}
	bad := map[string]string{
		path:                             `{"quantity":0}`,
		"/stock/x/restock":               `{"quantity":1}`,
		"/stock/" + djembe + "/restock?": `{"quantity":"many"}`,
	}
	for p, body := range bad {
		if rec := do(t, h, http.MethodPost, p, body, "X-Admin-Token", admin); rec.Code < 400 || rec.Code > 404 {
			t.Errorf("POST %s %s: got %d", p, body, rec.Code)
		}
	}
	store.err = errDB
	if rec := do(t, h, http.MethodPost, path, `{"quantity":1}`, "X-Admin-Token", admin); rec.Code != http.StatusInternalServerError {
		t.Errorf("database down: got %d", rec.Code)
	}
	closed := NewRouter(store, Config{})
	if rec := do(t, closed, http.MethodPost, path, `{"quantity":1}`, "X-Admin-Token", ""); rec.Code != http.StatusForbidden {
		t.Errorf("no configured token must close the endpoint: got %d", rec.Code)
	}
}

func TestReservationLifecycle(t *testing.T) {
	store := newFakeStore(map[string]int{shea: 5, djembe: 1})
	h := newTestRouter(store)
	body := `{"orderId":"` + order1 + `","items":[{"productId":"` + shea + `","quantity":2},{"productId":"` + shea + `","quantity":1},{"productId":"` + djembe + `","quantity":1}]}`

	rec := do(t, h, http.MethodPost, "/reservations", body)
	res := decodeBody[Reservation](t, rec)
	if rec.Code != http.StatusCreated || res.Status != StatusHeld || !res.ExpiresAt.Equal(fixedNow.Add(15*time.Minute)) {
		t.Fatalf("reserve: %d %+v", rec.Code, res)
	}
	if len(res.Items) != 2 || res.Items[0].Quantity != 3 {
		t.Errorf("duplicate lines must be merged: %+v", res.Items)
	}
	// Same order again: idempotent, nothing more is taken
	if rec := do(t, h, http.MethodPost, "/reservations", body); rec.Code != http.StatusOK {
		t.Errorf("retry: got %d", rec.Code)
	}
	if st, _ := store.GetStock(context.Background(), shea); st.Available != 2 || st.Reserved != 3 {
		t.Errorf("after reserve: %+v", st)
	}
	// The djembe is gone: another order for it is refused, all or nothing
	other := `{"orderId":"b0000000-0000-4000-8000-000000000002","items":[{"productId":"` + shea + `","quantity":1},{"productId":"` + djembe + `","quantity":1}]}`
	rec = do(t, h, http.MethodPost, "/reservations", other)
	if conflict := decodeBody[map[string]string](t, rec); rec.Code != http.StatusConflict || conflict["productId"] != djembe {
		t.Errorf("short: %d %v", rec.Code, conflict)
	}
	if st, _ := store.GetStock(context.Background(), shea); st.Available != 2 || st.Reserved != 3 {
		t.Errorf("a refused reservation must not take anything: %+v", st)
	}
}

func TestReservationValidation(t *testing.T) {
	h := newTestRouter(newFakeStore(map[string]int{shea: 5}))
	cases := []string{
		`not json`,
		`{"orderId":"nope","items":[{"productId":"` + shea + `","quantity":1}]}`,
		`{"orderId":"` + order1 + `","items":[]}`,
		`{"orderId":"` + order1 + `","items":[{"productId":"x","quantity":1}]}`,
		`{"orderId":"` + order1 + `","items":[{"productId":"` + shea + `","quantity":0}]}`,
		`{"orderId":"` + order1 + `","items":[{"productId":"` + shea + `","quantity":1}],"extra":true}`,
		`{"orderId":"` + order1 + `","items":[{"productId":"` + shea + `","quantity":1}],"pad":"` + strings.Repeat("x", 11000) + `"}`,
	}
	for _, body := range cases {
		if rec := do(t, h, http.MethodPost, "/reservations", body); rec.Code != http.StatusBadRequest {
			t.Errorf("%.60s: got %d", body, rec.Code)
		}
	}
	store := newFakeStore(nil)
	store.err = errDB
	ok := `{"orderId":"` + order1 + `","items":[{"productId":"` + shea + `","quantity":1}]}`
	if rec := do(t, newTestRouter(store), http.MethodPost, "/reservations", ok); rec.Code != http.StatusInternalServerError {
		t.Errorf("database down: got %d", rec.Code)
	}
}

// Many shoppers race for the last units: exactly the stock is sold, never more.
func TestConcurrentReservationsNeverOversell(t *testing.T) {
	store := newFakeStore(map[string]int{djembe: 4})
	h := newTestRouter(store)
	var wg sync.WaitGroup
	var mu sync.Mutex
	won := 0
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id := fmt.Sprintf("c0000000-0000-4000-8000-%012d", i)
			rec := do(t, h, http.MethodPost, "/reservations", `{"orderId":"`+id+`","items":[{"productId":"`+djembe+`","quantity":1}]}`)
			if rec.Code == http.StatusCreated {
				mu.Lock()
				won++
				mu.Unlock()
			}
		}(i)
	}
	wg.Wait()
	if st, _ := store.GetStock(context.Background(), djembe); won != 4 || st.Available != 0 || st.Reserved != 4 {
		t.Errorf("won=%d stock=%+v", won, st)
	}
}

func TestProbe(t *testing.T) {
	srv := httptest.NewServer(newTestRouter(newFakeStore(nil)))
	defer srv.Close()
	if got := probe(srv.URL + "/health"); got != 0 {
		t.Errorf("healthy probe: got %d", got)
	}
	if got := probe(srv.URL + "/missing"); got != 1 {
		t.Errorf("404 probe: got %d", got)
	}
	if got := probe("http://127.0.0.1:1/health"); got != 1 {
		t.Errorf("unreachable probe: got %d", got)
	}
	if got := probe("://bad-url"); got != 1 {
		t.Errorf("bad url probe: got %d", got)
	}
}

func TestNewServerHasTimeouts(t *testing.T) {
	srv := newServer(":0", http.NotFoundHandler())
	if srv.ReadHeaderTimeout == 0 || srv.ReadTimeout == 0 || srv.WriteTimeout == 0 {
		t.Fatal("server timeouts must be set")
	}
}

func TestListenPort(t *testing.T) {
	if got, err := listenPort(""); err != nil || got != 8080 {
		t.Errorf("default: got %d, %v", got, err)
	}
	if got, err := listenPort("9090"); err != nil || got != 9090 {
		t.Errorf("valid: got %d, %v", got, err)
	}
	for _, bad := range []string{"abc", "0", "65536", "80/evil", "-1"} {
		if _, err := listenPort(bad); err == nil {
			t.Errorf("listenPort(%q): expected an error", bad)
		}
	}
	if got := healthURL(8080); got != "http://127.0.0.1:8080/health" {
		t.Errorf("healthURL: got %q", got)
	}
}
