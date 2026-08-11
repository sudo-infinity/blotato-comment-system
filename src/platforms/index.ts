import { readFileSync } from 'node:fs';
import type { CommentAdapter, Platform, Result, AdapterError } from '../domain/types.ts';
import { ok } from '../domain/types.ts';
import { makeFetchTransport, type GraphTransport } from './graph.ts';
import { instagramAdapter } from './instagram/adapter.ts';
import { facebookAdapter } from './facebook/adapter.ts';
import { youtubeAdapter } from './youtube/adapter.ts';

const GRAPH_BASE = process.env['GRAPH_BASE_URL'] ?? 'https://graph.facebook.com/v21.0';

// No Instagram token here, so adapters default to recorded responses. Correctness comes
// from the contract suite in test/unit/adapters.test.ts, not from this.
function fixtureTransport(platform: 'instagram' | 'facebook'): GraphTransport {
  const read = (n: number): unknown | null => {
    try {
      return JSON.parse(readFileSync(
        new URL(`./${platform}/fixtures/comments-page${n}.json`, import.meta.url), 'utf8',
      )) as unknown;
    } catch {
      return null;
    }
  };

  return {
    // Follows the cursor so a fixture walk terminates instead of looking aborted forever.
    async get(_path, params): Promise<Result<unknown, AdapterError>> {
      const page = params['after'] ? (read(2) ?? read(1)) : read(1);
      return ok(page);
    },
    async post(path): Promise<Result<unknown, AdapterError>> {
      const id = path.split('/')[1] ?? 'unknown';
      return ok({ id: `${id}_reply_${Date.now()}` });
    },
  };
}

const SELF_ACCOUNT_ID: Record<string, string> = {
  instagram: '17841409999999999',
  facebook: '10159999999999999',
};

export function makeAdapter(platform: Platform, connectedAccountId: string): CommentAdapter {
  const useFixtures = process.env['USE_FIXTURES'] !== '0';
  const token = process.env['GRAPH_ACCESS_TOKEN'] ?? '';

  switch (platform) {
    case 'instagram':
      return instagramAdapter(
        useFixtures ? fixtureTransport('instagram') : makeFetchTransport(GRAPH_BASE, token),
        SELF_ACCOUNT_ID['instagram']!,
      );
    case 'facebook':
      return facebookAdapter(
        useFixtures ? fixtureTransport('facebook') : makeFetchTransport(GRAPH_BASE, token),
        SELF_ACCOUNT_ID['facebook']!,
      );
    case 'youtube':
    case 'tiktok':
    case 'x':
      return youtubeAdapter();
  }
}
