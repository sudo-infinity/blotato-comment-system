import type { Db } from '../db/client.ts';
import { claimOutbox, releaseExpiredLeases, upsertComments, type IngestScope } from '../db/repo.ts';
import { nextStatus, type DispatchOutcome } from '../domain/idempotency.ts';
import type { CommentAdapter, PostRef, Platform } from '../domain/types.ts';
import { bodyHash } from '../platforms/instagram/mapper.ts';

export interface ReplyJob {
  outboundReplyId: string;
  workspaceId: string;
  connectedAccountId: string;
  postId: string;
  platform: Platform;
  platformPostId: string;
  effectiveParentPlatformCommentId: string;
  body: string;
}

export interface WorkerDeps {
  db: Db;
  workerId: string;
  adapterFor(platform: Platform, connectedAccountId: string): CommentAdapter;
  now?: () => Date;
}

export async function dispatchReply(deps: WorkerDeps, job: ReplyJob, attempts: number): Promise<DispatchOutcome> {
  const adapter = deps.adapterFor(job.platform, job.connectedAccountId);
  const ref: PostRef = {
    connectedAccountId: job.connectedAccountId,
    platformPostId: job.platformPostId,
  };

  const res = await adapter.createReply(ref, job.effectiveParentPlatformCommentId, job.body);

  if (res.ok) {
    const scope: IngestScope = {
      workspaceId: job.workspaceId,
      connectedAccountId: job.connectedAccountId,
      postId: job.postId,
      platform: job.platform,
    };
    await upsertComments(deps.db, scope, [res.value], 'write_through');
    return { kind: 'accepted', platformCommentId: res.value.platformCommentId };
  }

  switch (res.error.kind) {
    case 'rateLimited':
      return { kind: 'rateLimited', retryAfterSec: res.error.retryAfterSec };
    case 'transient':
      // May still have created the comment upstream, so treat it as a timeout: go look.
      return res.error.code === 'network' || res.error.code.startsWith('5')
        ? { kind: 'timeout' }
        : { kind: 'transient', code: res.error.code };
    case 'authExpired':
      return { kind: 'permanent', code: res.error.code };
    case 'unsupported':
      return { kind: 'permanent', code: `unsupported:${res.error.capability}` };
    case 'permanent':
      return { kind: 'permanent', code: res.error.code };
  }
}

// After an attempt with no usable answer, look for a comment we authored under the same
// parent with the same body instead of re-sending. Heuristic: deliberate identical text
// inside the window is indistinguishable from a duplicate.
export async function reconcile(
  deps: WorkerDeps,
  job: ReplyJob,
  windowMs = 15 * 60 * 1000,
): Promise<DispatchOutcome> {
  const hash = bodyHash(job.body);
  const since = new Date(Date.now() - windowMs);

  const found = await deps.db
    .selectFrom('comment')
    .select(['platform_comment_id'])
    .where('connected_account_id', '=', job.connectedAccountId)
    .where('root_platform_comment_id', '=', job.effectiveParentPlatformCommentId)
    .where('is_author', '=', true)
    .where('body_hash', '=', hash)
    .where('created_at_platform', '>=', since)
    .executeTakeFirst();

  return found
    ? { kind: 'reconciledFound', platformCommentId: found.platform_comment_id }
    : { kind: 'reconciledAbsent' };
}

export async function runOnce(deps: WorkerDeps, batch = 10): Promise<number> {
  await releaseExpiredLeases(deps.db);
  const jobs = await claimOutbox(deps.db, deps.workerId, batch);

  for (const j of jobs) {
    const job = j.payload as ReplyJob;

    const current = await deps.db
      .selectFrom('outbound_reply')
      .select(['status'])
      .where('id', '=', job.outboundReplyId)
      .executeTakeFirst();

    const outcome =
      current?.status === 'unconfirmed'
        ? await reconcile(deps, job)
        : await dispatchReply(deps, job, j.attempts);

    const t = nextStatus((current?.status ?? 'pending') as never, outcome, j.attempts);

    await deps.db
      .updateTable('outbound_reply')
      .set({
        status: t.status,
        updated_at: new Date(),
        ...(t.platformCommentId ? { platform_comment_id: t.platformCommentId } : {}),
        ...(outcome.kind === 'permanent' ? { last_error_code: outcome.code, last_error_at: new Date() } : {}),
      })
      .where('id', '=', job.outboundReplyId)
      .execute();

    const terminal = ['confirmed', 'failed_permanent', 'needs_review'].includes(t.status);
    await deps.db
      .updateTable('outbox')
      .set(
        terminal
          ? { status: 'done', locked_by: null, locked_until: null }
          : {
              status: 'pending',
              locked_by: null,
              locked_until: null,
              run_after: new Date(Date.now() + (t.runAfterSec ?? 5) * 1000),
            },
      )
      .where('id', '=', j.id)
      .execute();
  }

  return jobs.length;
}
