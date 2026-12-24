import { randomBytes } from 'node:crypto';
import { sha256 } from './auth.js';
import { getValue, setValue } from './db.js';
import { domainOf, lastDays, localDay, parseUrl, randomCode, slugify, startOfDaysAgo } from './util.js';

const like = (text) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

const SITE_SORTS = {
  recent: 'last IS NULL, last DESC, s.name COLLATE NOCASE',
  clicks: 'total DESC, s.name COLLATE NOCASE',
  name: 's.name COLLATE NOCASE',
  newest: 's.created_at DESC, s.id DESC',
};

/** Sites with click totals. `userId` limits the totals to one member's clicks. */
export function listSites(db, { q = '', status = '', category = '', clicked = '', sort = 'recent', userId = null } = {}) {
  const where = [];
  const args = [];
  if (userId) args.push(userId);
  if (q) {
    where.push(`(${['name', 'url', 'slug', 'category', 'commission', 'description', 'notes']
      .map((c) => `s.${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    args.push(...Array(7).fill(like(q)));
  }
  if (status) { where.push('s.status = ?'); args.push(status); }
  if (category) { where.push('s.category = ?'); args.push(category); }
  if (clicked === 'yes') where.push('c.total > 0');
  if (clicked === 'no') where.push('c.total IS NULL');
  return db.prepare(`
    SELECT s.*, COALESCE(c.total, 0) AS total, COALESCE(c.visitors, 0) AS visitors, c.last AS last
    FROM sites s LEFT JOIN (
      SELECT site_id, COUNT(*) AS total, COUNT(DISTINCT visitor) AS visitors, MAX(ts) AS last
      FROM clicks WHERE bot = 0 ${userId ? 'AND user_id = ?' : ''} GROUP BY site_id
    ) c ON c.site_id = s.id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY ${SITE_SORTS[sort] ?? SITE_SORTS.recent}
  `).all(...args);
}

/** For the public page. Searches public fields only, so private notes never leak through results. */
export function publicSites(db, q = '') {
  const fields = ['name', 'category', 'description'];
  return db.prepare(`
    SELECT name, slug, url, category, description FROM sites s WHERE status = 'active'
    ${q ? `AND (${fields.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})` : ''}
    ORDER BY category = '', category COLLATE NOCASE, name COLLATE NOCASE
  `).all(...(q ? fields.map(() => like(q)) : []));
}

export const categories = (db) =>
  db.prepare("SELECT DISTINCT category FROM sites WHERE category <> '' ORDER BY category COLLATE NOCASE")
    .all().map((row) => row.category);

/** Clicks per day: Map(siteId -> number[]), oldest day first. */
export function dailyBySite(db, days, { siteId = null, userId = null } = {}) {
  const labels = lastDays(days);
  const index = new Map(labels.map((day, i) => [day, i]));
  const where = ['bot = 0', 'ts >= ?'];
  const args = [startOfDaysAgo(days)];
  if (siteId) { where.push('site_id = ?'); args.push(siteId); }
  if (userId) { where.push('user_id = ?'); args.push(userId); }
  const rows = db.prepare(`
    SELECT site_id, date(ts / 1000, 'unixepoch', 'localtime') AS day, COUNT(*) AS n
    FROM clicks WHERE ${where.join(' AND ')} GROUP BY site_id, day
  `).all(...args);
  const result = new Map();
  for (const { site_id, day, n } of rows) {
    if (!result.has(site_id)) result.set(site_id, Array(days).fill(0));
    if (index.has(day)) result.get(site_id)[index.get(day)] = n;
  }
  return { labels, get: (id) => result.get(id) ?? Array(days).fill(0) };
}

const CLICK_FROM = `FROM clicks c JOIN sites s ON s.id = c.site_id LEFT JOIN users u ON u.id = c.user_id`;

function clickWhere({ siteId, member, days, bots }) {
  const where = ['1 = 1'];
  const args = [];
  if (!bots) where.push('c.bot = 0');
  if (siteId) { where.push('c.site_id = ?'); args.push(siteId); }
  if (member === 'public') where.push('c.user_id IS NULL');
  else if (member) { where.push('c.user_id = ?'); args.push(member); }
  if (days) { where.push('c.ts >= ?'); args.push(startOfDaysAgo(days)); }
  return { sql: where.join(' AND '), args };
}

export function listClicks(db, filter, limit = 100, offset = 0) {
  const { sql, args } = clickWhere(filter);
  return db.prepare(`
    SELECT c.*, s.name AS site_name, u.name AS member_name ${CLICK_FROM}
    WHERE ${sql} ORDER BY c.id DESC LIMIT ? OFFSET ?
  `).all(...args, limit, offset);
}

export function countClicks(db, filter) {
  const { sql, args } = clickWhere(filter);
  return db.prepare(`SELECT COUNT(*) AS total, COUNT(DISTINCT c.visitor) AS visitors ${CLICK_FROM} WHERE ${sql}`).get(...args);
}

export const lastClickId = (db) => db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM clicks').get().id;

/**
 * Visitors are stored as a hash with a random salt that is replaced every day,
 * so repeat clicks can be spotted within a day but nobody can be identified later.
 */
export function visitorHash(db, ip, ua) {
  const today = localDay(Date.now());
  if (getValue(db, 'salt_day') !== today) {
    setValue(db, 'salt', randomBytes(32).toString('hex'));
    setValue(db, 'salt_day', today);
  }
  return sha256(`${getValue(db, 'salt')}|${ip}|${ua}`).slice(0, 20);
}

export function recordClick(db, { siteId, userId, visitor, referrer, device, bot, ts = Date.now() }) {
  return Number(db.prepare(`
    INSERT INTO clicks (site_id, user_id, ts, visitor, referrer, device, bot) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(siteId, userId, ts, visitor, referrer, device, bot ? 1 : 0).lastInsertRowid);
}

export function pruneClicks(db, days) {
  if (days > 0) db.prepare('DELETE FROM clicks WHERE ts < ?').run(startOfDaysAgo(days));
}

function freeSlug(db, wanted, ownId = 0) {
  const base = wanted || 'site';
  const taken = db.prepare('SELECT 1 FROM sites WHERE slug = ? AND id <> ?');
  let slug = base;
  for (let n = 2; taken.get(slug, ownId); n += 1) slug = `${base}-${n}`;
  return slug;
}

/** Checks a submitted site. Returns { values, errors }. */
export function readSite(db, body, ownId = 0) {
  const text = (key, max) => (body.get(key) ?? '').trim().slice(0, max);
  const values = {
    name: text('name', 120),
    url: text('url', 2000),
    slug: slugify(text('slug', 80)),
    category: text('category', 60),
    commission: text('commission', 80),
    description: text('description', 300),
    notes: text('notes', 2000),
    subid_param: text('subid_param', 40),
    status: body.get('status') === 'paused' ? 'paused' : 'active',
  };
  const errors = {};
  const url = parseUrl(values.url);
  if (!values.url) errors.url = 'Paste your affiliate link.';
  else if (!url) errors.url = 'This is not a web address. It should look like https://shop.com/?ref=you';
  else values.url = url;
  if (!values.name && url) values.name = domainOf(url);
  if (!values.name) errors.name = 'Give the site a name.';
  if (values.subid_param && !/^[\w.-]+$/.test(values.subid_param)) {
    errors.subid_param = 'Use only letters, numbers, dots, dashes and underscores.';
  }
  if (values.slug && db.prepare('SELECT 1 FROM sites WHERE slug = ? AND id <> ?').get(values.slug, ownId)) {
    errors.slug = 'Another site already uses this short name.';
  }
  return { values, errors };
}

const SITE_FIELDS = ['name', 'slug', 'url', 'category', 'commission', 'description', 'notes', 'subid_param', 'status'];

export function addSite(db, values) {
  const now = Date.now();
  const row = { category: '', commission: '', description: '', notes: '', subid_param: '', status: 'active', ...values };
  row.slug = freeSlug(db, row.slug || slugify(row.name));
  return Number(db.prepare(`
    INSERT INTO sites (${SITE_FIELDS.join(', ')}, created_at, updated_at)
    VALUES (${SITE_FIELDS.map(() => '?').join(', ')}, ?, ?)
  `).run(...SITE_FIELDS.map((f) => row[f]), now, now).lastInsertRowid);
}

export function updateSite(db, id, values) {
  const row = { ...values, slug: freeSlug(db, values.slug || slugify(values.name), id) };
  db.prepare(`UPDATE sites SET ${SITE_FIELDS.map((f) => `${f} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...SITE_FIELDS.map((f) => row[f]), Date.now(), id);
}

/**
 * Adds many sites at once, one per line: Name | Link | Category | Commission.
 * Tabs work too, so rows can be pasted from a spreadsheet. A line may be just a link.
 */
export function importSites(db, text) {
  const failed = [];
  let added = 0;
  const known = new Set(db.prepare('SELECT url FROM sites').all().map((row) => row.url));
  db.exec('BEGIN');
  try {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split(/\t|\|/).map((part) => part.trim());
      const first = parseUrl(parts[0]);
      const [name, link, category = '', commission = ''] =
        parts.length === 1 || (first && !parseUrl(parts[1] ?? '')) ? ['', ...parts] : parts;
      const url = parseUrl(link ?? '');
      if (!url) { failed.push({ line, reason: 'No valid link found' }); continue; }
      if (known.has(url)) { failed.push({ line, reason: 'This link is already added' }); continue; }
      addSite(db, {
        name: (name || domainOf(url)).slice(0, 120),
        url,
        category: category.slice(0, 60),
        commission: commission.slice(0, 80),
      });
      known.add(url);
      added += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { added, failed };
}

export function addUser(db, { email, name, password, role = 'member', status = 'active' }) {
  let code;
  do code = randomCode(6); while (db.prepare('SELECT 1 FROM users WHERE code = ?').get(code));
  return Number(db.prepare(`
    INSERT INTO users (email, name, password, role, status, code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(email, name, password, role, status, code, Date.now()).lastInsertRowid);
}

export const listUsers = (db, q = '') => db.prepare(`
  SELECT u.*, COALESCE(c.total, 0) AS total, c.last AS last
  FROM users u LEFT JOIN (
    SELECT user_id, COUNT(*) AS total, MAX(ts) AS last FROM clicks WHERE bot = 0 GROUP BY user_id
  ) c ON c.user_id = u.id
  WHERE u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\' OR u.code LIKE ? ESCAPE '\\'
  ORDER BY u.status = 'pending' DESC, u.name COLLATE NOCASE
`).all(like(q), like(q), like(q));
