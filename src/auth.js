import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
export const MIN_PASSWORD = 10;

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 64);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

const DUMMY = `${'0'.repeat(32)}:${'0'.repeat(128)}`;

/** Does the same work when there is no such user, so timing does not reveal it. */
export async function checkPassword(password, stored) {
  const [salt, key] = (stored || DUMMY).split(':').map((part) => Buffer.from(part, 'hex'));
  const actual = await scryptAsync(password, salt, 64);
  return timingSafeEqual(actual, key) && Boolean(stored);
}

export function safeEqual(a, b) {
  const x = Buffer.from(sha256(String(a)));
  const y = Buffer.from(sha256(String(b)));
  return timingSafeEqual(x, y);
}

export function createSession(db, userId) {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions (token_hash, user_id, csrf, expires) VALUES (?, ?, ?, ?)')
    .run(sha256(token), userId, randomBytes(24).toString('base64url'), Date.now() + SESSION_MS);
  return { token, maxAge: SESSION_MS / 1000 };
}

export function readSession(db, token) {
  if (!token) return null;
  return db.prepare(`
    SELECT u.*, s.csrf, s.token_hash FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires > ? AND u.status = 'active'
  `).get(sha256(token), Date.now()) ?? null;
}

export const endSession = (db, tokenHash) =>
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);

export const endUserSessions = (db, userId, exceptHash = '') =>
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(userId, exceptHash);

/** Counts events per key in a fixed window, in memory. */
export class Limiter {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  /** Records one event; false when the key is over its limit. */
  take(key, now = Date.now()) {
    if (this.hits.size > 20_000) this.sweep(now);
    const entry = this.hits.get(key);
    if (!entry || entry.until <= now) {
      this.hits.set(key, { count: 1, until: now + this.windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.max;
  }

  clear(key) { this.hits.delete(key); }

  sweep(now = Date.now()) {
    for (const [key, entry] of this.hits) if (entry.until <= now) this.hits.delete(key);
  }
}
