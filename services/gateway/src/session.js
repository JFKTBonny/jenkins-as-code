'use strict';

const crypto = require('node:crypto');

const COOKIE = 'sid';
const SID_PATTERN = /^[0-9a-f]{64}$/;

function readCookie(header, name) {
  for (const part of (header || '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  // Hash both first: timingSafeEqual needs equal lengths, and the hash
  // keeps the comparison constant-time whatever the input length.
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * The reference the orders service stores for the shopper: a hash, never the
 * session or account id itself. Signed in, it follows the account (the same
 * orders on every device); as a guest, the session's shopper id, which
 * survives session rotation.
 */
function customerRef(req) {
  const { accountId, shopper } = req.session;
  const seed = accountId ? `account:${accountId}` : `customer:${shopper || req.sid}`;
  return crypto.createHash('sha256').update(seed).digest('hex');
}

/** What the UI needs to know about the session. */
async function sessionView(req, store) {
  const cart = await store.getCart(req.sid);
  const { csrf, admin, accountId, name, email } = req.session;
  return {
    csrfToken: csrf,
    isAdmin: admin === true,
    account: accountId ? { name, email } : null,
    cartCount: Object.values(cart).reduce((n, q) => n + q, 0),
  };
}

function setCookie(res, sid, secure) {
  res.cookie(COOKIE, sid, { httpOnly: true, sameSite: 'strict', secure, path: '/', maxAge: 7 * 24 * 3600 * 1000 });
}

/**
 * Loads or creates the shopper's session (cookie "sid", HttpOnly,
 * SameSite=Strict, Secure behind TLS) and checks the CSRF token on every
 * state-changing request.
 */
function sessionMiddleware(store, { secureCookies }) {
  return async (req, res, next) => {
    try {
      const sid = readCookie(req.headers.cookie, COOKIE);
      const session = sid && SID_PATTERN.test(sid) ? await store.getSession(sid) : null;
      if (session) {
        req.sid = sid;
        req.session = session;
      } else {
        const created = await store.newSession();
        req.sid = created.sid;
        req.session = created.session;
        setCookie(res, created.sid, secureCookies);
      }
      if (req.method !== 'GET' && !sameSecret(req.get('X-CSRF-Token'), req.session.csrf)) {
        return res.status(403).json({ error: 'missing or invalid CSRF token, reload the page' });
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Moves the shopper to a new session id: after signing in, signing up or a
 * back-office login, so an id planted before login is worthless (session
 * fixation). Who the shopper is and their basket carry over, then `changes`
 * apply. With `fresh` (signing out), nothing carries over: a shared computer
 * shows the next person neither the account, the basket nor the orders.
 */
async function rotateSession(req, res, store, secureCookies, changes, { fresh = false } = {}) {
  const cart = fresh ? {} : await store.getCart(req.sid);
  await store.deleteSession(req.sid);
  const created = await store.newSession();
  const kept = fresh
    ? {}
    : {
        shopper: req.session.shopper || created.session.shopper,
        admin: req.session.admin === true,
        accountId: req.session.accountId,
        name: req.session.name,
        email: req.session.email,
      };
  const session = { ...created.session, ...kept, ...changes };
  await store.saveSession(created.sid, session);
  if (Object.keys(cart).length > 0) await store.saveCart(created.sid, cart);
  setCookie(res, created.sid, secureCookies);
  req.sid = created.sid;
  req.session = session;
}

module.exports = { sessionMiddleware, rotateSession, sessionView, sameSecret, customerRef, readCookie };
