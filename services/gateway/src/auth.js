'use strict';

const express = require('express');
const { rotateSession, sessionView } = require('./session');
const { normalizeEmail, validPassword, validName, PASSWORD_MIN, PASSWORD_MAX } = require('./accounts');

const WRONG = 'wrong email or password';

/** Shopper accounts: sign up, sign in, sign out. The session id changes each time. */
function authRoutes({ store, accounts, secureCookies, limits }) {
  const router = express.Router();

  router.post('/signup', limits.auth, async (req, res) => {
    const body = req.body || {};
    const name = validName(body.name);
    const email = normalizeEmail(body.email);
    if (!name || !email || !validPassword(body.password)) {
      return res.status(400).json({
        error: `a name, a valid email and a password of ${PASSWORD_MIN} to ${PASSWORD_MAX} characters are required`,
      });
    }
    const account = await accounts.create({ email, name, password: body.password });
    if (!account) return res.status(409).json({ error: 'an account with this email already exists: sign in instead' });
    await rotateSession(req, res, store, secureCookies, { accountId: account.id, name: account.name, email: account.email });
    return res.status(201).json(await sessionView(req, store));
  });

  router.post('/signin', limits.auth, async (req, res) => {
    const body = req.body || {};
    const email = normalizeEmail(body.email);
    // Same answer for a malformed email, an unknown one and a wrong password
    if (!email || typeof body.password !== 'string' || body.password.length > PASSWORD_MAX) {
      return res.status(401).json({ error: WRONG });
    }
    const account = await accounts.authenticate(email, body.password);
    if (!account) return res.status(401).json({ error: WRONG });
    await rotateSession(req, res, store, secureCookies, { accountId: account.id, name: account.name, email: account.email });
    return res.json(await sessionView(req, store));
  });

  router.post('/signout', async (req, res) => {
    await rotateSession(req, res, store, secureCookies, {}, { fresh: true });
    res.json(await sessionView(req, store));
  });

  return router;
}

module.exports = { authRoutes };
