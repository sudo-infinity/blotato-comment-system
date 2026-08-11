import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../src/db/client.ts';
import {
  testDb, freshWorkspace, comment, scriptedAdapter, isolateOutbox, type Fixture,
} from './helpers.ts';
import { upsertComments, claimOutbox } from '../../src/db/repo.ts';
import { buildApp } from '../../src/api/server.ts';
import { runOnce, type WorkerDeps } from '../../src/outbox/worker.ts';
import { err } from '../../src/domain/types.ts';

let db: Db;
let app: FastifyInstance;

beforeAll(async () => {
  db = await testDb();
  app = await buildApp({ db, cursorSecret: 'test-secret' });
  await app.ready();
});
afterAll(async () => { await app.close(); await db.destroy(); });

const scope = (f: Fixture) => ({
  workspaceId: f.workspaceId,
  connectedAccountId: f.connectedAccountId,
  postId: f.postId,
  platform: 'instagram' as const,
});

async function seedParent(f: Fixture): Promise<string> {
  await upsertComments(db, scope(f), [comment('parent_1', new Date())], 'poll');
  const row = await db.selectFrom('comment').select('id')
    .where('post_id', '=', f.postId).where('platform_comment_id', '=', 'parent_1')
    .executeTakeFirstOrThrow();
  return row.id;
}

const post = (f: Fixture, commentId: string, body: string, key?: string) =>
  app.inject({
    method: 'POST',
    url: `/v1/comments/${commentId}/replies`,
    headers: {
      'x-workspace-id': f.workspaceId,
      ...(key ? { 'idempotency-key': key } : {}),
    },
    payload: { body },
  });

describe('reply write path', () => {
  it('accepts a reply without contacting the platform, and says so', async () => {
    const f = await freshWorkspace(db);
    const parentId = await seedParent(f);

    const res = await post(f, parentId, 'thanks!', 'key-1');
    expect(res.statusCode).toBe(202);

    const body = res.json();
    expect(body).toMatchObject({ status: 'pending', platformCommentId: null, retargeted: false });

    const queued = await db.selectFrom('outbox').select(['kind', 'status'])
      .where('workspace_id', '=', f.workspaceId).execute();
    expect(queued).toEqual([{ kind: 'reply.send', status: 'pending' }]);
  });

  // The failure this prevents is public and permanent: two identical replies under a
  // customer's brand account.
  it('produces exactly one queued job when the same key is submitted twice', async () => {
    const f = await freshWorkspace(db);
    const parentId = await seedParent(f);

    const first = await post(f, parentId, 'thanks!', 'key-dup');
    const second = await post(f, parentId, 'thanks!', 'key-dup');

    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(200);
    expect(second.json().id).toBe(first.json().id);

    const jobs = await db.selectFrom('outbox').selectAll()
      .where('workspace_id', '=', f.workspaceId).execute();
    expect(jobs).toHaveLength(1);
  });

  it('collapses a double submit even when the caller sends no key', async () => {
    const f = await freshWorkspace(db);
    const parentId = await seedParent(f);

    await post(f, parentId, 'same text');
    await post(f, parentId, 'same text');

    const jobs = await db.selectFrom('outbox').selectAll()
      .where('workspace_id', '=', f.workspaceId).execute();
    expect(jobs).toHaveLength(1);
  });

  it('rejects a key reused for a different body', async () => {
    const f = await freshWorkspace(db);
    const parentId = await seedParent(f);

    await post(f, parentId, 'first', 'key-reuse');
    const res = await post(f, parentId, 'second', 'key-reuse');

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('IDEMPOTENCY_KEY_REUSE');
  });

  it('refuses an unsupported platform before queueing anything', async () => {
    const f = await freshWorkspace(db, 'youtube');
    await upsertComments(db, { ...scope(f), platform: 'youtube' as never },
      [comment('yt_1', new Date())], 'poll');
    const parent = await db.selectFrom('comment').select('id')
      .where('post_id', '=', f.postId).executeTakeFirstOrThrow();

    const res = await post(f, parent.id, 'hello');
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('CAPABILITY_UNSUPPORTED');
    expect(res.json().error.message).toContain('50 units');

    expect(await db.selectFrom('outbox').selectAll()
      .where('workspace_id', '=', f.workspaceId).execute()).toHaveLength(0);
  });
});

