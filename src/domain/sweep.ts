export type SweepStatus = 'running' | 'complete' | 'aborted';

export interface SweepRun {
  status: SweepStatus;
  startedAt: Date;
  windowStart: Date | null;
  windowEnd: Date | null;
}

export interface ObservedComment {
  createdAtPlatform: Date;
  lastSeenAt: Date;
  deletedAt: Date | null;
}

export type ReapVerdict =
  | { reap: true }
  | { reap: false; because: ReapRefusal };

export type ReapRefusal =
  | 'sweep-incomplete'
  | 'no-window'
  | 'outside-window'
  | 'already-tombstoned'
  | 'seen-this-sweep';

// Deletion is inferred from absence, and absence only means anything across a range that
// was actually paginated to the end. Reaping on a sweep that died at page 7 of 20 tombstones
// pages 8-20, looks exactly like a successful sync, and cannot be undone from the platform.
export function shouldReap(sweep: SweepRun, comment: ObservedComment): ReapVerdict {
  if (sweep.status !== 'complete') return { reap: false, because: 'sweep-incomplete' };
  if (sweep.windowStart === null || sweep.windowEnd === null) {
    return { reap: false, because: 'no-window' };
  }
  if (comment.deletedAt !== null) return { reap: false, because: 'already-tombstoned' };

  const t = comment.createdAtPlatform.getTime();
  if (t < sweep.windowStart.getTime() || t > sweep.windowEnd.getTime()) {
    return { reap: false, because: 'outside-window' };
  }
  if (comment.lastSeenAt.getTime() >= sweep.startedAt.getTime()) {
    return { reap: false, because: 'seen-this-sweep' };
  }
  return { reap: true };
}

export interface PageObservation {
  comments: { createdAtPlatform: Date }[];
  complete: boolean;
}

// The range the sweep can claim to have covered: from its oldest observation up to the
// moment it began, not the span of rows it happened to return. Anything older than the
// oldest observation stays ambiguous, and an empty response covers nothing.
export function deriveWindow(
  obs: PageObservation,
  startedAt: Date,
): Pick<SweepRun, 'windowStart' | 'windowEnd'> {
  if (obs.comments.length === 0) return { windowStart: null, windowEnd: null };
  let min = obs.comments[0]!.createdAtPlatform.getTime();
  for (const c of obs.comments) {
    const t = c.createdAtPlatform.getTime();
    if (t < min) min = t;
  }
  return { windowStart: new Date(min), windowEnd: startedAt };
}
