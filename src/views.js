import { MIN_PASSWORD } from './auth.js';
import { domainOf, exactTime, formatMoney, html, localDay, relativeTime } from './util.js';

const TOASTS = {
  welcome: 'Admin account created', added: 'Site added', imported: 'Sites added', saved: 'Changes saved',
  deleted: 'Site deleted', member: 'Member added', password: 'Password changed',
  self: 'You cannot change your own access here', bulk: 'Changes saved', none: 'No sites selected',
  memberdeleted: 'Member deleted', paid: 'Payment saved', unpaid: 'Payment removed', sale: 'Sale added', saledeleted: 'Sale deleted', postback: 'New address created',
};

const number = (n) => n.toLocaleString('en-US');
const plural = (n, one, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`;
const csrf = (ctx) => html`<input type="hidden" name="csrf" value="${ctx.user.csrf}">`;

function layout(ctx, { title, body, head = '', wide = false, narrow = false }) {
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
<script src="/assets/app.js?v=${v}" defer></script>
${head || html`<meta name="robots" content="noindex">`}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top">
  <a class="brand" href="${user ? (user.role === 'admin' ? '/admin/sites' : '/links') : '/'}">${settings.site_name}</a>
  ${user ? html`
  <nav aria-label="Main">
    ${user.role === 'admin' ? [link('/admin/overview', 'Overview'), link('/admin/sites', 'Sites'), link('/admin/clicks', 'Clicks'), link('/admin/sales', 'Sales'), link('/admin/members', 'Members'), link('/admin/settings', 'Settings')] : ''}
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

const pageLinks = (ctx, { pages, current }, [back, next] = ['Previous', 'Next']) => {
  if (pages < 2) return '';
  const href = (n) => {
    const query = new URLSearchParams(ctx.query);
    query.delete('ok');
    query.set('page', n);
    return `${ctx.pathname}?${query}`;
  };
  return html`<nav class="pages" aria-label="Pages">
    ${current > 1 ? html`<a class="button" href="${href(current - 1)}">${back}</a>` : ''}
    <span>Page ${number(current)} of ${number(pages)}</span>
    ${current < pages ? html`<a class="button" href="${href(current + 1)}">${next}</a>` : ''}</nav>`;
};

const chart = (labels, counts, width, height, label) => {
  const max = Math.max(1, ...counts);
  return html`<div class="chart">
    <p class="scale">${plural(Math.max(...counts), 'click')}</p>
    ${bars(labels, counts, max, { width, height, gap: 3, label })}
    <p class="axis"><span>${DAY(labels[0])}</span><span>Today</span></p>
  </div>`;
};

/** A ranked list with a bar behind the numbers. */
const ranking = (title, rows, link = () => '') => {
  const max = Math.max(1, ...rows.map((row) => row.n));
  return html`<section><h2>${title}</h2>
    ${rows.length ? html`<ol class="rank">${rows.map((row) => html`<li>
      <span class="name">${link(row) ? html`<a href="${link(row)}">${row.label}</a>` : row.label}</span><span class="n">${number(row.n)}</span>
      <svg width="100%" height="4" aria-hidden="true"><rect width="${Math.max(1, (row.n / max) * 100).toFixed(1)}%" height="4" rx="2" class="bar"/></svg>
    </li>`)}</ol>` : html`<p class="none">No clicks in this period.</p>`}</section>`;
};

const cameFrom = (click) => (click.tag
  ? html`${click.tag}${click.referrer ? html`<span class="sub">${click.referrer}</span>` : ''}`
  : click.referrer || 'Direct');

const SALE = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected' };

/** Amounts for one status, for example "€120.00 and $15.00". */
const amounts = (sums, status, key = 'amount') =>
  sums.filter((row) => row.status === status).map((row) => formatMoney(row[key], row.currency)).join(' and ');
/** Adds up one column of the balance rows, such as "€12.00 + $3.00". Empty when there is nothing. */
const money = (rows, key) => rows.filter((row) => row[key] > 0).map((row) => formatMoney(row[key], row.currency)).join(' + ');

const olderClicks = (old) => (old.total ? ` ${plural(old.total, 'older click')} no longer listed, the last on ${localDay(old.last)}.` : '');

const saleCount = (sums, ...statuses) =>
  sums.filter((row) => statuses.includes(row.status)).reduce((total, row) => total + row.n, 0);

const empty = (title, text, action = '') => html`<div class="empty"><h2>${title}</h2><p>${text}</p>${action}</div>`;

// ---------- public ----------

export function publicPage(ctx, { sites, q }) {
  const groups = Map.groupBy(sites, (site) => site.category || 'Other');
  return layout(ctx, {
    title: ctx.settings.site_name,
    head: html`<meta name="description" content="${ctx.settings.tagline}">
<link rel="canonical" href="${ctx.base}/">
<meta property="og:type" content="website">
<meta property="og:url" content="${ctx.base}/">
<meta property="og:title" content="${ctx.settings.site_name}">
<meta property="og:description" content="${ctx.settings.tagline}">`,
    body: html`
    <div class="intro">
      <h1>${ctx.settings.tagline || ctx.settings.site_name}</h1>
      <p class="disclosure">${ctx.settings.disclosure}</p>
      <form class="search" role="search" data-live><input type="search" name="q" value="${q}" placeholder="Search sites" aria-label="Search sites"><button class="nojs">Search</button></form>
    </div>
    <div id="results">
      ${groups.size > 2 ? html`<nav class="jump" aria-label="Categories">${[...groups.keys()].map((category, i) => html`<a href="#category-${i}">${category}</a>`)}</nav>` : ''}
      ${sites.length ? [...groups].map(([category, list], i) => html`
      <section class="group" id="category-${i}">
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

function memberSales(sums, latest, balance) {
  const shown = latest.some((sale) => sale.share > 0);
  const lines = ['approved', 'pending'].map((status) => {
    const n = saleCount(sums, status);
    const money = shown && amounts(sums, status, 'member_amount');
    return n ? `${plural(n, 'sale')} ${status}${money ? `, ${money} for you` : ''}` : '';
  }).filter(Boolean);
  return html`<section><h2>Your sales</h2>
    ${lines.length ? html`<p class="lead">${lines.join('. ')}.</p>` : ''}
    ${money(balance, 'paid') ? html`<p class="lead">Paid to you so far: ${money(balance, 'paid')}.${money(balance, 'owed') ? ` Still to be paid: ${money(balance, 'owed')}.` : ''}</p>` : ''}
    ${latest.length ? html`<table class="rows compact"><thead><tr><th>Date</th><th>Site</th>${shown ? html`<th class="num">For you</th>` : ''}<th>Status</th></tr></thead>
      <tbody>${latest.map((sale) => html`<tr class="${sale.status === 'rejected' ? 'off' : ''}"><td class="main">${localDay(sale.ts)}</td><td data-label="Site">${sale.site_name}</td>
        ${shown ? html`<td class="num" data-label="For you">${sale.share ? formatMoney(sale.member_amount, sale.currency) : ''}</td>` : ''}
        <td data-label="Status">${SALE[sale.status]}</td></tr>`)}</tbody></table>`
      : html`<p class="none">Sales from your links appear here once the admin or the affiliate program reports them.</p>`}</section>`;
}

export function memberLinks(ctx, { sites, pager, filter, label, categories, daily, totals, sources, sales, latestSales, balance }) {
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
      <label class="pick"><span>Label your links</span><input name="label" value="${label}" maxlength="40" placeholder="instagram" autocomplete="off" spellcheck="false" title="Adds a label to every link below, so you can tell your posts apart"></label>
      <button class="nojs">Search</button>
    </form>
    <div id="results">${sites.length ? html`<table class="rows">
      <thead><tr><th>Site</th><th>Your link</th><th>Last 14 days</th><th class="num">Clicks</th><th>Last clicked</th></tr></thead>
      <tbody>${sites.map((site) => html`<tr>
        <td class="main"><strong>${site.name}</strong><span class="sub">${[site.category, site.commission].filter(Boolean).join(', ')}</span></td>
        <td class="linkcell">${copyable(`${ctx.base}/go/${site.slug}/${ctx.user.code}${label ? `?s=${label}` : ''}`, `Your link for ${site.name}`)}</td>
        <td data-label="Last 14 days">${bars(daily.labels, daily.get(site.id), max, { width: 126, height: 28, label: site.name })}</td>
        <td class="num" data-label="Clicks">${number(site.total)}</td>
        <td data-label="Last clicked">${lastClicked(site.last)}</td>
      </tr>`)}</tbody></table>${pageLinks(ctx, pager)}`
      : filtered ? empty('Nothing matches', 'Try a shorter word or another category.')
        : empty('No sites yet', 'Your links appear here as soon as the admin adds sites.')}</div>
    ${totals.total || latestSales.length || balance.length ? html`<div class="columns two">${ranking('Where your clicks came from, last 30 days', sources)}${memberSales(sales, latestSales, balance)}</div>` : ''}`,
  });
}

// ---------- admin: sites ----------

export function adminOverview(ctx, { days, totals, before, daily, sales, attention, proxyIgnored, sites, members, sources }) {
  const earlier = (n) => `${n ? number(n) : 'None'} in the ${days} days before`;
  const todo = [
    proxyIgnored && html`<li>Linkdesk seems to run behind a proxy, so all visitors look like one and some clicks are not counted. Start it with <b>TRUST_PROXY=1</b> to fix this.</li>`,
    attention.members && html`<li><a href="/admin/members">${plural(attention.members, 'member')}</a> waiting for approval</li>`,
    attention.sales && html`<li><a href="/admin/sales?status=pending&days=0">${plural(attention.sales, 'sale')}</a> still pending</li>`,
    attention.owed && html`<li><a href="/admin/members">${plural(attention.owed, 'member')}</a> with money still to be paid</li>`,
    ...attention.ending.map((site) => html`<li><a href="/admin/sites/${site.id}">${site.name}</a> ends ${site.ends_on === localDay(Date.now()) ? 'today' : `on ${DAY(site.ends_on)}`}</li>`),
    attention.unclicked && html`<li><a href="/admin/sites?clicked=no&status=active">${plural(attention.unclicked, 'active site')}</a> never clicked in over a week</li>`,
  ].filter(Boolean);
  return layout(ctx, {
    title: 'Overview', wide: true,
    body: html`
    <div class="head"><h1>Overview</h1>
      <nav class="tabs" aria-label="Period">${[7, 30, 90].map((n) => html`<a href="/admin/overview?days=${n}" ${n === days ? html`aria-current="true"` : ''}>${n} days</a>`)}</nav></div>
    ${todo.length ? html`<ul class="todo">${todo}</ul>` : ''}
    <dl class="figures">
      <div><dt>Clicks</dt><dd>${number(totals.clicks)}<span>${earlier(before.clicks)}</span></dd></div>
      <div><dt>Visitors</dt><dd>${number(totals.visitors)}<span>${earlier(before.visitors)}</span></dd></div>
      <div><dt>Sales</dt><dd>${number(totals.sales)}<span>${earlier(before.sales)}</span></dd></div>
      <div><dt>Commission approved</dt><dd>${amounts(sales, 'approved') || formatMoney(0, ctx.settings.currency)}<span>${amounts(sales, 'pending') ? `${amounts(sales, 'pending')} pending` : 'Nothing pending'}</span></dd></div>
    </dl>
    ${chart(daily.labels, daily.counts, 1136, 180, 'All sites')}
    <div class="columns">
      ${ranking('Top sites', sites, (row) => `/admin/sites/${row.id}`)}
      ${ranking('Shared by', members, (row) => (row.id ? `/admin/members/${row.id}` : `/admin/clicks?member=public&days=${days}`))}
      ${ranking('Came from', sources)}
    </div>`,
  });
}

export function adminSites(ctx, { filter, sites, found, clicked, pager, siteCount, categories, daily, lastClick }) {
  const max = Math.max(1, ...sites.flatMap((s) => daily.get(s.id)));
  const filtered = filter.q || filter.status || filter.category || filter.clicked;
  return layout(ctx, {
    title: 'Sites', wide: true,
    body: html`
    <div class="head">
      <h1>Sites</h1>
      ${siteCount ? html`<div class="actions"><a class="button" href="/admin/sites/import">Add many</a><a class="button primary" href="/admin/sites/new">Add site</a></div>` : ''}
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
      <p class="count">${filtered ? `${plural(found, 'site')} of ${number(siteCount)}` : plural(siteCount, 'site')}, ${number(clicked)} clicked at least once
        ${found ? html`<a class="export" href="/admin/sites.csv?${new URLSearchParams([...ctx.query].filter(([key]) => !['page', 'ok'].includes(key)))}">Export CSV</a>` : ''}</p>
      ${sites.length ? html`<form method="post" action="/admin/sites/bulk" id="bulk" class="bulk">${csrf(ctx)}
        <strong data-selected>With selected</strong>
        <button name="action" value="activate">Activate</button>
        <button name="action" value="pause">Pause</button>
        <button name="action" value="delete" data-confirm="Delete the selected sites and all their clicks and sales? This cannot be undone.">Delete</button>
        <span class="move"><input name="category" list="bulk-categories" maxlength="60" placeholder="Category" aria-label="Category" autocomplete="off"><button name="action" value="category">Set category</button></span>
        <datalist id="bulk-categories">${categories.map((c) => html`<option value="${c}">`)}</datalist>
      </form>
      <table class="rows selectable">
      <thead><tr><th class="tick"><input type="checkbox" data-all aria-label="Select all sites on this page"></th><th>Site</th><th>Last clicked</th><th>Last 14 days</th><th class="num">Clicks</th><th class="num">Visitors</th><th>Status</th><th><span class="sr">Tracked link</span></th></tr></thead>
      <tbody>${sites.map((site) => html`<tr data-site="${site.id}">
        <td class="tick"><input type="checkbox" name="id" value="${site.id}" form="bulk" aria-label="Select ${site.name}"></td>
        <td class="main"><a href="/admin/sites/${site.id}"><strong>${site.name}</strong></a><span class="sub">${[domainOf(site.url), site.category, site.commission, site.ends_on && `${site.ends_on < localDay(Date.now()) ? 'ended' : 'ends'} ${DAY(site.ends_on)}`].filter(Boolean).join(', ')}</span></td>
        <td data-label="Last clicked" data-last>${lastClicked(site.last)}</td>
        <td data-label="Last 14 days" data-bars>${bars(daily.labels, daily.get(site.id), max, { width: 126, height: 28, label: site.name })}</td>
        <td class="num" data-label="Clicks" data-total>${number(site.total)}</td>
        <td class="num" data-label="Visitors" data-visitors>${number(site.visitors)}</td>
        <td data-label="Status"><form method="post" action="/admin/sites/${site.id}/status" data-toggle>${csrf(ctx)}
          <input type="hidden" name="status" value="${site.status === 'active' ? 'paused' : 'active'}">
          <button class="switch" role="switch" aria-checked="${site.status === 'active' ? 'true' : 'false'}" aria-label="${site.name} active"><i></i><span>${site.status === 'active' ? 'Active' : 'Paused'}</span></button></form></td>
        <td class="end"><button type="button" data-copy="${ctx.base}/go/${site.slug}" aria-label="Copy link for ${site.name}">Copy link</button></td>
      </tr>`)}</tbody></table>${pageLinks(ctx, pager)}` : empty('Nothing matches', 'Try a shorter word, or set the filters back to Any.')}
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
      ${field({ label: 'Short name in the link', name: 'slug', value: values.slug, error: errors.slug, hint: 'Links you already shared keep working if you change this', attrs: html`maxlength="60" autocomplete="off" spellcheck="false"` })}
      ${field({ label: 'Sub-ID parameter', name: 'subid_param', value: values.subid_param, error: errors.subid_param, hint: 'If the program supports it (often “subid” or “aff_sub”), each click sends the member code and click number, so you can match sales to members', attrs: html`maxlength="40" autocomplete="off" spellcheck="false"` })}
    </details>
    ${field({ label: 'Last day of the offer', name: 'ends_on', type: 'date', value: values.ends_on, error: errors.ends_on, hint: 'Leave empty if it has no end. The link pauses itself after this day' })}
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

const postbackHelp = (ctx, site) => html`<details class="postback"><summary>Record sales automatically</summary>
  <p>If the affiliate program supports postbacks (also called server-to-server tracking), give it this address. Replace each part in brackets with the program’s own placeholder.</p>
  ${copyable(`${ctx.base}/postback/${site.postback_key}?id={order}&amount={commission}&currency={currency}&status={status}&subid={subid}`, 'Postback address')}
  <ul>
    <li><b>id</b> and <b>amount</b> are required. Sending the same id again updates that sale.</li>
    <li><b>status</b> can be approved, pending or rejected. Without it, sales wait as pending.</li>
    <li><b>subid</b> says which member made the sale. ${site.subid_param
      ? html`This site already sends it as “${site.subid_param}”.`
      : html`It only works after you fill in “Sub-ID parameter” under Link options.`}</li>
  </ul>
  <p>Anyone with this address can add sales, so keep it private.</p>
  <form method="post" action="/admin/sites/${site.id}/postback" data-confirm="Create a new address? The current one stops working right away.">${csrf(ctx)}<button>Create a new address</button></form>
</details>`;

export function adminSite(ctx, { site, values, errors, categories, totals, old, labels, counts, recent, sales }) {
  return layout(ctx, {
    title: site.name, wide: true,
    body: html`
    <p class="back"><a href="/admin/sites">All sites</a></p>
    <div class="head"><div><h1>${site.name}</h1><p class="lead">${totals.total
      ? `${plural(totals.total, 'click')} from ${plural(totals.visitors, 'visitor')}.`
      : old.total ? 'No recent clicks.' : 'Nobody has clicked this link yet.'}${olderClicks(old)}</p></div>
      ${copyable(`${ctx.base}/go/${site.slug}`, 'Tracked link')}</div>
    <div class="split">
      <section aria-label="Edit site">
        <h2>Details</h2>
        <form method="post" action="/admin/sites/${site.id}" class="stack">${csrf(ctx)}${siteFields({ values, errors, categories })}
          <button class="primary">Save changes</button></form>
        <form method="post" action="/admin/sites/${site.id}/delete" class="danger" data-confirm="Delete ${site.name} with its ${plural(totals.total, 'click')} and ${plural(saleCount(sales, 'approved', 'pending', 'rejected'), 'sale')}? This cannot be undone.">${csrf(ctx)}
          <button class="plain">Delete site with its clicks and sales</button></form>
      </section>
      <section aria-label="Clicks">
        <h2>Clicks, last 30 days</h2>
        ${chart(labels, counts, 600, 140, site.name)}
        <div class="head small"><h2>Latest clicks</h2>${recent.length ? html`<a href="/admin/clicks?site=${site.id}&days=0">See all</a>` : ''}</div>
        ${recent.length ? html`<table class="rows compact"><thead><tr><th>When</th><th>Shared by</th><th>Came from</th><th>Device</th></tr></thead>
          <tbody>${recent.map((c) => html`<tr><td class="main">${when(c.ts)}</td><td data-label="Shared by">${c.member_name ?? 'Public page'}</td><td data-label="Came from">${cameFrom(c)}</td><td data-label="Device">${c.device}</td></tr>`)}</tbody></table>`
          : html`<p>Share the tracked link above. Each click is listed here with its time and source.</p>`}
        <div class="head small"><h2>Sales</h2><a href="/admin/sales/new?site=${site.id}">Add sale</a></div>
        <p class="lead">${saleCount(sales, 'approved', 'pending')
          ? html`<a href="/admin/sales?site=${site.id}&days=0">${plural(saleCount(sales, 'approved', 'pending'), 'sale')}</a>: ${[
            amounts(sales, 'approved') && `${amounts(sales, 'approved')} approved`, amounts(sales, 'pending') && `${amounts(sales, 'pending')} pending`].filter(Boolean).join(', ')}.`
          : 'No sales recorded for this site yet.'}</p>
        ${postbackHelp(ctx, site)}
      </section>
    </div>`,
  });
}

// ---------- admin: clicks ----------

export function adminClicks(ctx, { filter, totals, pager, clicks, sites, members, lastClick }) {
  const query = new URLSearchParams(ctx.query);
  query.delete('page');
  query.delete('ok');
  return layout(ctx, {
    title: 'Clicks', wide: true,
    body: html`
    <div class="head"><h1>Clicks</h1><a class="button" href="/admin/clicks.csv?${query}" id="export">Export CSV</a></div>
    <form class="filters" data-live>
      ${select('site', 'Site', [['', 'All'], ...sites.map((s) => [s.id, s.name])], filter.siteId)}
      ${select('member', 'Shared by', [['', 'Anyone'], ['public', 'Public page'], ...members.map((m) => [m.id, m.name])], filter.member)}
      ${select('days', 'Period', PERIODS, filter.days)}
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
        <td data-label="Came from">${cameFrom(c)}</td>
        <td data-label="Device">${c.bot ? 'Bot' : c.device}</td></tr>`)}</tbody></table>
      ${pageLinks(ctx, pager, ['Newer', 'Older'])}`
      : empty('No clicks here yet', 'Try a longer period or another site. New clicks appear within seconds.')}
    </div>`,
  });
}

// ---------- admin: sales ----------

const PERIODS = [[1, 'Today'], [7, 'Last 7 days'], [30, 'Last 30 days'], [0, 'All time']];

export function adminSales(ctx, { filter, sales, sums, sites, members }) {
  const query = new URLSearchParams(ctx.query);
  query.delete('ok');
  const quick = (sale, status, label) => html`<form method="post" action="/admin/sales/${sale.id}/status">${csrf(ctx)}<button name="status" value="${status}">${label}</button></form>`;
  const summary = Object.keys(SALE).filter((status) => amounts(sums, status)).map((status) => `${amounts(sums, status)} ${status}`).join(', ');
  const total = saleCount(sums, ...Object.keys(SALE));
  return layout(ctx, {
    title: 'Sales', wide: true,
    body: html`
    <div class="head"><h1>Sales</h1><div class="actions"><a class="button" href="/admin/sales.csv?${query}" id="export">Export CSV</a><a class="button primary" href="/admin/sales/new">Add sale</a></div></div>
    <form class="filters" data-live>
      ${select('site', 'Site', [['', 'All'], ...sites.map((s) => [s.id, s.name])], filter.siteId)}
      ${select('member', 'Shared by', [['', 'Anyone'], ['public', 'Public page'], ...members.map((m) => [m.id, m.name])], filter.member)}
      ${select('status', 'Status', [['', 'Any'], ...Object.entries(SALE)], filter.status)}
      ${select('days', 'Period', PERIODS, filter.days)}
      <button class="nojs">Apply</button>
    </form>
    <div id="results">
      <p class="count">${plural(total, 'sale')}${summary ? `: ${summary}` : ''}</p>
      ${sales.length ? html`<table class="rows compact"><thead><tr><th>Date</th><th>Site</th><th>Shared by</th><th>Order number</th><th class="num">Commission</th><th>Status</th><th><span class="sr">Actions</span></th></tr></thead>
      <tbody>${sales.map((sale) => html`<tr class="${sale.status === 'rejected' ? 'off' : ''}">
        <td class="main">${localDay(sale.ts)}<span class="sub">${sale.origin === 'postback' ? 'Automatic' : 'Added by hand'}</span></td>
        <td data-label="Site"><a href="/admin/sites/${sale.site_id}">${sale.site_name}</a></td>
        <td data-label="Shared by">${sale.member_name ?? 'Public page'}</td>
        <td data-label="Order number" class="wrap">${sale.reference || 'None'}</td>
        <td data-label="Commission" class="num">${formatMoney(sale.amount, sale.currency)}${sale.share && sale.user_id && sale.status !== 'rejected' ? html`<span class="sub">${formatMoney(sale.member_amount, sale.currency)} for member</span>` : ''}</td>
        <td data-label="Status">${SALE[sale.status]}</td>
        <td class="end"><div class="actions">${sale.status === 'pending' ? [quick(sale, 'approved', 'Approve'), quick(sale, 'rejected', 'Reject')] : ''}<a class="button" href="/admin/sales/${sale.id}">Edit</a></div></td>
      </tr>`)}</tbody></table>
      ${sales.length < total ? html`<p class="none">Showing the latest ${number(sales.length)}. Export CSV to get all of them.</p>` : ''}`
      : empty('No sales here yet', 'Add one by hand, or open a site and connect its affiliate program to record sales automatically.')}
    </div>`,
  });
}

export function adminSale(ctx, { sale, values, errors, sites, members }) {
  const pickOne = (name, label, list) => html`<div class="field"><label for="${name}">${label}</label>
    <select id="${name}" name="${name}" ${errors[name] ? html`aria-invalid="true" aria-describedby="${name}-error"` : ''}>${options(list, values[name])}</select>
    ${errors[name] ? html`<p class="error" id="${name}-error">${errors[name]}</p>` : ''}</div>`;
  return layout(ctx, {
    title: sale ? 'Edit sale' : 'Add sale', narrow: true,
    body: html`<h1>${sale ? 'Edit sale' : 'Add sale'}</h1>
    <form method="post" action="${sale ? `/admin/sales/${sale.id}` : '/admin/sales'}" class="stack">${csrf(ctx)}
      ${pickOne('site_id', 'Site', [['', 'Pick a site'], ...sites.map((s) => [s.id, s.name])])}
      ${pickOne('user_id', 'Shared by', [['', 'Public page'], ...members.map((m) => [m.id, m.name])])}
      <div class="pair">
        ${field({ label: 'Commission', name: 'amount', value: values.amount, error: errors.amount, attrs: html`required inputmode="decimal" maxlength="20" autocomplete="off"` })}
        ${field({ label: 'Currency', name: 'currency', value: values.currency, error: errors.currency, attrs: html`required maxlength="3" autocomplete="off" spellcheck="false"` })}
      </div>
      <div class="pair">
        ${field({ label: 'Date', name: 'date', type: 'date', value: values.date, error: errors.date, attrs: html`required max="${localDay(Date.now())}"` })}
        ${field({ label: 'Order number', name: 'reference', value: values.reference, error: errors.reference, attrs: html`maxlength="100" placeholder="Optional" autocomplete="off"` })}
      </div>
      <fieldset class="radios"><legend>Status</legend>
        ${Object.entries(SALE).map(([value, label]) => html`<label><input type="radio" name="status" value="${value}" ${values.status === value ? 'checked' : ''}> ${label}</label>`)}</fieldset>
      <button class="primary">${sale ? 'Save changes' : 'Add sale'}</button></form>
    ${sale ? html`<form method="post" action="/admin/sales/${sale.id}/delete" class="danger" data-confirm="Delete this sale? This cannot be undone.">${csrf(ctx)}<button class="plain">Delete sale</button></form>` : ''}`,
  });
}

// ---------- admin: members ----------

const ACCESS = { active: '', pending: 'Waiting for approval', suspended: 'Suspended' };

const memberAction = (ctx, member, action, label, { cls = '', confirm = '', from = '' } = {}) => html`<form method="post" action="/admin/members/${member.id}" ${confirm ? html`data-confirm="${confirm}"` : ''}>${csrf(ctx)}
  ${from ? html`<input type="hidden" name="from" value="${from}">` : ''}<button name="action" value="${action}" class="${cls}">${label}</button></form>`;

export function adminMembers(ctx, { users, balances, q, values, errors }) {
  const owed = (user) => money(balances.filter((row) => row.user_id === user.id), 'owed');
  return layout(ctx, {
    title: 'Members', wide: true,
    body: html`
    <div class="head"><h1>Members</h1></div>
    <details class="add" ${Object.keys(errors).length ? 'open' : ''}><summary class="button primary">Add member</summary>
      <form method="post" action="/admin/members" class="stack">${csrf(ctx)}${personFields(values, errors)}
        <fieldset class="radios"><legend>Access</legend>
          <label><input type="radio" name="role" value="member" ${values.role !== 'admin' ? 'checked' : ''}> Member, sees only their own links, clicks and sales</label>
          <label><input type="radio" name="role" value="admin" ${values.role === 'admin' ? 'checked' : ''}> Admin, controls everything</label></fieldset>
        <button class="primary">Add member</button></form></details>
    <form class="filters" role="search" data-live><input type="search" name="q" value="${q}" placeholder="Search name or email" aria-label="Search members"><button class="nojs">Search</button></form>
    <div id="results">${users.length ? html`<table class="rows">
      <thead><tr><th>Member</th><th>Access</th><th class="num">Clicks</th><th>Last click</th>${balances.length ? html`<th class="num">To be paid</th>` : ''}<th><span class="sr">Actions</span></th></tr></thead>
      <tbody>${users.map((user) => html`<tr>
        <td class="main"><a href="/admin/members/${user.id}"><strong>${user.name}</strong></a>${user.id === ctx.user.id ? ' (you)' : ''}<span class="sub">${user.email}</span></td>
        <td data-label="Access">${user.role === 'admin' ? 'Admin' : 'Member'}${ACCESS[user.status] ? html`<span class="sub state">${ACCESS[user.status]}</span>` : ''}</td>
        <td class="num" data-label="Clicks">${number(user.total)}</td>
        <td data-label="Last click">${lastClicked(user.last)}</td>
        ${balances.length ? html`<td class="num" data-label="To be paid">${owed(user) || 'Nothing'}</td>` : ''}
        <td class="end"><div class="actions">${user.status === 'pending' ? memberAction(ctx, user, 'activate', 'Approve', { cls: 'primary', from: 'list' }) : ''}
          <a class="button" href="/admin/members/${user.id}" aria-label="Open ${user.name}">Open</a></div></td></tr>`)}</tbody></table>`
      : empty('Nobody matches', 'Try part of the name or email.')}</div>`,
  });
}

function payments(ctx, { member, balance, payouts, payment, errors }) {
  if (!balance.length && !payouts.length) return '';
  const next = balance.find((row) => row.owed > 0);
  const over = balance.filter((row) => row.owed < 0).map((row) => formatMoney(-row.owed, row.currency)).join(' + ');
  const shown = payment ?? { amount: next ? (next.owed / 100).toFixed(2) : '', currency: next?.currency ?? ctx.settings.currency };
  return html`<h2 class="next">Payments</h2>
    <p class="lead">Earned ${money(balance, 'earned') || 'nothing yet'}, ${money(balance, 'paid') ? `${money(balance, 'paid')} paid` : 'nothing paid yet'}. ${next
      ? html`<strong>To be paid: ${money(balance, 'owed')}</strong>` : 'Nothing left to pay.'}${over ? ` Paid ${over} more than earned.` : ''}</p>
    <p class="hint gap">Pay the member yourself, then note it here. Linkdesk does not move money.</p>
    <form method="post" action="/admin/members/${member.id}" class="stack">${csrf(ctx)}<input type="hidden" name="action" value="pay">
      <div class="pair">
        ${field({ label: 'Amount paid', name: 'amount', value: shown.amount, error: errors.amount, attrs: html`required inputmode="decimal" maxlength="20" autocomplete="off"` })}
        ${field({ label: 'Currency', name: 'currency', value: shown.currency, error: errors.currency, attrs: html`required maxlength="3" autocomplete="off" spellcheck="false"` })}</div>
      ${field({ label: 'Note', name: 'note', value: shown.note, attrs: html`maxlength="100" placeholder="Optional, such as bank transfer" autocomplete="off"` })}
      <button>Save payment</button></form>
    ${payouts.length ? html`<table class="rows compact gap"><thead><tr><th>Paid on</th><th class="num">Amount</th><th>Note</th><th><span class="sr">Actions</span></th></tr></thead>
      <tbody>${payouts.map((row) => html`<tr><td class="main">${localDay(row.ts)}</td><td class="num" data-label="Amount">${formatMoney(row.amount, row.currency)}</td><td data-label="Note" class="wrap">${row.note || 'None'}</td>
        <td class="end"><form method="post" action="/admin/members/${member.id}" data-confirm="Remove this payment of ${formatMoney(row.amount, row.currency)}?">${csrf(ctx)}<input type="hidden" name="payout" value="${row.id}"><button name="action" value="unpay" class="plain" aria-label="Remove payment of ${formatMoney(row.amount, row.currency)}">Remove</button></form></td></tr>`)}</tbody></table>` : ''}`;
}

export function adminMember(ctx, { member, values, errors, totals, old, daily, sites, sources, recent, sales, balance, payouts, payment }) {
  const self = member.id === ctx.user.id;
  const act = (action, label, options) => memberAction(ctx, member, action, label, options);
  const access = { active: member.role === 'admin' ? 'Admin' : 'Member' }[member.status] ?? ACCESS[member.status];
  const commission = ['approved', 'pending'].map((status) => amounts(sales, status) && `${amounts(sales, status)} ${status}`).filter(Boolean).join(', ');
  const made = saleCount(sales, 'approved', 'pending');
  return layout(ctx, {
    title: member.name, wide: true,
    body: html`
    <p class="back"><a href="/admin/members">All members</a></p>
    <div class="head"><div><h1>${member.name}</h1><p class="lead">${access}. ${totals.total
      ? html`<a href="/admin/clicks?member=${member.id}&days=0">${plural(totals.total, 'click')}</a> from ${plural(totals.visitors, 'visitor')}`
      : old.total ? 'No recent clicks' : 'No clicks yet'}${made ? html`, <a href="/admin/sales?member=${member.id}&days=0">${plural(made, 'sale')}</a>: ${commission}` : ''}.${olderClicks(old)}</p></div>
      ${member.status === 'pending' ? act('activate', 'Approve', { cls: 'primary' }) : ''}</div>
    <div class="split">
      <section aria-label="Edit member">
        <h2>Details</h2>
        ${self ? html`<p class="gap">This is your own account. <a href="/account">Change your name or password</a></p>` : html`
        <form method="post" action="/admin/members/${member.id}" class="stack">${csrf(ctx)}<input type="hidden" name="action" value="edit">
          ${field({ label: 'Name', name: 'name', value: values.name, error: errors.name, attrs: html`required maxlength="80" autocomplete="off"` })}
          ${field({ label: 'Email', name: 'email', type: 'email', value: values.email, error: errors.email, hint: 'Used to log in', attrs: html`required maxlength="200" autocomplete="off"` })}
          <button class="primary">Save changes</button></form>
        <h2 class="next">New password</h2>
        <form method="post" action="/admin/members/${member.id}" class="stack">${csrf(ctx)}<input type="hidden" name="action" value="password">
          ${field({ label: 'Password', name: 'password', error: errors.password, hint: `At least ${MIN_PASSWORD} characters. Logs them out everywhere, so send them the new one`, attrs: html`required minlength="${MIN_PASSWORD}" maxlength="200" autocomplete="off" spellcheck="false"` })}
          <button>Set password</button></form>
        <h2 class="next">Access</h2>
        <div class="actions gap">
          ${member.role === 'admin' ? act('demote', 'Remove admin access') : act('promote', 'Make admin', { confirm: `Give ${member.name} full control of sites, members and settings?` })}
          ${member.status === 'suspended' ? act('activate', 'Restore access')
            : act('suspend', member.status === 'pending' ? 'Reject' : 'Suspend', { confirm: `Suspend ${member.name}? They cannot log in and their links stop working until you restore access.` })}
        </div>
        <div class="danger">${act('delete', 'Delete member', { cls: 'plain', confirm: `Delete ${member.name}? Their links stop working. Their clicks and sales stay, shown as Public page.${payouts.length ? ' Their payment history is deleted.' : ''}` })}</div>`}
      </section>
      <section aria-label="Clicks">
        <h2>Clicks, last 30 days</h2>
        ${chart(daily.labels, daily.counts, 600, 140, member.name)}
        ${totals.total ? html`<div class="columns even">${ranking('Top sites', sites, (row) => `/admin/sites/${row.id}`)}${ranking('Came from', sources)}</div>
        <div class="head small"><h2>Latest clicks</h2><a href="/admin/clicks?member=${member.id}&days=0">See all</a></div>
        <table class="rows compact"><thead><tr><th>When</th><th>Site</th><th>Came from</th><th>Device</th></tr></thead>
          <tbody>${recent.map((c) => html`<tr><td class="main">${when(c.ts)}</td><td data-label="Site">${c.site_name}</td><td data-label="Came from">${cameFrom(c)}</td><td data-label="Device">${c.device}</td></tr>`)}</tbody></table>` : ''}
        ${payments(ctx, { member, balance, payouts, payment, errors })}
      </section>
    </div>`,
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
      <h2>Sales</h2>
      <div class="pair">
        ${field({ label: 'Main currency', name: 'currency', value: values.currency, error: errors.currency, attrs: html`required maxlength="3" autocomplete="off" spellcheck="false"` })}
        ${field({ label: 'Member share, %', name: 'member_share', value: values.member_share, error: errors.member_share, attrs: html`required inputmode="numeric" maxlength="3" autocomplete="off" aria-describedby="share-hint"` })}
      </div>
      <p class="hint" id="share-hint">Members see this part of each commission as theirs. With 0 they see their sales without amounts. A change applies to new sales only.</p>
      <h2>Click history</h2>
      <div class="field"><label for="retention_days">Keep clicks for</label>
        <p class="hint" id="retention-hint">Older clicks are deleted for good, starting when you save. Their number and last date are kept</p>
        <select id="retention_days" name="retention_days" aria-describedby="retention-hint">${options([['30', '30 days'], ['90', '90 days'], ['365', '1 year'], ['730', '2 years'], ['0', 'Forever']], values.retention_days)}</select></div>
      <button class="primary">Save changes</button>
    </form>
    <h2>Backup</h2>
    <form method="post" action="/admin/backup" class="stack">${csrf(ctx)}
      <p>One file with all sites, clicks, sales, members and settings. Keep it private.</p>
      <button>Download backup</button></form>`,
  });
}
