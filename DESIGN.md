# Design

A comment system for a multi-platform social scheduling API: read comments on a published
post, reply to a comment, over a platform set that will grow.

The shape of the problem is the first decision. Comments are not rows we own. They live on
Instagram and Facebook, they are edited and deleted by people who have never heard of us,
and every read costs money or quota. So this is a **sync and write-reconciliation problem**
that happens to be exposed over REST. The REST layer is the easy part and gets the least
space here.

---

## On your existing API

I read your public comments docs (help.blotato.com/api/comments) before designing this. You
publish an LLM-readable API reference and the brief permits AI tools, so not reading it
seemed like the wrong kind of purity. I used it as a constraint check rather than a
template: I derived the schema first, then diffed.

Three places I landed where you did, and would defend on the merits:

- **Instagram and Facebook only.** These are the two platforms with real comment webhooks.
  Everywhere else, ingest latency stops being an engineering problem and becomes a quota or
  billing one. See the platform table below.
- **Asynchronous writes with a status enum.** A write to a third party cannot be modelled
  synchronously without lying to the caller about durability. Your nullable
  `platformCommentId` is the same admission.
- **One level of reply depth.** Instagram flattens deeper threads, so exposing depth-N would
  be a promise the platform breaks.

Two places I deliberately diverged:

- **I expose freshness.** Every comment carries `syncedAt` and every page carries a
  `freshness` block. A 45-day-retention projection of someone else's data is stale by
  construction, and hiding that pushes the problem onto the caller.
- **I return `effectiveParentCommentId` alongside the requested one** when depth forces a
  retarget, so the caller learns the reply was attached somewhere other than where they
  asked.

I have only read the public documentation; I am not claiming to know how any of it is built.

---

## Assumptions

The brief leaves these open. Each is a decision I made, not a detail I missed.

1. **Posts already exist.** Publishing is someone else's subsystem; `post` here is a thin
   local record with a `platform_post_id`. I did not build publishing.
2. **The database is a mirror, not the source of truth.** Consequences are the rest of this
   document.
3. **No backfill.** Comment collection starts when an account is connected. Backfilling is
   an unbounded quota spend for data whose value decays fast.
4. **45-day retention.** Comment volume is front-loaded and stale comments are a GDPR
   liability rather than an asset. The sweep scheduler stops at 45 days; the delete job
   itself is not implemented.
5. **Auth is a seam, not a system.** `x-workspace-id` stands in for whatever session or API
   key mechanism already exists. What I did build is the guarantee that no handler reaches
   the database without a workspace established first.
6. **One connected account per platform per post.** Cross-posting is out of scope.
7. **Replies are text only.** No media, no mentions beyond the retarget prefix.
8. **Reads are served from our mirror, never proxied live.** A read that proxies is hostage
   to platform latency, cannot offer stable pagination, and spends quota per request.

---

## Two truth models

The schema holds two kinds of row and keeps them in separate tables:

| | `comment` | `outbound_reply` |
|---|---|---|
| Owner | the platform | us |
| Authority | none; a projection | authoritative |
| Lifecycle | upserted, tombstoned | a state machine |
| Deleted when | inferred absent | never |

Conflating them is the classic failure: you get mirror rows with no platform id, and the
next full resync either deletes them or duplicates them. When a reply is confirmed, the
mirror row and the `outbound_reply` row are linked, not merged.

Because we do not own the data, the API never promises freshness. It reports it.

---

## The platform table

Capabilities are **data**, exported per platform and served at
`GET /v1/platforms/:platform/capabilities`, so a client can build a correct UI instead of
discovering each platform's limits through 400s.

| Platform | Comments | Why |
|---|---|---|
| Instagram | implemented | comment webhooks; 2200 char replies; one reply level |
| Facebook | implemented | comment webhooks; 8000 char replies; one reply level |
| YouTube | refused, typed | `comments.insert` costs 50 units against a 10,000/day budget scoped to the **Google Cloud project**, not the tenant, so 200 replies/day across all customers combined. Also no comment webhooks: PubSubHubbub covers uploads only. |
| TikTok | capability row | the public Display API has no comment endpoints at all; comments exist only in the TikTok API for Business, behind a Business account and app approval |
| X | capability row | no comment entity. Replies are posts, found via `conversation_id` search, which on recent search reaches back 7 days. Reads are billed per resource, so poll frequency is a COGS decision, not a latency knob |

The YouTube adapter is **implemented as a typed refusal and covered by the same contract
suite as the working adapters**. An untested stub is unfinished work; a stub with a test
asserting it refuses with a specific reason is a decision.

This is also the answer to "how do I know platform #9 is easy": there is one contract suite,
parameterised over every adapter, whose assertions are **inverted by what the adapter
declares**. A capability descriptor that lies about its own behaviour fails there rather
than in production.

