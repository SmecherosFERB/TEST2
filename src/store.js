import { randomBytes } from 'node:crypto';
import { sha256 } from './auth.js';
import { getValue, setValue } from './db.js';
import { domainOf, lastDays, localDay, parseAmount, parseUrl, randomCode, slugify, startOfDaysAgo } from './util.js';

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
  if (userId) args.push(userId, userId);
  if (q) {
    where.push(`(${['name', 'url', 'slug', 'category', 'commission', 'description', 'notes']
      .map((c) => `s.${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    args.push(...Array(7).fill(like(q)));
  }
  if (status) { where.push('s.status = ?'); args.push(status); }
  if (category) { where.push('s.category = ?'); args.push(category); }
  if (clicked === 'yes') where.push('(c.total > 0 OR o.latest > 0)');
  if (clicked === 'no') where.push('c.total IS NULL AND o.latest IS NULL');
  return db.prepare(`
    SELECT s.*, COALESCE(c.total, 0) AS total, COALESCE(c.visitors, 0) AS visitors, COALESCE(c.latest, o.latest) AS last
    FROM sites s LEFT JOIN (
      SELECT site_id, COUNT(*) AS total, COUNT(DISTINCT visitor) AS visitors, MAX(ts) AS latest
      FROM clicks WHERE bot = 0 ${userId ? 'AND user_id = ?' : ''} GROUP BY site_id
    ) c ON c.site_id = s.id LEFT JOIN (
      SELECT site_id, MAX(last) AS latest FROM old_clicks ${userId ? 'WHERE user_id = ?' : ''} GROUP BY site_id
    ) o ON o.site_id = s.id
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

function clickWhere({ siteId, member, days, bots, beforeId }) {
  const where = ['1 = 1'];
  const args = [];
  if (!bots) where.push('c.bot = 0');
  if (siteId) { where.push('c.site_id = ?'); args.push(siteId); }
  if (member === 'public') where.push('c.user_id IS NULL');
  else if (member) { where.push('c.user_id = ?'); args.push(member); }
  if (days) { where.push('c.ts >= ?'); args.push(startOfDaysAgo(days)); }
  if (beforeId) { where.push('c.id < ?'); args.push(beforeId); }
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

export function recordClick(db, { siteId, userId, visitor, referrer, tag = '', device, bot, ts = Date.now() }) {
  return Number(db.prepare(`
    INSERT INTO clicks (site_id, user_id, ts, visitor, referrer, tag, device, bot) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(siteId, userId, ts, visitor, referrer, tag, device, bot ? 1 : 0).lastInsertRowid);
}

/** Deletes clicks older than `days` and keeps only how many there were and when the last one came. */
export function pruneClicks(db, days) {
  if (!(days > 0)) return;
  const before = startOfDaysAgo(days);
  if (!db.prepare('SELECT 1 FROM clicks WHERE ts < ? LIMIT 1').get(before)) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const kept = db.prepare(`
      SELECT site_id, user_id, SUM(total) AS total, MAX(last) AS last FROM (
        SELECT site_id, user_id, total, last FROM old_clicks
        UNION ALL
        SELECT site_id, user_id, COUNT(*), MAX(ts) FROM clicks WHERE bot = 0 AND ts < ? GROUP BY site_id, user_id
      ) GROUP BY site_id, user_id
    `).all(before);
    db.exec('DELETE FROM old_clicks');
    const insert = db.prepare('INSERT INTO old_clicks (site_id, user_id, total, last) VALUES (?, ?, ?, ?)');
    for (const row of kept) insert.run(row.site_id, row.user_id, row.total, row.last);
    db.prepare('DELETE FROM clicks WHERE ts < ?').run(before);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Clicks that were deleted for being too old: { total, last }. */
export const oldClicks = (db, column, id) => db.prepare(
  `SELECT COALESCE(SUM(total), 0) AS total, MAX(last) AS last FROM old_clicks WHERE ${column === 'user' ? 'user_id' : 'site_id'} = ?`,
).get(id);

/** Whether another site uses this short name, now or in links shared earlier. */
const slugTaken = (db, slug, ownId) => Boolean(db.prepare(
  'SELECT 1 FROM sites WHERE slug = ? AND id <> ? UNION ALL SELECT 1 FROM old_slugs WHERE slug = ? AND site_id <> ?',
).get(slug, ownId, slug, ownId));

export const siteBySlug = (db, slug) =>
  db.prepare('SELECT * FROM sites WHERE slug = ?').get(slug)
  ?? db.prepare('SELECT s.* FROM old_slugs o JOIN sites s ON s.id = o.site_id WHERE o.slug = ?').get(slug);

function freeSlug(db, wanted, ownId = 0) {
  const base = wanted || 'site';
  let slug = base;
  for (let n = 2; slugTaken(db, slug, ownId); n += 1) slug = `${base}-${n}`;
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
    ends_on: text('ends_on', 10),
  };
  const errors = {};
  const url = parseUrl(values.url);
  if (!values.url) errors.url = 'Paste your affiliate link.';
  else if (!url) errors.url = 'This is not a web address. It should look like https://shop.com/?ref=you';
  else {
    values.url = url;
    const same = ownId ? null : db.prepare('SELECT name FROM sites WHERE url = ?').get(url);
    if (same) errors.url = `This link is already added as “${same.name}”.`;
  }
  if (!values.name && url) values.name = domainOf(url);
  if (!values.name) errors.name = 'Give the site a name.';
  if (values.subid_param && !/^[\w.-]+$/.test(values.subid_param)) {
    errors.subid_param = 'Use only letters, numbers, dots, dashes and underscores.';
  }
  if (values.ends_on && (!/^\d{4}-\d{2}-\d{2}$/.test(values.ends_on) || Number.isNaN(Date.parse(values.ends_on)))) {
    errors.ends_on = 'Pick a date, or leave it empty.';
  } else if (values.ends_on && values.status === 'active' && values.ends_on < localDay(Date.now())) {
    errors.ends_on = 'This day has passed. Pick a later one, or leave it empty.';
  }
  if (values.slug && slugTaken(db, values.slug, ownId)) {
    errors.slug = 'Another site uses this short name, or used it before.';
  }
  return { values, errors };
}

const SITE_FIELDS = ['name', 'slug', 'url', 'category', 'commission', 'description', 'notes', 'subid_param', 'status', 'ends_on'];

export function addSite(db, values) {
  const now = Date.now();
  const row = { category: '', commission: '', description: '', notes: '', subid_param: '', status: 'active', ends_on: '', ...values };
  row.slug = freeSlug(db, row.slug || slugify(row.name));
  return Number(db.prepare(`
    INSERT INTO sites (${SITE_FIELDS.join(', ')}, postback_key, created_at, updated_at)
    VALUES (${SITE_FIELDS.map(() => '?').join(', ')}, ?, ?, ?)
  `).run(...SITE_FIELDS.map((f) => row[f]), randomCode(24), now, now).lastInsertRowid);
}

export function updateSite(db, id, values) {
  const before = db.prepare('SELECT slug FROM sites WHERE id = ?').get(id).slug;
  const row = { ...values, slug: freeSlug(db, values.slug || slugify(values.name), id) };
  if (row.slug !== before) {
    db.prepare('INSERT OR IGNORE INTO old_slugs (slug, site_id) VALUES (?, ?)').run(before, id);
    db.prepare('DELETE FROM old_slugs WHERE slug = ?').run(row.slug);
  }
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
  SELECT u.*, COALESCE(c.total, 0) AS total,
    COALESCE(c.last, (SELECT MAX(last) FROM old_clicks o WHERE o.user_id = u.id)) AS last
  FROM users u LEFT JOIN (
    SELECT user_id, COUNT(*) AS total, MAX(ts) AS last FROM clicks WHERE bot = 0 GROUP BY user_id
  ) c ON c.user_id = u.id
  WHERE u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\' OR u.code LIKE ? ESCAPE '\\'
  ORDER BY u.status = 'pending' DESC, u.name COLLATE NOCASE
`).all(like(q), like(q), like(q));

/** Pauses sites whose last day has passed. */
export const pauseEnded = (db, today) =>
  db.prepare("UPDATE sites SET status = 'paused', updated_at = ? WHERE status = 'active' AND ends_on <> '' AND ends_on < ?")
    .run(Date.now(), today);

/** Activating a site whose end date has passed also clears that date, or it would pause again. */
export function bulkSites(db, ids, action, category = '') {
  const run = {
    activate: "UPDATE sites SET status = 'active', ends_on = CASE WHEN ends_on < ? THEN '' ELSE ends_on END, updated_at = ? WHERE id = ?",
    pause: "UPDATE sites SET status = 'paused', updated_at = ? WHERE id = ?",
    category: 'UPDATE sites SET category = ?, updated_at = ? WHERE id = ?',
    delete: 'DELETE FROM sites WHERE id = ?',
  }[action];
  if (!run) return false;
  const statement = db.prepare(run);
  const before = { activate: [localDay(Date.now()), Date.now()], pause: [Date.now()], category: [category, Date.now()], delete: [] }[action];
  db.exec('BEGIN');
  try {
    for (const id of ids) statement.run(...before, id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return true;
}

// ---------- overview ----------

export function periodTotals(db, from, to) {
  const clicks = db.prepare('SELECT COUNT(*) AS clicks, COUNT(DISTINCT visitor) AS visitors FROM clicks WHERE bot = 0 AND ts >= ? AND ts < ?').get(from, to);
  const sales = db.prepare("SELECT COUNT(*) AS sales FROM sales WHERE status <> 'rejected' AND ts >= ? AND ts < ?").get(from, to);
  return { ...clicks, ...sales };
}

export function dailyTotals(db, days, userId = null) {
  const labels = lastDays(days);
  const rows = db.prepare(`
    SELECT date(ts / 1000, 'unixepoch', 'localtime') AS day, COUNT(*) AS n
    FROM clicks WHERE bot = 0 AND ts >= ? ${userId ? 'AND user_id = ?' : ''} GROUP BY day
  `).all(startOfDaysAgo(days), ...(userId ? [userId] : []));
  const byDay = new Map(rows.map((row) => [row.day, row.n]));
  return { labels, counts: labels.map((day) => byDay.get(day) ?? 0) };
}

const RANKS = {
  sites: ['s.name', 'c.site_id'],
  members: ["COALESCE(u.name, 'Public page')", 'c.user_id'],
  sources: ["CASE WHEN c.tag <> '' THEN c.tag WHEN c.referrer <> '' THEN c.referrer ELSE 'Direct' END", 'NULL'],
};

/** The top entries by clicks. `userId` limits it to one member. */
export function rank(db, kind, days, { userId = null, limit = 6 } = {}) {
  const [label, id] = RANKS[kind];
  return db.prepare(`
    SELECT ${label} AS label, ${id} AS id, COUNT(*) AS n ${CLICK_FROM}
    WHERE c.bot = 0 AND c.ts >= ? ${userId ? 'AND c.user_id = ?' : ''}
    GROUP BY ${kind === 'sources' ? 'label' : id} ORDER BY n DESC, label LIMIT ?
  `).all(...[startOfDaysAgo(days), userId, limit].filter((v) => v !== null));
}

export function attention(db) {
  const one = (sql, ...args) => db.prepare(sql).get(...args).n;
  return {
    members: one("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'"),
    sales: one("SELECT COUNT(*) AS n FROM sales WHERE status = 'pending'"),
    owed: new Set(balances(db).filter((row) => row.owed > 0).map((row) => row.user_id)).size,
    ending: db.prepare("SELECT id, name, ends_on FROM sites WHERE status = 'active' AND ends_on <> '' AND ends_on <= ? ORDER BY ends_on LIMIT 5").all(localDay(Date.now() + 7 * 86_400_000)),
    unclicked: one(`SELECT COUNT(*) AS n FROM sites s WHERE status = 'active' AND created_at < ?
      AND NOT EXISTS (SELECT 1 FROM clicks c WHERE c.site_id = s.id AND c.bot = 0)
      AND NOT EXISTS (SELECT 1 FROM old_clicks o WHERE o.site_id = s.id)`, Date.now() - 7 * 86_400_000),
  };
}

// ---------- sales ----------

export const SALE_STATUSES = ['pending', 'approved', 'rejected'];

function saleWhere({ siteId, member, days, status }) {
  const where = ['1 = 1'];
  const args = [];
  if (siteId) { where.push('x.site_id = ?'); args.push(siteId); }
  if (member === 'public') where.push('x.user_id IS NULL');
  else if (member) { where.push('x.user_id = ?'); args.push(member); }
  if (days) { where.push('x.ts >= ?'); args.push(startOfDaysAgo(days)); }
  if (status) { where.push('x.status = ?'); args.push(status); }
  return { sql: where.join(' AND '), args };
}

const SHARE = 'CAST(ROUND(x.amount * x.share / 100.0) AS INTEGER)';

export function listSales(db, filter, limit = 200) {
  const { sql, args } = saleWhere(filter);
  return db.prepare(`
    SELECT x.*, ${SHARE} AS member_amount, s.name AS site_name, u.name AS member_name
    FROM sales x JOIN sites s ON s.id = x.site_id LEFT JOIN users u ON u.id = x.user_id
    WHERE ${sql} ORDER BY x.ts DESC, x.id DESC LIMIT ?
  `).all(...args, limit);
}

/** One row per status and currency. Amounts in different currencies are never added together. */
export function sumSales(db, filter) {
  const { sql, args } = saleWhere(filter);
  return db.prepare(`
    SELECT x.status, x.currency, COUNT(*) AS n, SUM(x.amount) AS amount, SUM(${SHARE}) AS member_amount
    FROM sales x WHERE ${sql} GROUP BY x.status, x.currency ORDER BY x.currency
  `).all(...args);
}

/** Checks a sale typed in by an admin. Returns { values, row, errors }. */
export function readSale(db, body, own = null) {
  const text = (key, max) => (body.get(key) ?? '').trim().slice(0, max);
  const values = {
    site_id: Number(body.get('site_id')) || '',
    user_id: Number(body.get('user_id')) || '',
    amount: text('amount', 20),
    currency: text('currency', 3).toUpperCase(),
    date: text('date', 10),
    reference: text('reference', 100),
    status: SALE_STATUSES.includes(body.get('status')) ? body.get('status') : 'pending',
  };
  const errors = {};
  if (!db.prepare('SELECT 1 FROM sites WHERE id = ?').get(values.site_id)) errors.site_id = 'Pick the site that made the sale.';
  if (values.user_id && !db.prepare('SELECT 1 FROM users WHERE id = ?').get(values.user_id)) errors.user_id = 'Pick a member from the list.';
  const amount = parseAmount(values.amount);
  if (amount === null) errors.amount = 'Enter the commission as a number, like 12.50.';
  if (!/^[A-Z]{3}$/.test(values.currency)) errors.currency = 'Use a three-letter code, like EUR.';
  const noon = new Date(`${values.date}T12:00:00`).getTime();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.date) || Number.isNaN(noon)) errors.date = 'Pick a date.';
  else if (values.date > localDay(Date.now())) errors.date = 'The date cannot be in the future.';
  if (values.reference && !errors.site_id
    && db.prepare('SELECT 1 FROM sales WHERE site_id = ? AND reference = ? AND id <> ?').get(values.site_id, values.reference, own?.id ?? 0)) {
    errors.reference = 'A sale with this order number is already recorded for this site.';
  }
  // An unchanged day keeps the exact time the sale came in.
  const ts = own && localDay(own.ts) === values.date ? own.ts : Math.min(noon, Date.now());
  return { values, errors, row: { ...values, user_id: values.user_id || null, amount, ts } };
}

export function addSale(db, sale) {
  return Number(db.prepare(`
    INSERT INTO sales (site_id, user_id, click_id, ts, amount, currency, reference, status, share, origin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(sale.site_id, sale.user_id, sale.click_id ?? null, sale.ts, sale.amount, sale.currency, sale.reference, sale.status, sale.share, sale.origin).lastInsertRowid);
}

export function updateSale(db, id, sale) {
  db.prepare('UPDATE sales SET site_id = ?, user_id = ?, ts = ?, amount = ?, currency = ?, reference = ?, status = ? WHERE id = ?')
    .run(sale.site_id, sale.user_id, sale.ts, sale.amount, sale.currency, sale.reference, sale.status, id);
}

const NETWORK_STATUS = {
  approved: 'approved', confirmed: 'approved', paid: 'approved', accepted: 'approved',
  rejected: 'rejected', declined: 'rejected', cancelled: 'rejected', canceled: 'rejected', reversed: 'rejected', refunded: 'rejected',
};

/**
 * Records a sale reported by an affiliate network. The network's order number makes repeats safe:
 * a second report for the same order updates it. Returns an error text, or null when stored.
 */
export function recordPostback(db, site, params, { currency, share }) {
  const reference = (params.get('id') ?? '').trim().slice(0, 100);
  if (!reference) return 'Missing id: send the order or transaction number.';
  const known = db.prepare('SELECT * FROM sales WHERE site_id = ? AND reference = ?').get(site.id, reference);

  const amountText = (params.get('amount') ?? '').trim();
  const amount = amountText ? parseAmount(amountText) : known?.amount ?? null;
  if (amount === null) return 'Missing or invalid amount: send the commission, like 12.50.';
  const code = ((params.get('currency') ?? '').trim() || known?.currency || currency).toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) return 'Invalid currency: send a three-letter code, like EUR.';
  const statusText = (params.get('status') ?? '').trim().toLowerCase();
  const status = NETWORK_STATUS[statusText] ?? (statusText ? 'pending' : known?.status ?? 'pending');

  if (known) {
    db.prepare('UPDATE sales SET amount = ?, currency = ?, status = ? WHERE id = ?').run(amount, code, status, known.id);
    return null;
  }
  const [, memberCode, clickId] = /^([a-z0-9]+)-(\d+)$/.exec((params.get('subid') ?? '').trim()) ?? [];
  const click = clickId ? db.prepare('SELECT id, user_id FROM clicks WHERE id = ? AND site_id = ?').get(clickId, site.id) : null;
  // The click may already be deleted, and then the member code still says who shared the link.
  const userId = click ? click.user_id : memberCode ? db.prepare('SELECT id FROM users WHERE code = ?').get(memberCode)?.id ?? null : null;
  addSale(db, { site_id: site.id, user_id: userId, click_id: click?.id, ts: Date.now(), amount, currency: code, reference, status, share, origin: 'postback' });
  return null;
}

