import {
  type CommentAdapter,
  type CommentPage,
  type NormalizedComment,
  type PostRef,
  type Result,
  type AdapterError,
  ok,
  err,
} from '../../domain/types.ts';
import type { GraphTransport } from '../graph.ts';
import { CAPABILITIES } from '../registry.ts';
import { mapInstagramPage } from './mapper.ts';

const FIELDS = 'id,text,timestamp,username,from,like_count,replies{id,text,timestamp,username,from,like_count}';

export function instagramAdapter(
  transport: GraphTransport,
  selfPlatformAccountId: string,
): CommentAdapter {
  return {
    capabilities: CAPABILITIES.instagram,

    async listComments(ref: PostRef, cursor: string | null): Promise<Result<CommentPage, AdapterError>> {
      const params: Record<string, string> = { fields: FIELDS, limit: '50' };
      if (cursor) params['after'] = cursor;

      const res = await transport.get(`/${ref.platformPostId}/comments`, params);
      if (!res.ok) return res;
      return ok(mapInstagramPage(res.value, selfPlatformAccountId));
    },

    async createReply(
      _ref: PostRef,
      parentPlatformCommentId: string,
      body: string,
    ): Promise<Result<NormalizedComment, AdapterError>> {
      const res = await transport.post(`/${parentPlatformCommentId}/replies`, { message: body });
      if (!res.ok) return res;

      const created = res.value as { id?: string };
      if (!created.id) return err({ kind: 'transient', code: 'reply-missing-id' });

      // The create response carries only an id, so everything else is what we know locally.
      // The authoritative row arrives on the next sweep or webhook.
      return ok({
        platformCommentId: created.id,
        parentPlatformCommentId,
        rootPlatformCommentId: parentPlatformCommentId,
        depth: 1,
        authorPlatformId: selfPlatformAccountId,
        authorDisplayName: null,
        isAuthor: true,
        body,
        createdAtPlatform: new Date(),
        platformUpdatedAt: null,
        raw: created,
      });
    },
  };
}
