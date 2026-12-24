import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { balances, pauseEnded, pruneClicks } from '../src/store.js';
import { addParam, cleanTag, csv, html, isBot, localDay, parseAmount, parseUrl, relativeTime } from '../src/util.js';

const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0 Safari/537.36';
let app;
let base;

class Client {
  cookie = '';
  async get(path, headers = {}) { return this.#send(path, { headers }); }
  async post(path, data = {}, headers = {}) {
    const body = new URLSearchParams({ csrf: await this.csrf(), ...data });
    return this.#send(path, { method: 'POST', body, headers });
  }
  async csrf() {
    if (!this.cookie) return '';
    return /name="csrf" value="([^"]+)"/.exec(await (await this.get('/account')).text())?.[1] ?? '';
  }
  async #send(path, options) {
    const res = await fetch(base + path, {
      ...options, redirect: 'manual', headers: { 'User-Agent': BROWSER, Cookie: this.cookie, ...options.headers },
    });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    return res;
  }
}

const admin = new Client();
const member = new Client();
const visitor = new Client();
const PASSWORD = 'long-enough-1';
const siteRow = (name) => app.db.prepare('SELECT * FROM sites WHERE name = ?').get(name);
const userRow = (email) => app.db.prepare('SELECT * FROM users WHERE email = ?').get(email);
const clicksOf = (id) => app.db.prepare('SELECT * FROM clicks WHERE site_id = ? ORDER BY id').all(id);

