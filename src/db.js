import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomCode } from './util.js';

export const DEFAULT_SETTINGS = {
  site_name: 'Linkdesk',
  tagline: 'Sites we use and recommend',
  disclosure: 'Links on this page are affiliate links. We may earn a commission if you buy, at no extra cost to you.',
  public_page: 'on',
  registration: 'approval', // open | approval | closed
  retention_days: '365', // 0 keeps clicks forever
  currency: 'EUR',
  member_share: '0', // percent of each commission shown to the member as theirs; 0 hides amounts
};

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      status TEXT NOT NULL CHECK (status IN ('active', 'pending', 'suspended')),
      code TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      csrf TEXT NOT NULL,
      expires INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sites (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      url TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      commission TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      subid_param TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- AUTOINCREMENT: click ids are sent to affiliate networks, so never reuse one.
    CREATE TABLE IF NOT EXISTS clicks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      ts INTEGER NOT NULL,
      visitor TEXT NOT NULL,
      referrer TEXT NOT NULL DEFAULT '',
      device TEXT NOT NULL DEFAULT '',
      bot INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS clicks_site ON clicks (site_id, ts);
    CREATE INDEX IF NOT EXISTS clicks_user ON clicks (user_id, ts);
    CREATE INDEX IF NOT EXISTS clicks_ts ON clicks (ts);
  `);
  migrate(db);
  return db;
}

/** Changes to the first version's tables, oldest first. Never edit a step that was released: add a new one. */
const STEPS = [
  (db) => {
    db.exec(`
      ALTER TABLE sites ADD COLUMN postback_key TEXT NOT NULL DEFAULT '';
      ALTER TABLE clicks ADD COLUMN tag TEXT NOT NULL DEFAULT '';

      -- amount is in hundredths. share is the member's percentage when the sale was made.
      -- click_id has no foreign key, because old clicks are deleted while sales are kept.
      CREATE TABLE sales (
        id INTEGER PRIMARY KEY,
        site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        click_id INTEGER,
        ts INTEGER NOT NULL,
        amount INTEGER NOT NULL,
        currency TEXT NOT NULL,
        reference TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        share INTEGER NOT NULL DEFAULT 0,
        origin TEXT NOT NULL CHECK (origin IN ('manual', 'postback'))
      );
      CREATE UNIQUE INDEX sales_reference ON sales (site_id, reference) WHERE reference <> '';
      CREATE INDEX sales_ts ON sales (ts);
      CREATE INDEX sales_user ON sales (user_id, ts);

      -- These hold everything the site and member lists count, so SQLite never reads the clicks themselves.
      CREATE INDEX clicks_site_totals ON clicks (site_id, bot, visitor, ts);
      CREATE INDEX clicks_user_totals ON clicks (user_id, bot, ts);
    `);
    const setKey = db.prepare('UPDATE sites SET postback_key = ? WHERE id = ?');
    for (const { id } of db.prepare('SELECT id FROM sites').all()) setKey.run(randomCode(24), id);
    db.exec('CREATE UNIQUE INDEX sites_postback ON sites (postback_key)');
  },
  // The last day of an offer, as YYYY-MM-DD in local time. Empty means it has no end.
  (db) => db.exec("ALTER TABLE sites ADD COLUMN ends_on TEXT NOT NULL DEFAULT ''"),
  // Short names a site had before, so links that were already shared keep working.
  (db) => db.exec('CREATE TABLE old_slugs (slug TEXT PRIMARY KEY, site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE)'),
  // Money the admin has paid to members. amount is in hundredths.
  (db) => db.exec(`
    CREATE TABLE payouts (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ts INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX payouts_user ON payouts (user_id, ts);
  `),
  // How many clicks were deleted for being too old, and the time of the last one,
  // so a link that was clicked long ago never shows up as never clicked.
  (db) => db.exec(`
    CREATE TABLE old_clicks (
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      total INTEGER NOT NULL,
      last INTEGER NOT NULL
    );
    CREATE INDEX old_clicks_site ON old_clicks (site_id);
    CREATE INDEX old_clicks_user ON old_clicks (user_id);
  `),
];

/** Brings an older database up to date. Each step runs once, tracked by user_version. */
function migrate(db) {
  const done = db.prepare('PRAGMA user_version').get().user_version;
  if (done > STEPS.length) throw new Error('This database was made by a newer version of Linkdesk. Update the app first.');
  for (let version = done; version < STEPS.length; version += 1) {
    db.exec('BEGIN IMMEDIATE');
    try {
      STEPS[version](db);
      db.exec(`PRAGMA user_version = ${version + 1}; COMMIT`);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export function getSettings(db) {
  const settings = { ...DEFAULT_SETTINGS };
  for (const { key, value } of db.prepare('SELECT key, value FROM settings').all()) {
    if (key in DEFAULT_SETTINGS) settings[key] = value;
  }
  return settings;
}

export function getValue(db, key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
}

export function setValue(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}
