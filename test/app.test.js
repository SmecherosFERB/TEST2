import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.js';
import { addParam, csv, html, isBot, parseUrl, relativeTime } from '../src/util.js';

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

test('members cannot reach or change anything in the admin area', async () => {
  const { id } = siteRow('Shop');
  for (const path of ['/admin/sites', `/admin/sites/${id}`, '/admin/clicks', '/admin/clicks.csv', '/admin/members', '/admin/settings', '/admin/pulse']) {
    assert.equal((await member.get(path)).status, 403, path);
    assert.equal((await visitor.get(path)).headers.get('location'), '/login', path);
  }
  assert.equal((await member.post(`/admin/sites/${id}/delete`)).status, 403);
  assert.equal((await member.post(`/admin/members/${userRow('ana@example.com').id}`, { action: 'promote' })).status, 403);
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
  const save = (data) => admin.post('/admin/settings', { site_name: 'My Picks', tagline: 'Good things', disclosure: 'Ads.', public_page: 'on', registration: 'closed', retention_days: '30', ...data });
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

test('helpers', () => {
  assert.equal(String(html`<i title="${'"<&'}">${[html`<b>x</b>`, '<']}</i>`), '<i title="&quot;&lt;&amp;"><b>x</b>&lt;</i>');
  assert.equal(addParam('https://a.example.com', 's', 'a b'), 'https://a.example.com?s=a%20b');
  assert.equal(parseUrl('example.com:8080/x'), 'https://example.com:8080/x');
  assert.equal(parseUrl('https://user:pw@example.com'), null);
  assert.equal(csv([['=1+1', 'a,b', 'say "hi"']]), '\'=1+1,"a,b","say ""hi"""\r\n');
  assert.equal(isBot(BROWSER), false);
  assert.equal(isBot(''), true);
  const now = 1e12;
  assert.deepEqual([10, 90, 7200, 86400 * 3].map((s) => relativeTime(now - s * 1000, now)), ['just now', '2 minutes ago', '2 hours ago', '3 days ago']);
});
