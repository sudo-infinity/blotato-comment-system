import type { CommentPage, NormalizedComment } from '../../domain/types.ts';
import { parseGraphTime } from '../instagram/mapper.ts';

interface FbComment {
  id: string;
  message?: string;
  created_time: string;
  from?: { id: string; name?: string };
  comments?: { data?: FbComment[] };
}

interface FbResponse {
  data?: FbComment[];
  paging?: { cursors?: { after?: string }; next?: string };
}

function one(
  raw: FbComment,
  selfPlatformAccountId: string,
  parent: { id: string; root: string } | null,
): NormalizedComment {
  return {
    platformCommentId: raw.id,
    parentPlatformCommentId: parent?.id ?? null,
    rootPlatformCommentId: parent?.root ?? raw.id,
    depth: parent === null ? 0 : 1,
    // Facebook often omits `from` entirely on Page comments for privacy reasons, so an
    // author is not something the schema can require.
    authorPlatformId: raw.from?.id ?? null,
    authorDisplayName: raw.from?.name ?? null,
    isAuthor: raw.from?.id === selfPlatformAccountId,
    body: raw.message ?? null,
    createdAtPlatform: parseGraphTime(raw.created_time),
    platformUpdatedAt: null,
    raw,
  };
}

export function mapFacebookPage(res: unknown, selfPlatformAccountId: string): CommentPage {
  const r = res as FbResponse;
  const out: NormalizedComment[] = [];

  for (const top of r.data ?? []) {
    out.push(one(top, selfPlatformAccountId, null));
    for (const reply of top.comments?.data ?? []) {
      out.push(one(reply, selfPlatformAccountId, { id: top.id, root: top.id }));
    }
  }

  const hasNext = typeof r.paging?.next === 'string';
  return {
    comments: out,
    nextPlatformCursor: hasNext ? (r.paging?.cursors?.after ?? null) : null,
    complete: !hasNext,
  };
}
