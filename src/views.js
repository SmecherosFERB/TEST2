import { MIN_PASSWORD } from './auth.js';
import { domainOf, exactTime, html, relativeTime } from './util.js';

const TOASTS = {
  welcome: 'Admin account created', added: 'Site added', imported: 'Sites added', saved: 'Changes saved',
  deleted: 'Site deleted', member: 'Member added', password: 'Password changed',
  self: 'You cannot change your own access here',
};

const number = (n) => n.toLocaleString('en-US');
const plural = (n, one, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`;
const csrf = (ctx) => html`<input type="hidden" name="csrf" value="${ctx.user.csrf}">`;

function layout(ctx, { title, body, wide = false, narrow = false, script = true }) {
  const { user, settings, pathname, assetVersion: v } = ctx;
  const link = (href, label, active = pathname.startsWith(href)) =>
    html`<a href="${href}" ${active ? html`aria-current="page"` : ''}>${label}</a>`;
  const toast = TOASTS[ctx.query.get('ok')];
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title === settings.site_name ? title : `${title} | ${settings.site_name}`}</title>
<link rel="preload" href="/assets/fonts/latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/styles.css?v=${v}">
<link rel="icon" href="/assets/icon.svg?v=${v}" type="image/svg+xml">
${script ? html`<script src="/assets/app.js?v=${v}" defer></script>` : ''}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top">
  <a class="brand" href="${user ? (user.role === 'admin' ? '/admin/sites' : '/links') : '/'}">${settings.site_name}</a>
  ${user ? html`
  <nav aria-label="Main">
    ${user.role === 'admin' ? [link('/admin/sites', 'Sites'), link('/admin/clicks', 'Clicks'), link('/admin/members', 'Members'), link('/admin/settings', 'Settings')] : ''}
    ${link('/links', 'My links')}
  </nav>
  <div class="who">
    ${settings.public_page === 'on' ? link('/', 'Public page', pathname === '/') : ''}
    ${link('/account', user.name)}
    <form method="post" action="/logout">${csrf(ctx)}<button class="plain">Log out</button></form>
  </div>` : html`
  <div class="who">
    ${link('/login', 'Log in')}
    ${settings.registration !== 'closed' ? link('/join', 'Join') : ''}
  </div>`}
</header>
<main id="main" class="${wide ? 'wide' : narrow ? 'narrow' : ''}">${body}</main>
<div class="toast" role="status" aria-live="polite" ${toast ? 'data-show' : ''}>${toast ?? ''}</div>
</body>
</html>`;
}

// ---------- shared pieces ----------

function field({ label, name, value = '', error, hint, type = 'text', attrs = '', area = false }) {
  const describedBy = [hint && `${name}-hint`, error && `${name}-error`].filter(Boolean).join(' ');
  const aria = html`${describedBy ? html`aria-describedby="${describedBy}"` : ''} ${error ? html`aria-invalid="true"` : ''}`;
  return html`<div class="field">
    <label for="${name}">${label}</label>
    ${hint ? html`<p class="hint" id="${name}-hint">${hint}</p>` : ''}
    ${area
      ? html`<textarea id="${name}" name="${name}" ${attrs} ${aria}>${value}</textarea>`
      : html`<input id="${name}" name="${name}" type="${type}" value="${value}" ${attrs} ${aria}>`}
    ${error ? html`<p class="error" id="${name}-error">${error}</p>` : ''}
  </div>`;
}

const options = (list, selected) =>
  list.map(([value, label]) => html`<option value="${value}" ${String(value) === String(selected ?? '') ? 'selected' : ''}>${label}</option>`);

const select = (name, label, list, selected) =>
  html`<label class="pick"><span>${label}</span><select name="${name}">${options(list, selected)}</select></label>`;

const when = (ts) => html`<time datetime="${new Date(ts).toISOString()}" title="${exactTime(ts)}">${relativeTime(ts)}</time>`;

const lastClicked = (ts) => (ts ? html`<span class="hit">${when(ts)}</span>` : html`<span class="never">Never clicked</span>`);

