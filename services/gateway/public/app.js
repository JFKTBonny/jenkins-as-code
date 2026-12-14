// Afro Market storefront and back-office. Plain ES module, no framework:
// every element is built with DOM APIs (no innerHTML), so product names and
// order data can never be interpreted as HTML.

const euros = new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' });
const money = (cents) => euros.format(cents / 100);
const dateTime = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

const CATEGORY_NAMES = {
  spices: 'Spices',
  pantry: 'Pantry',
  'coffee-tea': 'Coffee & tea',
  beauty: 'Beauty',
  textiles: 'Textiles',
  crafts: 'Crafts',
};

const PAYMENT_METHODS = [
  { token: 'tok_ok', label: 'Test card: approved' },
  { token: 'tok_declined', label: 'Test card: declined' },
  { token: 'tok_insufficient_funds', label: 'Test card: insufficient funds' },
];

const COUNTRIES = [
  'Ghana', 'Nigeria', 'Senegal', "Côte d'Ivoire", 'Cameroon', 'Kenya', 'Ethiopia', 'South Africa',
  'Morocco', 'Egypt', 'Mali', 'Rwanda', 'Belgium', 'France', 'Germany', 'Netherlands', 'Portugal',
  'Spain', 'United Kingdom', 'Other',
];

const STATUS = {
  PENDING_PAYMENT: { text: 'Awaiting payment', icon: '⏳', tone: 'warn' },
  PAID: { text: 'Paid', icon: '✓', tone: 'good' },
  CANCELLED: { text: 'Cancelled', icon: '✕', tone: 'bad' },
};

const REASONS = {
  card_declined: 'the card was declined',
  insufficient_funds: 'insufficient funds',
  invalid_token: 'the payment method was not recognised',
  payment_timeout: 'no payment answer in time',
};

const state = { csrf: '', isAdmin: false, account: null, next: '', category: '', timer: null };

// ---- DOM helpers -----------------------------------------------------------

/** h('p', { class: 'x', onclick: fn }, 'text', child) */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value === null || value === undefined) continue;
    if (key.startsWith('on')) {
      el.addEventListener(key.slice(2), value);
    } else if (value === true) {
      el.setAttribute(key, '');
    } else {
      el.setAttribute(key, String(value));
    }
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function svg(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  el.append(...children);
  return el;
}

const main = () => document.getElementById('main');

function show(...nodes) {
  main().replaceChildren(...nodes);
}

function toast(message, isError = false) {
  const el = h('div', { class: isError ? 'toast error' : 'toast' }, message);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), 4500);
}

function badge(status) {
  const s = STATUS[status] || { text: status, icon: '•', tone: 'neutral' };
  return h('span', { class: `badge ${s.tone}` }, h('span', { 'aria-hidden': 'true' }, s.icon), s.text);
}

function stockBadge(available) {
  if (available <= 0) return h('span', { class: 'badge bad' }, h('span', { 'aria-hidden': 'true' }, '✕'), 'Sold out');
  if (available < 10) {
    return h('span', { class: 'badge warn' }, h('span', { 'aria-hidden': 'true' }, '!'), `Only ${available} left`);
  }
  return h('span', { class: 'badge good' }, h('span', { 'aria-hidden': 'true' }, '✓'), 'In stock');
}

// ---- API -------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, body) {
    super(body?.error || `request failed (${status})`);
    this.status = status;
    this.body = body;
  }
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'X-CSRF-Token': state.csrf }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

/** Applies a session answer (GET /session, sign in, sign up, sign out). */
function applySession(s) {
  state.csrf = s.csrfToken;
  state.isAdmin = s.isAdmin;
  state.account = s.account;
  setCartCount(s.cartCount);
  const link = document.getElementById('account-link');
  if (s.account) {
    link.textContent = `Hi, ${s.account.name.split(' ')[0]}`;
    link.href = '#/account';
  } else {
    link.textContent = 'Sign in';
    link.href = '#/signin';
  }
}

async function refreshSession() {
  applySession(await api('/session'));
}

