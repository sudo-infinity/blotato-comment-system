import { Type as T, type Static } from '@sinclair/typebox';

export const PlatformEnum = T.Union([
  T.Literal('instagram'), T.Literal('facebook'), T.Literal('youtube'),
  T.Literal('tiktok'), T.Literal('x'),
]);

export const CommentDto = T.Object({
  id: T.String({ format: 'uuid' }),
  platform: PlatformEnum,
  platformCommentId: T.String(),
  parentPlatformCommentId: T.Union([T.String(), T.Null()]),
  rootPlatformCommentId: T.String(),
  depth: T.Integer(),
  author: T.Object({
    platformId: T.Union([T.String(), T.Null()]),
    displayName: T.Union([T.String(), T.Null()]),
  }),
  isAuthor: T.Boolean(),
  body: T.Union([T.String(), T.Null()]),
  createdAt: T.String({ format: 'date-time' }),
  // Per-comment provenance. The row is a projection of platform state, and this is when we
  // last had reason to believe it.
  syncedAt: T.String({ format: 'date-time' }),
});

export const Freshness = T.Object({
  lastSyncedAt: T.Union([T.String({ format: 'date-time' }), T.Null()]),
  lastCompleteSweepAt: T.Union([T.String({ format: 'date-time' }), T.Null()]),
  staleSeconds: T.Union([T.Integer(), T.Null()]),
  state: T.Union([T.Literal('fresh'), T.Literal('stale'), T.Literal('never-synced')]),
});

export const ListCommentsQuery = T.Object({
  limit: T.Optional(T.Integer({ minimum: 1, maximum: 250, default: 50 })),
  cursor: T.Optional(T.String()),
  order: T.Optional(T.Union([T.Literal('newest'), T.Literal('oldest')], { default: 'newest' })),
  platform: T.Optional(T.Array(PlatformEnum)),
  includeReplies: T.Optional(T.Boolean({ default: false })),
});

export const ListCommentsReply = T.Object({
  data: T.Array(CommentDto),
  page: T.Object({
    nextCursor: T.Union([T.String(), T.Null()]),
    hasMore: T.Boolean(),
  }),
  freshness: Freshness,
});

export const CreateReplyBody = T.Object({
  body: T.String({ minLength: 1, maxLength: 8000 }),
});

export const ReplyDto = T.Object({
  id: T.String({ format: 'uuid' }),
  status: T.Union([
    T.Literal('pending'), T.Literal('dispatching'), T.Literal('unconfirmed'),
    T.Literal('confirmed'), T.Literal('failed_permanent'), T.Literal('needs_review'),
  ]),
  platformCommentId: T.Union([T.String(), T.Null()]),
  requestedParentCommentId: T.String({ format: 'uuid' }),
  // Present when the platform cannot attach the reply where the caller asked. We retarget
  // and say so rather than silently doing something else.
  effectiveParentCommentId: T.String({ format: 'uuid' }),
  retargeted: T.Boolean(),
});

export const CapabilityDto = T.Object({
  platform: PlatformEnum,
  canReadComments: T.Boolean(),
  canReply: T.Boolean(),
  threading: T.Any(),
  maxReplyLength: T.Integer(),
  supportsWebhooks: T.Boolean(),
  emitsDeletionEvents: T.Boolean(),
  ingest: T.Any(),
  cost: T.Any(),
  unsupported: T.Optional(T.Object({ capability: T.String(), reason: T.String() })),
});

export const ErrorDto = T.Object({
  error: T.Object({
    code: T.String(),
    message: T.String(),
    detail: T.Optional(T.String()),
  }),
});

export type CommentDtoT = Static<typeof CommentDto>;
export type ListCommentsQueryT = Static<typeof ListCommentsQuery>;
