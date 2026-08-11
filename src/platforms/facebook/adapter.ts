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
import { mapFacebookPage } from './mapper.ts';

const FIELDS = 'id,message,created_time,from,like_count,comments{id,message,created_time,from,like_count}';

export function facebookAdapter(
  transport: GraphTransport,
  selfPlatformAccountId: string,
): CommentAdapter {
  return {
    capabilities: CAPABILITIES.facebook,

    async listComments(ref: PostRef, cursor: string | null): Promise<Result<CommentPage, AdapterError>> {
      // filter=toplevel keeps replies nested under their parent instead of flattened into
      // the same list, which is what makes depth recoverable from the response at all.
      const params: Record<string, string> = {
        fields: FIELDS,
        filter: 'toplevel',
        order: 'chronological',
        limit: '50',
      };
      if (cursor) params['after'] = cursor;

      const res = await transport.get(`/${ref.platformPostId}/comments`, params);
      if (!res.ok) return res;
      return ok(mapFacebookPage(res.value, selfPlatformAccountId));
    },

    async createReply(
      _ref: PostRef,
      parentPlatformCommentId: string,
      body: string,
    ): Promise<Result<NormalizedComment, AdapterError>> {
      const res = await transport.post(`/${parentPlatformCommentId}/comments`, { message: body });
      if (!res.ok) return res;

      const created = res.value as { id?: string };
      if (!created.id) return err({ kind: 'transient', code: 'reply-missing-id' });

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
