'use strict';

const crypto = require('node:crypto');

const SESSION_TTL = 7 * 24 * 3600; // seconds: sessions and carts live 7 days

/**
 * Everything the gateway keeps in Redis: sessions, carts, the short-lived
 * response cache and the rate-limit counters. `redis` is a node-redis v5+
 * client (or the in-memory fake used by the tests).
 */
function createStore(redis) {
  const readJson = async (key) => {
    const raw = await redis.get(key);
    return raw ? JSON.parse(raw) : null;
  };
  const writeJson = (key, value, ttl) => redis.set(key, JSON.stringify(value), { EX: ttl });

  return {
    ping: () => redis.ping(),

    newSession: async () => {
      const sid = crypto.randomBytes(32).toString('hex');
      const session = {
        csrf: crypto.randomBytes(24).toString('hex'),
        shopper: crypto.randomBytes(16).toString('hex'), // a guest's orders follow this, see customerRef
        admin: false,
      };
      await writeJson(`sess:${sid}`, session, SESSION_TTL);
      return { sid, session };
    },
    getSession: (sid) => readJson(`sess:${sid}`),
    saveSession: (sid, session) => writeJson(`sess:${sid}`, session, SESSION_TTL),
    deleteSession: (sid) => redis.del([`sess:${sid}`, `cart:${sid}`]),

    /** A cart is { productId: quantity }. */
    getCart: async (sid) => (await readJson(`cart:${sid}`)) || {},
    saveCart: (sid, cart) => writeJson(`cart:${sid}`, cart, SESSION_TTL),
    clearCart: (sid) => redis.del(`cart:${sid}`),

    /** The answer to a checkout, kept 1 h under its Idempotency-Key: a retried request gets it again. */
    rememberCheckout: (sid, key, order) => writeJson(`checkout:${sid}:${key}`, order, 3600),
    recallCheckout: (sid, key) => readJson(`checkout:${sid}:${key}`),

    /** Returns the cached value for key, or loads, caches (ttl seconds) and returns it. */
    cached: async (key, ttl, load) => {
      const hit = await readJson(`cache:${key}`);
      if (hit !== null) return hit;
      const value = await load();
      await writeJson(`cache:${key}`, value, ttl);
      return value;
    },
    invalidate: (key) => redis.del(`cache:${key}`),

    /** Counts one hit in a fixed window and returns the count so far. */
    hit: async (key, windowSeconds) => {
      const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
      const counterKey = `rl:${key}:${bucket}`;
      const count = await redis.incr(counterKey);
      if (count === 1) await redis.expire(counterKey, windowSeconds);
      return count;
    },
  };
}

module.exports = { createStore, SESSION_TTL };
