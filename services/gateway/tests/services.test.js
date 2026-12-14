'use strict';

const { createServices, UpstreamError } = require('../src/services');
const { createStore } = require('../src/store');
const { readCookie } = require('../src/session');
const { FakeRedis } = require('./fakes');

function fakeFetch(status, body) {
  return jest.fn(async () => ({ status, text: async () => body }));
}

const urls = { catalogUrl: 'http://catalog:8080/', inventoryUrl: 'http://inventory:8080/', ordersUrl: 'http://orders:8080/' };

test('builds the right requests', async () => {
  const fetchImpl = fakeFetch(200, '[]');
  const s = createServices({ ...urls, adminToken: 'secret', fetchImpl });
  await s.categories();
  await s.products();
  await s.products({ category: 'spices', sort: 'bestsellers' });
  await s.product('a/b');
  await s.stock();
  await s.restock('p1', 5);
  await s.placeOrder({ items: [] }, 'key-1');
  await s.order('o1');
  await s.customerOrders('ref 1');
  await s.recentOrders('15');
  await s.orderStats();
  const seen = fetchImpl.mock.calls.map(([url, init]) => `${init.method} ${url.href}`);
  expect(seen).toEqual([
    'GET http://catalog:8080/categories',
    'GET http://catalog:8080/products',
    'GET http://catalog:8080/products?category=spices&sort=bestsellers',
    'GET http://catalog:8080/products/a%2Fb',
    'GET http://inventory:8080/stock',
    'POST http://inventory:8080/stock/p1/restock',
    'POST http://orders:8080/orders',
    'GET http://orders:8080/orders/o1',
    'GET http://orders:8080/orders?customerRef=ref%201&limit=20',
    'GET http://orders:8080/orders?limit=15',
    'GET http://orders:8080/orders/stats',
  ]);
  const restock = fetchImpl.mock.calls[5][1];
  expect(restock.headers['X-Admin-Token']).toBe('secret');
  expect(JSON.parse(restock.body)).toEqual({ quantity: 5 });
  expect(fetchImpl.mock.calls[6][1].headers['Idempotency-Key']).toBe('key-1');
});

test('returns status and parsed body, tolerating empty or broken JSON', async () => {
  expect(await createServices({ ...urls, fetchImpl: fakeFetch(202, '{"id":"x"}') }).order('x')).toEqual({
    status: 202,
    body: { id: 'x' },
  });
  expect((await createServices({ ...urls, fetchImpl: fakeFetch(204, '') }).order('x')).body).toBeNull();
  expect((await createServices({ ...urls, fetchImpl: fakeFetch(500, '<html>') }).order('x')).body).toEqual({
    error: 'invalid response',
  });
});

test('network failures become UpstreamError', async () => {
  const fetchImpl = jest.fn(async () => {
    throw Object.assign(new Error('boom'), { name: 'TimeoutError' });
  });
  await expect(createServices({ ...urls, fetchImpl }).stock()).rejects.toThrow(UpstreamError);
});

test('store: cache, rate counter and sessions', async () => {
  const redis = new FakeRedis();
  const store = createStore(redis);
  const load = jest.fn(async () => ({ n: 1 }));
  expect(await store.cached('k', 30, load)).toEqual({ n: 1 });
  expect(await store.cached('k', 30, load)).toEqual({ n: 1 });
  expect(load).toHaveBeenCalledTimes(1);
  await store.invalidate('k');
  await store.cached('k', 30, load);
  expect(load).toHaveBeenCalledTimes(2);

  expect(await store.hit('x', 60)).toBe(1);
  expect(await store.hit('x', 60)).toBe(2);
  expect([...redis.ttl.values()]).toContain(60);

  const { sid } = await store.newSession();
  expect(redis.ttl.get(`sess:${sid}`)).toBe(7 * 24 * 3600);
  await store.saveCart(sid, { a: 1 });
  await store.deleteSession(sid);
  expect(await store.getSession(sid)).toBeNull();
  expect(await store.getCart(sid)).toEqual({});
});

test('readCookie', () => {
  expect(readCookie('a=1; sid=abc=def', 'sid')).toBe('abc=def');
  expect(readCookie(undefined, 'sid')).toBeNull();
});