const DAY = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/** Daily click bars. All rows on a page share `max`, so heights compare across sites. */
function bars(labels, counts, max, { width, height, gap = 2, label }) {
  const slot = width / counts.length;
  const total = counts.reduce((a, b) => a + b, 0);
  return html`<svg class="bars" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img"
    aria-label="${label}: ${plural(total, 'click')} in the last ${counts.length} days">
    ${counts.map((n, i) => {
      const h = n ? Math.max(3, (n / max) * (height - 2)) : 1;
      const w = Math.min(24, slot - gap);
      const x = i * slot + (slot - w) / 2;
      const r = Math.min(4, w / 2, h);
      const top = height - h;
      const shape = n
        ? `M${x} ${height}V${top + r}Q${x} ${top} ${x + r} ${top}H${x + w - r}Q${x + w} ${top} ${x + w} ${top + r}V${height}Z`
        : `M${x} ${height}v-1h${w}v1Z`;
      return html`<g data-tip="${DAY(labels[i])}: ${plural(n, 'click')}"><rect x="${i * slot}" y="0" width="${slot}" height="${height}" class="target"/><path d="${shape}" class="${n ? 'bar' : 'zero'}"/></g>`;
    })}
  </svg>`;
}

const copyable = (url, label) => html`<div class="copy">
  <input readonly value="${url}" aria-label="${label}">
  <button type="button" data-copy="${url}">Copy</button>
</div>`;

const empty = (title, text, action = '') => html`<div class="empty"><h2>${title}</h2><p>${text}</p>${action}</div>`;

// ---------- public ----------

export function publicPage(ctx, { sites, q }) {
  const groups = Map.groupBy(sites, (site) => site.category || 'Other');
  return layout(ctx, {
    title: ctx.settings.site_name,
    body: html`
    <div class="intro">
      <h1>${ctx.settings.tagline || ctx.settings.site_name}</h1>
      <p class="disclosure">${ctx.settings.disclosure}</p>
      <form class="search" role="search" data-live><input type="search" name="q" value="${q}" placeholder="Search sites" aria-label="Search sites"><button class="nojs">Search</button></form>
    </div>
    <div id="results">
      ${sites.length ? [...groups].map(([category, list]) => html`
      <section class="group">
        <h2>${groups.size > 1 || category !== 'Other' ? category : 'All sites'}</h2>
        <ul class="directory">${list.map((site) => html`
          <li><a href="/go/${site.slug}" target="_blank" rel="sponsored nofollow noopener">
            <strong>${site.name}</strong>
            <span class="domain">${domainOf(site.url)}</span>
            ${site.description ? html`<p>${site.description}</p>` : ''}
          </a></li>`)}
        </ul>
      </section>`) : q
        ? empty(`Nothing matches “${q}”`, 'Try a shorter word, or clear the search to see everything.')
        : empty('No sites yet', 'Sites appear here as soon as the admin adds them.')}
    </div>`,
  });
}

export const message = (ctx, title, text) => layout(ctx, {
  title, narrow: true, body: html`<h1>${title}</h1><p>${text}</p><p><a href="/">Go to the start page</a></p>`,
});

// ---------- accounts ----------

const passwordAttrs = html`required minlength="${MIN_PASSWORD}" maxlength="200" autocomplete="new-password"`;

const personFields = (values, errors) => [
  field({ label: 'Name', name: 'name', value: values.name, error: errors.name, attrs: html`required maxlength="80" autocomplete="name"` }),
  field({ label: 'Email', name: 'email', type: 'email', value: values.email, error: errors.email, attrs: html`required maxlength="200" autocomplete="email"` }),
  field({ label: 'Password', name: 'password', type: 'password', error: errors.password, hint: `At least ${MIN_PASSWORD} characters`, attrs: passwordAttrs }),
];

export const setup = (ctx, { values, errors }) => layout(ctx, {
  title: 'Create the admin account', narrow: true,
  body: html`<h1>Create the admin account</h1><p class="lead">This account controls sites, members and settings.</p>
  <form method="post" class="stack">${personFields(values, errors)}<button class="primary">Create admin account</button></form>`,
});

export const login = (ctx, { email = '', error = '', needsSetup = false }) => layout(ctx, {
  title: 'Log in', narrow: true,
  body: html`<h1>Log in</h1>
  ${needsSetup ? html`<p class="notice">There is no admin yet. Open the setup link printed in the server log to create one.</p>` : ''}
  ${error ? html`<p class="notice" role="alert">${error}</p>` : ''}
  <form method="post" class="stack">
    ${field({ label: 'Email', name: 'email', type: 'email', value: email, attrs: html`required autocomplete="username"` })}
    ${field({ label: 'Password', name: 'password', type: 'password', attrs: html`required autocomplete="current-password"` })}
    <button class="primary">Log in</button>
  </form>
  <p class="aside">Forgot your password? Ask the admin to set a new one.</p>`,
});

