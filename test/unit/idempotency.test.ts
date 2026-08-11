import { describe, it, expect } from 'vitest';
import {
  nextStatus,
  decideOnKey,
  fingerprint,
  derivedKey,
  backoffSec,
  MAX_ATTEMPTS,
} from '../../src/domain/idempotency.ts';

describe('nextStatus', () => {
  it('confirms on acceptance and records the platform id', () => {
    expect(nextStatus('dispatching', { kind: 'accepted', platformCommentId: 'c_1' }, 0)).toEqual({
      status: 'confirmed',
      runAfterSec: null,
      platformCommentId: 'c_1',
    });
  });

  // The heart of the write path. A timeout may mean the platform created the comment and
  // lost the response, so the next step is to go and look, not to send it again.
  it('moves a timeout to unconfirmed rather than retrying the write', () => {
    const t = nextStatus('dispatching', { kind: 'timeout' }, 1, () => 0.5);
    expect(t.status).toBe('unconfirmed');
    expect(t.runAfterSec).toBeGreaterThan(0);
  });

  it('confirms when reconciliation finds the reply we could not confirm', () => {
    const t = nextStatus('unconfirmed', { kind: 'reconciledFound', platformCommentId: 'c_9' }, 2);
    expect(t).toEqual({ status: 'confirmed', runAfterSec: null, platformCommentId: 'c_9' });
  });

  it('only re-sends once reconciliation proves the reply is absent', () => {
    const t = nextStatus('unconfirmed', { kind: 'reconciledAbsent' }, 1, () => 0.5);
    expect(t.status).toBe('pending');
  });

  it('honours the platform retry-after instead of guessing', () => {
    expect(nextStatus('dispatching', { kind: 'rateLimited', retryAfterSec: 900 }, 3)).toEqual({
      status: 'pending',
      runAfterSec: 900,
    });
  });

  it('fails permanently without retrying on a permanent error', () => {
    expect(nextStatus('dispatching', { kind: 'permanent', code: 'PARENT_DELETED' }, 0)).toEqual({
      status: 'failed_permanent',
      runAfterSec: null,
    });
  });

  it('escalates to needs_review instead of retrying a third party forever', () => {
    for (const outcome of [
      { kind: 'timeout' } as const,
      { kind: 'transient', code: '503' } as const,
      { kind: 'reconciledAbsent' } as const,
    ]) {
      expect(nextStatus('dispatching', outcome, MAX_ATTEMPTS).status).toBe('needs_review');
    }
  });
});

describe('backoffSec', () => {
  it('is bounded and never zero', () => {
    for (let a = 0; a < 12; a++) {
      for (const r of [0, 0.5, 0.999]) {
        const s = backoffSec(a, () => r);
        expect(s).toBeGreaterThanOrEqual(1);
        expect(s).toBeLessThanOrEqual(300);
      }
    }
  });

  it('uses full jitter so accounts sharing a reset instant do not retry in lockstep', () => {
    const seen = new Set(Array.from({ length: 50 }, (_, i) => backoffSec(8, () => i / 50)));
    expect(seen.size).toBeGreaterThan(10);
  });
});

describe('decideOnKey', () => {
  const fp = fingerprint({ connectedAccountId: 'a1', parentCommentId: 'c1', body: 'hi' });

  it('proceeds when the key is new', () => {
    expect(decideOnKey(null, fp)).toEqual({ kind: 'proceed' });
  });

  it('replays the stored response for a completed request', () => {
    const d = decideOnKey({ requestFingerprint: fp, responseStatus: 202, responseBody: { id: 'r1' } }, fp);
    expect(d).toEqual({ kind: 'replay', status: 202, body: { id: 'r1' } });
  });

  it('reports in-flight rather than issuing a second platform call', () => {
    const d = decideOnKey({ requestFingerprint: fp, responseStatus: null, responseBody: null }, fp);
    expect(d).toMatchObject({ kind: 'in-flight' });
  });

  it('rejects a key reused for a different request', () => {
    const other = fingerprint({ connectedAccountId: 'a1', parentCommentId: 'c1', body: 'different' });
    expect(decideOnKey({ requestFingerprint: other, responseStatus: 202, responseBody: {} }, fp))
      .toEqual({ kind: 'fingerprint-conflict' });
  });
});

describe('derivedKey', () => {
  const base = { connectedAccountId: 'a1', parentCommentId: 'c1', body: 'thanks!' };

  it('collapses a double submit within the window', () => {
    const t = Date.UTC(2026, 2, 1, 12, 0, 0);
    expect(derivedKey({ ...base, nowMs: t })).toBe(derivedKey({ ...base, nowMs: t + 3_000 }));
  });

  it('permits the same reply again in a later window', () => {
    const t = Date.UTC(2026, 2, 1, 12, 0, 0);
    expect(derivedKey({ ...base, nowMs: t })).not.toBe(derivedKey({ ...base, nowMs: t + 120_000 }));
  });

  it('separates identical text sent to different parents', () => {
    const t = Date.UTC(2026, 2, 1, 12, 0, 0);
    expect(derivedKey({ ...base, nowMs: t })).not.toBe(
      derivedKey({ ...base, parentCommentId: 'c2', nowMs: t }),
    );
  });
});
