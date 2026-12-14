'use strict';

const express = require('express');
const { rotateSession, sameSecret } = require('./session');
const { relay, UUID } = require('./shop');

const LOW_STOCK = 10;

function adminRoutes({ store, services, adminPassword, secureCookies, limits }) {
  const router = express.Router();

  const requireAdmin = (req, res, next) =>
    req.session.admin === true ? next() : res.status(401).json({ error: 'back-office login required' });

  router.post('/login', limits.login, async (req, res) => {
    // An empty configured password closes the back-office
    if (!adminPassword || !sameSecret(req.body?.password, adminPassword)) {
      return res.status(401).json({ error: 'wrong password' });
    }
    await rotateSession(req, res, store, secureCookies, { admin: true });
    return res.json({ isAdmin: true, csrfToken: req.session.csrf });
  });

  router.post('/logout', async (req, res) => {
    await rotateSession(req, res, store, secureCookies, { admin: false });
    res.json({ isAdmin: false, csrfToken: req.session.csrf });
  });

  router.get('/dashboard', requireAdmin, async (req, res) => {
    const [stats, recent, products, stock] = await Promise.all([
      services.orderStats(),
      services.recentOrders(15),
      services.products({ sort: 'bestsellers' }),
      services.stock(),
    ]);
    const failed = [stats, recent, products, stock].find((r) => r.status !== 200);
    if (failed) return relay(res, failed);

    const byId = new Map(stock.body.map((s) => [s.productId, s]));
    const inventory = products.body.map((p) => ({
      id: p.id,
      name: p.name,
      emoji: p.emoji,
      category: p.category,
      priceCents: p.priceCents,
      soldCount: p.soldCount,
      available: byId.get(p.id)?.available ?? 0,
      reserved: byId.get(p.id)?.reserved ?? 0,
    }));
    return res.json({
      stats: stats.body,
      recentOrders: recent.body,
      bestSellers: inventory.filter((p) => p.soldCount > 0).slice(0, 5),
      lowStock: inventory.filter((p) => p.available < LOW_STOCK),
      inventory: [...inventory].sort((a, b) => a.name.localeCompare(b.name)),
      lowStockThreshold: LOW_STOCK,
    });
  });

  router.post('/restock', requireAdmin, async (req, res) => {
    const { productId, quantity } = req.body || {};
    if (typeof productId !== 'string' || !UUID.test(productId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 500) {
      return res.status(400).json({ error: 'productId and a quantity from 1 to 500 are required' });
    }
    const result = await services.restock(productId, quantity);
    if (result.status !== 200) return relay(res, result);
    await store.invalidate('stock');
    return res.json(result.body);
  });

  return router;
}

module.exports = { adminRoutes, LOW_STOCK };
