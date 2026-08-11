import { hostname } from 'node:os';
import { makeDb } from '../db/client.ts';
import { runOnce, type WorkerDeps } from '../outbox/worker.ts';
import { makeAdapter } from '../platforms/index.ts';

const db = makeDb(process.env['DATABASE_URL']!, 4);
const deps: WorkerDeps = {
  db,
  workerId: `${hostname()}:${process.pid}`,
  adapterFor: (platform, connectedAccountId) => makeAdapter(platform, connectedAccountId),
};

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { stopping = true; });
}

console.log(`worker ${deps.workerId} started`);

while (!stopping) {
  const handled = await runOnce(deps, 10).catch((err: unknown) => {
    console.error('worker iteration failed', err);
    return 0;
  });
  if (handled === 0) await new Promise((r) => setTimeout(r, 1000));
}

await db.destroy();
