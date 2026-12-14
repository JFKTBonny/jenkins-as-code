package main

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// pgxDB adapts a pgx pool to the DB interface the store is written against.
// It only forwards calls; the SQL itself lives in pgstore.go.
type pgxDB struct{ pool *pgxpool.Pool }

type pgxQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

type pgxRow struct{ row pgx.Row }

func (r pgxRow) Scan(dest ...any) error {
	err := r.row.Scan(dest...)
	if errors.Is(err, pgx.ErrNoRows) {
		return errNoRows
	}
	return err
}

type pgxTx struct{ tx pgx.Tx }

func (p pgxDB) Ping(ctx context.Context) error { return p.pool.Ping(ctx) }

func (p pgxDB) Exec(ctx context.Context, sql string, args ...any) (int64, error) {
	tag, err := p.pool.Exec(ctx, sql, args...)
	return tag.RowsAffected(), err
}

func (p pgxDB) QueryRow(ctx context.Context, sql string, args ...any) Row {
	return pgxRow{p.pool.QueryRow(ctx, sql, args...)}
}

func (p pgxDB) QueryEach(ctx context.Context, sql string, args []any, each func(Row) error) error {
	return queryEach(ctx, p.pool, sql, args, each)
}

func (p pgxDB) InTx(ctx context.Context, fn func(Conn) error) error {
	return pgx.BeginFunc(ctx, p.pool, func(tx pgx.Tx) error { return fn(pgxTx{tx}) })
}

func (t pgxTx) Exec(ctx context.Context, sql string, args ...any) (int64, error) {
	tag, err := t.tx.Exec(ctx, sql, args...)
	return tag.RowsAffected(), err
}

func (t pgxTx) QueryRow(ctx context.Context, sql string, args ...any) Row {
	return pgxRow{t.tx.QueryRow(ctx, sql, args...)}
}

func (t pgxTx) QueryEach(ctx context.Context, sql string, args []any, each func(Row) error) error {
	return queryEach(ctx, t.tx, sql, args, each)
}

func queryEach(ctx context.Context, q pgxQuerier, sql string, args []any, each func(Row) error) error {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := each(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}
