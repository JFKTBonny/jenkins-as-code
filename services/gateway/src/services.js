'use strict';

/** A dependency did not answer (network error or timeout). */
class UpstreamError extends Error {}

const TIMEOUT_MS = 5000;

/**
 * HTTP clients for the internal services. Every call returns
 * { status, body }; network failures throw UpstreamError.
 */
function createServices({ catalogUrl, inventoryUrl, ordersUrl, adminToken, fetchImpl = fetch }) {
  const call = async (base, path, { method = 'GET', body, headers = {} } = {}) => {
    let res;
    try {
      res = await fetchImpl(new URL(path, base), {
        method,
        headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new UpstreamError(`${new URL(base).hostname} unavailable: ${err.name}`);
    }
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { error: 'invalid response' };
    }
    return { status: res.status, body: parsed };
  };
  const id = (value) => encodeURIComponent(value);

  return {
    categories: () => call(catalogUrl, 'categories'),
    products: ({ category, sort } = {}) => {
      const query = new URLSearchParams();
      if (category) query.set('category', category);
      if (sort) query.set('sort', sort);
      const qs = query.toString();
      return call(catalogUrl, qs ? `products?${qs}` : 'products');
    },
    product: (productId) => call(catalogUrl, `products/${id(productId)}`),
    stock: () => call(inventoryUrl, 'stock'),
    restock: (productId, quantity) =>
      call(inventoryUrl, `stock/${id(productId)}/restock`, {
        method: 'POST',
        body: { quantity },
        headers: { 'X-Admin-Token': adminToken },
      }),
    placeOrder: (order, idempotencyKey) =>
      call(ordersUrl, 'orders', { method: 'POST', body: order, headers: { 'Idempotency-Key': idempotencyKey } }),
    order: (orderId) => call(ordersUrl, `orders/${id(orderId)}`),
    customerOrders: (customerRef) => call(ordersUrl, `orders?customerRef=${id(customerRef)}&limit=20`),
    recentOrders: (limit) => call(ordersUrl, `orders?limit=${Number(limit)}`),
    orderStats: () => call(ordersUrl, 'orders/stats'),
  };
}

module.exports = { createServices, UpstreamError };
