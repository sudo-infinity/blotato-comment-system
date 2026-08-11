import { describe, it, expect } from 'vitest';
import { shouldReap, deriveWindow, type SweepRun, type ObservedComment } from '../../src/domain/sweep.ts';

const T = (iso: string) => new Date(iso);

const completeSweep: SweepRun = {
  status: 'complete',
  startedAt: T('2026-03-01T12:00:00Z'),
  windowStart: T('2026-03-01T00:00:00Z'),
  windowEnd: T('2026-03-01T11:00:00Z'),
};

const missing: ObservedComment = {
  createdAtPlatform: T('2026-03-01T06:00:00Z'),
  lastSeenAt: T('2026-02-28T09:00:00Z'),
  deletedAt: null,
};

describe('shouldReap', () => {
  it('tombstones a comment absent from a complete sweep of its window', () => {
    expect(shouldReap(completeSweep, missing)).toEqual({ reap: true });
  });

  // The one that matters. A sweep that died at page 7 of 20 has seen none of pages 8-20;
  // reaping on it deletes a customer's comment history and looks like a successful sync.
  it('refuses to tombstone anything when the sweep aborted', () => {
    const aborted: SweepRun = { ...completeSweep, status: 'aborted' };
    expect(shouldReap(aborted, missing)).toEqual({ reap: false, because: 'sweep-incomplete' });
  });

  it('refuses to tombstone while the sweep is still running', () => {
    const running: SweepRun = { ...completeSweep, status: 'running' };
    expect(shouldReap(running, missing)).toEqual({ reap: false, because: 'sweep-incomplete' });
  });

  it('refuses when the sweep enumerated no window', () => {
    const empty: SweepRun = { ...completeSweep, windowStart: null, windowEnd: null };
    expect(shouldReap(empty, missing)).toEqual({ reap: false, because: 'no-window' });
  });

  it('leaves comments outside the enumerated window alone', () => {
    const older: ObservedComment = { ...missing, createdAtPlatform: T('2026-02-01T00:00:00Z') };
    const newer: ObservedComment = { ...missing, createdAtPlatform: T('2026-03-01T11:30:00Z') };
    expect(shouldReap(completeSweep, older)).toEqual({ reap: false, because: 'outside-window' });
    expect(shouldReap(completeSweep, newer)).toEqual({ reap: false, because: 'outside-window' });
  });

  it('leaves comments this sweep actually saw', () => {
    const seen: ObservedComment = { ...missing, lastSeenAt: T('2026-03-01T12:00:01Z') };
    expect(shouldReap(completeSweep, seen)).toEqual({ reap: false, because: 'seen-this-sweep' });
  });

  it('does not re-tombstone', () => {
    const gone: ObservedComment = { ...missing, deletedAt: T('2026-02-20T00:00:00Z') };
    expect(shouldReap(completeSweep, gone)).toEqual({ reap: false, because: 'already-tombstoned' });
  });

  it('treats a comment seen exactly at sweep start as seen', () => {
    const boundary: ObservedComment = { ...missing, lastSeenAt: completeSweep.startedAt };
    expect(shouldReap(completeSweep, boundary)).toEqual({ reap: false, because: 'seen-this-sweep' });
  });
});

describe('deriveWindow', () => {
  const startedAt = T('2026-03-01T12:00:00Z');

  it('runs from the oldest comment observed up to the moment the sweep began', () => {
    const w = deriveWindow({
      complete: true,
      comments: [
        { createdAtPlatform: T('2026-03-01T05:00:00Z') },
        { createdAtPlatform: T('2026-03-01T01:00:00Z') },
        { createdAtPlatform: T('2026-03-01T09:00:00Z') },
      ],
    }, startedAt);
    expect(w.windowStart).toEqual(T('2026-03-01T01:00:00Z'));
    expect(w.windowEnd).toEqual(startedAt);
  });

  // A comment newer than every row returned but older than the sweep is inside the covered
  // range, so it is reapable. Ending the window at the newest observation instead would
  // make deletion of the most recent comment undetectable.
  it('covers a comment newer than anything the sweep returned', () => {
    const w = deriveWindow({
      complete: true,
      comments: [{ createdAtPlatform: T('2026-03-01T01:00:00Z') }],
    }, startedAt);
    const complete: SweepRun = { status: 'complete', startedAt, ...w };
    expect(shouldReap(complete, {
      createdAtPlatform: T('2026-03-01T06:00:00Z'),
      lastSeenAt: T('2026-02-28T00:00:00Z'),
      deletedAt: null,
    })).toEqual({ reap: true });
  });

  it('never covers comments older than the oldest one observed', () => {
    const w = deriveWindow({
      complete: true,
      comments: [{ createdAtPlatform: T('2026-03-01T01:00:00Z') }],
    }, startedAt);
    const complete: SweepRun = { status: 'complete', startedAt, ...w };
    expect(shouldReap(complete, {
      createdAtPlatform: T('2026-01-01T00:00:00Z'),
      lastSeenAt: T('2026-02-28T00:00:00Z'),
      deletedAt: null,
    })).toEqual({ reap: false, because: 'outside-window' });
  });

  // An empty response is far more often a broken integration than a post whose comments
  // were all deleted, so it produces no window and reaps nothing.
  it('produces no window when nothing was observed', () => {
    expect(deriveWindow({ complete: true, comments: [] }, startedAt)).toEqual({
      windowStart: null,
      windowEnd: null,
    });
  });

  it('derives a window even for an aborted sweep, which shouldReap then declines to use', () => {
    const w = deriveWindow({
      complete: false,
      comments: [{ createdAtPlatform: T('2026-03-01T02:00:00Z') }],
    }, startedAt);
    expect(w.windowStart).not.toBeNull();
    const aborted: SweepRun = { status: 'aborted', startedAt, ...w };
    expect(shouldReap(aborted, missing).reap).toBe(false);
  });
});
