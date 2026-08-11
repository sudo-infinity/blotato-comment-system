-- comment        is a mirror of platform state. outbound_reply is authoritative and ours.
-- Keeping them in separate tables is deliberate; see DESIGN.md "Two truth models".

BEGIN;

CREATE TABLE platform_registry (
  id              text PRIMARY KEY,
  display_name    text NOT NULL,
  max_reply_depth smallint NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspace (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE connected_account (
  id                       uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id             uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  platform                 text NOT NULL REFERENCES platform_registry(id),
  platform_account_id      text NOT NULL,
  display_name             text,
  granted_scopes           text[] NOT NULL DEFAULT '{}',
  capabilities_snapshot    jsonb,
  capabilities_resolved_at timestamptz,
  status                   text NOT NULL DEFAULT 'active'
                             CHECK (status IN ('active', 'degraded', 'revoked')),
  status_reason            text,
  created_at               timestamptz NOT NULL DEFAULT now(),

  UNIQUE (workspace_id, platform, platform_account_id)
);

CREATE TABLE post (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id         uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  connected_account_id uuid NOT NULL REFERENCES connected_account(id) ON DELETE CASCADE,
  platform             text NOT NULL REFERENCES platform_registry(id),
  platform_post_id     text NOT NULL,
  published_at         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),

  UNIQUE (connected_account_id, platform_post_id)
);

ALTER TABLE post ADD CONSTRAINT post_workspace_uk UNIQUE (workspace_id, id);


CREATE TABLE comment (
  id                          uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id                uuid NOT NULL,
  connected_account_id        uuid NOT NULL REFERENCES connected_account(id) ON DELETE CASCADE,
  post_id                     uuid NOT NULL,
  platform                    text NOT NULL REFERENCES platform_registry(id),

  -- text, never bigint: X snowflakes exceed 2^53 and LinkedIn comment URNs are compound.
  platform_comment_id         text NOT NULL,

  -- Not a foreign key on purpose. Comments arrive before their parents, so a FK would turn
  -- a routine ingest condition into a failure. Resolved into parent_comment_id later.
  parent_platform_comment_id  text,
  parent_comment_id           uuid REFERENCES comment(id) ON DELETE SET NULL,
  root_platform_comment_id    text NOT NULL,
  depth                       smallint NOT NULL DEFAULT 0,

  author_platform_id          text,
  author_display_name         text,
  is_author                   boolean NOT NULL DEFAULT false,
  body                        text,

  created_at_platform         timestamptz NOT NULL,
  platform_updated_at         timestamptz,
  body_hash                   text,

  synced_at                   timestamptz NOT NULL DEFAULT now(),
  sync_source                 text NOT NULL DEFAULT 'poll'
                                CHECK (sync_source IN ('poll', 'webhook', 'write_through')),

  last_seen_at                timestamptz NOT NULL DEFAULT now(),
  deleted_at                  timestamptz,
  deletion_inferred           boolean NOT NULL DEFAULT false,
  hidden_at                   timestamptz,

  raw                         jsonb NOT NULL,

  -- Account-scoped, not platform-scoped: two workspaces may legitimately mirror the same
  -- comment, and global keying makes that a sync collision and a cross-tenant leak at once.
  CONSTRAINT comment_platform_uk UNIQUE (connected_account_id, platform_comment_id),

  CONSTRAINT comment_depth_bound CHECK (depth >= 0 AND depth <= 8),
  CONSTRAINT comment_root_self CHECK (
    depth > 0 OR root_platform_comment_id = platform_comment_id
  ),
  CONSTRAINT comment_parent_implies_depth CHECK (
    (depth = 0 AND parent_platform_comment_id IS NULL) OR
    (depth > 0 AND parent_platform_comment_id IS NOT NULL)
  ),

  FOREIGN KEY (workspace_id) REFERENCES workspace(id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id) REFERENCES post(workspace_id, id) ON DELETE CASCADE
);

ALTER TABLE comment ADD CONSTRAINT comment_workspace_uk UNIQUE (workspace_id, id);


CREATE TABLE outbound_reply (
  id                          uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id                uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  connected_account_id        uuid NOT NULL REFERENCES connected_account(id) ON DELETE CASCADE,

  requested_parent_comment_id uuid,
  effective_parent_comment_id uuid,
  parent_retargeted           boolean NOT NULL DEFAULT false,

  body                        text NOT NULL,
  body_hash                   text NOT NULL,

  status                      text NOT NULL DEFAULT 'pending'
                                CHECK (status IN ('pending', 'dispatching', 'unconfirmed',
                                                  'confirmed', 'failed_permanent', 'needs_review')),
  attempts                    smallint NOT NULL DEFAULT 0,
  last_error_code             text,
  last_error_at               timestamptz,

  resulting_comment_id        uuid,
  platform_comment_id         text,

  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),

  -- RESTRICT: this row is the audit trail of a side effect on someone else's platform.
  -- Mirror cleanup must not be able to delete it.
  FOREIGN KEY (workspace_id, requested_parent_comment_id)
    REFERENCES comment(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, resulting_comment_id)
    REFERENCES comment(workspace_id, id) ON DELETE RESTRICT
);


