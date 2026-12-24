import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createReadStream, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  Limiter, MIN_PASSWORD, checkPassword, createSession, endSession, endUserSessions,
  hashPassword, readSession, safeEqual,
} from './auth.js';
import { DEFAULT_SETTINGS, getSettings, openDb, setValue } from './db.js';
import * as store from './store.js';
import { addParam, cleanTag, csv, deviceOf, exactTime, isBot, localDay, parseAmount, randomCode, startOfDaysAgo } from './util.js';
import * as views from './views.js';

const PUBLIC_DIR = join(import.meta.dirname, '..', 'public');
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const MAX_BODY = 512 * 1024;
const PAGE_SIZE = 100;
const SITES_PER_PAGE = 50;
const CSV_BATCH = 5000;
const HOUR = 60 * 60 * 1000;

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

class HttpError extends Error {
  constructor(status, title, message) {
    super(message);
    this.status = status;
    this.title = title;
  }
}
const notFound = () => new HttpError(404, 'Page not found', 'Check the address, or go back to the start page.');

function loadAssets() {
  const files = new Map();
  const add = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) add(join(dir, entry.name), `${prefix}${entry.name}/`);
      else if (TYPES[extname(entry.name)]) {
        files.set(`${prefix}${entry.name}`, { type: TYPES[extname(entry.name)], data: readFileSync(join(dir, entry.name)) });
      }
    }
  };
  add(PUBLIC_DIR, '/assets/');
  const hash = createHash('sha256');
  for (const file of files.values()) hash.update(file.data);
  return { files, version: hash.digest('hex').slice(0, 10) };
}

