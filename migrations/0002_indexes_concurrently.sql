-- no-transaction
--
-- CREATE INDEX CONCURRENTLY cannot run in a transaction. On a live database the comment
-- table is hot, so a blocking index build is an outage rather than a slow deploy.

SET lock_timeout = '3s';

DROP INDEX CONCURRENTLY IF EXISTS comment_author_idx;
CREATE INDEX CONCURRENTLY comment_author_idx
  ON comment (connected_account_id, author_platform_id, created_at_platform DESC)
  WHERE deleted_at IS NULL;

DROP INDEX CONCURRENTLY IF EXISTS comment_own_replies_idx;
CREATE INDEX CONCURRENTLY comment_own_replies_idx
  ON comment (connected_account_id, root_platform_comment_id, body_hash)
  WHERE is_author = true;

-- NOT VALID skips the scan under a brief lock; VALIDATE then scans without blocking.
ALTER TABLE comment
  ADD CONSTRAINT comment_body_hash_present
  CHECK (body IS NULL OR body_hash IS NOT NULL) NOT VALID;

ALTER TABLE comment VALIDATE CONSTRAINT comment_body_hash_present;
