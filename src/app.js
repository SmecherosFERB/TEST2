import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import {
  Limiter, MIN_PASSWORD, checkPassword, createSession, endSession, endUserSessions,
  hashPassword, readSession, safeEqual,
} from './auth.js';
import { DEFAULT_SETTINGS, getSettings, openDb, setValue } from './db.js';
import * as store from './store.js';
import { addParam, csv, deviceOf, exactTime, isBot, randomCode } from './util.js';
import * as views from './views.js';

const PUBLIC_DIR = join(import.meta.dirname, '..', 'public');
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const MAX_BODY = 512 * 1024;
const PAGE_SIZE = 100;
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

  function readPerson(body, { needPassword = true } = {}) {
    const values = {
      name: (body.get('name') ?? '').trim().slice(0, 80),
      email: (body.get('email') ?? '').trim().toLowerCase().slice(0, 200),
    };
    const password = body.get('password') ?? '';
    const errors = {};
    if (!values.name) errors.name = 'Enter a name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) errors.email = 'Enter an email address, like ana@example.com.';
    else if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(values.email)) errors.email = 'An account with this email already exists.';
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
    const site = db.prepare('SELECT * FROM sites WHERE slug = ?').get(slug);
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
    try { return new URL(value).hostname.slice(0, 200); } catch { return ''; }
  }

  // ---------- pages ----------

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
      labels: daily.labels,
      counts: daily.get(site.id),
      recent: store.listClicks(db, filter, 10),
    }), status);
  }

  const membersPage = (ctx, form = {}, status = 200) => {
    const q = (ctx.query.get('q') ?? '').trim().slice(0, 100);
    return page(ctx, views.adminMembers(ctx, { users: store.listUsers(db, q), q, values: {}, errors: {}, ...form }), status);
  };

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
      return page(ctx, views.memberLinks(ctx, {
        sites, filter, categories: store.categories(db),
        daily: store.dailyBySite(db, 14, { userId: ctx.user.id }),
        totals: store.countClicks(db, { member: ctx.user.id }),
      }));
    }],

    // ----- admin: sites -----
    ['GET', /^\/admin$/, 'admin', (ctx) => redirect(ctx, '/admin/sites')],
    ['GET', /^\/admin\/sites$/, 'admin', (ctx) => {
      const filter = sitesQuery(ctx.query);
      return page(ctx, views.adminSites(ctx, {
        filter,
        sites: store.listSites(db, filter),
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
      db.prepare('UPDATE sites SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), site.id);
      if (ctx.req.headers.accept === 'application/json') return send(ctx, 200, JSON.stringify({ status }), { 'Content-Type': 'application/json' });
      return redirect(ctx, '/admin/sites?ok=saved');
    }],
    ['POST', /^\/admin\/sites\/(\d+)\/delete$/, 'admin', (ctx, id) => {
      db.prepare('DELETE FROM sites WHERE id = ?').run(findSite(id).id);
      return redirect(ctx, '/admin/sites?ok=deleted');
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
      const pages = Math.max(1, Math.ceil(totals.total / PAGE_SIZE));
      const current = Math.min(pages, Math.max(1, Math.floor(Number(ctx.query.get('page'))) || 1));
      return page(ctx, views.adminClicks(ctx, {
        filter, totals, pages, current,
        clicks: store.listClicks(db, filter, PAGE_SIZE, (current - 1) * PAGE_SIZE),
        sites: db.prepare('SELECT id, name FROM sites ORDER BY name COLLATE NOCASE').all(),
        members: db.prepare('SELECT id, name FROM users ORDER BY name COLLATE NOCASE').all(),
        lastClick: store.lastClickId(db),
      }));
    }],
    ['GET', /^\/admin\/clicks\.csv$/, 'admin', (ctx) => {
      const rows = store.listClicks(db, filterOf(ctx.query), 1_000_000);
      const body = csv([
        ['Click ID', 'Time', 'Site', 'Member', 'Came from', 'Device', 'Visitor', 'Bot'],
        ...rows.map((c) => [c.id, exactTime(c.ts), c.site_name, c.member_name ?? 'Public page', c.referrer || 'Direct', c.device, c.visitor, c.bot ? 'yes' : 'no']),
      ]);
      return send(ctx, 200, `\uFEFF${body}`, {
        'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="clicks.csv"',
      });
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
    ['POST', /^\/admin\/members\/(\d+)$/, 'admin', async (ctx, id) => {
      const user = findUser(id);
      const action = ctx.body.get('action');
      // An admin cannot lock themselves out, so there is always at least one working admin.
      if (user.id === ctx.user.id) return redirect(ctx, '/admin/members?ok=self');
      if (action === 'password') {
        const password = ctx.body.get('password') ?? '';
        const error = passwordError(password).password;
        if (error) return membersPage(ctx, { rowError: { id: user.id, message: error } }, 422);
        db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(password), user.id);
        endUserSessions(db, user.id);
        return redirect(ctx, '/admin/members?ok=password');
      }
      const change = { activate: ['status', 'active'], suspend: ['status', 'suspended'], promote: ['role', 'admin'], demote: ['role', 'member'] }[action];
      if (!change) throw new HttpError(400, 'Unknown action', 'Go back and try again.');
      db.prepare(`UPDATE users SET ${change[0]} = ? WHERE id = ?`).run(change[1], user.id);
      if (action === 'suspend') endUserSessions(db, user.id);
      return redirect(ctx, '/admin/members?ok=saved');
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
      };
      const errors = {};
      if (!values.site_name) errors.site_name = 'Give your site a name.';
      if (!values.disclosure) errors.disclosure = 'Keep a short notice. Most affiliate programs, and EU and US rules, require one.';
      if (!['30', '90', '365', '730', '0'].includes(values.retention_days)) errors.retention_days = 'Pick one of the options.';
      if (Object.keys(errors).length) return page(ctx, views.adminSettings(ctx, { values, errors }), 422);
      for (const [key, value] of Object.entries(values)) setValue(db, key, value);
      prune();
      return redirect(ctx, '/admin/settings?ok=saved');
    }],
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
      const route = routes.find(([m, pattern]) => m === method && pattern.test(pathname));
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
      if (res.headersSent) { res.destroy(); return; }
      if (!(error instanceof HttpError)) console.error(error);
      const known = error instanceof HttpError
        ? error
        : new HttpError(500, 'Something broke on our side', 'Try again. If it keeps happening, check the server log.');
      page(ctx, views.message(ctx, known.title, known.message), known.status);
    }
  }

  const server = createServer(handle);
  server.on('close', () => { clearInterval(timer); db.close(); });
  return { server, db, setupPath: setupToken ? `/setup/${setupToken}` : '' };
}
