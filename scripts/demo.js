// Starts Linkdesk with made-up sites and clicks, in its own throwaway database.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { setValue } from '../src/db.js';
import { addPayout, addSale, addSite, addUser, balances, recordClick } from '../src/store.js';

const port = Number(process.env.PORT) || 3000;
const dir = mkdtempSync(join(tmpdir(), 'linkdesk-demo-'));
const dbPath = join(dir, 'demo.db');
const { server, db } = createApp({ dbPath });
setValue(db, 'member_share', '50');

const password = await hashPassword('demo-password');
addUser(db, { email: 'admin@example.com', name: 'Demo Admin', password, role: 'admin' });
const members = [
  addUser(db, { email: 'ana@example.com', name: 'Ana', password }),
  addUser(db, { email: 'mihai@example.com', name: 'Mihai', password }),
];
addUser(db, { email: 'elena@example.com', name: 'Elena', password, status: 'pending' });

const sites = [
  ['Northwind Hosting', 'hosting.example.com/?ref=demo', 'Hosting', '30% first year', 'Managed hosting for small websites.', 9],
  ['Pixel Pantry', 'pixels.example.com/join?aff=demo', 'Design', '20% per sale', 'Icons and illustrations, sold one by one.', 5],
  ['Tidy Ledger', 'ledger.example.com/?via=demo', 'Finance', '€15 per signup', 'Bookkeeping for freelancers.', 3],
  ['Fable Audio', 'audio.example.com/?partner=demo', 'Design', '€8 per trial', 'Royalty-free music and sound effects.', 2],
  ['Quick Domains', 'domains.example.net/?a=demo', 'Hosting', '€2 per domain', 'Cheap domain registration and renewals.', 1],
  ['Lumen Mail', 'mail.example.org/?ref=demo', 'Marketing', '25% monthly', 'Newsletters without the clutter.', 0],
];
const sources = ['', '', 'google.com', 'youtube.com', 'reddit.com'];
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const clicks = [];
for (const [name, url, category, commission, description, weight] of sites) {
  const siteId = addSite(db, { name, url: `https://${url}`, category, commission, description, status: name === 'Quick Domains' ? 'paused' : 'active' });
  for (let day = 0; day < 30; day += 1) {
    for (let i = Math.round(Math.random() * weight); i > 0; i -= 1) {
      clicks.push({
        siteId, userId: pick([null, ...members]), visitor: `demo${Math.floor(Math.random() * 90)}`,
        referrer: pick(sources), tag: pick(['', '', '', 'newsletter', 'instagram']), device: pick(['Phone', 'Phone', 'Computer', 'Tablet']), bot: false,
        ts: Date.now() - day * 86_400_000 - Math.floor(Math.random() * 80_000_000),
      });
    }
  }
}
clicks.sort((a, b) => a.ts - b.ts).forEach((click, i) => {
  const id = recordClick(db, click);
  if (i % 14 === 0) {
    addSale(db, {
      site_id: click.siteId, user_id: click.userId, click_id: id, ts: click.ts, currency: 'EUR', share: 50,
      amount: 500 + Math.floor(Math.random() * 4000), reference: `DEMO-${1000 + i}`, origin: 'postback',
      status: pick(['approved', 'approved', 'pending', 'rejected']),
    });
  }
});

const [ana] = balances(db, members[0]);
if (ana) addPayout(db, members[0], new URLSearchParams({ amount: (ana.owed / 200).toFixed(2), currency: 'EUR', note: 'Bank transfer' }));

const stop = (code) => {
  rmSync(dir, { recursive: true, force: true });
  process.exit(code);
};
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use. Pick another one, for example PORT=${port + 1}.` : error);
  stop(1);
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Demo with made-up data: http://localhost:${port}`);
  console.log('Admin: admin@example.com   Member: ana@example.com   Password for both: demo-password');
});
