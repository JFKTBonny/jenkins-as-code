'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);

// scrypt with Node's defaults (N=2^14, r=8, p=1): about 16 MB and 50 ms per hash,
// which makes guessing expensive while a 128-character cap bounds the work.
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 64;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, KEY_LENGTH, SCRYPT);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [scheme, saltHex, keyHex] = String(stored).split('$');
  if (scheme !== 'scrypt' || !saltHex || keyHex?.length !== KEY_LENGTH * 2) return false;
  const key = await scrypt(password, Buffer.from(saltHex, 'hex'), KEY_LENGTH, SCRYPT);
  return crypto.timingSafeEqual(key, Buffer.from(keyHex, 'hex'));
}

// Checked against when the email is unknown, so "no such account" takes as
// long as "wrong password" and response times do not reveal who has an account.
let dummyHash;
async function burnTime(password) {
  dummyHash ??= await hashPassword('not-a-real-password');
  await verifyPassword(password, dummyHash);
}

/** Lower-cased, trimmed email if it looks like one; plain string checks, no backtracking regex. */
function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254 || /\s/.test(email)) return null;
  const parts = email.split('@');
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  const labels = domain.split('.');
  if (!local || local.length > 64 || labels.length < 2 || labels.some((l) => l === '')) return null;
  return email;
}

function validPassword(value) {
  return typeof value === 'string' && value.length >= PASSWORD_MIN && value.length <= PASSWORD_MAX;
}

function validName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name.length >= 1 && name.length <= 60 ? name : null;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS accounts (
    id            uuid        PRIMARY KEY,
    email         text        NOT NULL UNIQUE,
    name          text        NOT NULL,
    password_hash text        NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
  )`;
const INSERT = 'INSERT INTO accounts (id, email, name, password_hash) VALUES ($1, $2, $3, $4)';
const BY_EMAIL = 'SELECT id, email, name, password_hash FROM accounts WHERE email = $1';
const UNIQUE_VIOLATION = '23505';

/**
 * Shopper accounts in Postgres (database "gateway"). `pool` is a pg Pool, or
 * anything with the same query(text, values) method.
 */
function createAccounts(pool) {
  return {
    init: () => pool.query(SCHEMA),
    ping: () => pool.query('SELECT 1'),

    /** Returns the new account, or null when the email is already registered. */
    create: async ({ email, name, password }) => {
      const id = crypto.randomUUID();
      try {
        await pool.query(INSERT, [id, email, name, await hashPassword(password)]);
      } catch (err) {
        if (err.code === UNIQUE_VIOLATION) return null;
        throw err;
      }
      return { id, email, name };
    },

    /** Returns the account when email and password match, otherwise null (same timing either way). */
    authenticate: async (email, password) => {
      const { rows } = await pool.query(BY_EMAIL, [email]);
      if (rows.length === 0) {
        await burnTime(password);
        return null;
      }
      const row = rows[0];
      if (!(await verifyPassword(password, row.password_hash))) return null;
      return { id: row.id, email: row.email, name: row.name };
    },
  };
}

module.exports = {
  createAccounts,
  hashPassword,
  verifyPassword,
  normalizeEmail,
  validPassword,
  validName,
  PASSWORD_MIN,
  PASSWORD_MAX,
};