function setCartCount(n) {
  document.getElementById('cart-count').textContent = String(n);
}

function explain(err) {
  if (err.body?.productId && err.body?.error === 'insufficient stock') {
    return 'Sorry, one of the products just sold out. Your basket was kept: please adjust it.';
  }
  return err.message;
}

// ---- shop ------------------------------------------------------------------

async function addToCart(product, quantity) {
  try {
    const cart = await api(`/cart/items/${product.id}`, { method: 'PUT', body: { quantity } });
    setCartCount(cart.count);
    toast(`${product.emoji} ${product.name}: ${quantity} in your basket`);
  } catch (err) {
    toast(explain(err), true);
  }
}

function productCard(product, inCart) {
  let quantity = Math.max(1, inCart);
  const qty = h('span', { 'aria-live': 'polite' }, String(quantity));
  const step = (delta) => {
    quantity = Math.min(Math.max(1, quantity + delta), Math.min(10, product.available));
    qty.textContent = String(quantity);
  };
  const soldOut = product.available <= 0;
  return h(
    'article',
    { class: 'card' },
    h('div', { class: 'art', 'data-category': product.category, role: 'img', 'aria-label': product.name }, product.emoji),
    h(
      'div',
      { class: 'card-body' },
      h('h3', {}, product.name),
      h('span', { class: 'origin' }, `From ${product.origin} · ${CATEGORY_NAMES[product.category] || product.category}`),
      h('p', { class: 'desc' }, product.description),
      stockBadge(product.available),
      h(
        'div',
        { class: 'buy' },
        h('span', { class: 'price' }, money(product.priceCents)),
        h(
          'span',
          { class: 'stepper' },
          h('button', { type: 'button', 'aria-label': 'one less', onclick: () => step(-1), disabled: soldOut }, '−'),
          qty,
          h('button', { type: 'button', 'aria-label': 'one more', onclick: () => step(1), disabled: soldOut }, '+'),
        ),
      ),
      h(
        'button',
        { class: 'btn', type: 'button', disabled: soldOut, onclick: () => addToCart(product, quantity) },
        inCart ? 'Update basket' : 'Add to basket',
      ),
    ),
  );
}

async function renderShop() {
  const query = state.category ? `?category=${encodeURIComponent(state.category)}` : '';
  const [categories, products, cart] = await Promise.all([api('/categories'), api(`/products${query}`), api('/cart')]);
  const inCart = new Map(cart.items.map((i) => [i.id, i.quantity]));
  const chip = (value, label) =>
    h(
      'button',
      {
        class: 'chip',
        type: 'button',
        'aria-pressed': String(state.category === value),
        onclick: () => {
          state.category = value;
          renderShop().catch(fail);
        },
      },
      label,
    );
  show(
    h(
      'section',
      { class: 'hero' },
      h('h1', {}, 'Flavours, fabrics and crafts from across Africa'),
      h('p', {}, 'Berbere from Addis, shea butter from Tamale, kente from Bonwire, djembes from Conakry: sourced from makers and market traders.'),
    ),
    h('div', { class: 'chips', role: 'group', 'aria-label': 'Categories' }, chip('', 'Everything'), ...categories.map((c) => chip(c, CATEGORY_NAMES[c] || c))),
    products.length
      ? h('div', { class: 'grid' }, ...products.map((p) => productCard(p, inCart.get(p.id) || 0)))
      : h('p', { class: 'empty' }, 'Nothing here yet.'),
  );
}

// ---- basket ----------------------------------------------------------------

async function changeLine(item, quantity) {
  try {
    const cart = await api(`/cart/items/${item.id}`, { method: 'PUT', body: { quantity } });
    setCartCount(cart.count);
    renderCartView(cart);
  } catch (err) {
    toast(explain(err), true);
  }
}