export const join = (ctx, { closed = false, values, errors }) => layout(ctx, {
  title: 'Join', narrow: true,
  body: closed
    ? html`<h1>Joining is closed</h1><p>Ask the admin to create an account for you.</p>`
    : html`<h1>Join ${ctx.settings.site_name}</h1><p class="lead">Get your own link for every site and see each click it brings.</p>
      <form method="post" class="stack">${personFields(values, errors)}<button class="primary">Join</button></form>
      <p class="aside">Already a member? <a href="/login">Log in</a></p>`,
});

export const joinPending = (ctx) => layout(ctx, {
  title: 'Waiting for approval', narrow: true,
  body: html`<h1>Your account is waiting for approval</h1><p>You can log in as soon as the admin approves it.</p>`,
});

export const account = (ctx, { errors }) => layout(ctx, {
  title: 'Account', narrow: true,
  body: html`<h1>Account</h1><p class="lead">${ctx.user.email}</p>
  <form method="post" action="/account" class="stack">${csrf(ctx)}
    ${field({ label: 'Name', name: 'name', value: ctx.user.name, error: errors.name, attrs: html`required maxlength="80" autocomplete="name"` })}
    <button class="primary">Save changes</button></form>
  <h2>Change password</h2>
  <form method="post" action="/account/password" class="stack">${csrf(ctx)}
    ${field({ label: 'Current password', name: 'current', type: 'password', error: errors.current, attrs: html`required autocomplete="current-password"` })}
    ${field({ label: 'New password', name: 'password', type: 'password', error: errors.password, hint: `At least ${MIN_PASSWORD} characters`, attrs: passwordAttrs })}
    <button class="primary">Change password</button></form>`,
});

// ---------- member ----------

export function memberLinks(ctx, { sites, filter, categories, daily, totals }) {
  const max = Math.max(1, ...sites.flatMap((s) => daily.get(s.id)));
  const filtered = filter.q || filter.category;
  return layout(ctx, {
    title: 'My links', wide: true,
    body: html`
    <div class="head"><div><h1>My links</h1>
      <p class="lead">${totals.total ? `Your links have been clicked ${plural(totals.total, 'time')}.` : 'Copy a link and share it. Every click on it shows up here.'}</p></div></div>
    <form class="filters" role="search" data-live>
      <input type="search" name="q" value="${filter.q}" placeholder="Search sites" aria-label="Search sites">
      ${select('category', 'Category', [['', 'All'], ...categories.map((c) => [c, c])], filter.category)}
      <button class="nojs">Search</button>
    </form>
    <div id="results">${sites.length ? html`<table class="rows">
      <thead><tr><th>Site</th><th>Your link</th><th>Last 14 days</th><th class="num">Clicks</th><th>Last clicked</th></tr></thead>
      <tbody>${sites.map((site) => html`<tr>
        <td class="main"><strong>${site.name}</strong><span class="sub">${[site.category, site.commission].filter(Boolean).join(', ')}</span></td>
        <td class="linkcell">${copyable(`${ctx.base}/go/${site.slug}/${ctx.user.code}`, `Your link for ${site.name}`)}</td>
        <td data-label="Last 14 days">${bars(daily.labels, daily.get(site.id), max, { width: 126, height: 28, label: site.name })}</td>
        <td class="num" data-label="Clicks">${number(site.total)}</td>
        <td data-label="Last clicked">${lastClicked(site.last)}</td>
      </tr>`)}</tbody></table>`
      : filtered ? empty('Nothing matches', 'Try a shorter word or another category.')
        : empty('No sites yet', 'Your links appear here as soon as the admin adds sites.')}</div>`,
  });
}

// ---------- admin: sites ----------

