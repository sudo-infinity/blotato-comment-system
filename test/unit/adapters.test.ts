import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import type { CommentAdapter, PostRef, Result, AdapterError } from '../../src/domain/types.ts';
import { ok } from '../../src/domain/types.ts';
import type { GraphTransport } from '../../src/platforms/graph.ts';
import { instagramAdapter } from '../../src/platforms/instagram/adapter.ts';
import { facebookAdapter } from '../../src/platforms/facebook/adapter.ts';
import { youtubeAdapter } from '../../src/platforms/youtube/adapter.ts';

const fixture = (p: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../src/platforms/${p}`, import.meta.url), 'utf8'));

const IG_SELF = '17841409999999999';
const FB_SELF = '10159999999999999';

function stubTransport(pages: unknown[]): GraphTransport & { calls: string[] } {
  let i = 0;
  const calls: string[] = [];
  return {
    calls,
    async get(path, params): Promise<Result<unknown, AdapterError>> {
      calls.push(`GET ${path} ${JSON.stringify(params)}`);
      return ok(pages[Math.min(i++, pages.length - 1)]);
    },
    async post(path, body): Promise<Result<unknown, AdapterError>> {
      calls.push(`POST ${path} ${JSON.stringify(body)}`);
      return ok({ id: 'created_1' });
    },
  };
}

const REF: PostRef = { connectedAccountId: 'acc_1', platformPostId: 'post_1' };

// One suite, every adapter. The assertions are inverted by what the adapter declares, so a
// capability descriptor that lies about its own behaviour fails here rather than in prod.
function describeAdapterContract(name: string, make: () => CommentAdapter): void {
  describe(`adapter contract: ${name}`, () => {
    const adapter = make();
    const caps = adapter.capabilities;

    it('declares a platform matching its registry entry', () => {
      expect(caps.platform).toBe(name);
    });

    it('reads comments if and only if it claims it can', async () => {
      const res = await adapter.listComments(REF, null);
      expect(res.ok).toBe(caps.canReadComments);
      if (!res.ok) {
        expect(res.error.kind).toBe('unsupported');
        if (res.error.kind === 'unsupported') expect(res.error.reason.length).toBeGreaterThan(40);
      }
    });

    it('replies if and only if it claims it can', async () => {
      const res = await adapter.createReply(REF, 'parent_1', 'hello');
      expect(res.ok).toBe(caps.canReply);
      if (!res.ok) expect(res.error.kind).toBe('unsupported');
    });

    it('never emits a comment deeper than its declared threading model', async () => {
      const res = await adapter.listComments(REF, null);
      if (!res.ok) return;
      const max = caps.threading.kind === 'twoLevel' ? 1 : caps.threading.maxDepth;
      for (const c of res.value.comments) expect(c.depth).toBeLessThanOrEqual(max);
    });

    it('normalises ids as strings and roots top-level comments to themselves', async () => {
      const res = await adapter.listComments(REF, null);
      if (!res.ok) return;
      for (const c of res.value.comments) {
        expect(typeof c.platformCommentId).toBe('string');
        expect(Number.isNaN(c.createdAtPlatform.getTime())).toBe(false);
        if (c.depth === 0) {
          expect(c.rootPlatformCommentId).toBe(c.platformCommentId);
          expect(c.parentPlatformCommentId).toBeNull();
        } else {
          expect(c.parentPlatformCommentId).not.toBeNull();
        }
      }
    });

    it('reports whether the page walk finished', async () => {
      const res = await adapter.listComments(REF, null);
      if (!res.ok) return;
      expect(typeof res.value.complete).toBe('boolean');
      if (res.value.complete) expect(res.value.nextPlatformCursor).toBeNull();
    });
  });
}

describeAdapterContract('instagram', () =>
  instagramAdapter(stubTransport([fixture('instagram/fixtures/comments-page1.json')]), IG_SELF),
);
describeAdapterContract('facebook', () =>
  facebookAdapter(stubTransport([fixture('facebook/fixtures/comments-page1.json')]), FB_SELF),
);
describeAdapterContract('youtube', () => youtubeAdapter());

describe('instagram mapping', () => {
  const adapter = instagramAdapter(
    stubTransport([fixture('instagram/fixtures/comments-page1.json')]),
    IG_SELF,
  );

  it('flattens the replies edge into depth-1 comments pointing at their parent', async () => {
    const res = await adapter.listComments(REF, null);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const reply = res.value.comments.find((c) => c.platformCommentId === '17895695668004777');
    expect(reply).toMatchObject({
      depth: 1,
      parentPlatformCommentId: '17895695668004550',
      rootPlatformCommentId: '17895695668004550',
    });
  });

  it('marks our own reply as authored by us so it can be reconciled later', async () => {
    const res = await adapter.listComments(REF, null);
    if (!res.ok) return;
    const ours = res.value.comments.find((c) => c.isAuthor);
    expect(ours?.platformCommentId).toBe('17895695668004777');
    expect(res.value.comments.filter((c) => c.isAuthor)).toHaveLength(1);
  });

  it('keeps paginating while the response advertises a next page', async () => {
    const res = await adapter.listComments(REF, null);
    if (!res.ok) return;
    expect(res.value.complete).toBe(false);
    expect(res.value.nextPlatformCursor).toBe('QVFIUmx0ZAk9AFTER');
  });

  it('treats a page with cursors but no next link as the end of the walk', async () => {
    const last = instagramAdapter(
      stubTransport([fixture('instagram/fixtures/comments-page2.json')]),
      IG_SELF,
    );
    const res = await last.listComments(REF, null);
    if (!res.ok) return;
    expect(res.value.complete).toBe(true);
    expect(res.value.nextPlatformCursor).toBeNull();
  });

  it('parses the Graph +0000 offset that Date handles inconsistently', async () => {
    const res = await adapter.listComments(REF, null);
    if (!res.ok) return;
    const first = res.value.comments[0]!;
    expect(first.createdAtPlatform.toISOString()).toBe('2026-03-01T09:12:44.000Z');
  });
});

describe('facebook mapping', () => {
  const adapter = facebookAdapter(
    stubTransport([fixture('facebook/fixtures/comments-page1.json')]),
    FB_SELF,
  );

  it('survives a comment with no author, which Page comments frequently omit', async () => {
    const res = await adapter.listComments(REF, null);
    if (!res.ok) return;
    const anon = res.value.comments.find(
      (c) => c.platformCommentId === '1234567890123456_9998887776665560',
    );
    expect(anon).toMatchObject({ authorPlatformId: null, authorDisplayName: null, isAuthor: false });
  });

  it('keeps the underscore-compound id verbatim', async () => {
    const res = await adapter.listComments(REF, null);
    if (!res.ok) return;
    expect(res.value.comments[0]!.platformCommentId).toBe('1234567890123456_9998887776665554');
  });

  it('requests toplevel filtering so nesting is recoverable from the response', async () => {
    const t = stubTransport([fixture('facebook/fixtures/comments-page1.json')]);
    await facebookAdapter(t, FB_SELF).listComments(REF, null);
    expect(t.calls[0]).toContain('"filter":"toplevel"');
  });
});

describe('youtube refusal', () => {
  it('carries the quota arithmetic that justifies the cut', async () => {
    const res = await youtubeAdapter().listComments(REF, null);
    expect(res.ok).toBe(false);
    if (res.ok || res.error.kind !== 'unsupported') return;
    expect(res.error.reason).toContain('50 units');
    expect(res.error.reason).toContain('200 replies');
  });
});