function cartLine(item) {
  return h(
    'div',
    { class: 'line' },
    h('span', { class: 'emoji', 'aria-hidden': 'true' }, item.emoji),
    h('div', {}, h('strong', {}, item.name), h('div', { class: 'muted' }, `${money(item.priceCents)} each · from ${item.origin}`)),
    h(
      'span',
      { class: 'stepper' },
      h('button', { type: 'button', 'aria-label': `one less ${item.name}`, onclick: () => changeLine(item, item.quantity - 1) }, '−'),
      h('span', {}, String(item.quantity)),
      h(
        'button',
        { type: 'button', 'aria-label': `one more ${item.name}`, onclick: () => changeLine(item, item.quantity + 1), disabled: item.quantity >= 10 },
        '+',
      ),
    ),
    h('strong', { class: 'num' }, money(item.lineCents)),
  );
}

function renderCartView(cart) {
  if (cart.items.length === 0) {
    show(h('h1', {}, 'Your basket'), h('p', { class: 'empty' }, 'Your basket is empty. ', h('a', { href: '#/' }, 'Visit the market')));
    return;
  }
  show(
    h('h1', {}, 'Your basket'),
    h(
      'div',
      { class: 'two-col' },
      h('section', { class: 'panel', 'aria-label': 'Basket lines' }, ...cart.items.map(cartLine)),
      h(
        'aside',
        { class: 'panel' },
        h('div', { class: 'total' }, h('span', {}, `Total (${cart.count} items)`), h('span', {}, money(cart.totalCents))),
        h('p', { class: 'muted' }, 'Stock is held for you for 15 minutes once you place the order.'),
        h('a', { class: 'btn', href: '#/checkout', role: 'button' }, 'Checkout'),
      ),
    ),
  );
}

async function renderCart() {
  renderCartView(await api('/cart'));
}

// ---- checkout --------------------------------------------------------------

function field(label, input) {
  return h('div', {}, h('label', { for: input.id }, label), input);
}

async function submitCheckout(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    // One key per click: a retried request (network blip) cannot buy twice
    const order = await api('/checkout', {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: {
        paymentToken: data.get('payment'),
        shipping: { name: data.get('name'), city: data.get('city'), country: data.get('country') },
      },
    });
    setCartCount(0);
    location.hash = `#/orders/${order.id}`;
  } catch (err) {
    toast(explain(err), true);
    button.disabled = false;
  }
}

async function renderCheckout() {
  const cart = await api('/cart');
  if (cart.items.length === 0) {
    location.hash = '#/cart';
    return;
  }
  const form = h(
    'form',
    { class: 'panel form-grid', onsubmit: submitCheckout },
    h('h2', {}, 'Delivery'),
    state.account ? null : signInHint('Have an account? Sign in to find this order on any device.'),
    field('Full name', h('input', { id: 'name', name: 'name', required: true, maxlength: 80, autocomplete: 'name', value: state.account?.name })),
    field('City', h('input', { id: 'city', name: 'city', required: true, maxlength: 80, autocomplete: 'address-level2' })),
    field(
      'Country',
      h('select', { id: 'country', name: 'country', required: true }, ...COUNTRIES.map((c) => h('option', { value: c }, c))),
    ),
    h(
      'fieldset',
      {},
      h('legend', {}, 'Payment'),
      ...PAYMENT_METHODS.map((m, i) =>
        h('label', {}, h('input', { type: 'radio', name: 'payment', value: m.token, checked: i === 0, required: true }), m.label),
      ),
    ),
    h('p', { class: 'note' }, 'Demo shop: the payment service is a fake provider. Pick a test card to see an approved or a declined payment.'),
    h('button', { class: 'btn', type: 'submit' }, `Place order · ${money(cart.totalCents)}`),
  );
  show(
    h('h1', {}, 'Checkout'),
    h(
      'div',
      { class: 'two-col' },
      form,
      h(
        'aside',
        { class: 'panel' },
        h('h2', {}, 'Summary'),
        h('ul', { class: 'list' }, ...cart.items.map((i) => h('li', {}, h('span', {}, `${i.emoji} ${i.name} × ${i.quantity}`), h('span', {}, money(i.lineCents))))),
        h('div', { class: 'total' }, h('span', {}, 'Total'), h('span', {}, money(cart.totalCents))),
      ),
    ),
  );
}