export function adminSites(ctx, { filter, sites, siteCount, categories, daily, lastClick }) {
  const max = Math.max(1, ...sites.flatMap((s) => daily.get(s.id)));
  const clicked = sites.filter((s) => s.total > 0).length;
  const filtered = filter.q || filter.status || filter.category || filter.clicked;
  return layout(ctx, {
    title: 'Sites', wide: true,
    body: html`
    <div class="head">
      <h1>Sites</h1>
      <div class="actions"><a class="button" href="/admin/sites/import">Add many</a><a class="button primary" href="/admin/sites/new">Add site</a></div>
    </div>
    ${siteCount === 0 ? empty('Add your first site', 'Paste an affiliate link and you get a tracked link that records every click.',
      html`<p class="actions"><a class="button primary" href="/admin/sites/new">Add site</a><a class="button" href="/admin/sites/import">Add many</a></p>`) : html`
    <form class="filters" role="search" data-live>
      <input type="search" name="q" value="${filter.q}" placeholder="Search name, link, category or notes" aria-label="Search sites">
      ${select('clicked', 'Clicked', [['', 'Any'], ['yes', 'Yes'], ['no', 'Never']], filter.clicked)}
      ${select('status', 'Status', [['', 'Any'], ['active', 'Active'], ['paused', 'Paused']], filter.status)}
      ${select('category', 'Category', [['', 'All'], ...categories.map((c) => [c, c])], filter.category)}
      ${select('sort', 'Sort by', [['recent', 'Last clicked'], ['clicks', 'Most clicks'], ['name', 'Name'], ['newest', 'Newest']], filter.sort)}
      <button class="nojs">Apply</button>
    </form>
    <div id="results" data-pulse="${lastClick}">
      <p class="count">${filtered ? `${plural(sites.length, 'site')} of ${number(siteCount)}` : plural(siteCount, 'site')}, ${number(clicked)} clicked at least once</p>
      ${sites.length ? html`<table class="rows">
      <thead><tr><th>Site</th><th>Last clicked</th><th>Last 14 days</th><th class="num">Clicks</th><th class="num">Visitors</th><th>Status</th><th><span class="sr">Tracked link</span></th></tr></thead>
      <tbody>${sites.map((site) => html`<tr data-site="${site.id}">
        <td class="main"><a href="/admin/sites/${site.id}"><strong>${site.name}</strong></a><span class="sub">${[domainOf(site.url), site.category, site.commission].filter(Boolean).join(', ')}</span></td>
        <td data-label="Last clicked" data-last>${lastClicked(site.last)}</td>
        <td data-label="Last 14 days" data-bars>${bars(daily.labels, daily.get(site.id), max, { width: 126, height: 28, label: site.name })}</td>
        <td class="num" data-label="Clicks" data-total>${number(site.total)}</td>
        <td class="num" data-label="Visitors" data-visitors>${number(site.visitors)}</td>
        <td data-label="Status"><form method="post" action="/admin/sites/${site.id}/status" data-toggle>${csrf(ctx)}
          <input type="hidden" name="status" value="${site.status === 'active' ? 'paused' : 'active'}">
          <button class="switch" role="switch" aria-checked="${site.status === 'active' ? 'true' : 'false'}" aria-label="${site.name} active"><i></i><span>${site.status === 'active' ? 'Active' : 'Paused'}</span></button></form></td>
        <td class="end"><button type="button" data-copy="${ctx.base}/go/${site.slug}" aria-label="Copy tracked link for ${site.name}">Copy link</button></td>
      </tr>`)}</tbody></table>` : empty('Nothing matches', 'Try a shorter word, or set the filters back to Any.')}
    </div>`}`,
  });
}

function siteFields({ values, errors, categories }) {
  return html`
    ${field({ label: 'Affiliate link', name: 'url', value: values.url, error: errors.url, hint: 'The full link from the affiliate program, including your ID', attrs: html`required inputmode="url" maxlength="2000" autocomplete="off" spellcheck="false"` })}
    ${field({ label: 'Name', name: 'name', value: values.name, error: errors.name, hint: 'Leave empty to use the domain', attrs: html`maxlength="120" autocomplete="off"` })}
    <div class="pair">
      ${field({ label: 'Category', name: 'category', value: values.category, attrs: html`maxlength="60" list="categories" autocomplete="off"` })}
      ${field({ label: 'Commission', name: 'commission', value: values.commission, attrs: html`maxlength="80" placeholder="8% per sale" autocomplete="off"` })}
    </div>
    <datalist id="categories">${categories.map((c) => html`<option value="${c}">`)}</datalist>
    ${field({ label: 'Description', name: 'description', value: values.description, hint: 'Shown on the public page', attrs: html`maxlength="300" rows="2"`, area: true })}
    ${field({ label: 'Private notes', name: 'notes', value: values.notes, hint: 'Only admins see this', attrs: html`maxlength="2000" rows="3"`, area: true })}
    <details ${values.slug && errors.slug || values.subid_param || errors.subid_param ? 'open' : ''}><summary>Link options</summary>
      ${field({ label: 'Short name in the link', name: 'slug', value: values.slug, error: errors.slug, hint: 'Links you already shared stop working if you change this', attrs: html`maxlength="60" autocomplete="off" spellcheck="false"` })}
      ${field({ label: 'Sub-ID parameter', name: 'subid_param', value: values.subid_param, error: errors.subid_param, hint: 'If the program supports it (often “subid” or “aff_sub”), each click sends the member code and click number, so you can match sales to members', attrs: html`maxlength="40" autocomplete="off" spellcheck="false"` })}
    </details>
    <fieldset class="radios"><legend>Status</legend>
      <label><input type="radio" name="status" value="active" ${values.status !== 'paused' ? 'checked' : ''}> Active</label>
      <label><input type="radio" name="status" value="paused" ${values.status === 'paused' ? 'checked' : ''}> Paused, link stops working</label>
    </fieldset>`;
}

