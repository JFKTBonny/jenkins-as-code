-- inventory schema, applied at every start (idempotent). Owned by the
-- inventory role; no other service reads these tables.
CREATE TABLE IF NOT EXISTS stock (
    product_id UUID        PRIMARY KEY,
    available  INTEGER     NOT NULL CHECK (available >= 0),
    reserved   INTEGER     NOT NULL DEFAULT 0 CHECK (reserved >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reservations (
    order_id   UUID        PRIMARY KEY,
    status     TEXT        NOT NULL CHECK (status IN ('HELD', 'COMMITTED', 'RELEASED', 'EXPIRED')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS reservations_held_idx ON reservations (expires_at) WHERE status = 'HELD';

CREATE TABLE IF NOT EXISTS reservation_items (
    order_id   UUID    NOT NULL REFERENCES reservations ON DELETE CASCADE,
    product_id UUID    NOT NULL REFERENCES stock,
    quantity   INTEGER NOT NULL CHECK (quantity > 0),
    PRIMARY KEY (order_id, product_id)
);

-- Kafka delivers at least once: the event id commits with its effect.
CREATE TABLE IF NOT EXISTS processed_events (
    event_id     UUID        PRIMARY KEY,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed stock for the catalog's products (same ids as catalog's V2 seed).
INSERT INTO stock (product_id, available, reserved) VALUES
  ('a0000000-0000-4000-8000-000000000001', 48, 0),
  ('a0000000-0000-4000-8000-000000000002', 60, 0),
  ('a0000000-0000-4000-8000-000000000003', 35, 0),
  ('a0000000-0000-4000-8000-000000000004', 80, 0),
  ('a0000000-0000-4000-8000-000000000005', 40, 0),
  ('a0000000-0000-4000-8000-000000000006', 30, 0),
  ('a0000000-0000-4000-8000-000000000007', 25, 0),
  ('a0000000-0000-4000-8000-000000000008', 36, 0),
  ('a0000000-0000-4000-8000-000000000009', 55, 0),
  ('a0000000-0000-4000-8000-000000000010', 70, 0),
  ('a0000000-0000-4000-8000-000000000011', 45, 0),
  ('a0000000-0000-4000-8000-000000000012', 50, 0),
  ('a0000000-0000-4000-8000-000000000013', 6, 0),
  ('a0000000-0000-4000-8000-000000000014', 20, 0),
  ('a0000000-0000-4000-8000-000000000015', 8, 0),
  ('a0000000-0000-4000-8000-000000000016', 4, 0),
  ('a0000000-0000-4000-8000-000000000017', 15, 0),
  ('a0000000-0000-4000-8000-000000000018', 40, 0)
ON CONFLICT (product_id) DO NOTHING;