// ---- orders ----------------------------------------------------------------

function timeline(order) {
  const paid = order.status === 'PAID';
  const cancelled = order.status === 'CANCELLED';
  const step = (cls, icon, text) => h('li', { class: cls }, h('span', { class: 'dot', 'aria-hidden': 'true' }, icon), text);
  let last = step('current', '…', 'Waiting for the payment answer');
  if (paid) last = step('done', '✓', 'Paid: your order is being packed');
  if (cancelled) last = step('failed', '✕', `Cancelled: ${REASONS[order.paymentReason] || order.paymentReason || 'payment failed'}. The stock was released.`);
  return h('ol', { class: 'timeline' }, step('done', '✓', 'Order placed, stock reserved'), step('done', '✓', 'Payment requested'), last);
}

async function renderOrder(id) {
  const order = await api(`/orders/${encodeURIComponent(id)}`);
  show(
    h('h1', {}, 'Your order'),
    h('p', { class: 'muted' }, `Order ${order.id.slice(0, 8)} · ${dateTime.format(new Date(order.createdAt))} `, badge(order.status)),
    h(
      'div',
      { class: 'two-col' },
      h('section', { class: 'panel' }, h('h2', {}, 'Progress'), timeline(order)),
      h(
        'aside',
        { class: 'panel' },
        h('h2', {}, 'Items'),
        h('ul', { class: 'list' }, ...order.items.map((i) => h('li', {}, h('span', {}, `${i.emoji} ${i.name} × ${i.quantity}`), h('span', {}, money(i.unitPriceCents * i.quantity))))),
        h('div', { class: 'total' }, h('span', {}, 'Total'), h('span', {}, money(order.totalCents))),
        h('p', { class: 'muted' }, `Deliver to ${order.shipping.name}, ${order.shipping.city}, ${order.shipping.country}`),
      ),
    ),
  );
  // The payment is asynchronous (RabbitMQ): poll until the order settles
  if (order.status === 'PENDING_PAYMENT') {
    state.timer = setTimeout(() => renderOrder(id).catch(fail), 1500);
  }
}

async function renderOrders() {
  const orders = await api('/orders');
  const rows = orders.map((o) =>
    h(
      'tr',
      {},
      h('td', {}, h('a', { href: `#/orders/${o.id}` }, o.id.slice(0, 8))),
      h('td', {}, dateTime.format(new Date(o.createdAt))),
      h('td', {}, o.items.map((i) => i.emoji).join(' ')),
      h('td', {}, badge(o.status)),
      h('td', { class: 'num' }, money(o.totalCents)),
    ),
  );
  show(
    h('h1', {}, 'My orders'),
    orders.length
      ? h(
          'div',
          { class: 'panel table-wrap' },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, ...['Order', 'Placed', 'Items', 'Status'].map((t) => h('th', { scope: 'col' }, t)), h('th', { scope: 'col', class: 'num' }, 'Total'))),
            h('tbody', {}, ...rows),
          ),
        )
      : h('p', { class: 'empty' }, 'No orders yet. ', h('a', { href: '#/' }, 'Start shopping')),
    state.account ? null : signInHint('These are the orders placed from this browser. Sign in to see your orders on every device.'),
  );
}

// ---- accounts --------------------------------------------------------------

/** A "sign in" note that brings the shopper back to the current page afterwards. */
function signInHint(text) {
  return h(
    'p',
    { class: 'note' },
    `${text} `,
    h('a', { href: '#/signin', onclick: () => { state.next = location.hash; } }, 'Sign in'),
    ' or ',
    h('a', { href: '#/signup', onclick: () => { state.next = location.hash; } }, 'create an account'),
    '.',
  );
}

function afterAuth(s, message) {
  applySession(s);
  toast(message);
  location.hash = state.next || '#/';
  state.next = '';
}

