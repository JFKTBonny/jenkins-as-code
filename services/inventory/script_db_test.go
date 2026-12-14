package main

import (
	"context"
	"fmt"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

// step is one expected SQL call and what it answers.
type step struct {
	sql  string // regular expression the statement must match
	args []any  // expected arguments; nil = don't check
	n    int64  // rows affected (Exec)
	rows [][]any
	err  error
}

// scriptDB is a DB that expects calls in order, like a mock, so the tests
// pin the exact SQL PgStore sends. Transactions are recorded as "BEGIN",
// "COMMIT" and "ROLLBACK" steps.
type scriptDB struct {
	t     *testing.T
	steps []step
}

func newScript(t *testing.T, steps ...step) *scriptDB {
	db := &scriptDB{t: t, steps: steps}
	t.Cleanup(func() {
		if len(db.steps) > 0 {
			t.Errorf("%d expected SQL calls were not made, next: %s", len(db.steps), db.steps[0].sql)
		}
	})
	return db
}

func (d *scriptDB) next(sql string, args []any) step {
	d.t.Helper()
	if len(d.steps) == 0 {
		d.t.Fatalf("unexpected SQL: %s", sql)
	}
	s := d.steps[0]
	d.steps = d.steps[1:]
	sql = strings.Join(strings.Fields(sql), " ") // match on one line, single spaces
	if !regexp.MustCompile("(?s)" + s.sql).MatchString(sql) {
		d.t.Fatalf("SQL %q does not match %q", sql, s.sql)
	}
	if s.args != nil && fmt.Sprint(s.args) != fmt.Sprint(args) {
		d.t.Fatalf("SQL %q: args %v, want %v", s.sql, args, s.args)
	}
	return s
}

func (d *scriptDB) Ping(context.Context) error { return d.next("PING", nil).err }

func (d *scriptDB) Exec(_ context.Context, sql string, args ...any) (int64, error) {
	s := d.next(sql, args)
	return s.n, s.err
}

func (d *scriptDB) QueryRow(_ context.Context, sql string, args ...any) Row {
	s := d.next(sql, args)
	if s.err != nil {
		return scriptRow{err: s.err}
	}
	if len(s.rows) == 0 {
		return scriptRow{err: errNoRows}
	}
	return scriptRow{values: s.rows[0]}
}

func (d *scriptDB) QueryEach(_ context.Context, sql string, args []any, each func(Row) error) error {
	s := d.next(sql, args)
	if s.err != nil {
		return s.err
	}
	for _, r := range s.rows {
		if err := each(scriptRow{values: r}); err != nil {
			return err
		}
	}
	return nil
}

func (d *scriptDB) InTx(_ context.Context, fn func(Conn) error) error {
	if err := d.next("BEGIN", nil).err; err != nil {
		return err
	}
	if err := fn(d); err != nil {
		d.next("ROLLBACK", nil)
		return err
	}
	return d.next("COMMIT", nil).err
}

type scriptRow struct {
	values []any
	err    error
}

func (r scriptRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	for i, v := range r.values {
		reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(v)) // panics on a type mismatch, like a bad test
	}
	return nil
}

var (
	begin    = step{sql: "BEGIN"}
	commit   = step{sql: "COMMIT"}
	rollback = step{sql: "ROLLBACK"}
)