export const adminNewSite = (ctx, data) => layout(ctx, {
  title: 'Add site', narrow: true,
  body: html`<h1>Add site</h1>
  <form method="post" action="/admin/sites" class="stack">${csrf(ctx)}${siteFields(data)}
    <div class="actions"><button class="primary">Add site</button><button name="again" value="1">Add and start another</button></div></form>`,
});

export const adminImport = (ctx, { added = 0, failed = [] }) => layout(ctx, {
  title: 'Add many sites',
  body: html`<h1>Add many sites</h1>
  <p class="lead">One site per line. Only the link is required, and rows copied from a spreadsheet work too.</p>
  <pre class="sample">Name | Link | Category | Commission</pre>
  ${added ? html`<p class="notice good" role="status">${plural(added, 'site')} added. <a href="/admin/sites?sort=newest">See them</a></p>` : ''}
  ${failed.length ? html`<div class="notice" role="alert"><p>${plural(failed.length, 'line')} could not be added. Fix them below and try again.</p>
    <ul>${failed.slice(0, 50).map((f) => html`<li>${f.reason}: <code>${f.line.slice(0, 160)}</code></li>`)}</ul></div>` : ''}
  <form method="post" action="/admin/sites/import" class="stack">${csrf(ctx)}
    <div class="field"><label for="lines">Sites</label>
    <textarea id="lines" name="lines" rows="12" required spellcheck="false" placeholder="Example Store | https://store.example.com/?ref=you | Tech | 5%">${failed.map((f) => f.line).join('\n')}</textarea></div>
    <button class="primary">Add sites</button></form>`,
});

export function adminSite(ctx, { site, values, errors, categories, totals, labels, counts, recent }) {
  const max = Math.max(1, ...counts);
  return layout(ctx, {
    title: site.name, wide: true,
    body: html`
    <p class="back"><a href="/admin/sites">All sites</a></p>
    <div class="head"><div><h1>${site.name}</h1><p class="lead">${totals.total
      ? `${plural(totals.total, 'click')} from ${plural(totals.visitors, 'visitor')}.`
      : 'Nobody has clicked this link yet.'}</p></div>
      ${copyable(`${ctx.base}/go/${site.slug}`, 'Tracked link')}</div>
    <div class="split">
      <section aria-label="Edit site">
        <h2>Details</h2>
        <form method="post" action="/admin/sites/${site.id}" class="stack">${csrf(ctx)}${siteFields({ values, errors, categories })}
          <button class="primary">Save changes</button></form>
        <form method="post" action="/admin/sites/${site.id}/delete" class="danger" data-confirm="Delete ${site.name} and its ${plural(totals.total, 'click')}? This cannot be undone.">${csrf(ctx)}
          <button class="plain">Delete site and its clicks</button></form>
      </section>
      <section aria-label="Clicks">
        <h2>Clicks, last 30 days</h2>
        <div class="chart">
          <p class="scale">${plural(max, 'click')}</p>
          ${bars(labels, counts, max, { width: 600, height: 140, gap: 3, label: site.name })}
          <p class="axis"><span>${DAY(labels[0])}</span><span>Today</span></p>
        </div>
        <div class="head small"><h2>Latest clicks</h2>${recent.length ? html`<a href="/admin/clicks?site=${site.id}&days=0">See all</a>` : ''}</div>
        ${recent.length ? html`<table class="rows compact"><thead><tr><th>When</th><th>Shared by</th><th>Came from</th><th>Device</th></tr></thead>
          <tbody>${recent.map((c) => html`<tr><td class="main">${when(c.ts)}</td><td data-label="Shared by">${c.member_name ?? 'Public page'}</td><td data-label="Came from">${c.referrer || 'Direct'}</td><td data-label="Device">${c.device}</td></tr>`)}</tbody></table>`
          : html`<p>Share the tracked link above. Each click is listed here with its time and source.</p>`}
      </section>
    </div>`,
  });
}

