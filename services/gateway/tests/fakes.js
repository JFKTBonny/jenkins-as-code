'use strict';

/** The few Redis commands the store uses, in memory (TTL is recorded, not enforced). */
class FakeRedis {
  constructor() {
    this.data = new Map();
    this.ttl = new Map();
    this.down = false;
  }

  check() {
    if (this.down) throw new Error('redis down');
  }

  async ping() {
    this.check();
    return 'PONG';
  }

  async get(key) {
    this.check();
    return this.data.has(key) ? this.data.get(key) : null;
  }

  async set(key, value, opts) {
    this.check();
    this.data.set(key, value);
    if (opts?.EX) this.ttl.set(key, opts.EX);
    return 'OK';
  }

  async del(keys) {
    this.check();
    let n = 0;
    for (const key of [keys].flat()) n += this.data.delete(key) ? 1 : 0;
    return n;
  }

  async incr(key) {
    this.check();
    const value = Number(this.data.get(key) || 0) + 1;
    this.data.set(key, String(value));
    return value;
  }

  async expire(key, seconds) {
    this.ttl.set(key, seconds);
    return 1;
  }
}

/** The three queries accounts.js sends, on a Map keyed by email. */
class FakePool {
  constructor() {
    this.accounts = new Map();
    this.down = false;
    this.error = null; // thrown by the next INSERT when set
  }

  async query(text, values = []) {
    if (this.down) throw new Error('database down');
    if (text.includes('CREATE TABLE') || text === 'SELECT 1') return { rows: [] };
    if (text.startsWith('INSERT INTO accounts')) {
      if (this.error) throw this.error;
      const [id, email, name, hash] = values;
      if (this.accounts.has(email)) throw Object.assign(new Error('duplicate key'), { code: '23505' });
      this.accounts.set(email, { id, email, name, password_hash: hash });
      return { rows: [] };
    }
    if (text.startsWith('SELECT id, email')) {
      const row = this.accounts.get(values[0]);
      return { rows: row ? [row] : [] };
    }
    throw new Error(`unexpected query: ${text}`);
  }
}

const SHEA = 'a0000000-0000-4000-8000-000000000011';
const DJEMBE = 'a0000000-0000-4000-8000-000000000016';

const PRODUCTS = [
  { id: SHEA, name: 'Raw shea butter, 250 g', emoji: '🧴', category: 'beauty', priceCents: 1290, soldCount: 3 },
  { id: DJEMBE, name: 'Djembe drum, hand-carved', emoji: '🥁', category: 'crafts', priceCents: 14900, soldCount: 0 },
];

const ok = (body, status = 200) => Promise.resolve({ status, body });

/** Service clients answering like healthy services; tests override single methods. */
function fakeServices() {
  const orders = new Map();
  return {
    orders,
    categories: jest.fn(() => ok(['beauty', 'crafts'])),
    products: jest.fn(() => ok(PRODUCTS)),
    stock: jest.fn(() =>
      ok([
        { productId: SHEA, available: 45, reserved: 0 },
        { productId: DJEMBE, available: 2, reserved: 1 },
      ]),
    ),
    restock: jest.fn((productId, quantity) => ok({ productId, available: 2 + quantity, reserved: 1 })),
    placeOrder: jest.fn((order) => {
      const placed = { id: `b0000000-0000-4000-8000-00000000000${orders.size + 1}`, status: 'PENDING_PAYMENT', ...order };
      orders.set(placed.id, placed);
      return ok(placed, 202);
    }),
    order: jest.fn((id) => (orders.has(id) ? ok(orders.get(id)) : ok({ error: 'not found' }, 404))),
    customerOrders: jest.fn((ref) => ok([...orders.values()].filter((o) => o.customerRef === ref))),
    recentOrders: jest.fn(() => ok([...orders.values()])),
    orderStats: jest.fn(() => ok({ totalOrders: orders.size, byStatus: {}, revenueCents: 0, last7Days: [] })),
  };
}

module.exports = { FakeRedis, FakePool, fakeServices, ok, SHEA, DJEMBE, PRODUCTS };
