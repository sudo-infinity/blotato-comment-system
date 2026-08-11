import { describe, it, expect } from 'vitest';
import { planReply, type ReplyRequest } from '../../src/domain/depth.ts';
import { CAPABILITIES } from '../../src/platforms/registry.ts';

const topLevel: ReplyRequest = {
  parentPlatformCommentId: 'c_root',
  parentDepth: 0,
  parentRootPlatformCommentId: 'c_root',
  parentAuthorHandle: 'someone',
  body: 'thanks!',
};

const nested: ReplyRequest = { ...topLevel, parentPlatformCommentId: 'c_reply', parentDepth: 1 };

describe('planReply', () => {
  it('sends a reply to a top-level Instagram comment unchanged', () => {
    expect(planReply(CAPABILITIES.instagram, topLevel)).toEqual({
      kind: 'send',
      effectiveParentPlatformCommentId: 'c_root',
      retargeted: false,
      body: 'thanks!',
    });
  });

  // Instagram flattens deeper threads onto the root, so we retarget - and report that we
  // did. Silently attaching the reply somewhere the caller did not ask for is the failure.
  it('retargets a reply-to-a-reply to the thread root and marks it', () => {
    const plan = planReply(CAPABILITIES.instagram, nested);
    expect(plan).toEqual({
      kind: 'send',
      effectiveParentPlatformCommentId: 'c_root',
      retargeted: true,
      body: '@someone thanks!',
    });
  });

  it('omits the mention when the parent author is unknown', () => {
    const plan = planReply(CAPABILITIES.instagram, { ...nested, parentAuthorHandle: null });
    expect(plan.kind).toBe('send');
    if (plan.kind === 'send') expect(plan.body).toBe('thanks!');
  });

  it('refuses over-length replies per platform, before any network call', () => {
    const long = { ...topLevel, body: 'x'.repeat(2201) };
    const ig = planReply(CAPABILITIES.instagram, long);
    expect(ig).toMatchObject({ kind: 'refuse', code: 'REPLY_TOO_LONG' });
    // The same body is fine on Facebook, which allows 8000.
    expect(planReply(CAPABILITIES.facebook, long).kind).toBe('send');
  });

  it('refuses platforms we do not support, carrying the reason', () => {
    for (const p of ['youtube', 'tiktok', 'x'] as const) {
      const plan = planReply(CAPABILITIES[p], topLevel);
      expect(plan).toMatchObject({ kind: 'refuse', code: 'CAPABILITY_UNSUPPORTED' });
      if (plan.kind === 'refuse') expect(plan.detail.length).toBeGreaterThan(40);
    }
  });

  it('rejects rather than retargets where the platform rejects deep replies', () => {
    const rejecting = {
      ...CAPABILITIES.instagram,
      threading: { kind: 'twoLevel', deepReplyBehavior: 'reject' } as const,
    };
    expect(planReply(rejecting, nested)).toMatchObject({
      kind: 'refuse',
      code: 'REPLY_DEPTH_UNSUPPORTED',
    });
  });

  it('allows deeper nesting where the platform genuinely supports it', () => {
    const arbitrary = {
      ...CAPABILITIES.instagram,
      threading: { kind: 'arbitrary', maxDepth: 8 } as const,
    };
    const deep = { ...nested, parentDepth: 5 };
    expect(planReply(arbitrary, deep)).toMatchObject({ kind: 'send', retargeted: false });
  });
});