describe('worker dispatch', () => {
  const deps = (adapter: ReturnType<typeof scriptedAdapter>): WorkerDeps => ({
    db, workerId: 'test-worker', adapterFor: () => adapter,
  });

  it('sends a queued reply once and confirms it', async () => {
    const f = await freshWorkspace(db);
    const parentId = await seedParent(f);
    await post(f, parentId, 'confirmed reply', 'key-send');
    await isolateOutbox(db, f.workspaceId);

    const adapter = scriptedAdapter([]);
    await runOnce(deps(adapter), 10);

    expect(adapter.replyCalls).toBe(1);
    const row = await db.selectFrom('outbound_reply').select(['status', 'platform_comment_id'])
      .where('workspace_id', '=', f.workspaceId).executeTakeFirstOrThrow();
    expect(row.status).toBe('confirmed');
    expect(row.platform_comment_id).not.toBeNull();
  });

  // A timeout may mean the platform accepted the reply and lost the response. The next
  // attempt must be a read, not a second write.
  it('does not re-send after an unknown outcome; it reads to find out', async () => {
    const f = await freshWorkspace(db);
    const parentId = await seedParent(f);
    await post(f, parentId, 'maybe posted', 'key-timeout');
    await isolateOutbox(db, f.workspaceId);

    const timingOut = scriptedAdapter([], () => err({ kind: 'transient', code: 'network' }));
    await runOnce(deps(timingOut), 10);

    expect(timingOut.replyCalls).toBe(1);
    let row = await db.selectFrom('outbound_reply').select(['status'])
      .where('workspace_id', '=', f.workspaceId).executeTakeFirstOrThrow();
    expect(row.status).toBe('unconfirmed');

    // Make the job claimable again, then let the worker take its second pass.
    await db.updateTable('outbox').set({ run_after: new Date(Date.now() - 1000) })
      .where('workspace_id', '=', f.workspaceId).execute();

    const secondPass = scriptedAdapter([]);
    await runOnce(deps(secondPass), 10);

    // The critical assertion: no second write was attempted.
    expect(secondPass.replyCalls).toBe(0);
  });

  it('adopts the platform id when reconciliation finds the reply we already sent', async () => {
    const f = await freshWorkspace(db);
    const parentId = await seedParent(f);
    await post(f, parentId, 'already there', 'key-reconcile');
    await isolateOutbox(db, f.workspaceId);

    const timingOut = scriptedAdapter([], () => err({ kind: 'transient', code: 'network' }));
    await runOnce(deps(timingOut), 10);

    // The reply did land upstream, so the next sweep mirrors it, authored by us.
    const { bodyHash } = await import('../../src/platforms/instagram/mapper.ts');
    await upsertComments(db, scope(f), [
      comment('landed_upstream', new Date(), {
        parentPlatformCommentId: 'parent_1',
        rootPlatformCommentId: 'parent_1',
        depth: 1,
        isAuthor: true,
        body: 'already there',
      }),
    ], 'poll');
    // Both sides derive the hash the same way, which is what lets the match happen at all.
    const stored = await db.selectFrom('outbound_reply').select(['body_hash'])
      .where('workspace_id', '=', f.workspaceId).executeTakeFirstOrThrow();
    expect(stored.body_hash).toBe(bodyHash('already there'));

    await db.updateTable('outbox').set({ run_after: new Date(Date.now() - 1000) })
      .where('workspace_id', '=', f.workspaceId).execute();

    const secondPass = scriptedAdapter([]);
    await runOnce(deps(secondPass), 10);

    expect(secondPass.replyCalls).toBe(0);
    const row = await db.selectFrom('outbound_reply').select(['status', 'platform_comment_id'])
      .where('workspace_id', '=', f.workspaceId).executeTakeFirstOrThrow();
    expect(row.status).toBe('confirmed');
    expect(row.platform_comment_id).toBe('landed_upstream');
  });

  it('hands a claimed job to exactly one worker', async () => {
    const f = await freshWorkspace(db);
    const parentId = await seedParent(f);
    await post(f, parentId, 'contended', 'key-lock');
    await isolateOutbox(db, f.workspaceId);

    const [a, b] = await Promise.all([
      claimOutbox(db, 'worker-a', 10),
      claimOutbox(db, 'worker-b', 10),
    ]);

    const mine = [...a, ...b].filter((j) => j.workspace_id === f.workspaceId);
    expect(mine).toHaveLength(1);
  });
});
