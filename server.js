import { createApp } from './src/app.js';

const port = Number(process.env.PORT) || 3000;
const { server, setupPath } = createApp({
  dbPath: process.env.DB_PATH || 'data/linkdesk.db',
  baseUrl: process.env.BASE_URL || '',
  trustProxy: process.env.TRUST_PROXY === '1',
});

server.listen(port, () => {
  const base = (process.env.BASE_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  console.log(`Linkdesk is running at ${base}`);
  if (setupPath) console.log(`\nCreate the admin account here:\n${base}${setupPath}\n`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
