import { sql } from 'kysely';
import type { Db } from '../db/client.ts';

export interface DuePost {
  id: string;
  workspace_id: string;
  connected_account_id: string;
  platform: string;
  platform_post_id: string;
}

// Comment volume decays after publication and every read costs requests, quota units or
// money, so the interval follows post age. Past retention we stop entirely rather than
// spend quota on comments we discard.
export async function dueForSweep(db: Db, limit: number): Promise<DuePost[]> {
  const res = await sql<DuePost>`
    WITH cadence AS (
      SELECT p.id, p.workspace_id, p.connected_account_id, p.platform, p.platform_post_id,
             CASE
               WHEN p.published_at > now() - interval '1 hour'   THEN interval '1 minute'
               WHEN p.published_at > now() - interval '24 hours' THEN interval '15 minutes'
               WHEN p.published_at > now() - interval '7 days'   THEN interval '1 hour'
               ELSE interval '1 day'
             END AS every
        FROM post p
        JOIN connected_account ca ON ca.id = p.connected_account_id
       WHERE p.published_at IS NOT NULL
         AND p.published_at > now() - interval '45 days'
         -- A revoked or degraded connection retrying into a wall burns app-level quota
         -- shared with every healthy tenant, so it is descheduled rather than retried.
         AND ca.status = 'active'
    )
    SELECT c.id, c.workspace_id, c.connected_account_id, c.platform, c.platform_post_id
      FROM cadence c
      LEFT JOIN LATERAL (
        SELECT max(sr.started_at) AS last_started
          FROM sync_run sr
         WHERE sr.post_id = c.id
      ) s ON true
     WHERE s.last_started IS NULL OR s.last_started < now() - c.every
     ORDER BY s.last_started ASC NULLS FIRST
     LIMIT ${limit}
  `.execute(db);
  return res.rows;
}
