import { sql } from 'kysely';
import type { Db } from './client.ts';
import type { NormalizedComment, Platform } from '../domain/types.ts';
import { bodyHash } from '../platforms/instagram/mapper.ts';
import type { SweepRun } from '../domain/sweep.ts';

export interface IngestScope {
  workspaceId: string;
  connectedAccountId: string;
  postId: string;
  platform: Platform;
}

export async function upsertComments(
  db: Db,
  scope: IngestScope,
  comments: NormalizedComment[],
  source: 'poll' | 'webhook' | 'write_through',
): Promise<number> {
  if (comments.length === 0) return 0;

  const rows = comments.map((c) => ({
    workspace_id: scope.workspaceId,
    connected_account_id: scope.connectedAccountId,
    post_id: scope.postId,
    platform: scope.platform,
    platform_comment_id: c.platformCommentId,
    parent_platform_comment_id: c.parentPlatformCommentId,
    root_platform_comment_id: c.rootPlatformCommentId,
    depth: c.depth,
    author_platform_id: c.authorPlatformId,
    author_display_name: c.authorDisplayName,
    is_author: c.isAuthor,
    body: c.body,
    body_hash: bodyHash(c.body),
    created_at_platform: c.createdAtPlatform,
    platform_updated_at: c.platformUpdatedAt,
    sync_source: source,
    raw: JSON.stringify(c.raw),
    // Server clock, not client clock. reapMissing compares last_seen_at against a
    // database-generated started_at, and a few milliseconds of skew between Node and
    // Postgres on that comparison is the difference between reaping and not reaping.
    last_seen_at: sql<Date>`now()`,
    synced_at: sql<Date>`now()`,
  }));

  // Without the WHERE, every sweep rewrites every row it re-reads.
  const res = await db
    .insertInto('comment')
    .values(rows)
    .onConflict((oc) =>
      oc.columns(['connected_account_id', 'platform_comment_id']).doUpdateSet({
        body: (eb) => eb.ref('excluded.body'),
        body_hash: (eb) => eb.ref('excluded.body_hash'),
        author_display_name: (eb) => eb.ref('excluded.author_display_name'),
        platform_updated_at: (eb) => eb.ref('excluded.platform_updated_at'),
        raw: (eb) => eb.ref('excluded.raw'),
        synced_at: (eb) => eb.ref('excluded.synced_at'),
        last_seen_at: (eb) => eb.ref('excluded.last_seen_at'),
        sync_source: (eb) => eb.ref('excluded.sync_source'),
      }).where(sql<boolean>`
        comment.body_hash IS DISTINCT FROM excluded.body_hash
        OR comment.platform_updated_at IS DISTINCT FROM excluded.platform_updated_at
      `),
    )
    .executeTakeFirst();

  // Rows the guard skipped were still observed, so they still need stamping.
  await db
    .updateTable('comment')
    .set({ last_seen_at: sql<Date>`now()` })
    .where('connected_account_id', '=', scope.connectedAccountId)
    .where('platform_comment_id', 'in', comments.map((c) => c.platformCommentId))
    .execute();

  return Number(res.numInsertedOrUpdatedRows ?? 0);
}

export async function resolveParents(db: Db, connectedAccountId: string): Promise<number> {
  const res = await sql<{ count: string }>`
    WITH resolved AS (
      UPDATE comment c
         SET parent_comment_id = p.id
        FROM comment p
       WHERE c.connected_account_id = ${connectedAccountId}
         AND c.parent_comment_id IS NULL
         AND c.parent_platform_comment_id IS NOT NULL
         AND p.connected_account_id = c.connected_account_id
         AND p.platform_comment_id = c.parent_platform_comment_id
      RETURNING 1
    )
    SELECT count(*)::text AS count FROM resolved
  `.execute(db);
  return Number(res.rows[0]?.count ?? 0);
}

export interface ReapResult {
  reaped: number;
  refused: 'sweep-incomplete' | 'no-window' | null;
}

// Mirrors shouldReap() in src/domain/sweep.ts, deliberately: that one is pinned by unit
// tests, this one touches customer data.
export async function reapMissing(db: Db, sweepId: string): Promise<ReapResult> {
  const sweep = await db
    .selectFrom('sync_run')
    .select(['status', 'started_at', 'window_start', 'window_end', 'post_id'])
    .where('id', '=', sweepId)
    .executeTakeFirst();

  if (!sweep) return { reaped: 0, refused: 'sweep-incomplete' };
  if (sweep.status !== 'complete') return { reaped: 0, refused: 'sweep-incomplete' };
  if (sweep.window_start === null || sweep.window_end === null) {
    return { reaped: 0, refused: 'no-window' };
  }

  const res = await db
    .updateTable('comment')
    .set({ deleted_at: new Date(), deletion_inferred: true })
    .where('post_id', '=', sweep.post_id)
    .where('deleted_at', 'is', null)
    .where('created_at_platform', '>=', sweep.window_start)
    .where('created_at_platform', '<=', sweep.window_end)
    .where('last_seen_at', '<', sweep.started_at)
    .executeTakeFirst();

  return { reaped: Number(res.numUpdatedRows ?? 0), refused: null };
}

