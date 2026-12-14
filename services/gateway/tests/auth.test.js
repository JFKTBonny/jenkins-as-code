'use strict';

const request = require('supertest');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { createAccounts, hashPassword, verifyPassword, normalizeEmail } = require('../src/accounts');
const { FakeRedis, FakePool, fakeServices, SHEA } = require('./fakes');

const ADMIN_PASSWORD = 'correct horse battery staple';
const AMA = { name: 'Ama Mensah', email: 'Ama@Example.com ', password: 'kente-and-shea-2026' };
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
    adminPassword: ADMIN_PASSWORD,
    logger,
    ...options,
  });
  return { app, pool, services, logger, agent: request.agent(app) };
}

async function csrfOf(agent) {
  return (await agent.get('/api/session').expect(200)).body.csrfToken;
}

async function post(agent, path, body) {
  const csrf = await csrfOf(agent); // fetched first: supertest starts a request when it is built
  return agent.post(path).set('X-CSRF-Token', csrf).send(body);
}

const cookieOf = (res) => res.headers['set-cookie']?.[0]?.split(';')[0];

async function buyShea(agent) {
  const csrf = await csrfOf(agent);
  await agent.put(`/api/cart/items/${SHEA}`).set('X-CSRF-Token', csrf).send({ quantity: 1 });
  const res = await agent
    .post('/api/checkout')
    .set('X-CSRF-Token', csrf)
    .set('Idempotency-Key', `key-${Math.random().toString(36).slice(2)}`)
    .send({ paymentToken: 'tok_ok', shipping: SHIPPING });
  expect(res.status).toBe(202);
  return res.body;
}