async function submitAuth(event, path, fields, message) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const s = await api(path, { method: 'POST', body: Object.fromEntries(fields.map((f) => [f, data.get(f)])) });
    afterAuth(s, message(s.account));
  } catch (err) {
    toast(err.status === 429 ? 'Too many attempts, wait a minute.' : err.message, true);
    button.disabled = false;
  }
}

function authPage(title, intro, form, footer) {
  show(h('div', { class: 'auth' }, h('h1', {}, title), h('p', { class: 'muted' }, intro), form, h('p', { class: 'auth-switch' }, ...footer)));
}

function renderSignIn() {
  if (state.account) {
    location.hash = '#/account';
    return;
  }
  authPage(
    'Sign in',
    'Welcome back to the market.',
    h(
      'form',
      { class: 'panel form-grid', onsubmit: (e) => submitAuth(e, '/auth/signin', ['email', 'password'], (a) => `Welcome back, ${a.name}.`) },
      field('Email', h('input', { id: 'email', name: 'email', type: 'email', required: true, maxlength: 254, autocomplete: 'email' })),
      field('Password', h('input', { id: 'password', name: 'password', type: 'password', required: true, maxlength: 128, autocomplete: 'current-password' })),
      h('button', { class: 'btn', type: 'submit' }, 'Sign in'),
    ),
    ['New here? ', h('a', { href: '#/signup' }, 'Create an account')],
  );
}

function renderSignUp() {
  if (state.account) {
    location.hash = '#/account';
    return;
  }
  authPage(
    'Create an account',
    'Your orders, on every device. Your basket comes with you.',
    h(
      'form',
      { class: 'panel form-grid', onsubmit: (e) => submitAuth(e, '/auth/signup', ['name', 'email', 'password'], (a) => `Welcome to Afro Market, ${a.name}.`) },
      field('Full name', h('input', { id: 'name', name: 'name', required: true, maxlength: 60, autocomplete: 'name' })),
      field('Email', h('input', { id: 'email', name: 'email', type: 'email', required: true, maxlength: 254, autocomplete: 'email' })),
      field(
        'Password',
        h('input', { id: 'password', name: 'password', type: 'password', required: true, minlength: 8, maxlength: 128, autocomplete: 'new-password', 'aria-describedby': 'password-help' }),
      ),
      h('p', { class: 'muted small', id: 'password-help' }, 'At least 8 characters. A short sentence is easy to remember and hard to guess.'),
      h('button', { class: 'btn', type: 'submit' }, 'Create account'),
    ),
    ['Already have an account? ', h('a', { href: '#/signin' }, 'Sign in')],
  );
}

async function signOut() {
  const s = await api('/auth/signout', { method: 'POST' });
  applySession(s);
  toast('Signed out. See you soon.');
  location.hash = '#/';
}

function renderAccount() {
  if (!state.account) {
    location.hash = '#/signin';
    return;
  }
  show(
    h(
      'div',
      { class: 'auth' },
      h('h1', {}, 'My account'),
      h(
        'div',
        { class: 'panel' },
        h('dl', { class: 'facts' }, h('dt', {}, 'Name'), h('dd', {}, state.account.name), h('dt', {}, 'Email'), h('dd', {}, state.account.email)),
        h('p', {}, h('a', { href: '#/orders' }, 'See my orders')),
        h('button', { class: 'btn secondary', type: 'button', onclick: () => signOut().catch(fail) }, 'Sign out'),
      ),
    ),
  );
}

// ---- back-office -----------------------------------------------------------

async function login(event) {
  event.preventDefault();
  try {
    const res = await api('/admin/login', { method: 'POST', body: { password: new FormData(event.currentTarget).get('password') } });
    state.csrf = res.csrfToken;
    state.isAdmin = true;
    await renderAdmin();
  } catch (err) {
    toast(err.status === 429 ? 'Too many attempts, wait a minute.' : 'Wrong password.', true);
  }
}

async function logout() {
  const res = await api('/admin/logout', { method: 'POST' });
  state.csrf = res.csrfToken;
  state.isAdmin = false;
  await renderAdmin();
}

