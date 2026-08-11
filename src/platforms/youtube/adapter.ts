import {
  type CommentAdapter,
  type CommentPage,
  type NormalizedComment,
  type PostRef,
  type Result,
  type AdapterError,
  err,
} from '../../domain/types.ts';
import { CAPABILITIES } from '../registry.ts';

// A typed refusal rather than a missing file, covered by the same contract suite as the
// working adapters. Shipping it needs comment webhooks (there are none; PubSubHubbub covers
// uploads) and a write quota scoped per tenant rather than per Google Cloud project.
export function youtubeAdapter(): CommentAdapter {
  const caps = CAPABILITIES.youtube;
  const refusal = (): AdapterError => ({
    kind: 'unsupported',
    capability: caps.unsupported?.capability ?? 'comments',
    reason: caps.unsupported?.reason ?? 'unsupported',
  });

  return {
    capabilities: caps,
    listComments: async (_ref: PostRef, _cursor: string | null): Promise<Result<CommentPage, AdapterError>> =>
      err(refusal()),
    createReply: async (
      _ref: PostRef,
      _parent: string,
      _body: string,
    ): Promise<Result<NormalizedComment, AdapterError>> => err(refusal()),
  };
}
