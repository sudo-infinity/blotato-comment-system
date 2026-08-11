import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Db } from '../../src/db/client.ts';
import {
  testDb, freshWorkspace, comment, scriptedAdapter, markLastSeen, type Fixture,
} from './helpers.ts';
import { sweepPost } from '../../src/ingest/sweeper.ts';
import { upsertComments, startSweep, finishSweep } from '../../src/db/repo.ts';

let db: Db;
beforeAll(async () => { db = await testDb(); });
afterAll(async () => { await db.destroy(); });

const scope = (f: Fixture) => ({
  workspaceId: f.workspaceId,
  connectedAccountId: f.connectedAccountId,
  postId: f.postId,
  platform: 'instagram' as const,
});
const ref = (f: Fixture) => ({
  connectedAccountId: f.connectedAccountId,
  platformPostId: f.platformPostId,
});

const T = (iso: string) => new Date(iso);
const LAST_SWEEP = T('2026-02-28T00:00:00Z');

async function liveComments(db: Db, postId: string) {
  return db.selectFrom('comment')
    .select(['platform_comment_id', 'deleted_at', 'deletion_inferred'])
    .where('post_id', '=', postId)
    .orderBy('platform_comment_id')
    .execute();
}

describe('sweep tombstoning', () => {
  it('tombstones a comment that a complete sweep no longer returns', async () => {
    const f = await freshWorkspace(db);

    await upsertComments(db, scope(f), [
      comment('c1', T('2026-03-01T01:00:00Z')),
      comment('c2', T('2026-03-01T02:00:00Z')),
      comment('c3', T('2026-03-01T03:00:00Z')),
    ], 'poll');
    await markLastSeen(db, f.postId, LAST_SWEEP);

    // c2 has been deleted upstream, so the next complete sweep simply does not return it.
    const adapter = scriptedAdapter([{
      comments: [comment('c1', T('2026-03-01T01:00:00Z')), comment('c3', T('2026-03-01T03:00:00Z'))],
      nextPlatformCursor: null,
      complete: true,
    }]);

    const outcome = await sweepPost(db, adapter, scope(f), ref(f));
    expect(outcome.status).toBe('complete');
    expect(outcome.reaped).toBe(1);

    const rows = await liveComments(db, f.postId);
    expect(rows.find((r) => r.platform_comment_id === 'c2')?.deleted_at).not.toBeNull();
    expect(rows.find((r) => r.platform_comment_id === 'c2')?.deletion_inferred).toBe(true);
    expect(rows.find((r) => r.platform_comment_id === 'c1')?.deleted_at).toBeNull();
    expect(rows.find((r) => r.platform_comment_id === 'c3')?.deleted_at).toBeNull();
  });

  // The one that matters. Page 1 succeeds, page 2 is rate limited. Everything on the pages
  // we never reached looks absent - and reaping here would delete it.
  it('tombstones nothing when the walk aborts partway', async () => {
    const f = await freshWorkspace(db);

    const seeded = Array.from({ length: 6 }, (_, i) =>
      comment(`p${i}`, T(`2026-03-01T0${i}:00:00Z`)));
    await upsertComments(db, scope(f), seeded, 'poll');
    await markLastSeen(db, f.postId, LAST_SWEEP);

    const adapter = scriptedAdapter([
      { comments: seeded.slice(0, 2), nextPlatformCursor: 'page2', complete: false },
      { kind: 'rateLimited', retryAfterSec: 600 },
    ]);

    const outcome = await sweepPost(db, adapter, scope(f), ref(f));

    expect(outcome.status).toBe('aborted');
    expect(outcome.abortReason).toBe('rateLimited');
    expect(outcome.reaped).toBe(0);

    const rows = await liveComments(db, f.postId);
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.deleted_at === null)).toBe(true);
  });

  it('tombstones nothing when the token is revoked mid-walk', async () => {
    const f = await freshWorkspace(db);
    const seeded = [comment('q1', T('2026-03-01T01:00:00Z')), comment('q2', T('2026-03-01T02:00:00Z'))];
    await upsertComments(db, scope(f), seeded, 'poll');
    await markLastSeen(db, f.postId, LAST_SWEEP);

    const adapter = scriptedAdapter([
      { comments: [seeded[0]!], nextPlatformCursor: 'next', complete: false },
      { kind: 'authExpired', code: '190/463' },
    ]);

    const outcome = await sweepPost(db, adapter, scope(f), ref(f));
    expect(outcome.status).toBe('aborted');
    expect(outcome.reaped).toBe(0);
    expect((await liveComments(db, f.postId)).every((r) => r.deleted_at === null)).toBe(true);
  });

  it('leaves comments outside the swept window alone', async () => {
    const f = await freshWorkspace(db);
    await upsertComments(db, scope(f), [
      comment('old', T('2026-01-01T00:00:00Z')),
      comment('w1', T('2026-03-01T01:00:00Z')),
      comment('w2', T('2026-03-01T02:00:00Z')),
    ], 'poll');
    await markLastSeen(db, f.postId, LAST_SWEEP);

    // A complete sweep that only enumerated the March window. `old` predates it and must
    // not be inferred deleted just because this sweep did not ask for it.
    const adapter = scriptedAdapter([{
      comments: [comment('w1', T('2026-03-01T01:00:00Z'))],
      nextPlatformCursor: null,
      complete: true,
    }]);

    const outcome = await sweepPost(db, adapter, scope(f), ref(f));
    expect(outcome.status).toBe('complete');

    const rows = await liveComments(db, f.postId);
    expect(rows.find((r) => r.platform_comment_id === 'old')?.deleted_at).toBeNull();
    // w2 sits inside the enumerated window and was absent, so it is reaped.
    expect(rows.find((r) => r.platform_comment_id === 'w2')?.deleted_at).not.toBeNull();
  });

  it('refuses a second in-flight sweep for the same post', async () => {
    const f = await freshWorkspace(db);

    // Asserted against the index rather than by racing two sweeps: with a scripted adapter
    // the first sweep finishes before the second starts, so a race would prove nothing.
    // sync_run_one_inflight is the actual guarantee, so that is what gets tested.
    const first = await startSweep(db, scope(f));
    expect(first).toHaveProperty('id');

    const second = await startSweep(db, scope(f));
    expect(second).toEqual({ conflict: true });

    // Once the first finishes, the partial index releases and a new sweep may begin.
    await finishSweep(db, (first as { id: string }).id, {
      status: 'complete', windowStart: null, windowEnd: null, pagesFetched: 1, commentsSeen: 0,
    });
    expect(await startSweep(db, scope(f))).toHaveProperty('id');
  });

  it('resolves a reply whose parent arrived in a later page', async () => {
    const f = await freshWorkspace(db);

    // The reply is ingested first, holding only a platform-level pointer to a parent we
    // have not seen. A foreign key here would have rejected the row.
    await upsertComments(db, scope(f), [
      comment('child', T('2026-03-01T05:00:00Z'), {
        parentPlatformCommentId: 'parent', rootPlatformCommentId: 'parent', depth: 1,
      }),
    ], 'webhook');

    const orphan = await db.selectFrom('comment').select(['parent_comment_id'])
      .where('post_id', '=', f.postId).where('platform_comment_id', '=', 'child')
      .executeTakeFirstOrThrow();
    expect(orphan.parent_comment_id).toBeNull();

    const adapter = scriptedAdapter([{
      comments: [
        comment('parent', T('2026-03-01T04:00:00Z')),
        comment('child', T('2026-03-01T05:00:00Z'), {
          parentPlatformCommentId: 'parent', rootPlatformCommentId: 'parent', depth: 1,
        }),
      ],
      nextPlatformCursor: null,
      complete: true,
    }]);

    await sweepPost(db, adapter, scope(f), ref(f));

    const resolved = await db.selectFrom('comment').select(['parent_comment_id'])
      .where('post_id', '=', f.postId).where('platform_comment_id', '=', 'child')
      .executeTakeFirstOrThrow();
    expect(resolved.parent_comment_id).not.toBeNull();
  });
});
