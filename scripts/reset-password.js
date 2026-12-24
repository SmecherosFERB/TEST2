// Sets a new random password for an account, for an admin who is locked out.
// Usage: npm run reset-password -- you@example.com
import { existsSync } from 'node:fs';
import { endUserSessions, hashPassword } from '../src/auth.js';
import { openDb } from '../src/db.js';
import { randomCode } from '../src/util.js';

const path = process.env.DB_PATH || 'data/linkdesk.db';
const email = (process.argv[2] ?? '').trim().toLowerCase();

function stop(message) {
  console.error(message);
  process.exit(1);
}
if (!email) stop('Add the email of the account: npm run reset-password -- you@example.com');
if (!existsSync(path)) stop(`No database at ${path}. Set DB_PATH if it is somewhere else.`);

const db = openDb(path);
const user = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
if (!user) stop(`No account uses ${email}.`);
const password = randomCode(16);
db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(password), user.id);
endUserSessions(db, user.id);
db.close();
console.log(`New password for ${email}: ${password}\nLog in and change it under your name at the top.`);
