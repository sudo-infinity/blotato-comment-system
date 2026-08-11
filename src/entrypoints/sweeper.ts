import { makeDb } from '../db/client.ts';
import { sweepPost } from '../ingest/sweeper.ts';
import { makeAdapter } from '../platforms/index.ts';
import { dueForSweep } from '../ingest/schedule.ts';
import type { Platform } from '../domain/types.ts';

const db = makeDb(process.env['DATABASE_URL']!, 4);
const TICK_MS = Number(process.env['SWEEP_TICK_MS'] ?? 15_000);

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { stopping = true; });
}

console.log('sweeper started');

while (!stopping) {
  const due = await dueForSweep(db, 20).catch((err: unknown) => {
    console.error('scheduling query failed', err);
    return [];
  });

  for (const post of due) {
    const platform = post.platform as Platform;
    const adapter = makeAdapter(platform, post.connected_account_id);
    if (!adapter.capabilities.canReadComments) continue;

    const outcome = await sweepPost(
      db,
      adapter,
      {
        workspaceId: post.workspace_id,
        connectedAccountId: post.connected_account_id,
        postId: post.id,
        platform,
      },
      { connectedAccountId: post.connected_account_id, platformPostId: post.platform_post_id },
    ).catch((err: unknown) => {
      console.error('sweep failed', post.id, err);
      return null;
    });

    if (outcome) {
      console.log(
        `sweep post=${post.id} status=${outcome.status} pages=${outcome.pagesFetched} ` +
        `seen=${outcome.commentsSeen} reaped=${outcome.reaped}` +
        (outcome.abortReason ? ` abort=${outcome.abortReason}` : ''),
      );
    }
  }

  await new Promise((r) => setTimeout(r, TICK_MS));
}

await db.destroy();