before(async () => {
  app = createApp({ dbPath: ':memory:' });
  await new Promise((resolve) => { app.server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => { app.server.close(); app.server.closeAllConnections(); });

test('setup needs the secret link and works once', async () => {
  const details = { name: 'Boss', email: 'boss@example.com', password: PASSWORD };
  assert.equal((await visitor.post('/setup/wrong', details)).status, 404);
  assert.equal((await visitor.post('/join', details)).status, 303);
  assert.equal(userRow('boss@example.com'), undefined, 'nobody can join before there is an admin');
  assert.equal((await admin.post(app.setupPath, { ...details, password: 'short' })).status, 422);
  assert.equal((await admin.post(app.setupPath, details)).headers.get('location'), '/admin/sites?ok=welcome');
  assert.equal(userRow('boss@example.com').role, 'admin');
  assert.equal((await visitor.post(app.setupPath, { ...details, email: 'x@example.com' })).status, 404);
});

test('admin adds a site and a click on its link is recorded', async () => {
  assert.equal((await admin.post('/admin/sites', { name: 'Shop', url: 'shop.example.com/a?ref=me%20x', category: 'Tech' })).status, 303);
  const site = siteRow('Shop');
  assert.equal(site.slug, 'shop');
  assert.match(await (await admin.get('/admin/sites')).text(), /Never clicked/);

  const res = await visitor.get('/go/shop', { Referer: 'https://blog.example.org/post?private=1' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), 'https://shop.example.com/a?ref=me%20x');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const [click] = clicksOf(site.id);
  assert.equal(click.referrer, 'blog.example.org');
  assert.equal(click.user_id, null);
  assert.equal(click.device, 'Computer');
  assert.equal(click.bot, 0);

  const page = await (await admin.get('/admin/sites')).text();
  assert.doesNotMatch(page, /Never clicked/);
  assert.match(page, /just now/);
  const pulse = await (await admin.get('/admin/pulse?since=0')).json();
  assert.deepEqual([pulse.fresh, pulse.sites], [1, [site.id]]);
});

test('bots, prefetches and HEAD requests do not count as clicks', async () => {
  const { id } = siteRow('Shop');
  const before = clicksOf(id).length;
  assert.equal((await visitor.get('/go/shop', { 'Sec-Purpose': 'prefetch' })).status, 503);
  await fetch(`${base}/go/shop`, { method: 'HEAD', redirect: 'manual', headers: { 'User-Agent': BROWSER } });
  assert.equal(clicksOf(id).length, before);
  await visitor.get('/go/shop', { 'User-Agent': 'Googlebot/2.1' });
  assert.equal(clicksOf(id).at(-1).bot, 1);
  assert.match(await (await admin.get(`/admin/clicks?site=${id}`)).text(), /1 click from 1 visitor/);
  assert.match(await (await admin.get(`/admin/clicks?site=${id}&bots=1`)).text(), /2 clicks from 2 visitors/);
});

test('one visitor flooding a link is still redirected but stops being counted', async () => {
  await admin.post('/admin/sites', { name: 'Flood', url: 'https://flood.example.com' });
  const headers = { 'User-Agent': `${BROWSER} flood` };
  for (let i = 0; i < 65; i += 1) assert.equal((await visitor.get('/go/flood', headers)).status, 302);
  assert.equal(clicksOf(siteRow('Flood').id).length, 60);
});

test('only http and https links are accepted', async () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,x', 'ftp://a.example.com', 'not a link', '']) {
    assert.equal((await admin.post('/admin/sites', { name: 'Bad', url })).status, 422, url);
  }
  assert.equal(siteRow('Bad'), undefined);
});

test('joining waits for approval, then the member gets a personal link', async () => {
  const details = { name: 'Ana', email: 'Ana@Example.com', password: PASSWORD };
  assert.match(await (await member.post('/join', details)).text(), /waiting for approval/);
  assert.equal((await member.post('/login', details)).status, 403);
  const ana = userRow('ana@example.com');
  await admin.post(`/admin/members/${ana.id}`, { action: 'activate' });
  assert.equal((await member.post('/login', details)).headers.get('location'), '/links');

  await admin.post(`/admin/sites/${siteRow('Shop').id}`, { name: 'Shop', url: 'https://shop.example.com/?a=1#top', slug: 'shop', subid_param: 'subid', notes: 'secret-note' });
  const page = await (await member.get('/links')).text();
  assert.ok(page.includes(`${base}/go/shop/${ana.code}`));
  assert.ok(!page.includes('secret-note') && !page.includes('?a=1'), 'private fields stay private');
  assert.match(await (await member.get('/links?q=secret-note')).text(), /Nothing matches/);

  const res = await visitor.get(`/go/shop/${ana.code}`);
  const click = clicksOf(siteRow('Shop').id).at(-1);
  assert.equal(click.user_id, ana.id);
  assert.equal(res.headers.get('location'), `https://shop.example.com/?a=1&subid=${ana.code}-${click.id}#top`);
  assert.match(await (await member.get('/links')).text(), /clicked 1 time\./);
});

test('labels tell a member’s posts apart', async () => {
  const ana = userRow('ana@example.com');
  assert.ok((await (await member.get('/links?label=my%20story!')).text()).includes(`/go/shop/${ana.code}?s=my-story"`));
  const res = await visitor.get(`/go/shop/${ana.code}?s=my-story`);
  assert.ok(!res.headers.get('location').includes('my-story'), 'the label stays with us');
  assert.equal(clicksOf(siteRow('Shop').id).at(-1).tag, 'my-story');
  assert.match(await (await member.get('/links')).text(), /my-story/);
});

test('affiliate programs report sales through the postback address', async () => {
  const site = siteRow('Shop');
  const ana = userRow('ana@example.com');
  const sales = () => app.db.prepare('SELECT * FROM sales ORDER BY id').all();
  const report = (query, key = site.postback_key) => fetch(`${base}/postback/${key}?${new URLSearchParams(query)}`);
  const click = clicksOf(site.id).at(-1);
  assert.equal(click.user_id, ana.id);

  assert.equal((await report({ id: 'A1', amount: '12.50' }, 'a'.repeat(24))).status, 404);
  assert.equal((await report({ amount: '12.50' })).status, 400);
  assert.equal((await report({ id: 'A1' })).status, 400);
  assert.equal((await report({ id: 'A1', amount: '-5' })).status, 400);
  assert.equal((await report({ id: 'A1', amount: '5', currency: 'EURO' })).status, 400);
  assert.equal((await fetch(`${base}/postback/${site.postback_key}?id=A1&amount=5`, { method: 'HEAD' })).status, 405);
  assert.equal(sales().length, 0);

  assert.equal((await report({ id: 'A1', amount: '12.50', currency: 'usd', subid: `${ana.code}-${click.id}` })).status, 200);
  assert.deepEqual([sales()[0].user_id, sales()[0].click_id, sales()[0].amount, sales()[0].currency, sales()[0].status], [ana.id, click.id, 1250, 'USD', 'pending']);

  await report({ id: 'A1', status: 'Approved' });
  assert.deepEqual([sales().length, sales()[0].amount, sales()[0].status], [1, 1250, 'approved'], 'a repeat updates the same sale');
  await report({ id: 'A1', status: 'reversed', amount: '0' });
  assert.deepEqual([sales()[0].amount, sales()[0].status], [0, 'rejected']);

  // A click ID from another site must not credit that click, but the member code still counts.
  const other = app.db.prepare('SELECT * FROM clicks WHERE site_id <> ? LIMIT 1').get(site.id);
  await report({ id: 'A2', amount: '1', subid: `${ana.code}-${other.id}` });
  assert.deepEqual([sales()[1].click_id, sales()[1].user_id, sales()[1].currency], [null, ana.id, 'EUR']);

  const form = await fetch(`${base}/postback/${site.postback_key}`, { method: 'POST', body: new URLSearchParams({ id: 'A3', amount: '3,40', status: 'paid' }) });
  assert.equal(form.status, 200);
  assert.deepEqual([sales()[2].amount, sales()[2].status, sales()[2].user_id], [340, 'approved', null]);

  await admin.post(`/admin/sites/${site.id}/postback`);
  assert.equal((await report({ id: 'A4', amount: '1' })).status, 404, 'the old address stops working');
});

test('admins add, change and delete sales by hand', async () => {
  const site = siteRow('Shop');
  const ana = userRow('ana@example.com');
  const sale = { site_id: site.id, user_id: ana.id, amount: '1,234.50', currency: 'eur', date: '2026-01-15', reference: 'H1', status: 'approved' };
  const find = () => app.db.prepare("SELECT * FROM sales WHERE reference = 'H1'").get();
  for (const bad of [{ amount: 'ten' }, { date: '2999-01-01' }, { date: '' }, { site_id: '' }, { user_id: '9999' }, { currency: 'E' }, { reference: 'A2' }]) {
    assert.equal((await admin.post('/admin/sales', { ...sale, ...bad })).status, 422, JSON.stringify(bad));
  }
  assert.equal((await admin.post('/admin/sales', sale)).status, 303);
  assert.equal(find().amount, 123450);
  assert.match(await (await admin.get('/admin/sales?days=0')).text(), /€1,234\.50/);
  assert.doesNotMatch(await (await member.get('/links')).text(), /1,234/, 'no amounts while the member share is 0');

  await admin.post(`/admin/sales/${find().id}`, { ...sale, amount: '10' });
  assert.equal(find().amount, 1000);
  const back = async (referer) => (await admin.post(`/admin/sales/${find().id}/status`, { status: 'rejected' }, { Referer: referer })).headers.get('location');
  assert.equal(await back(`${base}/admin/sales?status=pending&ok=x`), '/admin/sales?status=pending&ok=saved', 'filters survive');
  assert.equal(await back('https://evil.example.com/x?a=1'), '/admin/sales?ok=saved');
  assert.equal(find().status, 'rejected');
  assert.match(await (await admin.get('/admin/sales.csv?days=0')).text(), /H1,10\.00,EUR/);
  await admin.post(`/admin/sales/${find().id}/delete`);
  assert.equal(find(), undefined);
});

test('members see their share, fixed when the sale was made', async () => {
  const settings = { site_name: 'Linkdesk', tagline: 'T', disclosure: 'Ads.', public_page: 'on', registration: 'approval', retention_days: '365', currency: 'EUR' };
  assert.equal((await admin.post('/admin/settings', { ...settings, member_share: '101' })).status, 422);
  await admin.post('/admin/settings', { ...settings, member_share: '40' });
  await admin.post('/admin/sales', { site_id: siteRow('Shop').id, user_id: userRow('ana@example.com').id, amount: '99.99', currency: 'EUR', date: '2026-02-01', status: 'approved' });
  await admin.post('/admin/settings', { ...settings, member_share: '10' });
  const page = await (await member.get('/links')).text();
  assert.match(page, /€40\.00/);
  assert.doesNotMatch(page, /99\.99/, 'the full commission stays private');
});

test('payments to members are tracked until nothing is owed', async () => {
  const ana = userRow('ana@example.com');
  const own = `/admin/members/${ana.id}`;
  const text = async (client, path) => (await client.get(path)).text();
  const balance = () => balances(app.db, ana.id).map((row) => [row.currency, row.earned, row.paid, row.owed]);
  assert.deepEqual(balance(), [['EUR', 4000, 0, 4000]]);
  assert.match(await text(admin, own), /To be paid: €40\.00/);
  assert.match(await text(admin, '/admin/overview'), /with money still to be paid/);

  for (const bad of [{ amount: '0' }, { amount: 'x' }, { amount: '-3' }, { currency: 'E' }]) {
    assert.equal((await admin.post(own, { action: 'pay', amount: '5', currency: 'EUR', ...bad })).status, 422, JSON.stringify(bad));
  }
  await admin.post(own, { action: 'pay', amount: '15,50', currency: 'eur', note: 'Bank' });
  assert.deepEqual(balance(), [['EUR', 4000, 1550, 2450]]);
  const seen = await text(member, '/links');
  assert.match(seen, /Paid to you so far: €15\.50\. Still to be paid: €24\.50/);

  await admin.post(own, { action: 'pay', amount: '30', currency: 'EUR' });
  assert.match(await text(admin, own), /Paid €5\.50 more than earned/);
  const last = app.db.prepare('SELECT MAX(id) AS id FROM payouts').get().id;
  await admin.post('/admin/members/1', { action: 'unpay', payout: last });
  assert.equal(balance()[0][2], 4550, 'only through the member it belongs to');
  await admin.post(own, { action: 'unpay', payout: last });
  assert.equal(balance()[0][2], 1550);
  assert.equal((await member.post(own, { action: 'pay', amount: '5', currency: 'EUR' })).status, 403);
});

test('members cannot reach or change anything in the admin area', async () => {
  const { id } = siteRow('Shop');
  for (const path of ['/admin/sites', `/admin/sites/${id}`, '/admin/clicks', '/admin/clicks.csv', '/admin/members', '/admin/members/1', '/admin/settings', '/admin/pulse', '/admin/overview', '/admin/sales', '/admin/sales.csv', '/admin/sites.csv']) {
    assert.equal((await member.get(path)).status, 403, path);
    assert.equal((await visitor.get(path)).headers.get('location'), '/login', path);
  }
  assert.equal((await member.post(`/admin/sites/${id}/delete`)).status, 403);
  assert.equal((await member.post(`/admin/members/${userRow('ana@example.com').id}`, { action: 'promote' })).status, 403);
  assert.equal((await member.post('/admin/sites/bulk', { id, action: 'delete' })).status, 403);
  assert.equal((await member.post('/admin/backup')).status, 403);
  assert.ok(siteRow('Shop'));
  assert.equal(userRow('ana@example.com').role, 'member');
});

test('forms need a valid token and must come from this site', async () => {
  const { id } = siteRow('Shop');
  assert.equal((await admin.post(`/admin/sites/${id}/delete`, { csrf: 'nope' })).status, 403);
  assert.equal((await admin.post(`/admin/sites/${id}/delete`, {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.ok(siteRow('Shop'));
});

test('search and filters find sites', async () => {
  const count = async (query) => ((await (await admin.get(`/admin/sites?${query}`)).text()).match(/data-site=/g) ?? []).length;
  await admin.post('/admin/sites', { name: '100% Wool', url: 'https://wool.example.com', category: 'Clothes' });
  assert.equal(await count('q=wool'), 1);
  assert.equal(await count('q=secret-note'), 1);
  assert.equal(await count('q=100%25'), 1);
  assert.equal(await count('q=%25%25'), 0, 'percent signs are plain text');
  assert.equal(await count('clicked=no'), 1);
  assert.equal(await count('category=Clothes&clicked=yes'), 0);
});

test('adding many sites reports the lines it could not use', async () => {
  const lines = 'One | https://one.example.com/?r=1 | Books | 4%\nTwo\thttps://two.example.com\tBooks\nhttps://three.example.com/x\nfour.example.com | Garden\nrubbish line\nhttps://three.example.com/x';
  const page = await (await admin.post('/admin/sites/import', { lines })).text();
  assert.match(page, /4 sites added/);
  assert.match(page, /2 lines could not be added/);
  assert.deepEqual([siteRow('One').category, siteRow('One').commission, siteRow('Two').category], ['Books', '4%', 'Books']);
  assert.ok(siteRow('three.example.com'));
  assert.equal(siteRow('four.example.com').category, 'Garden');
});

test('a paused site stops working and leaves the public page', async () => {
  const one = siteRow('One');
  assert.match(await (await visitor.get('/')).text(), /\/go\/one"/);
  const res = await admin.post(`/admin/sites/${one.id}/status`, { status: 'paused' }, { Accept: 'application/json' });
  assert.deepEqual(await res.json(), { status: 'paused' });
  assert.equal((await visitor.get('/go/one')).status, 410);
  assert.equal(clicksOf(one.id).length, 0);
  assert.doesNotMatch(await (await visitor.get('/')).text(), /\/go\/one"/);
});

test('names are escaped everywhere they appear', async () => {
  const name = '<script>alert(1)</script>"';
  await admin.post('/admin/sites', { name, url: 'https://xss.example.com', description: name, slug: 'xss' });
  await visitor.get('/go/xss');
  for (const [who, path] of [[visitor, '/'], [member, '/links'], [admin, '/admin/sites'], [admin, '/admin/clicks'], [admin, `/admin/sites/${siteRow(name).id}`], [visitor, `/?q=${encodeURIComponent(name)}zz`]]) {
    assert.ok(!(await (await who.get(path)).text()).includes('<script>alert'), path);
  }
});

test('settings change the public page, joining and click history', async () => {
  const save = (data) => admin.post('/admin/settings', { site_name: 'My Picks', tagline: 'Good things', disclosure: 'Ads.', public_page: 'on', registration: 'closed', retention_days: '30', currency: 'EUR', member_share: '0', ...data });
  app.db.prepare('UPDATE clicks SET ts = ? WHERE id = 1').run(Date.now() - 40 * 86_400_000);
  assert.equal((await save({ disclosure: '' })).status, 422);
  assert.ok(app.db.prepare('SELECT 1 FROM clicks WHERE id = 1').get());
  await save();
  assert.equal(app.db.prepare('SELECT 1 FROM clicks WHERE id = 1').get(), undefined);
  const page = await (await visitor.get('/')).text();
  assert.match(page, /Good things/);
  assert.match(page, /My Picks/);
  assert.match(await (await visitor.get('/join')).text(), /Joining is closed/);
  await visitor.post('/join', { name: 'Z', email: 'z@example.com', password: PASSWORD });
  assert.equal(userRow('z@example.com'), undefined);
  await save({ public_page: '' });
  assert.equal((await visitor.get('/')).headers.get('location'), '/login');
});

test('suspending a member logs them out and stops their links', async () => {
  const ana = userRow('ana@example.com');
  assert.equal((await member.get('/links')).status, 200);
  await admin.post(`/admin/members/${ana.id}`, { action: 'suspend' });
  assert.equal((await member.get('/links')).headers.get('location'), '/login');
  assert.equal((await visitor.get(`/go/shop/${ana.code}`)).status, 404);
  const boss = userRow('boss@example.com');
  await admin.post(`/admin/members/${boss.id}`, { action: 'suspend' });
  assert.equal(userRow('boss@example.com').status, 'active', 'admins cannot lock themselves out');
});

test('deleting a member keeps their clicks without a name', async () => {
  const ana = userRow('ana@example.com');
  const count = () => app.db.prepare('SELECT COUNT(*) AS n FROM clicks').get().n;
  const before = count();
  await admin.post(`/admin/members/${ana.id}`, { action: 'delete' });
  assert.equal(userRow('ana@example.com'), undefined);
  assert.equal(count(), before);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM clicks WHERE user_id = ?').get(ana.id).n, 0);
  assert.equal((await admin.get('/admin/sales?days=0')).status, 200);
});

test('repeated wrong passwords are blocked', async () => {
  const guess = () => new Client().post('/login', { email: 'boss@example.com', password: 'wrong-password' });
  for (let i = 0; i < 8; i += 1) assert.equal((await guess()).status, 401);
  assert.equal((await guess()).status, 429);
});

test('clicks export as CSV', async () => {
  const res = await admin.get('/admin/clicks.csv?days=0');
  assert.match(res.headers.get('content-type'), /text\/csv/);
  const lines = (await res.text()).trim().split('\r\n');
  assert.match(lines[0], /Click ID,Time,Site,Member/);
  assert.ok(lines.length > 60);
});

test('deleting a site removes its clicks', async () => {
  const { id } = siteRow('Flood');
  await admin.post(`/admin/sites/${id}/delete`);
  assert.equal(siteRow('Flood'), undefined);
  assert.equal(clicksOf(id).length, 0);
  assert.equal((await visitor.get('/go/flood')).status, 404);
});

test('several sites change at once', async () => {
  const ids = ['Two', 'four.example.com'].map((name) => siteRow(name).id);
  const bulk = async (action, extra = {}) => {
    const body = new URLSearchParams({ csrf: await admin.csrf(), action, ...extra });
    ids.forEach((id) => body.append('id', id));
    return fetch(`${base}/admin/sites/bulk`, { method: 'POST', body, redirect: 'manual', headers: { Cookie: admin.cookie } });
  };
  await bulk('pause');
  assert.deepEqual([siteRow('Two').status, siteRow('four.example.com').status, siteRow('Shop').status], ['paused', 'paused', 'active']);
  await bulk('category', { category: 'Home' });
  assert.equal(siteRow('Two').category, 'Home');
  assert.equal((await bulk('explode')).status, 400);
  await bulk('delete');
  assert.equal(siteRow('Two'), undefined);
  assert.ok(siteRow('Shop'));
});

test('the same link is not added twice', async () => {
  const res = await admin.post('/admin/sites', { name: 'Copy', url: siteRow('Shop').url });
  assert.equal(res.status, 422);
  assert.match(await res.text(), /already added as “Shop”/);
});

test('links that were already shared survive a new short name', async () => {
  const save = (name, slug) => admin.post(`/admin/sites/${siteRow(name).id}`, { name, url: `https://${name.toLowerCase()}.example.com`, slug });
  await admin.post('/admin/sites', { name: 'Before', url: 'https://before.example.com' });
  await admin.post('/admin/sites', { name: 'Rival', url: 'https://rival.example.com' });
  await save('Before', 'after');
  const old = await visitor.get('/go/before');
  assert.equal(old.status, 302);
  assert.equal(old.headers.get('location'), 'https://before.example.com/');
  assert.equal((await visitor.get('/go/after')).status, 302);

  assert.equal((await save('Rival', 'before')).status, 422, 'another site cannot take over a shared link');
  await admin.post('/admin/sites', { name: 'Before', url: 'https://second.example.com' });
  assert.equal(app.db.prepare("SELECT slug FROM sites WHERE url = 'https://second.example.com/'").get().slug, 'before-2');
  app.db.prepare("DELETE FROM sites WHERE url = 'https://second.example.com/'").run();

  assert.equal((await save('Before', 'before')).status, 303, 'a site can go back to its own old name');
  assert.equal((await visitor.get('/go/after')).status, 302);
  await admin.post(`/admin/sites/${siteRow('Before').id}/delete`);
  assert.equal((await visitor.get('/go/after')).status, 404);
});

test('a link clicked long ago never looks unclicked', async () => {
  await admin.post('/admin/sites', { name: 'Veteran', url: 'https://veteran.example.com' });
  const { id } = siteRow('Veteran');
  const add = (days, bot = 0) => app.db.prepare("INSERT INTO clicks (site_id, user_id, ts, visitor, bot) VALUES (?, 1, ?, 'v', ?)").run(id, Date.now() - days * 86_400_000, bot);
  add(500); add(450); add(480, 1);
  pruneClicks(app.db, 365);
  add(400);
  pruneClicks(app.db, 365);
  pruneClicks(app.db, 365);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM clicks WHERE site_id = ?').get(id).n, 0);
  assert.deepEqual({ ...app.db.prepare('SELECT total, user_id FROM old_clicks WHERE site_id = ?').get(id) }, { total: 3, user_id: 1 });
  const last = localDay(Date.now() - 400 * 86_400_000);
  assert.match(await (await admin.get(`/admin/sites/${id}`)).text(), new RegExp(`No recent clicks\\. 3 older clicks no longer listed, the last on ${last}`));
  assert.match(await (await admin.get('/admin/sites?clicked=yes&q=veteran')).text(), /data-site/);
  assert.doesNotMatch(await (await admin.get('/admin/sites?clicked=no&q=veteran')).text(), /data-site/);
  assert.match(await (await admin.get('/admin/members/1')).text(), /3 older clicks/);
});

test('an offer pauses itself after its last day', async () => {
  const day = (offset) => localDay(Date.now() + offset * 86_400_000);
  assert.equal((await admin.post('/admin/sites', { name: 'Past', url: 'https://past.example.com', ends_on: day(-1) })).status, 422);
  assert.equal((await admin.post('/admin/sites', { name: 'Past', url: 'https://past.example.com', ends_on: '2026-99-99' })).status, 422);
  await admin.post('/admin/sites', { name: 'Promo', url: 'https://promo.example.com', ends_on: day(0) });
  assert.equal((await visitor.get('/go/promo')).status, 302, 'the last day still counts');
  assert.match(await (await admin.get('/admin/overview')).text(), /Promo<\/a> ends today/);

  pauseEnded(app.db, day(1));
  assert.equal((await visitor.get('/go/promo')).status, 410);
  app.db.prepare("UPDATE sites SET ends_on = ? WHERE name = 'Promo'").run(day(-1));
  await admin.post(`/admin/sites/${siteRow('Promo').id}/status`, { status: 'active' });
  assert.deepEqual([siteRow('Promo').status, siteRow('Promo').ends_on], ['active', ''], 'activating again removes the old date');
});

test('admins correct a member’s name and email', async () => {
  await admin.post('/admin/members', { name: 'Dan', email: 'dna@example.com', password: PASSWORD });
  const { id } = userRow('dna@example.com');
  assert.equal((await admin.post(`/admin/members/${id}`, { action: 'edit', name: 'Dan', email: 'boss@example.com' })).status, 422);
  await admin.post(`/admin/members/${id}`, { action: 'edit', name: 'Dan P', email: 'Dan@example.com' });
  assert.equal(userRow('dan@example.com').name, 'Dan P');
  assert.match(await (await admin.get(`/admin/members/${id}`)).text(), /No clicks yet/);
  assert.equal((await admin.post(`/admin/members/${id}`, { action: 'password', password: 'short' })).status, 422);
  assert.equal((await admin.get('/admin/members/99999')).status, 404);
});

test('overview, long lists and downloads work', async () => {
  assert.match(await (await admin.get('/admin/overview', { 'X-Forwarded-For': '1.2.3.4' })).text(), /TRUST_PROXY=1/);
  for (const days of [7, 30, 90, 'x']) assert.equal((await admin.get(`/admin/overview?days=${days}`)).status, 200);
  await admin.post('/admin/sites/import', { lines: Array.from({ length: 60 }, (_, i) => `Bulk ${String(i).padStart(2, '0')} | https://bulk${i}.example.com`).join('\n') });
  const rows = async (page) => ((await (await admin.get(`/admin/sites?q=Bulk&sort=name&page=${page}`)).text()).match(/data-site="/g) ?? []).length;
  assert.deepEqual([await rows(1), await rows(2), await rows(99)], [50, 10, 10]);
  assert.equal((await (await admin.get('/admin/sites.csv?q=Bulk')).text()).trim().split('\r\n').length, 61);

  const backup = Buffer.from(await (await admin.post('/admin/backup')).arrayBuffer());
  const dir = mkdtempSync(join(tmpdir(), 'linkdesk-test-'));
  writeFileSync(join(dir, 'b.db'), backup);
  const copy = new DatabaseSync(join(dir, 'b.db'));
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM sites').get().n, app.db.prepare('SELECT COUNT(*) AS n FROM sites').get().n);
  copy.close();
  rmSync(dir, { recursive: true });
});

test('a database from the first version is upgraded without losing anything', () => {
  const dir = mkdtempSync(join(tmpdir(), 'linkdesk-test-'));
  const path = join(dir, 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, code TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
    CREATE TABLE sites (id INTEGER PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, url TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', commission TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', subid_param TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE clicks (id INTEGER PRIMARY KEY AUTOINCREMENT, site_id INTEGER NOT NULL, user_id INTEGER, ts INTEGER NOT NULL, visitor TEXT NOT NULL, referrer TEXT NOT NULL DEFAULT '', device TEXT NOT NULL DEFAULT '', bot INTEGER NOT NULL DEFAULT 0);
    INSERT INTO sites (name, slug, url, created_at, updated_at) VALUES ('A', 'a', 'https://a.example.com/', 1, 1), ('B', 'b', 'https://b.example.com/', 1, 1);
    INSERT INTO clicks (site_id, ts, visitor) VALUES (1, 1, 'v');
  `);
  old.close();
  for (let start = 0; start < 2; start += 1) {
    const db = openDb(path);
    const keys = db.prepare('SELECT postback_key FROM sites').all().map((row) => row.postback_key);
    assert.equal(new Set(keys).size, 2);
    assert.ok(keys.every((key) => key.length === 24));
    assert.equal(db.prepare('SELECT tag FROM clicks').get().tag, '');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sales').get().n, 0);
    db.close();
  }
  const newer = new DatabaseSync(path);
  newer.exec('PRAGMA user_version = 99');
  newer.close();
  assert.throws(() => openDb(path), /newer version/);
  rmSync(dir, { recursive: true });
});

test('helpers', () => {
  assert.deepEqual(['12.5', '12,50', '1,234.50', '1.234,50', '1,234', '7', '0', '', '-1', 'x', '1e5'].map(parseAmount), [1250, 1250, 123450, 123450, 123400, 700, 0, null, null, null, null]);
  assert.equal(cleanTag('  my story?&<b> '), 'my-storyb');
  assert.equal(cleanTag('poveste de vară'), 'poveste-de-vara');
  assert.equal(String(html`<i title="${'"<&'}">${[html`<b>x</b>`, '<']}</i>`), '<i title="&quot;&lt;&amp;"><b>x</b>&lt;</i>');
  assert.equal(addParam('https://a.example.com', 's', 'a b'), 'https://a.example.com?s=a%20b');
  assert.equal(parseUrl('example.com:8080/x'), 'https://example.com:8080/x');
  assert.equal(parseUrl('https://user:pw@example.com'), null);
  assert.equal(csv([['=1+1', 'a,b', 'say "hi"']]), '\'=1+1,"a,b","say ""hi"""\r\n');
  assert.equal(isBot(BROWSER), false);
  assert.equal(isBot(''), true);
  assert.equal(isBot('TelegramBot (like TwitterBot)'), true);
  assert.equal(isBot('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36 Telegram-Android/11.4 (Google Pixel 8)'), false, 'the Telegram app is a person');
  assert.equal(isBot('Mozilla/5.0 (Linux; Android 13; CUBOT NOTE 30) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36'), false, 'a phone brand');
  const now = 1e12;
  assert.deepEqual([10, 90, 7200, 86400 * 3].map((s) => relativeTime(now - s * 1000, now)), ['just now', '2 minutes ago', '2 hours ago', '3 days ago']);
});
