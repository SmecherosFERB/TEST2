import { randomInt } from 'node:crypto';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => ENTITIES[c]);

class Html {
  constructor(text) { this.text = text; }
  toString() { return this.text; }
}

/** Tagged template that escapes every value unless it is itself html`...`. */
export function html(strings, ...values) {
  let out = strings[0];
  values.forEach((value, i) => { out += render(value) + strings[i + 1]; });
  return new Html(out);
}

function render(value) {
  if (value === null || value === undefined || value === false || value === true) return '';
  if (value instanceof Html) return value.text;
  if (Array.isArray(value)) return value.map(render).join('');
  return escapeHtml(value);
}

const CODE_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
export const randomCode = (length) =>
  Array.from({ length }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');

export const slugify = (text) =>
  text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');

/** Returns a normalised http(s) URL, or null when the text is not one. */
export function parseUrl(text) {
  let value = text.trim();
  if (!value || /\s/.test(value)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(value)) return null; // javascript:, mailto:, ...
    value = `https://${value}`;
  }
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    if (!url.hostname.includes('.') && url.hostname !== 'localhost') return null;
    return url.href;
  } catch {
    return null;
  }
}

export const domainOf = (url) => new URL(url).hostname.replace(/^www\./, '');

/** Adds a query parameter as text, so the rest of the affiliate URL stays byte-for-byte as entered. */
export function addParam(url, name, value) {
  const [base, ...hash] = url.split('#');
  const joiner = !base.includes('?') ? '?' : /[?&]$/.test(base) ? '' : '&';
  const tail = hash.length ? `#${hash.join('#')}` : '';
  return `${base}${joiner}${encodeURIComponent(name)}=${encodeURIComponent(value)}${tail}`;
}

const BOT = /(?<!cu)bot\b|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|embedly|headless|lighthouse|monitor|uptime|curl|wget|python|java\/|okhttp|go-http|axios|node-fetch|undici|scrapy|httpclient|libwww/i;
export const isBot = (ua) => !ua || BOT.test(ua);

export function deviceOf(ua) {
  if (/ipad|tablet|android(?!.*mobile)/i.test(ua)) return 'Tablet';
  if (/mobi|iphone|ipod|android/i.test(ua)) return 'Phone';
  return 'Computer';
}

export function relativeTime(ts, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return 'just now';
  const units = [[60, 'minute'], [24, 'hour'], [30, 'day'], [12, 'month'], [Infinity, 'year']];
  let n = Math.max(1, Math.round(s / 60));
  for (const [size, unit] of units) {
    if (n < size) return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
    n = Math.max(1, Math.round(n / size));
  }
}

export function exactTime(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${localDay(ts)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function localDay(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The last `count` local calendar days, oldest first, as YYYY-MM-DD. */
export function lastDays(count, now = Date.now()) {
  const d = new Date(now);
  return Array.from({ length: count }, (_, i) =>
    localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - (count - 1 - i)).getTime()));
}

export const startOfDaysAgo = (count, now = Date.now()) => {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - (count - 1)).getTime();
};

export const formatMoney = (hundredths, currency) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(hundredths / 100);

/** Reads 12.5, 12,50 or 1,234.50 as hundredths. Returns null when it is not a positive amount. */
export function parseAmount(text) {
  let value = text.trim().replace(/\s/g, '');
  const comma = value.lastIndexOf(',');
  const dot = value.lastIndexOf('.');
  if (comma > dot && (dot >= 0 || value.length - comma <= 3)) value = value.replaceAll('.', '').replace(',', '.');
  else value = value.replaceAll(',', '');
  if (!/^\d+(\.\d+)?$/.test(value)) return null;
  const hundredths = Math.round(Number(value) * 100);
  return hundredths <= 1e11 ? hundredths : null;
}

export const cleanTag = (text) => (text ?? '').normalize('NFKD').trim().replace(/\s+/g, '-').replace(/[^\w-]/g, '').slice(0, 40);

export function csv(rows) {
  const cell = (value) => {
    let text = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`; // stops spreadsheets running it as a formula
    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return rows.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}
