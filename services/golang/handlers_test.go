package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func do(t *testing.T, h http.Handler, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestIndexAndHealth(t *testing.T) {
	h := NewRouter(NewTaskStore())
	if rec := do(t, h, http.MethodGet, "/", ""); rec.Code != http.StatusOK {
		t.Fatalf("index: got %d", rec.Code)
	}
	rec := do(t, h, http.MethodGet, "/health", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"UP"`) {
		t.Fatalf("health: got %d %s", rec.Code, rec.Body.String())
	}
}

func TestSecurityHeaders(t *testing.T) {
	rec := do(t, NewRouter(NewTaskStore()), http.MethodGet, "/health", "")
	for k, v := range securityHeaders {
		if got := rec.Header().Get(k); got != v {
			t.Errorf("header %s = %q, want %q", k, got, v)
		}
	}
}

func TestTaskLifecycle(t *testing.T) {
	h := NewRouter(NewTaskStore())

	rec := do(t, h, http.MethodPost, "/api/tasks", `{"title":"  Write tests  "}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create: got %d", rec.Code)
	}
	if loc := rec.Header().Get("Location"); loc != "/api/tasks/1" {
		t.Fatalf("location: got %q", loc)
	}
	var created Task
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created != (Task{ID: 1, Title: "Write tests"}) {
		t.Fatalf("created: got %+v", created)
	}

	do(t, h, http.MethodPost, "/api/tasks", `{"title":"Second"}`)
	var list []Task
	if err := json.Unmarshal(do(t, h, http.MethodGet, "/api/tasks", "").Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list) != 2 || list[0].ID != 1 || list[1].ID != 2 {
		t.Fatalf("list: got %+v", list)
	}

	steps := []struct {
		method, path string
		want         int
	}{
		{http.MethodGet, "/api/tasks/1", http.StatusOK},
		{http.MethodDelete, "/api/tasks/1", http.StatusNoContent},
		{http.MethodGet, "/api/tasks/1", http.StatusNotFound},
		{http.MethodDelete, "/api/tasks/1", http.StatusNotFound},
		{http.MethodGet, "/api/tasks/abc", http.StatusNotFound},
		{http.MethodDelete, "/api/tasks/abc", http.StatusNotFound},
		{http.MethodGet, "/nope", http.StatusNotFound},
	}
	for _, s := range steps {
		if rec := do(t, h, s.method, s.path, ""); rec.Code != s.want {
			t.Errorf("%s %s: got %d, want %d", s.method, s.path, rec.Code, s.want)
		}
	}
}

func TestRejectsInvalidInput(t *testing.T) {
	h := NewRouter(NewTaskStore())
	bodies := []string{
		`{"title":"   "}`,
		`{}`,
		`{"title":42}`,
		`{"title":"` + strings.Repeat("x", MaxTitleLength+1) + `"}`,
		`{"title":`,
		`{"title":"` + strings.Repeat("x", maxBodyBytes) + `"}`,
	}
	for _, b := range bodies {
		if rec := do(t, h, http.MethodPost, "/api/tasks", b); rec.Code != http.StatusBadRequest {
			t.Errorf("body %.30q: got %d, want 400", b, rec.Code)
		}
	}
}

func TestProbe(t *testing.T) {
	srv := httptest.NewServer(NewRouter(NewTaskStore()))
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
	srv := newServer(":0", NewTaskStore())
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
