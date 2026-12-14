-- catalog schema. Owned by the catalog role; no other service reads these tables.
CREATE TABLE products (
    id          UUID         PRIMARY KEY,
    sku         VARCHAR(32)  NOT NULL UNIQUE,
    name        VARCHAR(120) NOT NULL,
    description VARCHAR(500) NOT NULL,
    category    VARCHAR(32)  NOT NULL,
    origin      VARCHAR(56)  NOT NULL,
    price_cents INTEGER      NOT NULL CHECK (price_cents > 0),
    currency    CHAR(3)      NOT NULL DEFAULT 'EUR',
    emoji       VARCHAR(16)  NOT NULL,
    sold_count  INTEGER      NOT NULL DEFAULT 0 CHECK (sold_count >= 0)
);

CREATE INDEX products_category_idx ON products (category);

-- Kafka delivers at least once: an event id is recorded in the same
-- transaction as its effect, so a redelivered event changes nothing.
CREATE TABLE processed_events (
    event_id     UUID                     PRIMARY KEY,
    processed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
