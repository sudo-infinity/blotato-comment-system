import { createHash } from 'node:crypto';
import type { CommentPage, NormalizedComment } from '../../domain/types.ts';

// Graph API returns "2026-03-01T09:12:44+0000" - an ISO basic-format offset with no colon,
// which Date parses inconsistently across engines. Normalise before trusting it.
export function parseGraphTime(s: string): Date {
  const d = new Date(s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  if (Number.isNaN(d.getTime())) throw new Error(`unparseable Graph timestamp: ${s}`);
  return d;
}

export const bodyHash = (body: string | null): string | null =>
  body === null ? null : createHash('sha256').update(body).digest('base64url').slice(0, 22);

interface IgComment {
  id: string;
  text?: string;
  timestamp: string;
  username?: string;
  from?: { id: string; username?: string };
  replies?: { data?: IgComment[] };
}

interface IgResponse {
  data?: IgComment[];
  paging?: { cursors?: { after?: string }; next?: string };
}

function one(
  raw: IgComment,
  selfPlatformAccountId: string,
  parent: { id: string; root: string } | null,
): NormalizedComment {
  const body = raw.text ?? null;
  return {
    platformCommentId: raw.id,
    parentPlatformCommentId: parent?.id ?? null,
    rootPlatformCommentId: parent?.root ?? raw.id,
    depth: parent === null ? 0 : 1,
    authorPlatformId: raw.from?.id ?? null,
    authorDisplayName: raw.from?.username ?? raw.username ?? null,
    isAuthor: raw.from?.id === selfPlatformAccountId,
    body,
    createdAtPlatform: parseGraphTime(raw.timestamp),
    platformUpdatedAt: null,
    raw,
  };
}

export function mapInstagramPage(res: unknown, selfPlatformAccountId: string): CommentPage {
  const r = res as IgResponse;
  const out: NormalizedComment[] = [];

  for (const top of r.data ?? []) {
    out.push(one(top, selfPlatformAccountId, null));
    for (const reply of top.replies?.data ?? []) {
      out.push(one(reply, selfPlatformAccountId, { id: top.id, root: top.id }));
    }
  }

  const after = r.paging?.cursors?.after ?? null;
  // Absence of `next` is the only signal that a walk finished. Trusting an empty page
  // instead would let a truncated response look like the end of the list.
  const hasNext = typeof r.paging?.next === 'string';

  return {
    comments: out,
    nextPlatformCursor: hasNext ? after : null,
    complete: !hasNext,
  };
}