CREATE TABLE idempotency_key (
  workspace_id        uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  key                 text NOT NULL,
  request_fingerprint text NOT NULL,
  outbound_reply_id   uuid REFERENCES outbound_reply(id) ON DELETE CASCADE,
  response_status     smallint,
  response_body       jsonb,
  created_at          timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (workspace_id, key)
);


CREATE TABLE outbox (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  kind         text NOT NULL,
  payload      jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'running', 'done', 'dead')),
  run_after    timestamptz NOT NULL DEFAULT now(),
  attempts     smallint NOT NULL DEFAULT 0,
  locked_by    text,
  locked_until timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);


CREATE TABLE sync_run (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id         uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  connected_account_id uuid NOT NULL REFERENCES connected_account(id) ON DELETE CASCADE,
  post_id              uuid NOT NULL,

  started_at           timestamptz NOT NULL DEFAULT now(),
  finished_at          timestamptz,
  status               text NOT NULL DEFAULT 'running'
                         CHECK (status IN ('running', 'complete', 'aborted')),
  abort_reason         text,

  window_start         timestamptz,
  window_end           timestamptz,
  pages_fetched        integer NOT NULL DEFAULT 0,
  comments_seen        integer NOT NULL DEFAULT 0,

  FOREIGN KEY (workspace_id, post_id) REFERENCES post(workspace_id, id) ON DELETE CASCADE
);


CREATE INDEX comment_feed_idx
  ON comment (post_id, created_at_platform DESC, id DESC)
  INCLUDE (author_display_name, body)
  WHERE deleted_at IS NULL AND depth = 0;

CREATE INDEX comment_thread_idx
  ON comment (connected_account_id, root_platform_comment_id, created_at_platform)
  WHERE deleted_at IS NULL;

CREATE INDEX comment_unresolved_parent_idx
  ON comment (connected_account_id, parent_platform_comment_id)
  WHERE parent_comment_id IS NULL AND parent_platform_comment_id IS NOT NULL;

CREATE INDEX comment_last_seen_idx
  ON comment (post_id, last_seen_at)
  WHERE deleted_at IS NULL;

-- This partial unique index is the "never double-schedule a poller" guarantee.
CREATE UNIQUE INDEX sync_run_one_inflight
  ON sync_run (connected_account_id, post_id)
  WHERE status = 'running';

CREATE INDEX outbox_claimable_idx
  ON outbox (run_after, id)
  WHERE status = 'pending';

CREATE INDEX outbound_reply_reconcile_idx
  ON outbound_reply (status, updated_at)
  WHERE status IN ('unconfirmed', 'pending');


INSERT INTO platform_registry (id, display_name, max_reply_depth) VALUES
  ('instagram', 'Instagram', 1),
  ('facebook',  'Facebook',  1),
  ('youtube',   'YouTube',   1),
  ('tiktok',    'TikTok',    1),
  ('x',         'X',         8);

COMMIT;