// ---------- payments to members ----------

/**
 * What each member earned from approved sales, was paid, and is still owed.
 * One row per member and currency. owed is negative after a paid sale is rejected.
 */
export function balances(db, userId = null) {
  const mine = userId ? 'AND user_id = ?' : '';
  return db.prepare(`
    SELECT user_id, currency, SUM(earned) AS earned, SUM(paid) AS paid, SUM(earned) - SUM(paid) AS owed FROM (
      SELECT x.user_id, x.currency, ${SHARE} AS earned, 0 AS paid FROM sales x
      WHERE x.status = 'approved' AND x.user_id IS NOT NULL ${mine}
      UNION ALL
      SELECT user_id, currency, 0, amount FROM payouts WHERE 1 = 1 ${mine}
    ) GROUP BY user_id, currency HAVING SUM(earned) > 0 OR SUM(paid) > 0 ORDER BY user_id, currency
  `).all(...(userId ? [userId, userId] : []));
}

export const listPayouts = (db, userId) =>
  db.prepare('SELECT * FROM payouts WHERE user_id = ? ORDER BY ts DESC, id DESC').all(userId);

/** Checks and stores a payment. Returns { values, errors }. */
export function addPayout(db, userId, body) {
  const text = (key, max) => (body.get(key) ?? '').trim().slice(0, max);
  const values = { amount: text('amount', 20), currency: text('currency', 3).toUpperCase(), note: text('note', 100) };
  const amount = parseAmount(values.amount);
  const errors = {};
  if (!amount) errors.amount = 'Enter the amount you paid, like 12.50.';
  if (!/^[A-Z]{3}$/.test(values.currency)) errors.currency = 'Use a three-letter code, like EUR.';
  if (!Object.keys(errors).length) {
    db.prepare('INSERT INTO payouts (user_id, ts, amount, currency, note) VALUES (?, ?, ?, ?, ?)')
      .run(userId, Date.now(), amount, values.currency, values.note);
  }
  return { values, errors };
}
