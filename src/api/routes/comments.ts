import { Type as T } from '@sinclair/typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { randomUUID } from 'node:crypto';
import {
  ListCommentsQuery, ListCommentsReply, CreateReplyBody, ReplyDto, ErrorDto,
} from '../schemas.ts';
import { pageComments, freshnessOf } from '../../db/repo.ts';
import { encodeCursor, decodeCursor, filterHash } from '../../domain/cursor.ts';
import { planReply } from '../../domain/depth.ts';
import { decideOnKey, fingerprint, derivedKey } from '../../domain/idempotency.ts';
import { capabilitiesFor } from '../../platforms/registry.ts';
import { bodyHash } from '../../platforms/instagram/mapper.ts';
import type { Platform } from '../../domain/types.ts';
import type { AppContext } from '../server.ts';

const STALE_AFTER_SEC = 300;

export const commentRoutes: FastifyPluginAsyncTypebox<{ ctx: AppContext }> = async (app, opts) => {
  const { db, cursorSecret } = opts.ctx;

  app.get('/v1/posts/:postId/comments', {
    schema: {
      summary: 'Retrieve comments for a published post',
      params: T.Object({ postId: T.String({ format: 'uuid' }) }),
      querystring: ListCommentsQuery,
      response: { 200: ListCommentsReply, 400: ErrorDto },
    },
  }, async (req, reply) => {
    const workspaceId = req.workspaceId;
    const { postId } = req.params;
    const q = req.query;
    const order = q.order ?? 'newest';
    const limit = q.limit ?? 50;
    const includeReplies = q.includeReplies ?? false;
    const platforms = (q.platform ?? null) as Platform[] | null;

    const fh = filterHash({ postId, platforms, includeReplies });
    let after: { createdAtPlatform: Date; id: string } | null = null;

    if (q.cursor) {
      const decoded = decodeCursor(q.cursor, cursorSecret, { order, filterHash: fh, workspaceId });
      if (!decoded.ok) {
        return reply.code(400).send({
          error: {
            code: 'INVALID_CURSOR',
            message: 'Cursor is not usable for this request.',
            detail: decoded.error,
          },
        });
      }
      after = { createdAtPlatform: new Date(decoded.value.k[0]), id: decoded.value.k[1] };
    }

    const { rows, hasMore } = await pageComments(db, {
      workspaceId, postId, platforms, order, limit, after, includeReplies,
    });

    const last = rows[rows.length - 1];
    const nextCursor = hasMore && last
      ? encodeCursor({
          v: 1,
          k: [new Date(last.created_at_platform).toISOString(), last.id],
          o: order, f: fh, w: workspaceId,
        }, cursorSecret)
      : null;

    const fresh = await freshnessOf(db, postId);
    const staleSeconds = fresh.lastSyncedAt
      ? Math.floor((Date.now() - fresh.lastSyncedAt.getTime()) / 1000)
      : null;

    return reply.send({
      data: rows.map((r) => ({
        id: r.id,
        platform: r.platform as Platform,
        platformCommentId: r.platform_comment_id,
        parentPlatformCommentId: r.parent_platform_comment_id,
        rootPlatformCommentId: r.root_platform_comment_id,
        depth: r.depth,
        author: { platformId: r.author_platform_id, displayName: r.author_display_name },
        isAuthor: r.is_author,
        body: r.body,
        createdAt: new Date(r.created_at_platform).toISOString(),
        syncedAt: new Date(r.synced_at).toISOString(),
      })),
      page: { nextCursor, hasMore },
      freshness: {
        lastSyncedAt: fresh.lastSyncedAt?.toISOString() ?? null,
        lastCompleteSweepAt: fresh.lastCompleteSweepAt?.toISOString() ?? null,
        staleSeconds,
        state: staleSeconds === null
          ? 'never-synced'
          : staleSeconds > STALE_AFTER_SEC ? 'stale' : 'fresh',
      },
    });
  });

  app.post('/v1/comments/:commentId/replies', {
    schema: {
      summary: 'Reply to a comment',
      description:
        'Accepted for delivery, not delivered. The platform call happens in a worker, so ' +
        'poll GET /v1/replies/:id for the outcome.',
      params: T.Object({ commentId: T.String({ format: 'uuid' }) }),
      headers: T.Object({ 'idempotency-key': T.Optional(T.String({ maxLength: 255 })) }),
      body: CreateReplyBody,
      response: { 202: ReplyDto, 200: ReplyDto, 404: ErrorDto, 409: ErrorDto, 422: ErrorDto },
    },
  }, async (req, reply) => {
    const workspaceId = req.workspaceId;
    const { commentId } = req.params;

    const parent = await db
      .selectFrom('comment')
      .innerJoin('post', 'post.id', 'comment.post_id')
      .select([
        'comment.id as id', 'comment.platform as platform', 'comment.depth as depth',
        'comment.platform_comment_id as platform_comment_id',
        'comment.root_platform_comment_id as root_platform_comment_id',
        'comment.author_display_name as author_display_name',
        'comment.connected_account_id as connected_account_id',
        'comment.post_id as post_id', 'post.platform_post_id as platform_post_id',
      ])
      .where('comment.workspace_id', '=', workspaceId)
      .where('comment.id', '=', commentId)
      .where('comment.deleted_at', 'is', null)
      .executeTakeFirst();

    if (!parent) {
      return reply.code(404).send({
        error: { code: 'COMMENT_NOT_FOUND', message: 'No such comment in this workspace.' },
      });
    }

    const caps = capabilitiesFor(parent.platform as Platform);
    const plan = planReply(caps, {
      parentPlatformCommentId: parent.platform_comment_id,
      parentDepth: parent.depth,
      parentRootPlatformCommentId: parent.root_platform_comment_id,
      parentAuthorHandle: parent.author_display_name,
      body: req.body.body,
    });

    // Refused before any network call, from the capability descriptor alone.
    if (plan.kind === 'refuse') {
      return reply.code(422).send({
        error: { code: plan.code, message: plan.detail, detail: caps.platform },
      });
    }

    const fp = fingerprint({
      connectedAccountId: parent.connected_account_id,
      parentCommentId: commentId,
      body: req.body.body,
    });
    const key = req.headers['idempotency-key'] ?? derivedKey({
      connectedAccountId: parent.connected_account_id,
      parentCommentId: commentId,
      body: req.body.body,
      nowMs: Date.now(),
    });

    const existing = await db
      .selectFrom('idempotency_key')
      .select(['request_fingerprint', 'response_status', 'response_body'])
      .where('workspace_id', '=', workspaceId)
      .where('key', '=', key)
      .executeTakeFirst();

    const decision = decideOnKey(
      existing
        ? {
            requestFingerprint: existing.request_fingerprint,
            responseStatus: existing.response_status,
            responseBody: existing.response_body,
          }
        : null,
      fp,
    );

    if (decision.kind === 'replay') {
      return reply.code(200).send(decision.body as never);
    }
    if (decision.kind === 'in-flight') {
      return reply.code(409).header('retry-after', String(decision.retryAfterSec)).send({
        error: { code: 'REQUEST_IN_FLIGHT', message: 'That idempotency key is still being processed.' },
      });
    }
    if (decision.kind === 'fingerprint-conflict') {
      return reply.code(409).send({
        error: { code: 'IDEMPOTENCY_KEY_REUSE', message: 'This key was used for a different request.' },
      });
    }

    const effectiveParent = plan.retargeted
      ? await db.selectFrom('comment').select(['id'])
          .where('connected_account_id', '=', parent.connected_account_id)
          .where('platform_comment_id', '=', plan.effectiveParentPlatformCommentId)
          .executeTakeFirst()
      : { id: parent.id };

    const replyId = randomUUID();

    // One transaction, entirely local. Nothing here talks to a platform, so a client
    // timeout cannot be what posts a comment twice.
    await db.transaction().execute(async (trx) => {
      await trx.insertInto('outbound_reply').values({
        id: replyId,
        workspace_id: workspaceId,
        connected_account_id: parent.connected_account_id,
        requested_parent_comment_id: parent.id,
        effective_parent_comment_id: effectiveParent?.id ?? parent.id,
        parent_retargeted: plan.retargeted,
        body: plan.body,
        // Same hash the mirror uses, so reconciliation can match this against the comment
        // the platform returns later. Not the idempotency fingerprint; different purpose.
        body_hash: bodyHash(plan.body)!,
        status: 'pending',
      }).execute();

      await trx.insertInto('outbox').values({
        workspace_id: workspaceId,
        kind: 'reply.send',
        payload: JSON.stringify({
          outboundReplyId: replyId,
          workspaceId,
          connectedAccountId: parent.connected_account_id,
          postId: parent.post_id,
          platform: parent.platform,
          platformPostId: parent.platform_post_id,
          effectiveParentPlatformCommentId: plan.effectiveParentPlatformCommentId,
          body: plan.body,
        }),
      }).execute();

      await trx.insertInto('idempotency_key').values({
        workspace_id: workspaceId,
        key,
        request_fingerprint: fp,
        outbound_reply_id: replyId,
        response_status: 202,
        response_body: JSON.stringify({
          id: replyId,
          status: 'pending',
          platformCommentId: null,
          requestedParentCommentId: parent.id,
          effectiveParentCommentId: effectiveParent?.id ?? parent.id,
          retargeted: plan.retargeted,
        }),
      }).execute();
    });

    return reply.code(202).send({
      id: replyId,
      status: 'pending' as const,
      platformCommentId: null,
      requestedParentCommentId: parent.id,
      effectiveParentCommentId: effectiveParent?.id ?? parent.id,
      retargeted: plan.retargeted,
    });
  });

  app.get('/v1/replies/:replyId', {
    schema: {
      summary: 'Poll the outcome of a reply',
      params: T.Object({ replyId: T.String({ format: 'uuid' }) }),
      response: { 200: ReplyDto, 404: ErrorDto },
    },
  }, async (req, reply) => {
    const row = await db
      .selectFrom('outbound_reply')
      .select([
        'id', 'status', 'platform_comment_id', 'requested_parent_comment_id',
        'effective_parent_comment_id', 'parent_retargeted',
      ])
      .where('workspace_id', '=', req.workspaceId)
      .where('id', '=', req.params.replyId)
      .executeTakeFirst();

    if (!row) {
      return reply.code(404).send({
        error: { code: 'REPLY_NOT_FOUND', message: 'No such reply in this workspace.' },
      });
    }

    return reply.send({
      id: row.id,
      status: row.status as never,
      platformCommentId: row.platform_comment_id,
      requestedParentCommentId: row.requested_parent_comment_id!,
      effectiveParentCommentId: row.effective_parent_comment_id!,
      retargeted: row.parent_retargeted,
    });
  });
};
