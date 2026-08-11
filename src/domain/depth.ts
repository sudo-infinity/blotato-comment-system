import type { PlatformCapabilities } from './types.ts';

export interface ReplyRequest {
  parentPlatformCommentId: string;
  parentDepth: number;
  parentRootPlatformCommentId: string;
  parentAuthorHandle: string | null;
  body: string;
}

export type ReplyPlan =
  | {
      kind: 'send';
      effectiveParentPlatformCommentId: string;
      retargeted: boolean;
      body: string;
    }
  | { kind: 'refuse'; code: ReplyRefusal; detail: string };

export type ReplyRefusal =
  | 'CAPABILITY_UNSUPPORTED'
  | 'REPLY_DEPTH_UNSUPPORTED'
  | 'REPLY_TOO_LONG';

// Platforms disagree about depth, so the caller's requested parent is not always the parent
// the reply will actually get. Where we retarget we say so in the response rather than
// quietly attaching the reply somewhere else.
export function planReply(caps: PlatformCapabilities, req: ReplyRequest): ReplyPlan {
  if (!caps.canReply) {
    return {
      kind: 'refuse',
      code: 'CAPABILITY_UNSUPPORTED',
      detail: caps.unsupported?.reason ?? `${caps.platform} does not support replying`,
    };
  }

  if (req.body.length > caps.maxReplyLength) {
    return {
      kind: 'refuse',
      code: 'REPLY_TOO_LONG',
      detail: `${caps.platform} allows ${caps.maxReplyLength} characters, got ${req.body.length}`,
    };
  }

  const maxDepth =
    caps.threading.kind === 'twoLevel' ? 1 : caps.threading.maxDepth;

  if (req.parentDepth + 1 <= maxDepth) {
    return {
      kind: 'send',
      effectiveParentPlatformCommentId: req.parentPlatformCommentId,
      retargeted: false,
      body: req.body,
    };
  }

  if (caps.threading.kind === 'twoLevel' && caps.threading.deepReplyBehavior === 'retargetToRoot') {
    const mention = req.parentAuthorHandle ? `@${req.parentAuthorHandle} ` : '';
    return {
      kind: 'send',
      effectiveParentPlatformCommentId: req.parentRootPlatformCommentId,
      retargeted: true,
      body: `${mention}${req.body}`,
    };
  }

  return {
    kind: 'refuse',
    code: 'REPLY_DEPTH_UNSUPPORTED',
    detail: `${caps.platform} supports ${maxDepth} level(s) of reply; parent is at depth ${req.parentDepth}`,
  };
}
