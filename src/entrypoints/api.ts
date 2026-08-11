import { makeDb } from '../db/client.ts';
import { buildApp } from '../api/server.ts';

const db = makeDb(process.env['DATABASE_URL']!);
const app = await buildApp({ db, cursorSecret: process.env['CURSOR_SECRET'] ?? 'dev' });

const port = Number(process.env['PORT'] ?? 3000);
await app.listen({ port, host: '0.0.0.0' });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void (async () => {
      await app.close();
      await db.destroy();
      process.exit(0);
    })();
  });
}