// ---------- admin: clicks ----------

export function adminClicks(ctx, { filter, totals, pages, current, clicks, sites, members, lastClick }) {
  const query = new URLSearchParams(ctx.query);
  query.delete('page');
  query.delete('ok');
  const pageLink = (n) => { const next = new URLSearchParams(query); next.set('page', n); return `/admin/clicks?${next}`; };
  return layout(ctx, {
    title: 'Clicks', wide: true,
    body: html`
    <div class="head"><h1>Clicks</h1><a class="button" href="/admin/clicks.csv?${query}" id="export">Export CSV</a></div>
    <form class="filters" data-live>
      ${select('site', 'Site', [['', 'All'], ...sites.map((s) => [s.id, s.name])], filter.siteId)}
      ${select('member', 'Shared by', [['', 'Anyone'], ['public', 'Public page'], ...members.map((m) => [m.id, m.name])], filter.member)}
      ${select('days', 'Period', [[1, 'Today'], [7, 'Last 7 days'], [30, 'Last 30 days'], [0, 'All time']], filter.days)}
      <label class="check"><input type="checkbox" name="bots" value="1" ${filter.bots ? 'checked' : ''}> Show bots</label>
      <button class="nojs">Apply</button>
    </form>
    <div id="results" data-pulse="${lastClick}" data-log>
      <p class="count">${plural(totals.total, 'click')} from ${plural(totals.visitors, 'visitor')} <button type="button" class="fresh" hidden></button></p>
      ${clicks.length ? html`<table class="rows compact"><thead><tr><th>When</th><th>Site</th><th>Shared by</th><th>Came from</th><th>Device</th></tr></thead>
      <tbody>${clicks.map((c) => html`<tr class="${c.bot ? 'bot' : ''}">
        <td class="main">${when(c.ts)}<span class="sub">${exactTime(c.ts)}</span></td>
        <td data-label="Site"><a href="/admin/sites/${c.site_id}">${c.site_name}</a></td>
        <td data-label="Shared by">${c.member_name ?? 'Public page'}</td>
        <td data-label="Came from">${c.referrer || 'Direct'}</td>
        <td data-label="Device">${c.bot ? 'Bot' : c.device}</td></tr>`)}</tbody></table>
      ${pages > 1 ? html`<nav class="pages" aria-label="Pages">
        ${current > 1 ? html`<a class="button" href="${pageLink(current - 1)}">Newer</a>` : ''}
        <span>Page ${current} of ${number(pages)}</span>
        ${current < pages ? html`<a class="button" href="${pageLink(current + 1)}">Older</a>` : ''}</nav>` : ''}`
      : empty('No clicks here yet', 'Try a longer period or another site. New clicks appear within seconds.')}
    </div>`,
  });
}

// ---------- admin: members ----------

const STATUS = { active: 'Active', pending: 'Waiting for approval', suspended: 'Suspended' };

