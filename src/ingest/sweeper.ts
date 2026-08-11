import type { Db } from '../db/client.ts';
import {
  startSweep, finishSweep, upsertComments, resolveParents, reapMissing,
  type IngestScope,
} from '../db/repo.ts';
import { deriveWindow } from '../domain/sweep.ts';
import type { CommentAdapter, NormalizedComment, PostRef } from '../domain/types.ts';

export interface SweepOutcome {
  status: 'complete' | 'aborted' | 'skipped';
  pagesFetched: number;
  commentsSeen: number;
  reaped: number;
  abortReason?: string;
}

const MAX_PAGES = 20;

export async function sweepPost(
  db: Db,
  adapter: CommentAdapter,
  scope: IngestScope,
  ref: PostRef,
): Promise<SweepOutcome> {
  const started = await startSweep(db, scope);
  if ('conflict' in started) {
    return { status: 'skipped', pagesFetched: 0, commentsSeen: 0, reaped: 0 };
  }

  const seen: NormalizedComment[] = [];
  let cursor: string | null = null;
  let pages = 0;
  let abortReason: string | undefined;
  let walkedToEnd = false;

  while (pages < MAX_PAGES) {
    const res = await adapter.listComments(ref, cursor);
    if (!res.ok) {
      // Whatever stopped the walk, the sweep is incomplete. The reason matters for
      // scheduling, not for whether tombstoning is allowed.
      abortReason = `${res.error.kind}`;
      break;
    }

    pages++;
    seen.push(...res.value.comments);
    await upsertComments(db, scope, res.value.comments, 'poll');

    if (res.value.complete || res.value.nextPlatformCursor === null) {
      walkedToEnd = true;
      break;
    }
    cursor = res.value.nextPlatformCursor;
  }

  if (!walkedToEnd && abortReason === undefined) abortReason = 'page-limit';

  const window = deriveWindow({ comments: seen, complete: walkedToEnd }, started.startedAt);
  const status = walkedToEnd ? 'complete' : 'aborted';

  await finishSweep(db, started.id, {
    status,
    ...window,
    pagesFetched: pages,
    commentsSeen: seen.length,
    ...(abortReason === undefined ? {} : { abortReason }),
  });

  await resolveParents(db, scope.connectedAccountId);

  const { reaped } = await reapMissing(db, started.id);
  return {
    status,
    pagesFetched: pages,
    commentsSeen: seen.length,
    reaped,
    ...(abortReason === undefined ? {} : { abortReason }),
  };
}