export async function startSweep(
  db: Db,
  scope: IngestScope,
): Promise<{ id: string; startedAt: Date } | { conflict: true }> {
  try {
    const row = await db
      .insertInto('sync_run')
      .values({
        workspace_id: scope.workspaceId,
        connected_account_id: scope.connectedAccountId,
        post_id: scope.postId,
      })
      .returning(['id', 'started_at'])
      .executeTakeFirstOrThrow();
    return { id: row.id, startedAt: new Date(row.started_at) };
  } catch (e) {
    // sync_run_one_inflight rejected it: another sweeper already holds this (account, post).
    if ((e as { code?: string }).code === '23505') return { conflict: true };
    throw e;
  }
}

export async function finishSweep(
  db: Db,
  sweepId: string,
  outcome: Pick<SweepRun, 'status' | 'windowStart' | 'windowEnd'> & {
    pagesFetched: number;
    commentsSeen: number;
    abortReason?: string;
  },
): Promise<void> {
  await db
    .updateTable('sync_run')
    .set({
      status: outcome.status,
      finished_at: new Date(),
      window_start: outcome.windowStart,
      window_end: outcome.windowEnd,
      pages_fetched: outcome.pagesFetched,
      comments_seen: outcome.commentsSeen,
      abort_reason: outcome.abortReason ?? null,
    })
    .where('id', '=', sweepId)
    .execute();
}

export interface OutboxJob {
  id: string;
  workspace_id: string;
  kind: string;
  payload: unknown;
  attempts: number;
}

// The correlated count caps how many jobs one tenant can hold in flight, so a large backlog
// cannot occupy every worker. DISTINCT ON would say this better, but Postgres rejects
// FOR UPDATE alongside DISTINCT.
export async function claimOutbox(
  db: Db,
  workerId: string,
  limit: number,
  leaseSec = 60,
  perTenant = 4,
): Promise<OutboxJob[]> {
  const res = await sql<OutboxJob>`
    UPDATE outbox
       SET status = 'running',
           locked_by = ${workerId},
           locked_until = now() + make_interval(secs => ${leaseSec}),
           attempts = attempts + 1
     WHERE id IN (
       SELECT o.id
         FROM outbox o
        WHERE o.status = 'pending'
          AND o.run_after <= now()
          AND (
            SELECT count(*) FROM outbox r
             WHERE r.workspace_id = o.workspace_id AND r.status = 'running'
          ) < ${perTenant}
        ORDER BY o.run_after
          FOR UPDATE SKIP LOCKED
        LIMIT ${limit}
     )
    RETURNING id, workspace_id, kind, payload, attempts
  `.execute(db);
  return res.rows;
}

export async function releaseExpiredLeases(db: Db): Promise<number> {
  const res = await db
    .updateTable('outbox')
    .set({ status: 'pending', locked_by: null, locked_until: null })
    .where('status', '=', 'running')
    .where('locked_until', '<', new Date())
    .executeTakeFirst();
  return Number(res.numUpdatedRows ?? 0);
}

export interface PageParams {
  workspaceId: string;
  postId: string;
  platforms: Platform[] | null;
  order: 'newest' | 'oldest';
  limit: number;
  after: { createdAtPlatform: Date; id: string } | null;
  includeReplies: boolean;
}

export async function pageComments(db: Db, p: PageParams) {
  let q = db
    .selectFrom('comment')
    .select([
      'id', 'platform', 'platform_comment_id', 'parent_platform_comment_id',
      'root_platform_comment_id', 'depth', 'author_platform_id', 'author_display_name',
      'is_author', 'body', 'created_at_platform', 'synced_at', 'deleted_at',
    ])
    .where('workspace_id', '=', p.workspaceId)
    .where('post_id', '=', p.postId)
    .where('deleted_at', 'is', null);

  if (!p.includeReplies) q = q.where('depth', '=', 0);
  if (p.platforms && p.platforms.length > 0) q = q.where('platform', 'in', p.platforms);

  const desc = p.order === 'newest';

  if (p.after) {
    // Row-value comparison, so it is served straight off the composite index.
    const cmp = desc
      ? sql<boolean>`(comment.created_at_platform, comment.id) < (${p.after.createdAtPlatform}, ${p.after.id}::uuid)`
      : sql<boolean>`(comment.created_at_platform, comment.id) > (${p.after.createdAtPlatform}, ${p.after.id}::uuid)`;
    q = q.where(cmp);
  }

  // limit + 1 rather than a COUNT over a mirror whose total means nothing.
  const rows = await q
    .orderBy('created_at_platform', desc ? 'desc' : 'asc')
    .orderBy('id', desc ? 'desc' : 'asc')
    .limit(p.limit + 1)
    .execute();

  return { rows: rows.slice(0, p.limit), hasMore: rows.length > p.limit };
}

export async function freshnessOf(
  db: Db,
  postId: string,
): Promise<{ lastSyncedAt: Date | null; lastCompleteSweepAt: Date | null }> {
  const [synced, swept] = await Promise.all([
    db.selectFrom('comment').select(({ fn }) => fn.max('synced_at').as('t'))
      .where('post_id', '=', postId).executeTakeFirst(),
    db.selectFrom('sync_run').select(({ fn }) => fn.max('finished_at').as('t'))
      .where('post_id', '=', postId).where('status', '=', 'complete').executeTakeFirst(),
  ]);
  return {
    lastSyncedAt: (synced?.t as Date | null) ?? null,
    lastCompleteSweepAt: (swept?.t as Date | null) ?? null,
  };
}
