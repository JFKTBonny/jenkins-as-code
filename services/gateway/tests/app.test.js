'use strict';

const request = require('supertest');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { UpstreamError } = require('../src/services');
const { createAccounts } = require('../src/accounts');
const { FakeRedis, FakePool, fakeServices, ok, SHEA, DJEMBE } = require('./fakes');

const PASSWORD = 'correct horse battery staple';
const SHIPPING = { name: 'Ama Mensah', city: 'Accra', country: 'Ghana' };

function setup(options = {}) {
  const redis = new FakeRedis();
  const pool = new FakePool();
  const services = fakeServices();
  const logger = { warn: jest.fn(), error: jest.fn() };
  const app = createApp({
    store: createStore(redis),
    accounts: createAccounts(pool),
    services,
    adminPassword: PASSWORD,
    logger,
    ...options,
  });
  return { app, redis, pool, services, logger, agent: request.agent(app) };
}

/** Starts a session and returns its CSRF token. */
async function session(agent) {
  const res = await agent.get('/api/session').expect(200);
  return res.body.csrfToken;
}

describe('platform', () => {
  test('health, readiness and security headers', async () => {
    const { app, redis } = setup();
    const res = await request(app).get('/health').expect(200);
    expect(res.body).toEqual({ status: 'UP' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-powered-by']).toBeUndefined();
    await request(app).get('/ready').expect(200);
    redis.down = true;
    expect((await request(app).get('/ready')).body).toEqual({ status: 'REDIS_DOWN' });
  });

  test('not ready while the accounts database is down', async () => {
    const { app, pool } = setup();
    pool.down = true;
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'DATABASE_DOWN' });
  });

  test('serves the storefront page', async () => {
    const res = await request(setup().app).get('/').expect(200);
    expect(res.text).toContain('Afro Market');
  });

  test('unknown routes are JSON 404s', async () => {
    const res = await request(setup().app).get('/nope').expect(404);
    expect(res.body).toEqual({ error: 'not found' });
  });
});

