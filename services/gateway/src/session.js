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

/** The reference the orders service stores: a hash of the session id, never the id itself. */
function customerRef(sid) {
  return crypto.createHash('sha256').update(`customer:${sid}`).digest('hex');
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

/** Starts a fresh session id (after login), keeping the cart. Prevents session fixation. */
async function rotateSession(req, res, store, secureCookies, changes) {
  const cart = await store.getCart(req.sid);
  await store.deleteSession(req.sid);
  const created = await store.newSession();
  const session = { ...created.session, ...changes };
  await store.saveSession(created.sid, session);
  if (Object.keys(cart).length > 0) await store.saveCart(created.sid, cart);
  setCookie(res, created.sid, secureCookies);
  req.sid = created.sid;
  req.session = session;
}

module.exports = { sessionMiddleware, rotateSession, sameSecret, customerRef, readCookie };