export function adminMembers(ctx, { users, q, values, errors, rowError }) {
  const act = (user, action, label, cls = '', confirm = '') => html`<form method="post" action="/admin/members/${user.id}" ${confirm ? html`data-confirm="${confirm}"` : ''}>${csrf(ctx)}
    <button name="action" value="${action}" class="${cls}">${label}</button></form>`;
  return layout(ctx, {
    title: 'Members', wide: true,
    body: html`
    <div class="head"><h1>Members</h1></div>
    <details class="add" ${Object.keys(errors).length ? 'open' : ''}><summary class="button primary">Add member</summary>
      <form method="post" action="/admin/members" class="stack">${csrf(ctx)}${personFields(values, errors)}
        <fieldset class="radios"><legend>Access</legend>
          <label><input type="radio" name="role" value="member" ${values.role !== 'admin' ? 'checked' : ''}> Member, sees only their own links and clicks</label>
          <label><input type="radio" name="role" value="admin" ${values.role === 'admin' ? 'checked' : ''}> Admin, controls everything</label></fieldset>
        <button class="primary">Add member</button></form></details>
    <form class="filters" role="search" data-live><input type="search" name="q" value="${q}" placeholder="Search name or email" aria-label="Search members"><button class="nojs">Search</button></form>
    <div id="results">${users.length ? html`<table class="rows">
      <thead><tr><th>Member</th><th>Access</th><th class="num">Clicks</th><th>Last click</th><th><span class="sr">Actions</span></th></tr></thead>
      <tbody>${users.map((user) => {
        const self = user.id === ctx.user.id;
        return html`<tr>
        <td class="main"><strong>${user.name}</strong>${self ? ' (you)' : ''}<span class="sub">${user.email}</span></td>
        <td data-label="Access">${user.role === 'admin' ? 'Admin' : 'Member'}${user.status !== 'active' ? html`<span class="sub state">${STATUS[user.status]}</span>` : ''}</td>
        <td class="num" data-label="Clicks">${user.total ? html`<a href="/admin/clicks?member=${user.id}&days=0">${number(user.total)}</a>` : 0}</td>
        <td data-label="Last click">${lastClicked(user.last)}</td>
        <td class="end">${self ? html`<a href="/account">Edit account</a>` : html`<div class="actions">
          ${user.status === 'pending' ? act(user, 'activate', 'Approve', 'primary') : ''}
          <details class="menu" ${rowError?.id === user.id ? 'open' : ''}><summary class="button">Manage</summary><div>
            ${user.status === 'suspended' ? act(user, 'activate', 'Restore access') : act(user, 'suspend', user.status === 'pending' ? 'Reject' : 'Suspend', '', `Suspend ${user.name}? Their links stop working until you restore access.`)}
            ${user.role === 'admin' ? act(user, 'demote', 'Remove admin access') : act(user, 'promote', 'Make admin', '', `Give ${user.name} full control of sites, members and settings?`)}
            <form method="post" action="/admin/members/${user.id}" class="stack">${csrf(ctx)}<input type="hidden" name="action" value="password">
              <div class="field"><label for="pw-${user.id}">New password</label>
                <input id="pw-${user.id}" name="password" required minlength="${MIN_PASSWORD}" maxlength="200" autocomplete="off">
                ${rowError?.id === user.id ? html`<p class="error">${rowError.message}</p>` : ''}</div>
              <button>Set password</button></form>
          </div></details></div>`}</td></tr>`;
      })}</tbody></table>` : empty('Nobody matches', 'Try part of the name or email.')}</div>`,
  });
}

// ---------- admin: settings ----------

export function adminSettings(ctx, { values, errors }) {
  const radio = (name, value, label) => html`<label><input type="radio" name="${name}" value="${value}" ${values[name] === value ? 'checked' : ''}> ${label}</label>`;
  return layout(ctx, {
    title: 'Settings', narrow: true,
    body: html`<h1>Settings</h1>
    <form method="post" action="/admin/settings" class="stack">${csrf(ctx)}
      ${field({ label: 'Site name', name: 'site_name', value: values.site_name, error: errors.site_name, attrs: html`required maxlength="60"` })}
      <h2>Public page</h2>
      <label class="check"><input type="checkbox" name="public_page" value="on" ${values.public_page === 'on' ? 'checked' : ''}> Show active sites to everyone</label>
      ${field({ label: 'Headline', name: 'tagline', value: values.tagline, attrs: html`maxlength="140"` })}
      ${field({ label: 'Affiliate notice', name: 'disclosure', value: values.disclosure, error: errors.disclosure, hint: 'Tells visitors you may earn a commission', attrs: html`required maxlength="500" rows="3"`, area: true })}
      <h2>Members</h2>
      <fieldset class="radios"><legend>Who can join</legend>
        ${radio('registration', 'open', 'Anyone, right away')}
        ${radio('registration', 'approval', 'Anyone, after I approve them')}
        ${radio('registration', 'closed', 'Only people I add')}</fieldset>
      <h2>Click history</h2>
      <div class="field"><label for="retention_days">Keep clicks for</label>
        <p class="hint" id="retention-hint">Older clicks are deleted for good, starting when you save</p>
        <select id="retention_days" name="retention_days" aria-describedby="retention-hint">${options([['30', '30 days'], ['90', '90 days'], ['365', '1 year'], ['730', '2 years'], ['0', 'Forever']], values.retention_days)}</select></div>
      <button class="primary">Save changes</button>
    </form>`,
  });
}
