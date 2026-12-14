'use strict';

const express = require('express');
const { customerRef } = require('./session');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[\w-]{8,64}$/;
const MAX_QTY = 10;
const MAX_LINES = 20;
const TOKENS = new Set(['tok_ok', 'tok_declined', 'tok_insufficient_funds']);

/** Passes a dependency's error status through, or answers 502 for anything unexpected. */
function relay(res, upstream) {
  const status = upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502;
  return res.status(status).json(upstream.body || { error: 'upstream error' });
}

function text(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max ? value.trim() : null;
}

function shopRoutes({ store, services, limits }) {
  const router = express.Router();

  /** Catalog products (cached 30 s) with the stock (cached 5 s) merged in. */
  const productsWithStock = async (query = {}) => {
    const key = `products:${query.category || 'all'}:${query.sort || 'name'}`;
    const products = await store.cached(key, 30, async () => {
      const r = await services.products(query);
      if (r.status !== 200) throw Object.assign(new Error('catalog error'), { status: 502 });
      return r.body;
    });
    const stock = await store.cached('stock', 5, async () => {
      const r = await services.stock();
      return r.status === 200 ? r.body : [];
    });
    const byId = new Map(stock.map((s) => [s.productId, s.available]));
    return products.map((p) => ({ ...p, available: byId.get(p.id) ?? 0 }));
  };

  const cartView = async (sid) => {
    const cart = await store.getCart(sid);
    const products = await productsWithStock();
    const items = products
      .filter((p) => cart[p.id])
      .map((p) => ({ ...p, quantity: cart[p.id], lineCents: p.priceCents * cart[p.id] }));
    return {
      items,
      count: items.reduce((n, i) => n + i.quantity, 0),
      totalCents: items.reduce((n, i) => n + i.lineCents, 0),
      currency: 'EUR',
    };
  };

  router.get('/session', async (req, res) => {
    const cart = await store.getCart(req.sid);
    res.json({
      csrfToken: req.session.csrf,
      isAdmin: req.session.admin === true,
      cartCount: Object.values(cart).reduce((n, q) => n + q, 0),
    });
  });

  router.get('/categories', async (req, res) => {
    res.json(
      await store.cached('categories', 300, async () => {
        const r = await services.categories();
        return r.status === 200 ? r.body : [];
      }),
    );
  });

  router.get('/products', async (req, res) => {
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    const sort = req.query.sort === 'bestsellers' ? 'bestsellers' : undefined;
    if (category && !/^[a-z-]{1,32}$/.test(category)) return res.status(400).json({ error: 'bad category' });
    return res.json(await productsWithStock({ category, sort }));
  });

  router.get('/cart', async (req, res) => res.json(await cartView(req.sid)));

  router.put('/cart/items/:productId', async (req, res) => {
    const { productId } = req.params;
    const quantity = req.body?.quantity;
    if (!UUID.test(productId) || !Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QTY) {
      return res.status(400).json({ error: `quantity must be a whole number from 0 to ${MAX_QTY}` });
    }
    const products = await productsWithStock();
    const product = products.find((p) => p.id === productId);
    if (!product) return res.status(404).json({ error: 'unknown product' });
    // A Map, not obj[productId]: a key from the request can never reach the object prototype
    const lines = new Map(Object.entries(await store.getCart(req.sid)));
    if (quantity === 0) {
      lines.delete(productId);
    } else {
      if (!lines.has(productId) && lines.size >= MAX_LINES) {
        return res.status(400).json({ error: `at most ${MAX_LINES} different products` });
      }
      if (quantity > product.available) {
        return res.status(409).json({ error: `only ${product.available} left`, available: product.available });
      }
      lines.set(productId, quantity);
    }
    await store.saveCart(req.sid, Object.fromEntries(lines));
    return res.json(await cartView(req.sid));
  });

  router.delete('/cart', async (req, res) => {
    await store.clearCart(req.sid);
    res.json(await cartView(req.sid));
  });

  router.post('/checkout', limits.checkout, async (req, res) => {
    const key = req.get('Idempotency-Key');
    const token = req.body?.paymentToken;
    const shipping = req.body?.shipping || {};
    const name = text(shipping.name, 80);
    const city = text(shipping.city, 80);
    const country = text(shipping.country, 56);
    if (!key || !KEY.test(key) || !TOKENS.has(token) || !name || !city || !country) {
      return res.status(400).json({ error: 'name, city, country, a payment method and an Idempotency-Key are required' });
    }
    // A retry whose first attempt went through (the answer was lost on the
    // way back): the basket is already empty, so answer with that order.
    const earlier = await store.recallCheckout(req.sid, key);
    if (earlier) return res.status(202).json(earlier);

    const cart = await store.getCart(req.sid);
    const items = Object.entries(cart).map(([productId, quantity]) => ({ productId, quantity }));
    if (items.length === 0) return res.status(400).json({ error: 'your basket is empty' });

    const result = await services.placeOrder(
      { customerRef: customerRef(req.sid), items, paymentToken: token, shipping: { name, city, country } },
      key,
    );
    if (result.status !== 202) return relay(res, result);
    await store.rememberCheckout(req.sid, key, result.body);
    await store.clearCart(req.sid);
    await store.invalidate('stock');
    return res.status(202).json(result.body);
  });

  router.get('/orders', async (req, res) => {
    const result = await services.customerOrders(customerRef(req.sid));
    return result.status === 200 ? res.json(result.body) : relay(res, result);
  });

  router.get('/orders/:id', async (req, res) => {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not found' });
    const result = await services.order(req.params.id);
    // Only the session that placed the order may see it: anything else is a 404, not a 403
    if (result.status !== 200 || result.body.customerRef !== customerRef(req.sid)) {
      return res.status(404).json({ error: 'not found' });
    }
    return res.json(result.body);
  });

  return router;
}

module.exports = { shopRoutes, relay, UUID };
