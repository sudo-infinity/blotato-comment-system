import { createHmac, timingSafeEqual } from 'node:crypto';
import { type Result, ok, err } from './types.ts';

export type SortOrder = 'newest' | 'oldest';

export interface CursorPayload {
  v: 1;
  k: [createdAtPlatform: string, id: string];
  o: SortOrder;
  f: string;
  w: string;
}

export type CursorError =
  | 'malformed'
  | 'bad-signature'
  | 'unsupported-version'
  | 'filter-mismatch'
  | 'workspace-mismatch';

export interface CursorContext {
  order: SortOrder;
  filterHash: string;
  workspaceId: string;
}

const b64u = (b: Buffer) => b.toString('base64url');

function sign(body: string, secret: string): string {
  return b64u(createHmac('sha256', secret).update(body).digest());
}

export function encodeCursor(payload: CursorPayload, secret: string): string {
  const body = b64u(Buffer.from(JSON.stringify(payload), 'utf8'));
  return `${body}.${sign(body, secret)}`;
}

// A cursor whose contents are decoded and fed into a WHERE clause is untrusted input.
// Signing turns cursor tampering into a 400 instead of a query-shape decision made by the
// caller, and binding the workspace prevents replaying one tenant's cursor against another.
export function decodeCursor(
  raw: string,
  secret: string,
  ctx: CursorContext,
): Result<CursorPayload, CursorError> {
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return err('malformed');

  const body = raw.slice(0, dot);
  const given = Buffer.from(raw.slice(dot + 1), 'base64url');
  const want = Buffer.from(sign(body, secret), 'base64url');
  if (given.length !== want.length || !timingSafeEqual(given, want)) return err('bad-signature');

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return err('malformed');
  }

  if (typeof parsed !== 'object' || parsed === null) return err('malformed');
  const p = parsed as Partial<CursorPayload>;
  if (p.v !== 1) return err('unsupported-version');
  if (!Array.isArray(p.k) || p.k.length !== 2) return err('malformed');
  if (p.o !== 'newest' && p.o !== 'oldest') return err('malformed');
  if (typeof p.f !== 'string' || typeof p.w !== 'string') return err('malformed');

  if (p.w !== ctx.workspaceId) return err('workspace-mismatch');
  // Changing sort or filters mid-chain silently returns nonsense. Refuse instead.
  if (p.o !== ctx.order || p.f !== ctx.filterHash) return err('filter-mismatch');

  return ok(p as CursorPayload);
}

export function filterHash(parts: Record<string, unknown>): string {
  const canonical = Object.keys(parts)
    .sort()
    .map((k) => `${k}=${JSON.stringify(parts[k] ?? null)}`)
    .join('&');
  return createHmac('sha256', 'filter').update(canonical).digest('base64url').slice(0, 16);
}