describe('session', () => {
  test('the cookie is HttpOnly, SameSite=Strict, and Secure behind TLS', async () => {
    const res = await request(setup({ secureCookies: true }).app).get('/api/session').expect(200);
    const cookie = res.headers['set-cookie'][0];
    expect(cookie).toMatch(/^sid=[0-9a-f]{64};/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Secure');
  });

  test('the session is created once and kept', async () => {
    const { agent } = setup();
    const first = await agent.get('/api/session').expect(200);
    const second = await agent.get('/api/session').expect(200);
    expect(second.headers['set-cookie']).toBeUndefined();
    expect(second.body.csrfToken).toBe(first.body.csrfToken);
    expect(second.body).toMatchObject({ isAdmin: false, cartCount: 0 });
  });

  test('a forged or unknown cookie gets a new session', async () => {
    const { app } = setup();
    const res = await request(app).get('/api/session').set('Cookie', `other=1; sid=${'a'.repeat(64)}`).expect(200);
    expect(res.headers['set-cookie'][0]).not.toContain('a'.repeat(64));
  });

  test('changes need the CSRF token', async () => {
    const { agent } = setup();
    await session(agent);
    const missing = await agent.put(`/api/cart/items/${SHEA}`).send({ quantity: 1 });
    expect(missing.status).toBe(403);
    const wrong = await agent.put(`/api/cart/items/${SHEA}`).set('X-CSRF-Token', 'wrong').send({ quantity: 1 });
    expect(wrong.status).toBe(403);
  });
});

describe('catalog', () => {
  test('products carry their stock and are cached', async () => {
    const { agent, services } = setup();
    const res = await agent.get('/api/products').expect(200);
    expect(res.body.find((p) => p.id === DJEMBE).available).toBe(2);
    await agent.get('/api/products').expect(200);
    expect(services.products).toHaveBeenCalledTimes(1);
    await agent.get('/api/products?category=crafts&sort=bestsellers').expect(200);
    expect(services.products).toHaveBeenLastCalledWith({ category: 'crafts', sort: 'bestsellers' });
    await agent.get('/api/products?category=DROP%20TABLE').expect(400);
  });

  test('categories', async () => {
    const { agent, services } = setup();
    expect((await agent.get('/api/categories').expect(200)).body).toEqual(['beauty', 'crafts']);
    services.categories.mockImplementation(() => ok({ error: 'x' }, 500));
    const { agent: other, services: s2 } = setup();
    s2.categories.mockImplementation(() => ok({ error: 'x' }, 500));
    expect((await other.get('/api/categories').expect(200)).body).toEqual([]);
  });

  test('a catalog outage is a 503, a missing stock list shows zero', async () => {
    const { agent, services, logger } = setup();
    services.stock.mockImplementation(() => ok({ error: 'x' }, 500));
    expect((await agent.get('/api/products').expect(200)).body[0].available).toBe(0);
    services.products.mockImplementation(() => ok({ error: 'x' }, 500));
    await agent.get('/api/products?category=beauty').expect(503);
    services.products.mockImplementation(() => Promise.reject(new UpstreamError('catalog unavailable')));
    await agent.get('/api/products?category=crafts').expect(503);
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('cart', () => {
  test('add, change, remove and clear', async () => {
    const { agent } = setup();
    const csrf = await session(agent);
    const put = (id, quantity) => agent.put(`/api/cart/items/${id}`).set('X-CSRF-Token', csrf).send({ quantity });

    let cart = (await put(SHEA, 2).expect(200)).body;
    expect(cart).toMatchObject({ count: 2, totalCents: 2580 });
    cart = (await put(DJEMBE, 1).expect(200)).body;
    expect(cart.count).toBe(3);
    expect(cart.items.find((i) => i.id === DJEMBE).lineCents).toBe(14900);
    expect((await agent.get('/api/session')).body.cartCount).toBe(3);
    cart = (await put(SHEA, 0).expect(200)).body;
    expect(cart.items).toHaveLength(1);
    cart = (await agent.delete('/api/cart').set('X-CSRF-Token', csrf).expect(200)).body;
    expect(cart.count).toBe(0);
  });

  test('refuses bad quantities, unknown products and more than the stock', async () => {
    const { agent } = setup();
    const csrf = await session(agent);
    const put = (id, quantity) => agent.put(`/api/cart/items/${id}`).set('X-CSRF-Token', csrf).send({ quantity });
    await put(SHEA, 11).expect(400);
    await put(SHEA, 1.5).expect(400);
    await put('not-a-uuid', 1).expect(400);
    await put('a0000000-0000-4000-8000-999999999999', 1).expect(404);
    const res = await put(DJEMBE, 3).expect(409);
    expect(res.body.available).toBe(2);
  });

  test('at most 20 different products', async () => {
    const { agent, redis } = setup();
    const csrf = await session(agent);
    const sid = [...redis.data.keys()].find((k) => k.startsWith('sess:')).slice(5);
    const full = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x-${i}`, 1]));
    await redis.set(`cart:${sid}`, JSON.stringify(full));
    const res = await agent.put(`/api/cart/items/${SHEA}`).set('X-CSRF-Token', csrf).send({ quantity: 1 });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('at most 20');
  });
});

describe('checkout and orders', () => {
  async function fillCart(agent) {
    const csrf = await session(agent);
    await agent.put(`/api/cart/items/${SHEA}`).set('X-CSRF-Token', csrf).send({ quantity: 2 }).expect(200);
    return csrf;
  }

  const checkout = (agent, csrf, body, key = 'checkout-0001') =>
    agent.post('/api/checkout').set('X-CSRF-Token', csrf).set('Idempotency-Key', key).send(body);

  test('places the order with a hashed customer reference and empties the cart', async () => {
    const { agent, services } = setup();
    const csrf = await fillCart(agent);
    const res = await checkout(agent, csrf, { paymentToken: 'tok_ok', shipping: SHIPPING }).expect(202);
    const [sent, key] = services.placeOrder.mock.calls[0];
    expect(key).toBe('checkout-0001');
    expect(sent.customerRef).toMatch(/^[0-9a-f]{64}$/);
    expect(sent.items).toEqual([{ productId: SHEA, quantity: 2 }]);
    expect((await agent.get('/api/cart')).body.count).toBe(0);

    // The same key again (the first answer was lost): the same order, not "basket empty"
    const retry = await checkout(agent, csrf, { paymentToken: 'tok_ok', shipping: SHIPPING }).expect(202);
    expect(retry.body.id).toBe(res.body.id);
    expect(services.placeOrder).toHaveBeenCalledTimes(1);

    expect((await agent.get(`/api/orders/${res.body.id}`).expect(200)).body.status).toBe('PENDING_PAYMENT');
    expect((await agent.get('/api/orders').expect(200)).body).toHaveLength(1);
  });

  test("another shopper cannot see someone's order", async () => {
    const { app, agent } = setup();
    const csrf = await fillCart(agent);
    const placed = (await checkout(agent, csrf, { paymentToken: 'tok_ok', shipping: SHIPPING })).body;
    const stranger = request.agent(app);
    await stranger.get(`/api/orders/${placed.id}`).expect(404);
    await stranger.get('/api/orders/not-a-uuid').expect(404);
    expect((await stranger.get('/api/orders').expect(200)).body).toEqual([]);
  });

  test('validates the checkout', async () => {
    const { agent } = setup();
    const csrf = await session(agent);
    const statuses = [];
    const attempt = async (body, key) => statuses.push((await checkout(agent, csrf, body, key)).status);
    await attempt({ paymentToken: 'tok_ok', shipping: SHIPPING }); // empty basket
    await attempt({ paymentToken: '4111111111111111', shipping: SHIPPING }); // a card number, not a token
    await attempt({ paymentToken: 'tok_ok', shipping: { ...SHIPPING, city: ' ' } });
    await attempt({ paymentToken: 'tok_ok' });
    await attempt({ paymentToken: 'tok_ok', shipping: SHIPPING }, 'bad key!');
    expect(statuses).toEqual([400, 400, 400, 400, 400]);
  });

  test('passes stock conflicts through and keeps the cart', async () => {
    const { agent, services } = setup();
    const csrf = await fillCart(agent);
    services.placeOrder.mockImplementation(() => ok({ error: 'insufficient stock', productId: SHEA }, 409));
    const res = await checkout(agent, csrf, { paymentToken: 'tok_ok', shipping: SHIPPING }).expect(409);
    expect(res.body.error).toBe('insufficient stock');
    expect((await agent.get('/api/cart')).body.count).toBe(2);
    services.placeOrder.mockImplementation(() => ok(null, 503));
    await checkout(agent, csrf, { paymentToken: 'tok_ok', shipping: SHIPPING }).expect(502);
    services.customerOrders.mockImplementation(() => ok({ error: 'x' }, 500));
    await agent.get('/api/orders').expect(502);
  });

  test('checkout is rate limited per session', async () => {
    const { agent, services } = setup();
    const csrf = await fillCart(agent);
    services.placeOrder.mockImplementation(() => ok({ error: 'insufficient stock' }, 409));
    for (let i = 0; i < 10; i++) await checkout(agent, csrf, { paymentToken: 'tok_ok', shipping: SHIPPING });
    const res = await checkout(agent, csrf, { paymentToken: 'tok_ok', shipping: SHIPPING }).expect(429);
    expect(res.headers['retry-after']).toBe('60');
  });
});

describe('back-office', () => {
  async function login(agent, password = PASSWORD) {
    const csrf = await session(agent);
    return agent.post('/api/admin/login').set('X-CSRF-Token', csrf).send({ password });
  }

  test('needs the password and rotates the session on login', async () => {
    const { agent } = setup();
    await agent.get('/api/admin/dashboard').expect(401);
    await (await login(agent, 'guess')).statusCode;
    expect((await login(agent, 'guess')).status).toBe(401);
    const before = (await agent.get('/api/session')).body.csrfToken;
    const res = await login(agent);
    expect(res.status).toBe(200);
    expect(res.headers['set-cookie'][0]).toMatch(/^sid=/);
    expect(res.body.csrfToken).not.toBe(before);
    expect((await agent.get('/api/session')).body.isAdmin).toBe(true);

    await agent.post('/api/admin/logout').set('X-CSRF-Token', res.body.csrfToken).expect(200);
    await agent.get('/api/admin/dashboard').expect(401);
  });

  test('the cart survives the login', async () => {
    const { agent } = setup();
    const csrf = await session(agent);
    await agent.put(`/api/cart/items/${SHEA}`).set('X-CSRF-Token', csrf).send({ quantity: 1 });
    await agent.post('/api/admin/login').set('X-CSRF-Token', csrf).send({ password: PASSWORD }).expect(200);
    expect((await agent.get('/api/cart')).body.count).toBe(1);
  });

  test('is closed when no password is configured', async () => {
    const { agent } = setup({ adminPassword: '' });
    expect((await login(agent, '')).status).toBe(401);
  });

  test('login attempts are rate limited', async () => {
    const { agent } = setup();
    for (let i = 0; i < 5; i++) await login(agent, 'guess');
    expect((await login(agent)).status).toBe(429);
  });

  test('dashboard joins orders, sales and stock', async () => {
    const { agent } = setup();
    await login(agent);
    const res = await agent.get('/api/admin/dashboard').expect(200);
    expect(res.body.bestSellers.map((p) => p.id)).toEqual([SHEA]);
    expect(res.body.lowStock.map((p) => p.id)).toEqual([DJEMBE]);
    expect(res.body.inventory[0].name).toBe('Djembe drum, hand-carved');
    expect(res.body.inventory[0].reserved).toBe(1);
    expect(res.body.lowStockThreshold).toBe(10);
  });

  test('dashboard reports a failing service', async () => {
    const { agent, services } = setup();
    await login(agent);
    services.orderStats.mockImplementation(() => ok({ error: 'down' }, 500));
    await agent.get('/api/admin/dashboard').expect(502);
    services.orderStats.mockImplementation(() => ok({}));
    services.stock.mockImplementation(() => ok([]));
    const res = await agent.get('/api/admin/dashboard').expect(200);
    expect(res.body.inventory.every((p) => p.available === 0)).toBe(true);
  });

  test('restock', async () => {
    const { agent, services } = setup();
    const csrf = (await login(agent)).body.csrfToken;
    const restock = (body) => agent.post('/api/admin/restock').set('X-CSRF-Token', csrf).send(body);
    expect((await restock({ productId: DJEMBE, quantity: 10 }).expect(200)).body.available).toBe(12);
    expect(services.restock).toHaveBeenCalledWith(DJEMBE, 10);
    await restock({ productId: DJEMBE, quantity: 0 }).expect(400);
    await restock({ productId: 'x', quantity: 1 }).expect(400);
    await restock({}).expect(400);
    services.restock.mockImplementation(() => ok({ error: 'admin token required' }, 403));
    await restock({ productId: DJEMBE, quantity: 1 }).expect(403);
  });
});

describe('errors', () => {
  test('a Redis outage is a 500 without details', async () => {
    const { agent, redis, logger } = setup();
    redis.down = true;
    const res = await agent.get('/api/session').expect(500);
    expect(res.body).toEqual({ error: 'internal error' });
    expect(logger.error).toHaveBeenCalled();
  });

  test('malformed JSON is a 400', async () => {
    const { agent } = setup();
    const csrf = await session(agent);
    const res = await agent
      .put(`/api/cart/items/${SHEA}`)
      .set('X-CSRF-Token', csrf)
      .set('Content-Type', 'application/json')
      .send('{"quantity":');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'bad request' });
  });
});
