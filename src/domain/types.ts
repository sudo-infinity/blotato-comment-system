export type Platform = 'instagram' | 'facebook' | 'youtube' | 'tiktok' | 'x';

export type Ok<T> = { readonly ok: true; readonly value: T };
export type Err<E> = { readonly ok: false; readonly error: E };
export type Result<T, E> = Ok<T> | Err<E>;

export const ok = <T>(value: T): Ok<T> => ({ ok: true, value });
export const err = <E>(error: E): Err<E> => ({ ok: false, error });

export const map = <T, U, E>(r: Result<T, E>, f: (t: T) => U): Result<U, E> =>
  r.ok ? ok(f(r.value)) : r;

export const andThen = <T, U, E>(r: Result<T, E>, f: (t: T) => Result<U, E>): Result<U, E> =>
  r.ok ? f(r.value) : r;

export function unreachable(x: never): never {
  throw new Error(`unhandled variant: ${JSON.stringify(x)}`);
}

// Every adapter maps its platform's failures into exactly these five. The scheduler,
// the worker and the API layer know only these; no platform identity leaks upward.
export type AdapterError =
  | { kind: 'unsupported'; capability: string; reason: string }
  | { kind: 'rateLimited'; retryAfterSec: number }
  | { kind: 'authExpired'; code: string }
  | { kind: 'transient'; code: string }
  | { kind: 'permanent'; code: string };

export interface NormalizedComment {
  platformCommentId: string;
  parentPlatformCommentId: string | null;
  rootPlatformCommentId: string;
  depth: number;
  authorPlatformId: string | null;
  authorDisplayName: string | null;
  isAuthor: boolean;
  body: string | null;
  createdAtPlatform: Date;
  platformUpdatedAt: Date | null;
  raw: unknown;
}

export type ThreadingModel =
  | { kind: 'twoLevel'; deepReplyBehavior: 'reject' | 'retargetToRoot' }
  | { kind: 'arbitrary'; maxDepth: number };

export type IngestMode =
  | { kind: 'webhookPlusSweep' }
  | { kind: 'sweepOnly'; reason: string };

export type CostModel =
  | { kind: 'requests'; perWindow: number; windowSec: number }
  | { kind: 'quotaUnits'; dailyBudget: number; unitsPerRead: number; unitsPerWrite: number; scope: string }
  | { kind: 'perResource'; usdPerRead: number; usdPerWrite: number };

// Data, not methods, so the API can serve it at GET /platforms/:platform/capabilities and
// a client can build a correct UI without discovering limits through 400s.
export interface PlatformCapabilities {
  platform: Platform;
  canReadComments: boolean;
  canReply: boolean;
  threading: ThreadingModel;
  maxReplyLength: number;
  supportsWebhooks: boolean;
  emitsDeletionEvents: boolean;
  ingest: IngestMode;
  cost: CostModel;
  unsupported?: { capability: string; reason: string };
}

export interface CommentPage {
  comments: NormalizedComment[];
  nextPlatformCursor: string | null;
  complete: boolean;
}

export interface PostRef {
  connectedAccountId: string;
  platformPostId: string;
}

export interface CommentAdapter {
  readonly capabilities: PlatformCapabilities;
  listComments(ref: PostRef, cursor: string | null): Promise<Result<CommentPage, AdapterError>>;
  createReply(
    ref: PostRef,
    parentPlatformCommentId: string,
    body: string,
  ): Promise<Result<NormalizedComment, AdapterError>>;
}
