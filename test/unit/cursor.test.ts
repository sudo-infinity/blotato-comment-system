import { describe, it, expect } from 'vitest';
import {
  encodeCursor,
  decodeCursor,
  filterHash,
  type CursorPayload,
  type CursorContext,
} from '../../src/domain/cursor.ts';

const SECRET = 'test-secret';
const WS = '018f2c00-0000-7000-8000-000000000001';

const ctx: CursorContext = {
  order: 'newest',
  filterHash: filterHash({ postId: 'p1', platform: ['instagram'] }),
  workspaceId: WS,
};

const payload: CursorPayload = {
  v: 1,
  k: ['2026-03-01T10:00:00.000Z', '018f2c00-0000-7000-8000-0000000000aa'],
  o: 'newest',
  f: ctx.filterHash,
  w: WS,
};

describe('cursor', () => {
  it('round-trips', () => {
    const r = decodeCursor(encodeCursor(payload, SECRET), SECRET, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual(payload);
  });

  it('round-trips across a range of keys', () => {
    for (let i = 0; i < 200; i++) {
      const p: CursorPayload = {
        ...payload,
        k: [new Date(Date.UTC(2026, 0, 1) + i * 37_000).toISOString(), `id-${i}`],
      };
      const r = decodeCursor(encodeCursor(p, SECRET), SECRET, ctx);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value.k).toEqual(p.k);
    }
  });

  it('rejects a tampered payload', () => {
    const raw = encodeCursor(payload, SECRET);
    const [body, sig] = raw.split('.');
    const evil = Buffer.from(
      JSON.stringify({ ...payload, k: ['2000-01-01T00:00:00.000Z', "' OR 1=1--"] }),
      'utf8',
    ).toString('base64url');
    expect(decodeCursor(`${evil}.${sig}`, SECRET, ctx)).toEqual({
      ok: false,
      error: 'bad-signature',
    });
    expect(body).not.toEqual(evil);
  });

  it('rejects a cursor signed with another secret', () => {
    expect(decodeCursor(encodeCursor(payload, 'other'), SECRET, ctx)).toEqual({
      ok: false,
      error: 'bad-signature',
    });
  });

  it('refuses a cursor minted for another workspace', () => {
    const other = encodeCursor({ ...payload, w: 'other-ws' }, SECRET);
    expect(decodeCursor(other, SECRET, ctx)).toEqual({ ok: false, error: 'workspace-mismatch' });
  });

  it('refuses when the caller changes sort order mid-chain', () => {
    const raw = encodeCursor(payload, SECRET);
    expect(decodeCursor(raw, SECRET, { ...ctx, order: 'oldest' })).toEqual({
      ok: false,
      error: 'filter-mismatch',
    });
  });

  it('refuses when the caller changes filters mid-chain', () => {
    const raw = encodeCursor(payload, SECRET);
    const moved = { ...ctx, filterHash: filterHash({ postId: 'p2', platform: ['instagram'] }) };
    expect(decodeCursor(raw, SECRET, moved)).toEqual({ ok: false, error: 'filter-mismatch' });
  });

  it('rejects an unsupported version so the encoding can change later', () => {
    const raw = encodeCursor({ ...payload, v: 2 as unknown as 1 }, SECRET);
    expect(decodeCursor(raw, SECRET, ctx)).toEqual({ ok: false, error: 'unsupported-version' });
  });

  it('rejects garbage', () => {
    expect(decodeCursor('', SECRET, ctx)).toEqual({ ok: false, error: 'malformed' });
    expect(decodeCursor('nodot', SECRET, ctx)).toEqual({ ok: false, error: 'malformed' });
  });
});

describe('filterHash', () => {
  it('is order-independent over keys', () => {
    expect(filterHash({ a: 1, b: 2 })).toEqual(filterHash({ b: 2, a: 1 }));
  });

  it('separates different filter sets', () => {
    expect(filterHash({ postId: 'p1' })).not.toEqual(filterHash({ postId: 'p2' }));
  });
});
