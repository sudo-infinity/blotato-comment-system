import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../src/db/client.ts';
import { testDb, freshWorkspace, comment, type Fixture } from './helpers.ts';
import { upsertComments } from '../../src/db/repo.ts';
import { buildApp } from '../../src/api/server.ts';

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

const at = (min: number) => new Date(Date.UTC(2026, 2, 1, 12, min, 0));

async function page(f: Fixture, query: string) {
  const res = await app.inject({
    method: 'GET',
    url: `/v1/posts/${f.postId}/comments?${query}`,
    headers: { 'x-workspace-id': f.workspaceId },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as {
    data: { platformCommentId: string }[];
    page: { nextCursor: string | null; hasMore: boolean };
    freshness: { state: string; staleSeconds: number | null };
  };
}

describe('keyset pagination', () => {
  it('serves every comment exactly once even as new ones arrive mid-traversal', async () => {
    const f = await freshWorkspace(db);
    const original = Array.from({ length: 10 }, (_, i) => comment(`orig_${i}`, at(i)));
    await upsertComments(db, scope(f), original, 'poll');

    const seen: string[] = [];
    let res = await page(f, 'limit=4');
    seen.push(...res.data.map((c) => c.platformCommentId));

    // Three comments land between page 1 and page 2, newer than everything already stored.
    // Under OFFSET this shifts the whole list and page 2 re-serves rows from page 1.
    await upsertComments(db, scope(f), [
      comment('late_a', at(20)), comment('late_b', at(21)), comment('late_c', at(22)),
    ], 'poll');

    while (res.page.nextCursor) {
      res = await page(f, `limit=4&cursor=${encodeURIComponent(res.page.nextCursor)}`);
      seen.push(...res.data.map((c) => c.platformCommentId));
    }

    expect(new Set(seen).size).toBe(seen.length);
    for (const c of original) expect(seen).toContain(c.platformCommentId);
  });

  it('orders newest first and walks strictly downward', async () => {
    const f = await freshWorkspace(db);
    await upsertComments(db, scope(f),
      Array.from({ length: 6 }, (_, i) => comment(`c_${i}`, at(i))), 'poll');

    const first = await page(f, 'limit=3');
    expect(first.data.map((c) => c.platformCommentId)).toEqual(['c_5', 'c_4', 'c_3']);

    const second = await page(f, `limit=3&cursor=${encodeURIComponent(first.page.nextCursor!)}`);
    expect(second.data.map((c) => c.platformCommentId)).toEqual(['c_2', 'c_1', 'c_0']);
    expect(second.page.hasMore).toBe(false);
    expect(second.page.nextCursor).toBeNull();
  });

  it('refuses a cursor from a different sort order rather than returning nonsense', async () => {
    const f = await freshWorkspace(db);
    await upsertComments(db, scope(f),
      Array.from({ length: 4 }, (_, i) => comment(`s_${i}`, at(i))), 'poll');

    const first = await page(f, 'limit=2&order=newest');
    const res = await app.inject({
      method: 'GET',
      url: `/v1/posts/${f.postId}/comments?limit=2&order=oldest&cursor=${encodeURIComponent(first.page.nextCursor!)}`,
      headers: { 'x-workspace-id': f.workspaceId },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_CURSOR');
    expect(res.json().error.detail).toBe('filter-mismatch');
  });

  it('refuses another workspace cursor', async () => {
    const a = await freshWorkspace(db);
    const b = await freshWorkspace(db);
    await upsertComments(db, scope(a),
      Array.from({ length: 4 }, (_, i) => comment(`x_${i}`, at(i))), 'poll');

    const first = await page(a, 'limit=2');
    const res = await app.inject({
      method: 'GET',
      url: `/v1/posts/${b.postId}/comments?limit=2&cursor=${encodeURIComponent(first.page.nextCursor!)}`,
      headers: { 'x-workspace-id': b.workspaceId },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.detail).toBe('workspace-mismatch');
  });

  it('hides tombstoned comments but reports freshness for the page', async () => {
    const f = await freshWorkspace(db);
    await upsertComments(db, scope(f), [comment('live', at(1)), comment('gone', at(2))], 'poll');
    await db.updateTable('comment').set({ deleted_at: new Date(), deletion_inferred: true })
      .where('post_id', '=', f.postId).where('platform_comment_id', '=', 'gone').execute();

    const res = await page(f, 'limit=10');
    expect(res.data.map((c) => c.platformCommentId)).toEqual(['live']);
    expect(res.freshness.state).toBe('fresh');
    expect(res.freshness.staleSeconds).not.toBeNull();
  });

  it('excludes replies unless asked, since a post feed is top-level comments', async () => {
    const f = await freshWorkspace(db);
    await upsertComments(db, scope(f), [
      comment('top', at(1)),
      comment('reply', at(2), {
        parentPlatformCommentId: 'top', rootPlatformCommentId: 'top', depth: 1,
      }),
    ], 'poll');

    expect((await page(f, 'limit=10')).data.map((c) => c.platformCommentId)).toEqual(['top']);
    expect((await page(f, 'limit=10&includeReplies=true')).data.map((c) => c.platformCommentId))
      .toEqual(['reply', 'top']);
  });
});
