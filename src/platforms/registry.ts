import type { Platform, PlatformCapabilities } from '../domain/types.ts';

// Which platforms we support for comments is decided by whether comment ingest can be
// event-driven. Instagram and Facebook have comment webhooks; the rest are poll-only, where
// freshness stops being an engineering problem and becomes a quota or billing one.
export const CAPABILITIES: Record<Platform, PlatformCapabilities> = {
  instagram: {
    platform: 'instagram',
    canReadComments: true,
    canReply: true,
    threading: { kind: 'twoLevel', deepReplyBehavior: 'retargetToRoot' },
    maxReplyLength: 2200,
    supportsWebhooks: true,
    emitsDeletionEvents: false,
    ingest: { kind: 'webhookPlusSweep' },
    cost: { kind: 'requests', perWindow: 200, windowSec: 3600 },
  },

  facebook: {
    platform: 'facebook',
    canReadComments: true,
    canReply: true,
    threading: { kind: 'twoLevel', deepReplyBehavior: 'retargetToRoot' },
    maxReplyLength: 8000,
    supportsWebhooks: true,
    emitsDeletionEvents: false,
    ingest: { kind: 'webhookPlusSweep' },
    cost: { kind: 'requests', perWindow: 200, windowSec: 3600 },
  },

  youtube: {
    platform: 'youtube',
    canReadComments: false,
    canReply: false,
    threading: { kind: 'twoLevel', deepReplyBehavior: 'reject' },
    maxReplyLength: 10_000,
    supportsWebhooks: false,
    emitsDeletionEvents: false,
    ingest: {
      kind: 'sweepOnly',
      reason:
        'PubSubHubbub push notifications cover video upload and update only, not comments.',
    },
    cost: {
      kind: 'quotaUnits',
      dailyBudget: 10_000,
      unitsPerRead: 1,
      unitsPerWrite: 50,
      scope: 'google-cloud-project',
    },
    unsupported: {
      capability: 'comments',
      reason:
        'comments.insert costs 50 units against a 10,000/day budget scoped to the Google ' +
        'Cloud project, not the tenant. That caps every customer combined at 200 replies ' +
        'per day, so one tenant can exhaust the quota for all of them. Needs a per-tenant ' +
        'project or a quota increase before it can ship.',
    },
  },

  tiktok: {
    platform: 'tiktok',
    canReadComments: false,
    canReply: false,
    threading: { kind: 'twoLevel', deepReplyBehavior: 'reject' },
    maxReplyLength: 150,
    supportsWebhooks: false,
    emitsDeletionEvents: false,
    ingest: { kind: 'sweepOnly', reason: 'no comment webhooks' },
    cost: { kind: 'requests', perWindow: 600, windowSec: 3600 },
    unsupported: {
      capability: 'comments',
      reason:
        'The public Display API exposes no comment endpoints. Comment list and reply exist ' +
        'only in the TikTok API for Business, which requires a Business account and app ' +
        'approval - so this resolves per connected account, not per platform.',
    },
  },

  x: {
    platform: 'x',
    canReadComments: false,
    canReply: false,
    threading: { kind: 'arbitrary', maxDepth: 8 },
    maxReplyLength: 280,
    supportsWebhooks: false,
    emitsDeletionEvents: false,
    ingest: { kind: 'sweepOnly', reason: 'Account Activity coverage is gated and billed' },
    cost: { kind: 'perResource', usdPerRead: 0.005, usdPerWrite: 0.015 },
    unsupported: {
      capability: 'comments',
      reason:
        'X has no comment entity - replies are posts, discovered through conversation_id ' +
        'search, which on recent search only reaches back 7 days. Reads are billed per ' +
        'resource, so poll frequency is a cost-of-goods decision rather than a latency one.',
    },
  },
};

export const SUPPORTED_PLATFORMS = (Object.keys(CAPABILITIES) as Platform[]).filter(
  (p) => CAPABILITIES[p].canReadComments,
);

export function capabilitiesFor(platform: Platform): PlatformCapabilities {
  return CAPABILITIES[platform];
}