function renderLogin() {
  show(
    h('h1', {}, 'Back-office'),
    h(
      'form',
      { class: 'panel form-grid', onsubmit: login },
      h('p', { class: 'muted' }, 'Orders, revenue and stock for the market team. The password is ADMIN_PASSWORD in services/.env.'),
      field('Password', h('input', { id: 'password', name: 'password', type: 'password', required: true, autocomplete: 'current-password' })),
      h('button', { class: 'btn', type: 'submit' }, 'Log in'),
    ),
  );
}

function tile(label, value, sub) {
  return h('div', { class: 'tile' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), sub ? h('div', { class: 'sub' }, sub) : null);
}

/** Paid revenue per day, last 7 days: one series, bars from a zero baseline, hover tooltips, table view. */
function revenueChart(days) {
  const width = 560;
  const height = 220;
  const pad = { top: 12, right: 8, bottom: 28, left: 56 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const max = Math.max(...days.map((d) => d.revenueCents), 1);
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const y = (v) => pad.top + plotH - (v / top) * plotH;
  const slot = plotW / days.length;
  const barW = Math.min(36, slot * 0.6);
  const tip = h('div', { class: 'tooltip', hidden: true });

  const chart = svg('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'Paid revenue per day, last 7 days' });
  for (let v = 0; v <= top; v += step) {
    chart.append(
      svg('line', { class: 'gridline', x1: pad.left, x2: width - pad.right, y1: y(v), y2: y(v) }),
      svg('text', { class: 'axis-label', x: pad.left - 8, y: y(v) + 4, 'text-anchor': 'end' }, euros.format(v / 100)),
    );
  }
  days.forEach((d, i) => {
    const cx = pad.left + slot * i + slot / 2;
    const barH = Math.max(0, y(0) - y(d.revenueCents));
    const label = `${weekday(d.day)}: ${money(d.revenueCents)} from ${d.orders} order${d.orders === 1 ? '' : 's'}`;
    const hit = svg('rect', { class: 'bar-hit', x: cx - slot / 2, y: pad.top, width: slot, height: plotH, tabindex: 0, 'aria-label': label });
    const showTip = () => {
      tip.textContent = label;
      tip.style.left = `${(cx / width) * 100}%`;
      tip.style.top = `${(y(d.revenueCents) / height) * 100}%`;
      tip.hidden = false;
    };
    hit.addEventListener('mouseenter', showTip);
    hit.addEventListener('focus', showTip);
    hit.addEventListener('mouseleave', () => (tip.hidden = true));
    hit.addEventListener('blur', () => (tip.hidden = true));
    chart.append(
      hit,
      svg('path', { class: 'bar-mark', d: roundedTopBar(cx - barW / 2, y(0), barW, barH) }),
      svg('text', { class: 'axis-label', x: cx, y: height - 8, 'text-anchor': 'middle' }, weekday(d.day)),
    );
  });

  const table = h(
    'table',
    {},
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Day'), h('th', { scope: 'col', class: 'num' }, 'Orders'), h('th', { scope: 'col', class: 'num' }, 'Paid revenue'))),
    h('tbody', {}, ...days.map((d) => h('tr', {}, h('td', {}, d.day), h('td', { class: 'num' }, String(d.orders)), h('td', { class: 'num' }, money(d.revenueCents))))),
  );
  return h('div', {}, h('div', { class: 'chart' }, chart, tip), h('details', {}, h('summary', {}, 'Show as a table'), table));
}

/** A bar with 4px rounded top corners, anchored square on the baseline. */
function roundedTopBar(x, baseline, w, barH) {
  if (barH <= 0) return '';
  const r = Math.min(4, barH, w / 2);
  const top = baseline - barH;
  return `M${x},${baseline} V${top + r} Q${x},${top} ${x + r},${top} H${x + w - r} Q${x + w},${top} ${x + w},${top + r} V${baseline} Z`;
}

function niceStep(max) {
  const raw = max / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const candidates = [1, 2, 5, 10].map((m) => m * magnitude);
  return candidates.find((c) => c >= raw) || raw;
}

function weekday(isoDay) {
  return new Date(`${isoDay}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });
}

async function restock(product, input) {
  const quantity = Number.parseInt(input.value, 10);
  try {
    await api('/admin/restock', { method: 'POST', body: { productId: product.id, quantity } });
    toast(`${product.emoji} ${product.name}: +${quantity} in stock`);
    await renderAdmin();
  } catch (err) {
    toast(err.message, true);
  }
}

function restockControl(product) {
  const input = h('input', { type: 'number', min: 1, max: 500, value: 20, 'aria-label': `units of ${product.name} to add` });
  return h('div', { class: 'restock' }, input, h('button', { class: 'btn small', type: 'button', onclick: () => restock(product, input) }, 'Restock'));
}

function inventoryTable(inventory, threshold) {
  return h(
    'table',
    {},
    h('caption', {}, 'Inventory'),
    h(
      'thead',
      {},
      h(
        'tr',
        {},
        h('th', { scope: 'col' }, 'Product'),
        h('th', { scope: 'col' }, 'Category'),
        h('th', { scope: 'col', class: 'num' }, 'Price'),
        h('th', { scope: 'col', class: 'num' }, 'Available'),
        h('th', { scope: 'col', class: 'num' }, 'Reserved'),
        h('th', { scope: 'col', class: 'num' }, 'Sold'),
        h('th', { scope: 'col', class: 'num' }, 'Add stock'),
      ),
    ),
    h(
      'tbody',
      {},
      ...inventory.map((p) =>
        h(
          'tr',
          {},
          h('td', {}, `${p.emoji} ${p.name}`),
          h('td', {}, CATEGORY_NAMES[p.category] || p.category),
          h('td', { class: 'num' }, money(p.priceCents)),
          h('td', { class: 'num' }, p.available < threshold ? stockBadge(p.available) : String(p.available)),
          h('td', { class: 'num' }, String(p.reserved)),
          h('td', { class: 'num' }, String(p.soldCount)),
          h('td', {}, restockControl(p)),
        ),
      ),
    ),
  );
}

function recentOrdersTable(orders) {
  if (orders.length === 0) return h('p', { class: 'empty' }, 'No orders yet.');
  return h(
    'table',
    {},
    h('caption', {}, 'Latest orders'),
    h(
      'thead',
      {},
      h('tr', {}, ...['Order', 'Placed', 'Customer', 'Destination', 'Status'].map((t) => h('th', { scope: 'col' }, t)), h('th', { scope: 'col', class: 'num' }, 'Total')),
    ),
    h(
      'tbody',
      {},
      ...orders.map((o) =>
        h(
          'tr',
          {},
          h('td', {}, o.id.slice(0, 8)),
          h('td', {}, dateTime.format(new Date(o.createdAt))),
          h('td', {}, o.shipping.name),
          h('td', {}, `${o.shipping.city}, ${o.shipping.country}`),
          h('td', {}, badge(o.status), o.paymentReason ? h('span', { class: 'muted' }, ` ${REASONS[o.paymentReason] || o.paymentReason}`) : null),
          h('td', { class: 'num' }, money(o.totalCents)),
        ),
      ),
    ),
  );
}

function adminView(d) {
  const s = d.stats;
  const byStatus = s.byStatus || {};
  return [
    h(
      'div',
      { class: 'admin-head' },
      h('div', {}, h('h1', {}, 'Back-office'), h('p', { class: 'muted' }, 'Live view of the market: refreshes every 5 seconds.')),
      h('button', { class: 'btn secondary', type: 'button', onclick: () => logout().catch(fail) }, 'Log out'),
    ),
    h(
      'section',
      { class: 'kpis', 'aria-label': 'Key figures' },
      tile('Revenue (paid orders)', money(s.revenueCents), `${byStatus.PAID || 0} paid orders`),
      tile('Orders today', String(s.ordersToday), `${s.totalOrders} orders in total`),
      tile('Average basket', money(s.averageBasketCents), 'paid orders only'),
      tile('Awaiting payment', String(byStatus.PENDING_PAYMENT || 0), `${byStatus.CANCELLED || 0} cancelled`),
    ),
    h(
      'div',
      { class: 'dash-grid' },
      h(
        'section',
        { class: 'panel' },
        h('h2', {}, 'Paid revenue, last 7 days'),
        revenueChart(s.last7Days),
        h('div', { class: 'status-row' }, ...Object.keys(STATUS).map((k) => h('span', {}, badge(k), ` ${byStatus[k] || 0}`))),
      ),
      h(
        'section',
        { class: 'panel' },
        h('h2', {}, 'Best sellers'),
        d.bestSellers.length
          ? h('ol', { class: 'list' }, ...d.bestSellers.map((p) => h('li', {}, h('span', {}, `${p.emoji} ${p.name}`), h('strong', {}, `${p.soldCount} sold`))))
          : h('p', { class: 'empty' }, 'No sales yet.'),
        h('h2', {}, `Low stock (under ${d.lowStockThreshold})`),
        d.lowStock.length
          ? h('ul', { class: 'list' }, ...d.lowStock.map((p) => h('li', {}, h('span', {}, `${p.emoji} ${p.name} `, stockBadge(p.available)), restockControl(p))))
          : h('p', { class: 'empty' }, 'All products are well stocked.'),
      ),
    ),
    h('section', { class: 'panel table-wrap' }, recentOrdersTable(d.recentOrders)),
    h('section', { class: 'panel table-wrap' }, inventoryTable(d.inventory, d.lowStockThreshold)),
  ];
}

async function renderAdmin() {
  if (!state.isAdmin) {
    renderLogin();
    return;
  }
  try {
    const dashboard = await api('/admin/dashboard');
    // Keep the page where it is while it refreshes
    const y = globalThis.scrollY;
    show(...adminView(dashboard));
    globalThis.scrollTo(0, y);
  } catch (err) {
    if (err.status === 401) {
      state.isAdmin = false;
      renderLogin();
      return;
    }
    throw err;
  }
  scheduleAdminRefresh();
}

/** Refreshes the dashboard every 5 s, but not while someone is typing a restock quantity. */
function scheduleAdminRefresh() {
  state.timer = setTimeout(() => {
    if (document.activeElement?.tagName === 'INPUT') {
      scheduleAdminRefresh();
    } else {
      renderAdmin().catch(fail);
    }
  }, 5000);
}

// ---- router ----------------------------------------------------------------

function fail(err) {
  console.error(err);
  show(
    h('h1', {}, 'Something went wrong'),
    h('p', { class: 'muted' }, err.status === 503 ? 'The market is busy, try again in a moment.' : err.message),
    h('button', { class: 'btn', type: 'button', onclick: () => route() }, 'Try again'),
  );
}

const ROUTES = [
  [/^#\/?$/, 'shop', () => renderShop()],
  [/^#\/cart$/, 'cart', () => renderCart()],
  [/^#\/checkout$/, 'cart', () => renderCheckout()],
  [/^#\/orders$/, 'orders', () => renderOrders()],
  [/^#\/orders\/([0-9a-f-]{36})$/, 'orders', (m) => renderOrder(m[1])],
  [/^#\/admin$/, 'admin', () => renderAdmin()],
  [/^#\/signin$/, 'account', async () => renderSignIn()],
  [/^#\/signup$/, 'account', async () => renderSignUp()],
  [/^#\/account$/, 'account', async () => renderAccount()],
];

function route() {
  clearTimeout(state.timer);
  const hash = location.hash || '#/';
  for (const [pattern, nav, render] of ROUTES) {
    const match = pattern.exec(hash);
    if (match) {
      for (const link of document.querySelectorAll('nav a')) {
        if (link.dataset.nav === nav) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }
      render(match).catch(fail);
      return;
    }
  }
  location.hash = '#/';
}

globalThis.addEventListener('hashchange', () => {
  route();
  main().focus();
});

refreshSession()
  .then(route)
  .catch(fail);
