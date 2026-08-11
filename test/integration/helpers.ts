import { randomUUID } from 'node:crypto';
import { makeDb, type Db } from '../../src/db/client.ts';
import { migrate } from '../../src/db/migrate.ts';
import type { CommentAdapter, NormalizedComment, PostRef, Result, AdapterError } from '../../src/domain/types.ts';
import { ok, err } from '../../src/domain/types.ts';
import { CAPABILITIES } from '../../src/platforms/registry.ts';

export const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgres://postgres:postgres@localhost:55432/comments';

let migrated = false;

export async function testDb(): Promise<Db> {
  if (!migrated) {
    await migrate(DATABASE_URL);
    migrated = true;
  }
  return makeDb(DATABASE_URL, 5);
}

export interface Fixture {
  workspaceId: string;
  connectedAccountId: string;
  postId: string;
  platformPostId: string;
}

// Each test gets its own workspace so the suite can run against a shared database without
// tests seeing each other's rows.
export async function freshWorkspace(db: Db, platform = 'instagram'): Promise<Fixture> {
  const workspaceId = randomUUID();
  const connectedAccountId = randomUUID();
  const postId = randomUUID();
  const platformPostId = `post_${randomUUID().slice(0, 8)}`;

  await db.insertInto('workspace').values({ id: workspaceId, name: 'test' }).execute();
  await db.insertInto('connected_account').values({
    id: connectedAccountId, workspace_id: workspaceId, platform,
    platform_account_id: `self_${randomUUID().slice(0, 8)}`,
  }).execute();
  await db.insertInto('post').values({
    id: postId, workspace_id: workspaceId, connected_account_id: connectedAccountId,
    platform, platform_post_id: platformPostId, published_at: new Date(),
  }).execute();

  return { workspaceId, connectedAccountId, postId, platformPostId };
}

// Back-dates last_seen_at so "this comment was last observed by an earlier sweep" is a
// fact the test states rather than something it hopes execution speed produces. In the
// abort tests this matters twice over: every row is then eligible for reaping, so the
// completeness guard is provably the only thing preventing it.
export async function markLastSeen(db: Db, postId: string, when: Date): Promise<void> {
  await db.updateTable('comment').set({ last_seen_at: when }).where('post_id', '=', postId).execute();
}

// runOnce claims across the whole queue, which is correct in production and inconvenient in
// a shared test database. Parking every other tenant's job leaves exactly one claimable.
export async function isolateOutbox(db: Db, workspaceId: string): Promise<void> {
  await db.updateTable('outbox').set({ status: 'done' })
    .where('workspace_id', '!=', workspaceId).execute();
}

export function comment(
  id: string,
  createdAt: Date,
  over: Partial<NormalizedComment> = {},
): NormalizedComment {
  return {
    platformCommentId: id,
    parentPlatformCommentId: null,
    rootPlatformCommentId: id,
    depth: 0,
    authorPlatformId: 'someone',
    authorDisplayName: 'Someone',
    isAuthor: false,
    body: `body of ${id}`,
    createdAtPlatform: createdAt,
    platformUpdatedAt: null,
    raw: { id },
    ...over,
  };
}

export interface ScriptedPage {
  comments: NormalizedComment[];
  nextPlatformCursor: string | null;
  complete: boolean;
}

// An adapter driven by a script, so a test can say "page 2 fails with a rate limit" and
// exercise the abort path exactly.
export function scriptedAdapter(
  pages: (ScriptedPage | AdapterError)[],
  onReply?: () => Result<NormalizedComment, AdapterError>,
): CommentAdapter & { replyCalls: number; listCalls: number } {
  let i = 0;
  const self = {
    capabilities: CAPABILITIES.instagram,
    replyCalls: 0,
    listCalls: 0,
    async listComments(_ref: PostRef, _cursor: string | null) {
      const step = pages[Math.min(i++, pages.length - 1)];
      self.listCalls++;
      if (step && 'kind' in step) return err(step);
      return ok(step as ScriptedPage);
    },
    async createReply(_ref: PostRef, parent: string, body: string) {
      self.replyCalls++;
      return onReply
        ? onReply()
        : ok(comment(`created_${self.replyCalls}`, new Date(), {
            parentPlatformCommentId: parent,
            rootPlatformCommentId: parent,
            depth: 1,
            isAuthor: true,
            body,
          }));
    },
  };
  return self;
}