The deeper point, and the reason capabilities are per connected account rather than per
platform: TikTok's answer depends on account type and granted scopes. Capability resolves at
`(platform × account type × scopes)`.

---

## Schema decisions

Full DDL in [`migrations/0001_init.sql`](migrations/0001_init.sql). The ones worth arguing
about:

**`platform_comment_id` is `text`, always.** X snowflakes exceed `Number.MAX_SAFE_INTEGER`
and LinkedIn comment URNs are compound
(`urn:li:comment:(urn:li:activity:...,...)`). Stored verbatim, never normalised, because it
goes back to the platform as-is.

**Uniqueness is `(connected_account_id, platform_comment_id)`: account-scoped, not
platform-scoped.** Two workspaces may legitimately mirror the same Instagram comment; an
agency managing a page for a client and for itself is the ordinary case. Keying globally
makes the second workspace's sync collide with the first, which is simultaneously a sync
failure and a cross-tenant leak. Duplicate storage is the correct price.

**`parent_platform_comment_id` is deliberately not a foreign key.** Comments arrive before
their parents, through webhook races, page boundaries, and parents deleted before we ever
saw them. A foreign key turns a routine ingest condition into a failure. Orphans are a
first-class state, resolved later by `resolveParents`. *Rejected: a self-FK with deferred
constraints, which converts the problem into a transaction-ordering problem without
removing it.*

**Threading is three representations of one edge**: `parent_platform_comment_id` (what the
platform said, available at ingest), `parent_comment_id` (our resolved pointer),
`root_platform_comment_id` (the grouping key), plus a denormalised `depth`. Both supported
platforms are two-level, so a thread read is one indexed scan and never a recursive CTE.
*Rejected: a closure table*, which costs O(depth) write amplification on the hottest path,
ingest, to accelerate subtree queries that neither supported platform can produce.
*Rejected: `ltree`*, whose labels cannot hold opaque platform ids without an encoding step,
and depth here is 1.

**Cross-tenant references are a constraint violation, not a code review miss.** `comment`
carries `UNIQUE (workspace_id, id)`, and `outbound_reply` references the pair. Four lines.

**Three foreign keys, three different cascade behaviours**, each chosen rather than
defaulted: `post → CASCADE` (a mirror is derived data), `parent_comment_id → SET NULL`
(platforms tombstone parents while children survive), `outbound_reply → RESTRICT` (that row
is the audit trail of a side effect on someone else's platform; mirror cleanup must not be
able to delete it).

**A partial unique index is the concurrency control**:
`UNIQUE (connected_account_id, post_id) WHERE status = 'running'` on `sync_run` is the
"never double-schedule a poller" guarantee, enforced by the database. Tested by asserting
the second `startSweep` conflicts, not by racing two sweeps. With a scripted adapter the
first finishes before the second starts, so a race would prove nothing.

**Upserts are version-guarded.** `ON CONFLICT DO UPDATE ... WHERE body_hash IS DISTINCT FROM
excluded.body_hash` means an unchanged comment costs no row version and no WAL. A sweep
re-reads the same rows constantly; without the guard every sweep rewrites the table.

**`CREATE INDEX CONCURRENTLY` lives in its own file** with a `-- no-transaction` header, and
the runner honours it. On a live database the `comment` table is hot and a blocking index
build is an outage. Writing the runner is what makes that expressible. See Regrets for what
that cost.

---

## Deletion: the part most likely to be got wrong

No platform here tells you a comment was deleted. It simply stops appearing. So deletion is
inferred from absence, and absence is only meaningful across a range you actually finished
enumerating.

A sweep records `status`, `started_at`, and the window it covered. A comment is tombstoned
only when **all** of these hold:

- the sweep reached the end of the list (`status = 'complete'`)
- the sweep enumerated a window at all
- the comment falls inside that window
- the comment's `last_seen_at` predates the sweep's `started_at`

**If a sweep aborts at page 7 of 20 on a rate limit, everything on pages 8 to 20 looks
absent.**
Reaping there deletes a customer's comment history, looks exactly like a successful sync, and
is not recoverable, because the comments still exist upstream and you have already told the
customer they are gone. The guard is `shouldReap` in
[`src/domain/sweep.ts`](src/domain/sweep.ts), tested as a pure function **and** against
Postgres, because it must survive a reviewer who never starts Docker.

Two deliberate consequences of how the window is derived:

- Comments older than the oldest one observed are never reaped. A truncated list and a
  genuinely short list look identical, so that region stays ambiguous.
- A sweep that observed nothing reaps nothing. An empty response is far more often a broken
  integration than a post whose comments were all deleted.

