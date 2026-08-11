# Comments API

Retrieve comments for a published post and reply to a comment, across multiple social
platforms.

Full rationale is in **[DESIGN.md](DESIGN.md)**. This file is the short version.

The premise, stated once: comments live on the platform, not in our database. This is a sync
and write-reconciliation problem exposed over REST, not a CRUD API. That is why the repo
runs as three processes rather than one.

## Run the tests

No database, no Docker, no configuration:

```bash
npm ci
npm test
```

74 tests, under a second. This tier covers the parts where being wrong is expensive and
invisible: the tombstone guard, the cursor codec, depth clamping, the reply state machine,
the adapter contract suite.

## Run it

```bash
docker compose up --build
```

Postgres is published on **55432**, not 5432, so it will not fight a Postgres you already
have running.

```bash
WS=018f2c00-0000-7000-8000-000000000001
IG=018f2c00-0000-7000-8000-0000000000b1

curl -H "x-workspace-id: $WS" "localhost:3000/v1/posts/$IG/comments?limit=5"
curl -X POST -H "x-workspace-id: $WS" -H "content-type: application/json" \
     -H "idempotency-key: demo-1" -d '{"body":"thanks!"}' \
     "localhost:3000/v1/comments/<commentId>/replies"
curl -H "x-workspace-id: $WS" localhost:3000/v1/platforms/youtube/capabilities
```

OpenAPI at `localhost:3000/openapi.json`. There is no Instagram token in this repository, so
adapters run against recorded API responses; `USE_FIXTURES=0` selects the real transport.

Integration tests need the database up:

```bash
docker compose up -d db && npm run migrate && npm run test:integration
```

## Endpoints

| | |
|---|---|
| `GET /v1/posts/:postId/comments` | keyset paginated, with a freshness block |
| `POST /v1/comments/:commentId/replies` | `202`, queued. Never calls a platform in-request |
| `GET /v1/replies/:replyId` | poll the outcome |
| `GET /v1/platforms/:platform/capabilities` | what each platform can actually do |

## Layout

```
migrations/          hand-written SQL; 0002 runs outside a transaction
src/domain/          pure logic: sweep guard, cursor, depth, reply state machine
src/platforms/       adapters + the capability table
src/ingest/          sweeper and its schedule
src/outbox/          reply worker
src/api/             Fastify + TypeBox (validation, types and OpenAPI from one declaration)
src/entrypoints/     web / worker / sweeper
```

## Design in one minute

- **The database is a mirror, not the source of truth.** Every comment carries `syncedAt` and
  every page carries freshness. The API reports staleness rather than pretending it away.
- **A comment is tombstoned only after a sweep that finished.** If a walk aborts at page 7 of
  20, everything beyond it looks absent, and reaping there silently deletes a customer's
  comment history. This guard is the single most load-bearing thing in the repo.
- **Writes never touch a platform in-request.** `202` to outbox to worker. A client
  timeout can therefore never be the thing that double-posts a reply.
- **A timeout is not a failure.** It becomes `unconfirmed`, and the next step is a *read* that
  looks for our own authored reply, not a second write.
- **Our own cursor, never the platform's.** Signed, versioned, keyset, so tampering is a 400
  and changing sort mid-chain is refused instead of returning nonsense.
- **Capabilities are data, not `if (platform === ...)`.** One contract suite runs over every
  adapter with assertions inverted by what it declares, so a descriptor that lies fails there
  rather than in production.

## Scope

Instagram and Facebook are implemented, being the two platforms with real comment webhooks.
YouTube is a **typed refusal** carrying the arithmetic that rules it out (50 quota units per
reply against a 10,000/day *project-wide* budget: 200 replies/day across all customers
combined), covered by the same contract suite as the working adapters. TikTok and X are
capability rows with written reasons.

## With more time

Roughly in the order I would do them:

1. **Webhook ingestion for Instagram and Facebook.** The biggest win available, because
   it cuts both latency and quota spend. The seam exists: `sync_source` already
   distinguishes `webhook` from `poll`, and ingest is an upsert either way. Webhooks
   layer *on top of* the sweep and never replace it, because delivery is lossy and
   deletions never arrive.
2. **Wire the rate-limit governor.** Meta's `X-App-Usage` headers are already parsed in
   `src/platforms/graph.ts` but not fed into scheduling. Throttling at ~80% utilisation beats
   waiting for the error.
3. **Token storage, refresh and encryption.** `connected_account` has the columns and the
   degraded/revoked status model; there is no vault. Refresh needs a row lock, since two
   concurrent refreshes invalidate each other's token.
4. **Row-level security as defence in depth.** The tenant predicate is enforced in the
   repository layer today. The two things to get right are `FORCE` (without it the table owner
   bypasses policies, and the app role usually *is* the owner) and `set_config(..., true)`
   rather than plain `SET`, which leaks across pooled connections.
5. **Retention deletion.** The scheduler stops at 45 days; nothing actually deletes yet.
6. **Metrics.** `cost_per_active_post` and `api_calls_per_tenant_per_day` first, because the
   binding constraint is platform quota, not database load.
7. **Collapse `upsertComments` into one statement.** It currently issues two, which doubles
   the write count on the hottest path.

## Known rough edges

- I have not load-tested the feed query. The index is shaped for it; that is not the same as
  proving it.
- The reply length limit lives in two places: the API schema and `planReply`.
- The migration runner is mine, including a SQL statement splitter. Worth it for
  `CREATE INDEX CONCURRENTLY`, but it is now a thing I own and can get wrong.

[DESIGN.md](DESIGN.md) has the full Regrets section, including two bugs that only appeared
once the code ran against a real database.

`x-workspace-id` stands in for authentication. It is a seam, not an auth system.
