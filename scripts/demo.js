// Starts Linkdesk with made-up sites and clicks, in its own throwaway database.
import { rmSync } from 'node:fs';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { addSite, addUser, recordClick } from '../src/store.js';

const dbPath = 'data/demo.db';
for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
const port = Number(process.env.PORT) || 3000;
const { server, db } = createApp({ dbPath });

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
const sources = ['', '', 'www.google.com', 'www.youtube.com', 'www.reddit.com'];
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const clicks = [];
for (const [name, url, category, commission, description, weight] of sites) {
  const siteId = addSite(db, { name, url: `https://${url}`, category, commission, description, status: name === 'Quick Domains' ? 'paused' : 'active' });
  for (let day = 0; day < 30; day += 1) {
    for (let i = Math.round(Math.random() * weight); i > 0; i -= 1) {
      clicks.push({
        siteId, userId: pick([null, ...members]), visitor: `demo${Math.floor(Math.random() * 90)}`,
        referrer: pick(sources), device: pick(['Phone', 'Phone', 'Computer', 'Tablet']), bot: false,
        ts: Date.now() - day * 86_400_000 - Math.floor(Math.random() * 80_000_000),
      });
    }
  }
}
clicks.sort((a, b) => a.ts - b.ts).forEach((click) => recordClick(db, click));

server.listen(port, '127.0.0.1', () => {
  console.log(`Demo with made-up data: http://localhost:${port}`);
  console.log('Admin: admin@example.com   Member: ana@example.com   Password for both: demo-password');
});