describe('sign up', () => {
  test('creates the account, signs the shopper in on a new session id', async () => {
    const { agent, pool } = setup();
    const before = await agent.get('/api/session');
    const res = await post(agent, '/api/auth/signup', AMA);
    expect(res.status).toBe(201);
    expect(res.body.account).toEqual({ name: 'Ama Mensah', email: 'ama@example.com' });
    expect(cookieOf(res)).not.toBe(cookieOf(before)); // no session fixation
    expect(res.body.csrfToken).not.toBe(before.body.csrfToken);

    const stored = pool.accounts.get('ama@example.com');
    expect(stored.password_hash).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(stored.password_hash).not.toContain(AMA.password);
    expect((await agent.get('/api/session')).body.account.name).toBe('Ama Mensah');
  });

  test('one account per email, whatever the case', async () => {
    const { app } = setup();
    expect((await post(request.agent(app), '/api/auth/signup', AMA)).status).toBe(201);
    const again = await post(request.agent(app), '/api/auth/signup', { ...AMA, email: 'AMA@example.com' });
    expect(again.status).toBe(409);
    expect(again.body.error).toContain('already exists');
  });

  test.each([
    [{ ...AMA, name: '  ' }],
    [{ ...AMA, name: 'x'.repeat(61) }],
    [{ ...AMA, email: 'not-an-email' }],
    [{ ...AMA, password: 'short' }],
    [{ ...AMA, password: 'x'.repeat(129) }],
    [{ ...AMA, password: 12345678 }],
    [{}],
  ])('refuses %j', async (body) => {
    const { agent } = setup();
    const res = await post(agent, '/api/auth/signup', body);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('8 to 128 characters');
  });

  test('a database failure is a 500, not a duplicate', async () => {
    const { agent, pool, logger } = setup();
    pool.error = new Error('disk full');
    expect((await post(agent, '/api/auth/signup', AMA)).status).toBe(500);
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('sign in and out', () => {
  test('the right password signs in; wrong, unknown and malformed get the same answer', async () => {
    const { app } = setup();
    expect((await post(request.agent(app), '/api/auth/signup', AMA)).status).toBe(201);

    const answers = [];
    for (const body of [
      { email: 'ama@example.com', password: 'wrong-password' },
      { email: 'kofi@example.com', password: AMA.password },
      { email: 'nope', password: AMA.password },
      { email: 'ama@example.com', password: 'x'.repeat(129) },
      { email: 'ama@example.com' },
    ]) {
      const res = await post(request.agent(app), '/api/auth/signin', body);
      answers.push([res.status, res.body.error]);
    }
    expect(new Set(answers.map(String))).toEqual(new Set(['401,wrong email or password']));

    const agent = request.agent(app);
    const before = await agent.get('/api/session');
    const res = await post(agent, '/api/auth/signin', { email: ' AMA@example.com', password: AMA.password });
    expect(res.status).toBe(200);
    expect(res.body.account).toEqual({ name: 'Ama Mensah', email: 'ama@example.com' });
    expect(cookieOf(res)).not.toBe(cookieOf(before));
  });

  test('signing in keeps the basket; signing out empties everything', async () => {
    const { app } = setup();
    await post(request.agent(app), '/api/auth/signup', AMA);
    const agent = request.agent(app);
    const csrf = await csrfOf(agent);
    await agent.put(`/api/cart/items/${SHEA}`).set('X-CSRF-Token', csrf).send({ quantity: 2 }).expect(200);

    const signedIn = await post(agent, '/api/auth/signin', { email: AMA.email, password: AMA.password });
    expect(signedIn.body.cartCount).toBe(2);

    const out = await post(agent, '/api/auth/signout', {});
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ account: null, cartCount: 0, isAdmin: false });
  });

  test('sign in and sign up are limited to 10 tries a minute per visitor', async () => {
    const { app } = setup();
    const agent = request.agent(app);
    const statuses = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await post(agent, '/api/auth/signin', { email: 'a@b.co', password: 'whatever1' })).status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  test('behind a trusted proxy, each visitor has their own limit', async () => {
    const { app } = setup({ trustProxy: 'loopback' });
    const attempt = async (ip) => {
      const agent = request.agent(app);
      const csrf = (await agent.get('/api/session').set('X-Forwarded-For', ip)).body.csrfToken;
      return (
        await agent
          .post('/api/auth/signin')
          .set('X-Forwarded-For', ip)
          .set('X-CSRF-Token', csrf)
          .send({ email: 'a@b.co', password: 'whatever1' })
      ).status;
    };
    for (let i = 0; i < 10; i++) await attempt('203.0.113.7');
    expect(await attempt('203.0.113.7')).toBe(429);
    expect(await attempt('198.51.100.20')).toBe(401); // another visitor is not locked out
  });
});

describe('orders follow the shopper', () => {
  test('signed in, the same orders on every device; others never see them', async () => {
    const { app } = setup();
    const laptop = request.agent(app);
    await post(laptop, '/api/auth/signup', AMA);
    const order = await buyShea(laptop);

    const phone = request.agent(app);
    await post(phone, '/api/auth/signin', { email: AMA.email, password: AMA.password });
    expect((await phone.get('/api/orders')).body.map((o) => o.id)).toEqual([order.id]);
    expect((await phone.get(`/api/orders/${order.id}`)).status).toBe(200);

    const stranger = request.agent(app);
    expect((await stranger.get('/api/orders')).body).toEqual([]);
    expect((await stranger.get(`/api/orders/${order.id}`)).status).toBe(404);

    await post(phone, '/api/auth/signout', {});
    expect((await phone.get('/api/orders')).body).toEqual([]);
  });

  test("a guest's orders survive a back-office login (the session id rotates)", async () => {
    const { agent } = setup();
    const order = await buyShea(agent);
    expect((await post(agent, '/api/admin/login', { password: ADMIN_PASSWORD })).status).toBe(200);
    expect((await agent.get('/api/orders')).body.map((o) => o.id)).toEqual([order.id]);
  });
});

describe('passwords and emails', () => {
  test('hashes are salted and verify only the right password', async () => {
    const a = await hashPassword('baobab-fruit');
    const b = await hashPassword('baobab-fruit');
    expect(a).not.toBe(b);
    expect(await verifyPassword('baobab-fruit', a)).toBe(true);
    expect(await verifyPassword('baobab-fruits', a)).toBe(false);
  });

  test.each(['', 'md5$abc$def', 'scrypt$00$short', null])('a malformed stored hash never matches: %p', async (stored) => {
    expect(await verifyPassword('anything', stored)).toBe(false);
  });

  test.each([
    ['  Ama@Example.COM ', 'ama@example.com'],
    ['a@b.co', 'a@b.co'],
    ['no-at-sign', null],
    ['two@@example.com', null],
    ['a@nodot', null],
    ['a@example..com', null],
    ['@example.com', null],
    ['with space@example.com', null],
    [`${'x'.repeat(65)}@example.com`, null],
    [`a@${'x'.repeat(250)}.com`, null],
    [42, null],
  ])('normalizeEmail(%p) is %p', (input, expected) => {
    expect(normalizeEmail(input)).toBe(expected);
  });
});