Tombstones set `deletion_inferred`, because we are recording that we stopped seeing
something, not that we saw it deleted. Hidden and moderated comments are a different state
again (`hidden_at`) and conflating them shows customers the wrong thing.

---

## The write path

Replying is a non-idempotent side effect on a third party, and the failure mode is public:
two identical replies under a customer's brand account, which retrying cannot undo.

```
POST /v1/comments/:id/replies
  → capability check            (refused here costs no network call)
  → idempotency key             (Stripe semantics; derived if the caller omits one)
  → one transaction: outbound_reply + outbox + idempotency_key
  → 202 Accepted
worker
  → claim with FOR UPDATE SKIP LOCKED + lease
  → platform call
  → state transition
```

**The API transaction touches only our database.** Nothing calls a platform inside the
request, so a client timeout can never be the thing that posts a comment.

The state machine is `pending -> dispatching -> unconfirmed -> confirmed |
failed_permanent | needs_review`. The interesting state is `unconfirmed`.

**A timeout does not mean the reply failed.** The platform may have created the comment and
lost the response. None of these platforms accept an idempotency key on comment creation, so
there is no protocol-level fix. The only safe move is to stop writing and go read: list our
own authored replies under that parent and match on body hash. This is why comments carry
`is_author`. That field exists to make reconciliation possible.

It is a heuristic and I will state its failure mode: identical text sent twice on purpose
inside the window looks the same as a duplicate, so it can produce a false "already posted".
I would rather under-send a reply than double-post one publicly. After a bounded number of
attempts the row lands in `needs_review` rather than retrying a third party forever.

**Fairness**: a tenant may hold at most N jobs in flight, so one customer with ten thousand
queued replies cannot occupy every worker slot. `DISTINCT ON` would express this more
directly, but Postgres rejects `FOR UPDATE` alongside `DISTINCT`, so the correlated count is
the version that actually runs.

---

## The read path

Keyset pagination over our own mirror. **We never pass a platform cursor through.** Their
formats are opaque, expire, and differ per platform; exposing one would make our public
contract someone else's decision.

The cursor is a versioned, HMAC-signed blob carrying the keyset position, the sort order, a
filter hash, and the workspace. Signing matters: a cursor that is decoded and fed into a
`WHERE` clause is untrusted input, so tampering becomes a 400 rather than a query-shape
decision made by the caller. The filter hash means changing sort or filters mid-chain is
refused instead of silently returning nonsense; the workspace binding prevents replaying one
tenant's cursor against another.

Paging uses a row-value comparison, `(created_at_platform, id) < ($1, $2)`, rather than the
OR-expansion, so Postgres serves it straight off `(post_id, created_at_platform DESC, id
DESC)`. Keyset over newest-first is append-safe: new comments land at the head and never
shift the tail, so inserts mid-traversal cause neither duplicates nor skips. `OFFSET` would
re-serve a row on every concurrent insert, which in a system whose entire job is concurrent
ingest is disqualifying. There is an integration test that inserts mid-traversal and asserts
each comment is served exactly once.

**No total count.** Counting a mirror is expensive *and* meaningless, because the mirror is
incomplete by construction. `hasMore` comes from fetching `limit + 1`.

I cannot promise stable pagination over a *live platform feed*, and the contract does not:
cursors are stable with respect to our snapshot, not with respect to Instagram.

---

## Scheduling and cost

Polling everything on a fixed interval is financially impossible, so cadence is a function of
post age: roughly per-minute for the first hour, quarter-hourly for a day, hourly for a week,
then daily, stopping at retention. Comment volume is front-loaded, so this tracks where the
comments actually are.

Rate limits are three different mechanisms and only one of them is a rate limit:

- **Meta** reports a rolling utilisation percentage in `X-App-Usage` and
  `X-Business-Use-Case-Usage`, so the useful move is throttling at ~80% rather than waiting
  for the error. Business-use-case usage is per business asset, which lines up with per
  connected account. Parsed in `src/platforms/graph.ts`; not yet wired into scheduling.
- **YouTube** is a daily budget, not a rate. You cannot back off your way out of an
  exhausted quota.
- **X** is a metered cost. Backoff saves nothing; only fewer calls do.

A degraded or revoked connection is **descheduled, not retried**, because app-level quota is
shared across every tenant and a connection retrying into a wall starves healthy customers.

Backoff is stored on the row (`run_after`) rather than slept in-process, with full jitter.
Heroku cycles dynos daily, so an in-memory retry schedule is a correctness bug on this
deployment target specifically.

---

## Process topology

Three processes from one image, and this is the part of the repo that most directly
expresses the thesis:

```
web      the API. Never calls a platform.
worker   drains the outbox. Writes to platforms.
sweeper  reconciles the mirror. Reads from platforms.
```

Both `Procfile` and `docker-compose.yml` declare all three. A comment system built as a
single request/response service has nowhere to put reconciliation, which is most of the work.

---

## What I did not build

Listed because an unmarked gap reads as an oversight.

- **Webhook ingestion.** Designed for, not built: `sync_source` already distinguishes
  `webhook` from `poll`, and ingest is an upsert either way. Webhooks are a latency
  optimisation layered on the sweep, never a replacement, because delivery is lossy and
  deletes never arrive.
- **Row-level security.** The tenant predicate is enforced in the repository layer. RLS
  belongs here as defence in depth, and the two things to get right are `FORCE` (without it
  the table owner bypasses policies, and the app role usually *is* the owner) and
  `set_config(..., true)` rather than plain `SET`, which leaks across pooled connections
  under transaction pooling. ~3 hours and hard to test well, so it is written down instead.
- **Token storage, refresh and encryption.** `connected_account` has the columns and the
  status model; there is no token vault. Concurrent refresh needs a row lock, since two
  refreshes invalidate each other's token.
- **Retention deletion.** The scheduler stops at 45 days; nothing deletes yet.
- **Real HTTP against Meta.** There is no Instagram token in this repository, so adapters run
  against recorded fixtures by default. `USE_FIXTURES=0` selects the real fetch transport.
- **Metrics.** The numbers I would want first are `cost_per_active_post` and
  `api_calls_per_tenant_per_day`, because the binding constraint is quota, not database load.

---

## Regrets

- **The migration runner was the wrong place to spend 40 minutes.** I wrote it to get
  `CREATE INDEX CONCURRENTLY`, which I stand behind, but it needed a SQL statement splitter
  because `node-postgres` wraps multi-statement strings in an implicit transaction, so a
  `-- no-transaction` file sent in one call still failed. That splitter is now a thing I own
  and can get wrong. A real project should use a migration tool with a no-transaction escape
  hatch instead.
- **`upsertComments` issues two statements**: the guarded upsert, then a blanket
  `last_seen_at` stamp, because rows skipped by the version guard were still observed. It
  should be one statement. As written it doubles the write count on the hottest path.
- **I wrote `last_seen_at` from the application clock at first.** Reaping compares it against
  a database-generated `started_at`, so a data-destroying decision depended on clock skew
  between Node and Postgres. It passed in isolation and failed under load. Both sides now
  come from `now()`. I would not have found this without the integration tier, which is an
  argument against my own instinct to keep the interesting logic pure.
- **`filterHash` uses a fixed literal key**, so it is a checksum rather than a MAC. It is
  wrapped in the signed cursor so nothing is exploitable, but it reads like security and
  isn't.
- **The reply body limit is 8000 in the API schema**, which is Facebook's, with the real
  per-platform limit enforced afterwards in `planReply`. Two places know about lengths.
- **No load testing of any kind.** I did not measure the feed query against a large table. The
  index is shaped for it and I have not proven it.

---

## What I would check before building this for real

- Does Meta deliver comment *deletion* webhooks? My design assumes not and reconciles by
  sweep. If they do, the sweep interval relaxes considerably.
- What is our actual app-level Graph quota headroom, and how close are we today?
- Is there an existing connection and token store I should be reusing rather than modelling
  `connected_account` myself?
- Is there already a job runner? I used the outbox because it is the correct handoff boundary
  either way, but if a queue already exists the worker should feed it rather than poll.
- What is the product answer when a reply's outcome stays ambiguous: fail loudly, or
  tolerate a possible duplicate? I chose `needs_review`; that is a product call, not an
  engineering one.

---

## How I used AI

I used Claude Code throughout, for scaffolding, the repetitive mapper code, and drafting
this document. Three things are worth saying about that.

It was wrong about platform behaviour in ways I had to check. It initially had TikTok
comments reachable through the public Display API, which has no comment endpoints at all;
comments exist only in the TikTok API for Business behind app approval. That is why TikTok is
a capability row with a written reason rather than an adapter. After that I verified every
platform claim in this document against primary documentation.

It was most useful as an adversary. I had it argue the opposite case for the two decisions I
was least sure about, a standalone Fastify service versus Next.js route handlers and raw
SQL with Kysely versus Drizzle. The strongest objection it produced, that Kysely's
generated types make `tsc` depend on a live database, is the reason those types are committed
and the codegen is a separate script rather than part of the build.

It did not find the two real bugs in this repository. The clock-skew reaping bug and the
`FOR UPDATE`/`DISTINCT` incompatibility both surfaced from running the code against Postgres.
That is most of why the integration tier exists.