export function createApp({ dbPath, baseUrl = '', trustProxy = false }) {
  const db = openDb(dbPath);
  const assets = loadAssets();
  const fixedBase = baseUrl.replace(/\/+$/, '');
  const loginPerAccount = new Limiter(8, 15 * 60 * 1000);
  const loginPerIp = new Limiter(40, 15 * 60 * 1000);
  const registerPerIp = new Limiter(10, HOUR);
  const clicksPerVisitor = new Limiter(60, 60 * 1000);

  const hasUsers = () => Boolean(db.prepare('SELECT 1 FROM users LIMIT 1').get());
  const setupToken = hasUsers() ? '' : randomCode(24);

  const prune = () => {
    store.pruneClicks(db, Number(getSettings(db).retention_days));
    db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
  };
  prune();

  let checkedDay = '';
  /** Runs with the first request of each day, so an ended offer never gets another click. */
  function closeEndedOffers() {
    const today = localDay(Date.now());
    if (today === checkedDay) return;
    store.pauseEnded(db, today);
    checkedDay = today;
  }

  const timer = setInterval(prune, HOUR);
  timer.unref();

  // ---------- request helpers ----------

  function clientIp(req) {
    const forwarded = trustProxy && req.headers['x-forwarded-for'];
    return forwarded ? forwarded.split(',').at(-1).trim() : req.socket.remoteAddress ?? '';
  }

  function baseOf(req) {
    if (fixedBase) return fixedBase;
    const secure = trustProxy && req.headers['x-forwarded-proto'] === 'https';
    const host = /^[\w.:[\]-]+$/.test(req.headers.host ?? '') ? req.headers.host : 'localhost';
    return `${secure ? 'https' : 'http'}://${host}`;
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw new HttpError(413, 'That is too much at once', 'Split it into smaller parts and try again.');
      chunks.push(chunk);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  }

  function send(ctx, status, body, headers = {}) {
    ctx.res.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...headers });
    ctx.res.end(ctx.req.method === 'HEAD' ? undefined : body);
  }
  const page = (ctx, content, status = 200) =>
    send(ctx, status, content.toString(), { 'Content-Type': 'text/html; charset=utf-8' });
  const redirect = (ctx, location, headers = {}) => send(ctx, 303, '', { Location: location, ...headers });

  /** Goes back to the list an action was started from, with its search and filters as they were. */
  function backTo(ctx, path, done) {
    let query = new URLSearchParams();
    try {
      const from = new URL(ctx.req.headers.referer);
      if (from.pathname === path) query = from.searchParams;
    } catch { /* no usable Referer: open the plain list */ }
    query.set('ok', done);
    return redirect(ctx, `${path}?${query}`);
  }

  function cookie(ctx, value, maxAge) {
    const secure = ctx.base.startsWith('https://') ? '; Secure' : '';
    return { 'Set-Cookie': `sid=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}` };
  }

  const homeFor = (user) => (user?.role === 'admin' ? '/admin/sites' : '/links');

  function findSite(id) {
    const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(id);
    if (!site) throw new HttpError(404, 'Site not found', 'It may have been deleted.');
    return site;
  }
  function findUser(id) {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!user) throw new HttpError(404, 'Member not found', 'Check the address and try again.');
    return user;
  }

  function readPerson(body, { needPassword = true, ownId = 0 } = {}) {
    const values = {
      name: (body.get('name') ?? '').trim().slice(0, 80),
      email: (body.get('email') ?? '').trim().toLowerCase().slice(0, 200),
    };
    const password = body.get('password') ?? '';
    const errors = {};
    if (!values.name) errors.name = 'Enter a name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) errors.email = 'Enter an email address, like ana@example.com.';
    else if (db.prepare('SELECT 1 FROM users WHERE email = ? AND id <> ?').get(values.email, ownId)) errors.email = 'An account with this email already exists.';
    if (needPassword) Object.assign(errors, passwordError(password));
    return { values, password, errors };
  }
  function passwordError(password, field = 'password') {
    if (password.length < MIN_PASSWORD) return { [field]: `Use at least ${MIN_PASSWORD} characters.` };
    if (password.length > 200) return { [field]: 'Use at most 200 characters.' };
    return {};
  }

  // ---------- link tracking ----------

  function go(ctx, slug, code) {
    const { req } = ctx;
    // A browser guessing ahead is not a click. Refusing makes it ask again on a real one.
    if (/prefetch|prerender/i.test(`${req.headers['sec-purpose'] ?? ''} ${req.headers.purpose ?? ''}`)) {
      return send(ctx, 503, '');
    }
    const site = store.siteBySlug(db, slug);
    const member = code ? db.prepare("SELECT * FROM users WHERE code = ? AND status = 'active'").get(code) : null;
    if (!site || (code && !member)) throw new HttpError(404, 'This link does not exist', 'It may have been removed or mistyped.');
    if (site.status !== 'active') throw new HttpError(410, 'This link is paused', 'The offer is not available right now.');

    const ua = String(req.headers['user-agent'] ?? '');
    const visitor = store.visitorHash(db, clientIp(req), ua);
    let clickId = 0;
    if (req.method === 'GET' && clicksPerVisitor.take(visitor)) {
      clickId = store.recordClick(db, {
        siteId: site.id,
        userId: member?.id ?? null,
        visitor,
        referrer: referrerHost(req.headers.referer),
        tag: cleanTag(ctx.query.get('s')),
        device: deviceOf(ua),
        bot: isBot(ua),
      });
    }
    const target = site.subid_param
      ? addParam(site.url, site.subid_param, `${member?.code ?? 'public'}-${clickId}`)
      : site.url;
    return send(ctx, 302, '', { Location: target, 'X-Robots-Tag': 'noindex, nofollow' });
  }

  function referrerHost(value) {
    try { return new URL(value).hostname.replace(/^www\./, '').slice(0, 200); } catch { return ''; }
  }

  // ---------- downloads ----------

  const csvHeaders = (name) => ({
    ...SECURITY_HEADERS, 'Cache-Control': 'no-store', 'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${name}-${localDay(Date.now())}.csv"`,
  });
  const sendCsv = (ctx, name, rows) => send(ctx, 200, `\uFEFF${csv(rows)}`, csvHeaders(name));

  /** Reads clicks in batches, so a long history neither fills the memory nor blocks other visitors. */
  async function* clickRows(filter) {
    yield `\uFEFF${csv([['Click ID', 'Time', 'Site', 'Member', 'Came from', 'Label', 'Device', 'Visitor', 'Bot']])}`;
    let beforeId = 0;
    for (;;) {
      const batch = store.listClicks(db, { ...filter, beforeId }, CSV_BATCH);
      if (batch.length) {
        yield csv(batch.map((c) => [c.id, exactTime(c.ts), c.site_name, c.member_name ?? 'Public page', c.referrer || 'Direct', c.tag, c.device, c.visitor, c.bot ? 'yes' : 'no']));
      }
      if (batch.length < CSV_BATCH) return;
      beforeId = batch.at(-1).id;
      await new Promise(setImmediate);
    }
  }

  async function sendBackup(ctx) {
    const dir = mkdtempSync(join(tmpdir(), 'linkdesk-'));
    const file = join(dir, 'backup.db');
    try {
      db.prepare('VACUUM INTO ?').run(file);
      ctx.res.writeHead(200, {
        ...SECURITY_HEADERS, 'Cache-Control': 'no-store', 'Content-Type': 'application/vnd.sqlite3',
        'Content-Disposition': `attachment; filename="linkdesk-${localDay(Date.now())}.db"`,
      });
      await pipeline(createReadStream(file), ctx.res);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---------- pages ----------

  /** Splits a list into pages and keeps the requested page within range. */
  function paginate(ctx, total, size) {
    const pages = Math.max(1, Math.ceil(total / size));
    const current = Math.min(pages, Math.max(1, Math.floor(Number(ctx.query.get('page'))) || 1));
    return { pages, current, offset: (current - 1) * size };
  }

  const saleFilter = (query) => ({
    ...filterOf(query),
    status: store.SALE_STATUSES.includes(query.get('status')) ? query.get('status') : '',
  });

  const siteNames = () => db.prepare('SELECT id, name FROM sites ORDER BY name COLLATE NOCASE').all();
  const memberNames = () => db.prepare('SELECT id, name FROM users ORDER BY name COLLATE NOCASE').all();

  function salePage(ctx, sale, { values, errors = {} } = {}, status = 200) {
    return page(ctx, views.adminSale(ctx, {
      sale, errors, sites: siteNames(), members: memberNames(),
      values: values ?? (sale
        ? { ...sale, amount: (sale.amount / 100).toFixed(2), date: localDay(sale.ts) }
        : { site_id: Number(ctx.query.get('site')) || '', currency: ctx.settings.currency, date: localDay(Date.now()), status: 'approved' }),
    }), status);
  }

  function findSale(id) {
    const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(id);
    if (!sale) throw new HttpError(404, 'Sale not found', 'It may have been deleted.');
    return sale;
  }

  const filterOf = (query) => {
    const member = query.get('member') ?? '';
    return {
      siteId: Number(query.get('site')) || null,
      member: member === 'public' ? 'public' : Number(member) || null,
      days: query.has('days') ? Number(query.get('days')) || 0 : 30,
      bots: query.get('bots') === '1',
    };
  };

  function sitesQuery(query) {
    const pick = (key, allowed, fallback = '') => (allowed.includes(query.get(key)) ? query.get(key) : fallback);
    return {
      q: (query.get('q') ?? '').trim().slice(0, 100),
      status: pick('status', ['active', 'paused']),
      category: query.get('category') ?? '',
      clicked: pick('clicked', ['yes', 'no']),
      sort: pick('sort', ['recent', 'clicks', 'name', 'newest'], 'recent'),
    };
  }

  function sitePage(ctx, site, form = {}, status = 200) {
    const filter = { siteId: site.id };
    const daily = store.dailyBySite(db, 30, { siteId: site.id });
    return page(ctx, views.adminSite(ctx, {
      site,
      values: form.values ?? site,
      errors: form.errors ?? {},
      categories: store.categories(db),
      totals: store.countClicks(db, filter),
      old: store.oldClicks(db, 'site', site.id),
      labels: daily.labels,
      counts: daily.get(site.id),
      recent: store.listClicks(db, filter, 10),
      sales: store.sumSales(db, filter),
    }), status);
  }

  const membersPage = (ctx, form = {}, status = 200) => {
    const q = (ctx.query.get('q') ?? '').trim().slice(0, 100);
    return page(ctx, views.adminMembers(ctx, { users: store.listUsers(db, q), balances: store.balances(db), q, values: {}, errors: {}, ...form }), status);
  };

  function memberPage(ctx, member, { values, payment, errors = {} } = {}, status = 200) {
    const filter = { member: member.id };
    return page(ctx, views.adminMember(ctx, {
      member, errors, values: values ?? member, payment,
      balance: store.balances(db, member.id),
      payouts: store.listPayouts(db, member.id),
      totals: store.countClicks(db, filter),
      old: store.oldClicks(db, 'user', member.id),
      daily: store.dailyTotals(db, 30, member.id),
      sites: store.rank(db, 'sites', 30, { userId: member.id }),
      sources: store.rank(db, 'sources', 30, { userId: member.id }),
      recent: store.listClicks(db, filter, 10),
      sales: store.sumSales(db, filter),
    }), status);
  }

  async function signIn(ctx, userId, location) {
    const { token, maxAge } = createSession(db, userId);
    return redirect(ctx, location, cookie(ctx, token, maxAge));
  }

  const routes = [
    ['GET', /^\/$/, null, (ctx) => {
      if (ctx.settings.public_page !== 'on') return redirect(ctx, ctx.user ? homeFor(ctx.user) : '/login');
      const q = (ctx.query.get('q') ?? '').trim().slice(0, 100);
      return page(ctx, views.publicPage(ctx, { sites: store.publicSites(db, q), q }));
    }],
    ['GET', /^\/go\/([a-z0-9-]+)(?:\/([a-z0-9]+))?$/, null, go],
    [['GET', 'POST'], /^\/postback\/([a-z0-9]{24})$/, null, (ctx, key) => {
      const reply = (status, text) => send(ctx, status, text, { 'Content-Type': 'text/plain; charset=utf-8' });
      if (ctx.req.method === 'HEAD') return reply(405, '');
      const site = db.prepare('SELECT id FROM sites WHERE postback_key = ?').get(key);
      if (!site) return reply(404, 'Unknown postback address.');
      const params = new URLSearchParams([...(ctx.body ?? []), ...ctx.query]);
      const error = store.recordPostback(db, site, params, { currency: ctx.settings.currency, share: Number(ctx.settings.member_share) });
      return error ? reply(400, error) : reply(200, 'OK');
    }],
    ['GET', /^\/robots\.txt$/, null, (ctx) =>
      send(ctx, 200, 'User-agent: *\nDisallow: /go/\nDisallow: /admin/\nDisallow: /postback/\n', { 'Content-Type': 'text/plain; charset=utf-8' })],
    ['GET', /^\/healthz$/, null, (ctx) => send(ctx, 200, 'ok', { 'Content-Type': 'text/plain' })],

    // ----- accounts -----
    ['GET', /^\/setup\/([a-z0-9]+)$/, null, (ctx, token) => {
      if (!setupToken || hasUsers() || !safeEqual(token, setupToken)) throw notFound();
      return page(ctx, views.setup(ctx, { values: {}, errors: {} }));
    }],
    ['POST', /^\/setup\/([a-z0-9]+)$/, null, async (ctx, token) => {
      if (!setupToken || hasUsers() || !safeEqual(token, setupToken)) throw notFound();
      const { values, password, errors } = readPerson(ctx.body);
      if (Object.keys(errors).length) return page(ctx, views.setup(ctx, { values, errors }), 422);
      const hash = await hashPassword(password);
      if (hasUsers()) throw notFound(); // someone finished setup while we were hashing
      return signIn(ctx, store.addUser(db, { ...values, password: hash, role: 'admin' }), '/admin/sites?ok=welcome');
    }],
    ['GET', /^\/login$/, null, (ctx) =>
      (ctx.user ? redirect(ctx, homeFor(ctx.user)) : page(ctx, views.login(ctx, { needsSetup: !hasUsers() })))],
    ['POST', /^\/login$/, null, async (ctx) => {
      const email = (ctx.body.get('email') ?? '').trim().toLowerCase().slice(0, 200);
      const password = (ctx.body.get('password') ?? '').slice(0, 200);
      const ip = clientIp(ctx.req);
      const key = `${ip}|${email}`;
      if (!loginPerIp.take(ip) || !loginPerAccount.take(key)) {
        return page(ctx, views.login(ctx, { email, error: 'Too many attempts. Wait 15 minutes, then try again.' }), 429);
      }
      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!(await checkPassword(password, user?.password))) {
        return page(ctx, views.login(ctx, { email, error: 'Email or password is wrong.' }), 401);
      }
      loginPerAccount.clear(key);
      if (user.status !== 'active') {
        const error = user.status === 'pending'
          ? 'Your account is waiting for approval by the admin.'
          : 'This account is suspended. Contact the admin.';
        return page(ctx, views.login(ctx, { email, error }), 403);
      }
      return signIn(ctx, user.id, homeFor(user));
    }],
    ['GET', /^\/join$/, null, (ctx) => {
      if (ctx.user) return redirect(ctx, homeFor(ctx.user));
      return page(ctx, views.join(ctx, { closed: ctx.settings.registration === 'closed' || !hasUsers(), values: {}, errors: {} }));
    }],
    ['POST', /^\/join$/, null, async (ctx) => {
      if (ctx.settings.registration === 'closed' || !hasUsers()) return redirect(ctx, '/join');
      const { values, password, errors } = readPerson(ctx.body);
      if (!Object.keys(errors).length && !registerPerIp.take(clientIp(ctx.req))) {
        errors.email = 'Too many new accounts from your network. Try again in an hour.';
      }
      if (Object.keys(errors).length) return page(ctx, views.join(ctx, { values, errors }), 422);
      const hash = await hashPassword(password);
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(values.email)) return redirect(ctx, '/login');
      const open = ctx.settings.registration === 'open';
      const id = store.addUser(db, { ...values, password: hash, status: open ? 'active' : 'pending' });
      return open ? signIn(ctx, id, '/links') : page(ctx, views.joinPending(ctx));
    }],
    ['POST', /^\/logout$/, 'member', (ctx) => {
      endSession(db, ctx.user.token_hash);
      return redirect(ctx, '/login', cookie(ctx, '', 0));
    }],
    ['GET', /^\/account$/, 'member', (ctx) => page(ctx, views.account(ctx, { errors: {} }))],
    ['POST', /^\/account$/, 'member', async (ctx) => {
      const name = (ctx.body.get('name') ?? '').trim().slice(0, 80);
      if (!name) return page(ctx, views.account(ctx, { errors: { name: 'Enter a name.' } }), 422);
      db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, ctx.user.id);
      return redirect(ctx, '/account?ok=saved');
    }],
    ['POST', /^\/account\/password$/, 'member', async (ctx) => {
      const next = ctx.body.get('password') ?? '';
      const errors = passwordError(next);
      if (!loginPerAccount.take(`change|${ctx.user.id}`)) errors.current = 'Too many attempts. Wait 15 minutes, then try again.';
      else if (!(await checkPassword((ctx.body.get('current') ?? '').slice(0, 200), ctx.user.password))) errors.current = 'This is not your current password.';
      if (Object.keys(errors).length) return page(ctx, views.account(ctx, { errors }), 422);
      db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(next), ctx.user.id);
      endUserSessions(db, ctx.user.id, ctx.user.token_hash);
      return redirect(ctx, '/account?ok=password');
    }],

    // ----- member -----
    ['GET', /^\/links$/, 'member', (ctx) => {
      const filter = { ...sitesQuery(ctx.query), status: 'active', userId: ctx.user.id };
      // Members never see private notes or the raw affiliate link, so search must not reveal them either.
      const q = filter.q.toLowerCase();
      const sites = store.listSites(db, { ...filter, q: '' })
        .filter((s) => !q || [s.name, s.category, s.description, s.commission].some((t) => t.toLowerCase().includes(q)));
      const pager = paginate(ctx, sites.length, SITES_PER_PAGE);
      const mine = { member: ctx.user.id };
      return page(ctx, views.memberLinks(ctx, {
        sites: sites.slice(pager.offset, pager.offset + SITES_PER_PAGE), pager,
        label: cleanTag(ctx.query.get('label')),
        sources: store.rank(db, 'sources', 30, { userId: ctx.user.id }),
        sales: store.sumSales(db, mine),
        latestSales: store.listSales(db, mine, 10),
        balance: store.balances(db, ctx.user.id),
        filter, categories: store.categories(db),
        daily: store.dailyBySite(db, 14, { userId: ctx.user.id }),
        totals: store.countClicks(db, { member: ctx.user.id }),
      }));
    }],

    // ----- admin: sites -----
    ['GET', /^\/admin$/, 'admin', (ctx) => redirect(ctx, '/admin/overview')],
    ['GET', /^\/admin\/overview$/, 'admin', (ctx) => {
      const days = [7, 30, 90].includes(Number(ctx.query.get('days'))) ? Number(ctx.query.get('days')) : 30;
      const from = startOfDaysAgo(days);
      const now = Date.now();
      return page(ctx, views.adminOverview(ctx, {
        days,
        totals: store.periodTotals(db, from, now + 1),
        before: store.periodTotals(db, startOfDaysAgo(days * 2), from),
        daily: store.dailyTotals(db, days),
        sales: store.sumSales(db, { days }),
        attention: store.attention(db),
        proxyIgnored: !trustProxy && Boolean(ctx.req.headers['x-forwarded-for']),
        sites: store.rank(db, 'sites', days),
        members: store.rank(db, 'members', days),
        sources: store.rank(db, 'sources', days),
      }));
    }],
    ['GET', /^\/admin\/sites$/, 'admin', (ctx) => {
      const filter = sitesQuery(ctx.query);
      const sites = store.listSites(db, filter);
      const pager = paginate(ctx, sites.length, SITES_PER_PAGE);
      return page(ctx, views.adminSites(ctx, {
        filter, pager,
        sites: sites.slice(pager.offset, pager.offset + SITES_PER_PAGE),
        found: sites.length,
        clicked: sites.filter((site) => site.last).length,
        siteCount: db.prepare('SELECT COUNT(*) AS n FROM sites').get().n,
        categories: store.categories(db),
        daily: store.dailyBySite(db, 14),
        lastClick: store.lastClickId(db),
      }));
    }],
    ['GET', /^\/admin\/sites\/new$/, 'admin', (ctx) =>
      page(ctx, views.adminNewSite(ctx, { values: {}, errors: {}, categories: store.categories(db) }))],
    ['POST', /^\/admin\/sites$/, 'admin', (ctx) => {
      const { values, errors } = store.readSite(db, ctx.body);
      if (Object.keys(errors).length) {
        return page(ctx, views.adminNewSite(ctx, { values, errors, categories: store.categories(db) }), 422);
      }
      store.addSite(db, values);
      return redirect(ctx, ctx.body.get('again') ? '/admin/sites/new?ok=added' : '/admin/sites?sort=newest&ok=added');
    }],
    ['GET', /^\/admin\/sites\.csv$/, 'admin', (ctx) => sendCsv(ctx, 'sites', [
      ['Name', 'Link', 'Category', 'Commission', 'Status', 'Last day', 'Tracked link', 'Clicks', 'Visitors', 'Last clicked'],
      ...store.listSites(db, sitesQuery(ctx.query)).map((s) => [s.name, s.url, s.category, s.commission, s.status, s.ends_on,
        `${ctx.base}/go/${s.slug}`, s.total, s.visitors, s.last ? exactTime(s.last) : 'Never']),
    ])],
    ['POST', /^\/admin\/sites\/bulk$/, 'admin', (ctx) => {
      const ids = ctx.body.getAll('id').map(Number).filter(Number.isInteger);
      const category = (ctx.body.get('category') ?? '').trim().slice(0, 60);
      if (!ids.length) return backTo(ctx, '/admin/sites', 'none');
      if (!store.bulkSites(db, ids, ctx.body.get('action'), category)) throw new HttpError(400, 'Unknown action', 'Go back and try again.');
      return backTo(ctx, '/admin/sites', 'bulk');
    }],
    ['GET', /^\/admin\/sites\/import$/, 'admin', (ctx) => page(ctx, views.adminImport(ctx, {}))],
    ['POST', /^\/admin\/sites\/import$/, 'admin', (ctx) => {
      const result = store.importSites(db, ctx.body.get('lines') ?? '');
      if (result.added && !result.failed.length) return redirect(ctx, '/admin/sites?sort=newest&ok=imported');
      return page(ctx, views.adminImport(ctx, result), result.added ? 200 : 422);
    }],
    ['GET', /^\/admin\/sites\/(\d+)$/, 'admin', (ctx, id) => sitePage(ctx, findSite(id))],
    ['POST', /^\/admin\/sites\/(\d+)$/, 'admin', (ctx, id) => {
      const site = findSite(id);
      const { values, errors } = store.readSite(db, ctx.body, site.id);
      if (Object.keys(errors).length) return sitePage(ctx, site, { values, errors }, 422);
      store.updateSite(db, site.id, values);
      return redirect(ctx, `/admin/sites/${site.id}?ok=saved`);
    }],
    ['POST', /^\/admin\/sites\/(\d+)\/status$/, 'admin', (ctx, id) => {
      const site = findSite(id);
      const status = ctx.body.get('status') === 'paused' ? 'paused' : 'active';
      store.bulkSites(db, [site.id], status === 'active' ? 'activate' : 'pause');
      if (ctx.req.headers.accept === 'application/json') return send(ctx, 200, JSON.stringify({ status }), { 'Content-Type': 'application/json' });
      return backTo(ctx, '/admin/sites', 'saved');
    }],
    ['POST', /^\/admin\/sites\/(\d+)\/delete$/, 'admin', (ctx, id) => {
      db.prepare('DELETE FROM sites WHERE id = ?').run(findSite(id).id);
      return redirect(ctx, '/admin/sites?ok=deleted');
    }],

    ['POST', /^\/admin\/sites\/(\d+)\/postback$/, 'admin', (ctx, id) => {
      db.prepare('UPDATE sites SET postback_key = ? WHERE id = ?').run(randomCode(24), findSite(id).id);
      return redirect(ctx, `/admin/sites/${id}?ok=postback`);
    }],

    // ----- admin: sales -----
    ['GET', /^\/admin\/sales$/, 'admin', (ctx) => {
      const filter = saleFilter(ctx.query);
      return page(ctx, views.adminSales(ctx, {
        filter, sales: store.listSales(db, filter), sums: store.sumSales(db, filter), sites: siteNames(), members: memberNames(),
      }));
    }],
    ['GET', /^\/admin\/sales\.csv$/, 'admin', (ctx) => sendCsv(ctx, 'sales', [
      ['Date', 'Site', 'Member', 'Order number', 'Commission', 'Currency', 'Member share %', 'Member amount', 'Status', 'Added', 'Click ID'],
      ...store.listSales(db, saleFilter(ctx.query), -1).map((x) => [exactTime(x.ts), x.site_name, x.member_name ?? '', x.reference,
        (x.amount / 100).toFixed(2), x.currency, x.share, (x.member_amount / 100).toFixed(2), x.status,
        x.origin === 'postback' ? 'automatically' : 'by hand', x.click_id]),
    ])],
    ['GET', /^\/admin\/sales\/new$/, 'admin', (ctx) => salePage(ctx, null)],
    ['POST', /^\/admin\/sales$/, 'admin', (ctx) => {
      const { values, errors, row } = store.readSale(db, ctx.body);
      if (Object.keys(errors).length) return salePage(ctx, null, { values, errors }, 422);
      store.addSale(db, { ...row, share: Number(ctx.settings.member_share), origin: 'manual' });
      return redirect(ctx, '/admin/sales?ok=sale');
    }],
    ['GET', /^\/admin\/sales\/(\d+)$/, 'admin', (ctx, id) => salePage(ctx, findSale(id))],
    ['POST', /^\/admin\/sales\/(\d+)$/, 'admin', (ctx, id) => {
      const sale = findSale(id);
      const { values, errors, row } = store.readSale(db, ctx.body, sale);
      if (Object.keys(errors).length) return salePage(ctx, sale, { values, errors }, 422);
      store.updateSale(db, sale.id, row);
      return redirect(ctx, '/admin/sales?ok=saved');
    }],
    ['POST', /^\/admin\/sales\/(\d+)\/status$/, 'admin', (ctx, id) => {
      const status = ctx.body.get('status');
      if (!store.SALE_STATUSES.includes(status)) throw new HttpError(400, 'Unknown status', 'Go back and try again.');
      db.prepare('UPDATE sales SET status = ? WHERE id = ?').run(status, findSale(id).id);
      return backTo(ctx, '/admin/sales', 'saved');
    }],
    ['POST', /^\/admin\/sales\/(\d+)\/delete$/, 'admin', (ctx, id) => {
      db.prepare('DELETE FROM sales WHERE id = ?').run(findSale(id).id);
      return backTo(ctx, '/admin/sales', 'saledeleted');
    }],

    // ----- admin: clicks -----
    ['GET', /^\/admin\/pulse$/, 'admin', (ctx) => {
      const since = Number(ctx.query.get('since')) || 0;
      const sites = db.prepare('SELECT DISTINCT site_id FROM clicks WHERE id > ? AND bot = 0').all(since).map((row) => row.site_id);
      const fresh = db.prepare('SELECT COUNT(*) AS n FROM clicks WHERE id > ? AND bot = 0').get(since).n;
      return send(ctx, 200, JSON.stringify({ last: store.lastClickId(db), fresh, sites }), { 'Content-Type': 'application/json' });
    }],
    ['GET', /^\/admin\/clicks$/, 'admin', (ctx) => {
      const filter = filterOf(ctx.query);
      const totals = store.countClicks(db, filter);
      const pager = paginate(ctx, totals.total, PAGE_SIZE);
      return page(ctx, views.adminClicks(ctx, {
        filter, totals, pager,
        clicks: store.listClicks(db, filter, PAGE_SIZE, pager.offset),
        sites: siteNames(),
        members: memberNames(),
        lastClick: store.lastClickId(db),
      }));
    }],
    ['GET', /^\/admin\/clicks\.csv$/, 'admin', async (ctx) => {
      ctx.res.writeHead(200, csvHeaders('clicks'));
      if (ctx.req.method === 'HEAD') { ctx.res.end(); return; }
      await pipeline(clickRows(filterOf(ctx.query)), ctx.res);
    }],

    // ----- admin: members -----
    ['GET', /^\/admin\/members$/, 'admin', (ctx) => membersPage(ctx)],
    ['POST', /^\/admin\/members$/, 'admin', async (ctx) => {
      const { values, password, errors } = readPerson(ctx.body);
      const role = ctx.body.get('role') === 'admin' ? 'admin' : 'member';
      if (Object.keys(errors).length) return membersPage(ctx, { values: { ...values, role }, errors }, 422);
      store.addUser(db, { ...values, password: await hashPassword(password), role });
      return redirect(ctx, '/admin/members?ok=member');
    }],
    ['GET', /^\/admin\/members\/(\d+)$/, 'admin', (ctx, id) => memberPage(ctx, findUser(id))],
    ['POST', /^\/admin\/members\/(\d+)$/, 'admin', async (ctx, id) => {
      const user = findUser(id);
      const action = ctx.body.get('action');
      const own = `/admin/members/${user.id}`;
      // Approving from the list stays on the list; everything else happens on the member's page.
      const done = (code) => backTo(ctx, ctx.body.get('from') === 'list' ? '/admin/members' : own, code);
      if (action === 'pay') {
        const { values, errors } = store.addPayout(db, user.id, ctx.body);
        if (Object.keys(errors).length) return memberPage(ctx, user, { payment: values, errors }, 422);
        return done('paid');
      }
      if (action === 'unpay') {
        db.prepare('DELETE FROM payouts WHERE id = ? AND user_id = ?').run(Number(ctx.body.get('payout')) || 0, user.id);
        return done('unpaid');
      }
      // An admin cannot lock themselves out, so there is always at least one working admin.
      if (user.id === ctx.user.id) return done('self');
      if (action === 'edit') {
        const { values, errors } = readPerson(ctx.body, { needPassword: false, ownId: user.id });
        if (Object.keys(errors).length) return memberPage(ctx, user, { values, errors }, 422);
        db.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').run(values.name, values.email, user.id);
        return done('saved');
      }
      if (action === 'password') {
        const password = ctx.body.get('password') ?? '';
        const errors = passwordError(password);
        if (errors.password) return memberPage(ctx, user, { errors }, 422);
        db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(password), user.id);
        endUserSessions(db, user.id);
        return done('password');
      }
      if (action === 'delete') {
        db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
        return redirect(ctx, '/admin/members?ok=memberdeleted');
      }
      const change = { activate: ['status', 'active'], suspend: ['status', 'suspended'], promote: ['role', 'admin'], demote: ['role', 'member'] }[action];
      if (!change) throw new HttpError(400, 'Unknown action', 'Go back and try again.');
      db.prepare(`UPDATE users SET ${change[0]} = ? WHERE id = ?`).run(change[1], user.id);
      if (action === 'suspend') endUserSessions(db, user.id);
      return done('saved');
    }],

    // ----- admin: settings -----
    ['GET', /^\/admin\/settings$/, 'admin', (ctx) => page(ctx, views.adminSettings(ctx, { values: ctx.settings, errors: {} }))],
    ['POST', /^\/admin\/settings$/, 'admin', (ctx) => {
      const text = (key, max) => (ctx.body.get(key) ?? '').trim().slice(0, max);
      const values = {
        site_name: text('site_name', 60),
        tagline: text('tagline', 140),
        disclosure: text('disclosure', 500),
        public_page: ctx.body.get('public_page') === 'on' ? 'on' : 'off',
        registration: ['open', 'approval', 'closed'].includes(ctx.body.get('registration')) ? ctx.body.get('registration') : DEFAULT_SETTINGS.registration,
        retention_days: text('retention_days', 5),
        currency: text('currency', 3).toUpperCase(),
        member_share: text('member_share', 5),
      };
      const share = parseAmount(values.member_share || '0');
      const errors = {};
      if (!/^[A-Z]{3}$/.test(values.currency)) errors.currency = 'Use a three-letter code, like EUR.';
      if (share === null || share % 100 || share > 10_000) errors.member_share = 'Enter a whole number from 0 to 100.';
      else values.member_share = String(share / 100);
      if (!values.site_name) errors.site_name = 'Give your site a name.';
      if (!values.disclosure) errors.disclosure = 'Keep a short notice. Most affiliate programs, and EU and US rules, require one.';
      if (!['30', '90', '365', '730', '0'].includes(values.retention_days)) errors.retention_days = 'Pick one of the options.';
      if (Object.keys(errors).length) return page(ctx, views.adminSettings(ctx, { values, errors }), 422);
      for (const [key, value] of Object.entries(values)) setValue(db, key, value);
      prune();
      return redirect(ctx, '/admin/settings?ok=saved');
    }],
    ['POST', /^\/admin\/backup$/, 'admin', sendBackup],
  ];

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url, 'http://internal'); } catch { res.writeHead(400).end(); return; }
    const { pathname } = url;

    const asset = assets.files.get(pathname);
    if (asset && ['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': asset.type, 'Cache-Control': 'public, max-age=31536000, immutable' });
      res.end(req.method === 'HEAD' ? undefined : asset.data);
      return;
    }

    const token = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
    const ctx = {
      req, res, query: url.searchParams, pathname, base: baseOf(req),
      settings: getSettings(db), user: readSession(db, token), assetVersion: assets.version,
    };
    try {
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      closeEndedOffers();
      const route = routes.find(([methods, pattern]) => methods.includes(method) && pattern.test(pathname));
      if (!route) throw notFound();
      const [, pattern, guard, handler] = route;
      if (method === 'POST') {
        const origin = req.headers['sec-fetch-site'];
        if (origin && !['same-origin', 'none'].includes(origin)) throw new HttpError(403, 'Request blocked', 'It came from another website.');
        ctx.body = await readBody(req);
      }
      if (guard && !ctx.user) { redirect(ctx, '/login'); return; }
      if (guard === 'admin' && ctx.user.role !== 'admin') throw new HttpError(403, 'Admins only', 'Your account cannot open this page.');
      if (guard && method === 'POST' && !safeEqual(ctx.body.get('csrf') ?? '', ctx.user.csrf)) {
        throw new HttpError(403, 'This form expired', 'Go back, reload the page and try again.');
      }
      await handler(ctx, ...pattern.exec(pathname).slice(1));
    } catch (error) {
      const clientLeft = error.code === 'ERR_STREAM_PREMATURE_CLOSE' || error.code === 'ECONNRESET';
      if (!(error instanceof HttpError) && !clientLeft) console.error(error);
      if (res.headersSent) { res.destroy(); return; }
      const known = error instanceof HttpError
        ? error
        : new HttpError(500, 'Something broke on our side', 'Try again. If it keeps happening, check the server log.');
      page(ctx, views.message(ctx, known.title, known.message), known.status);
    }
  }

  const server = createServer((req, res) => {
    // Only reached when even the error page cannot be made, such as when the disk is full.
    handle(req, res).catch((error) => { console.error(error); res.destroy(); });
  });
  server.on('close', () => { clearInterval(timer); db.close(); });
  return { server, db, setupPath: setupToken ? `/setup/${setupToken}` : '' };
}
