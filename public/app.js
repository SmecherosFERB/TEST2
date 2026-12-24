document.documentElement.classList.add('js');

const $ = (selector, root = document) => root.querySelector(selector);
const toast = $('.toast');
let toastTimer;
function hideToastSoon() {
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.removeAttribute('data-show'), 2600);
}
function say(text) {
  toast.textContent = text;
  toast.setAttribute('data-show', '');
  hideToastSoon();
}
if (toast.hasAttribute('data-show')) {
  hideToastSoon();
  const url = new URL(location);
  url.searchParams.delete('ok');
  history.replaceState(null, '', url);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch { // the clipboard API needs https or localhost
    const box = document.createElement('textarea');
    box.value = text;
    document.body.append(box);
    box.select();
    const done = document.execCommand('copy');
    box.remove();
    if (!done) return say('Copying is blocked. Select the link and copy it.');
  }
  return say('Link copied');
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-copy]');
  if (button) copy(button.dataset.copy);
  for (const menu of document.querySelectorAll('.menu[open]')) if (!menu.contains(event.target)) menu.open = false;
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  for (const menu of document.querySelectorAll('.menu[open]')) {
    menu.open = false;
    $('summary', menu).focus();
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target;
  const question = event.submitter?.dataset.confirm ?? form.dataset.confirm;
  if (question && !confirm(question)) return event.preventDefault();
  if (!form.hasAttribute('data-toggle')) return undefined;
  event.preventDefault();
  const button = $('button', form);
  button.disabled = true;
  try {
    const res = await fetch(form.action, { method: 'POST', headers: { Accept: 'application/json' }, body: new URLSearchParams(new FormData(form)) });
    if (!res.ok || res.redirected) throw new Error();
    const active = (await res.json()).status === 'active';
    button.setAttribute('aria-checked', active);
    $('span', button).textContent = active ? 'Active' : 'Paused';
    form.elements.status.value = active ? 'paused' : 'active';
    say(active ? 'Link is active' : 'Link is paused');
  } catch {
    say('Not saved. Reload the page and try again.');
  }
  button.disabled = false;
  return button.focus();
});

// Selecting sites shows what can be done with them.
function updateSelection() {
  const bulk = $('#bulk');
  if (!bulk) return;
  const boxes = [...document.querySelectorAll('input[form=bulk][name=id]')];
  const count = boxes.filter((box) => box.checked).length;
  const all = $('[data-all]');
  all.checked = count > 0 && count === boxes.length;
  all.indeterminate = count > 0 && count < boxes.length;
  bulk.classList.toggle('on', count > 0);
  $('[data-selected]', bulk).textContent = `${count} selected`;
}
document.addEventListener('change', (event) => {
  if (event.target.matches('[data-all]')) {
    for (const box of document.querySelectorAll('input[form=bulk][name=id]')) box.checked = event.target.checked;
  }
  if (event.target.matches('[data-all], input[form=bulk]')) updateSelection();
});
updateSelection();

// Filters update the results while you type, and keep the address shareable.
let request;
async function refresh(form) {
  const params = new URLSearchParams(new FormData(form));
  for (const [key, value] of [...params]) if (!value) params.delete(key);
  const url = `${location.pathname}${params.size ? `?${params}` : ''}`;
  request?.abort();
  request = new AbortController();
  const { signal } = request;
  const results = $('#results');
  results.setAttribute('aria-busy', 'true');
  try {
    const res = await fetch(url, { signal });
    if (!res.ok || res.redirected) return location.assign(url);
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    results.replaceWith($('#results', doc));
    updateSelection();
    const link = $('#export');
    if (link) link.href = $('#export', doc).getAttribute('href');
    history.replaceState(null, '', url);
  } catch (error) {
    if (error.name !== 'AbortError') location.assign(url);
  }
  return undefined;
}
for (const form of document.querySelectorAll('form[data-live]')) {
  let timer;
  form.addEventListener('input', (event) => {
    clearTimeout(timer);
    timer = setTimeout(() => refresh(form), ['search', 'text'].includes(event.target.type) ? 220 : 0);
  });
  form.addEventListener('submit', (event) => { event.preventDefault(); clearTimeout(timer); refresh(form); });
}

// New clicks show up without reloading.
function ago(ts) {
  const minutes = Math.round((Date.now() - ts) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  return null;
}
function updateTimes() {
  for (const el of document.querySelectorAll('time')) {
    const text = ago(Date.parse(el.dateTime));
    if (text) el.textContent = text;
  }
}
async function pulse() {
  const results = $('#results[data-pulse]');
  if (!results || document.hidden) return;
  let data;
  try {
    const res = await fetch(`/admin/pulse?since=${results.dataset.pulse}`);
    if (!res.ok || res.redirected) return;
    data = await res.json();
  } catch { return; }
  if (!results.isConnected || !data.fresh) return;
  if (results.hasAttribute('data-log')) {
    const button = $('.fresh', results);
    button.textContent = `Show ${data.fresh} new click${data.fresh === 1 ? '' : 's'}`;
    button.hidden = false;
    button.onclick = () => location.reload();
    return;
  }
  results.dataset.pulse = data.last;
  let fresh;
  try {
    const res = await fetch(location.href);
    if (!res.ok || res.redirected) return;
    fresh = $('#results', new DOMParser().parseFromString(await res.text(), 'text/html'));
  } catch { return; }
  if (!fresh || !results.isConnected) return;
  // Rows keep their place, so nothing jumps away while you are reaching for it.
  $('.count', results).replaceWith($('.count', fresh));
  for (const row of results.querySelectorAll('tr[data-site]')) {
    const next = $(`tr[data-site="${row.dataset.site}"]`, fresh);
    if (!next) continue;
    for (const cell of ['[data-last]', '[data-bars]', '[data-total]', '[data-visitors]']) {
      $(cell, row).replaceChildren(...$(cell, next).childNodes);
    }
    if (!data.sites.includes(Number(row.dataset.site))) continue;
    row.classList.remove('landed');
    void row.offsetWidth; // restarts the highlight
    row.classList.add('landed');
  }
}
if ($('[data-pulse]')) {
  setInterval(pulse, 5000);
  document.addEventListener('visibilitychange', pulse);
}
setInterval(updateTimes, 30000);

// Bar values on hover.
const tip = document.createElement('div');
tip.className = 'tip';
tip.hidden = true;
document.body.append(tip);
document.addEventListener('pointerover', (event) => {
  const bar = event.target.closest?.('[data-tip]');
  tip.hidden = !bar;
  if (!bar) return;
  const box = bar.getBoundingClientRect();
  tip.textContent = bar.dataset.tip;
  const half = tip.offsetWidth / 2 + 8;
  tip.style.left = `${Math.min(innerWidth - half, Math.max(half, box.left + box.width / 2))}px`;
  tip.style.top = `${box.top}px`;
});
