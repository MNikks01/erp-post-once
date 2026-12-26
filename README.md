# erp-post-once

AI agents that audit freight invoices decide things like "post this bill" and "pay this bill". erp-post-once takes those decisions and posts each one to the ERP exactly once. That holds when a request times out after the ERP has already committed, when the connection drops, and when a worker is killed mid-post. Before anything is posted it checks the business rules. Afterwards it reconciles the ledger against the ERP, and it keeps a tamper-evident audit trail of every step.

![erp-post-once demo](docs/demo.gif)

## Features

- **Exactly-once posting:**
  - Every decision gets a fixed `externalId`, which is sent on every create. The ERP refuses a second record with the same id, as NetSuite's `externalId` does.
  - Before the first create leaves, the decision is marked "maybe sent". After a timeout, a dropped connection, a 5xx or a crash, the next attempt first looks the record up in the ERP and only sends again if it is not there.
  - If a slow first try lands between that lookup and the second create, the ERP refuses the second and names the first record, and the worker takes that as posted.
- **Workers:**
  - Decisions are claimed with `FOR UPDATE SKIP LOCKED` and a lease. A decision held by a dead worker is claimed again once its lease runs out.
  - The claim count is a fencing token, so a worker that lost its lease cannot overwrite the one that took over.
  - Retries are bounded (`POST_MAX_ATTEMPTS`) with full-jitter backoff. A plain 4xx from the ERP fails at once and is never retried.
- **Business rules before posting:** checked in the same transaction that records the decision.
  - **Reject:** an unknown or blocked vendor, the wrong currency, an unknown PO or another vendor's PO, bills that would go over the PO plus its tolerance, overpaying a bill, and paying a bill that will never be posted.
  - **Hold for a person:** no PO, an amount above the auto-approve limit, the same vendor and amount under another invoice number (a likely double bill), and a payment within 7 days of a vendor's bank-detail change.
  - **Races:** one live bill per vendor invoice is a unique index. Bills on one PO, and payments on one bill, take a row lock so they are checked one at a time.
- **Approval:** a parked decision needs an approver, and the key that submitted it cannot approve it.
- **Payments:** a payment waits until its bill is in the ERP, then posts against the ERP's bill id.
- **Reconciliation:** the worker scans ERP records changed since its last scan, and an admin can run a scan on demand.
  - **Repaired:** our record is in the ERP but the ledger is not marked posted. The ledger is marked posted.
  - **Flagged:** the ERP amount differs, someone voided the record, or someone keyed a bill by hand for an invoice we already posted.
- **Audit trail:** each change and its audit event are written in one transaction. Events are hash-chained per org, and `/v1/audit/verify` catches an edited, deleted, reordered or truncated event.
- **Mock ERP (`src/mock-erp`):** a NetSuite- or SAP-style AP API with bills, payments and unique `externalId`s. Its admin API can inject faults:
  - commit, then hang
  - commit, then drop the socket
  - commit, then answer 503
  - fail before commit
  - slow responses

| Method | Path                                               | Role            | What it does                                                                                                                                    |
| ------ | -------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/v1/decisions`                                    | agent, admin    | Submit `post_bill` or `pay_bill`. `Idempotency-Key` is required. Returns 201 queued, pending_approval or rejected; 409 for a duplicate invoice. |
| GET    | `/v1/decisions?status=&kind=&limit=&offset=`       | any             | List the org's decisions                                                                                                                        |
| GET    | `/v1/decisions/:id`                                | any             | One decision with its attempt log and audit trail                                                                                               |
| POST   | `/v1/decisions/:id/approve`, `/reject`             | approver, admin | Review a parked decision; reject needs a note                                                                                                   |
| PUT    | `/v1/vendors/:code`, `/v1/purchase-orders/:number` | admin           | Vendor master and POs the rules read                                                                                                            |
| GET    | `/v1/discrepancies?status=&limit=&offset=`         | approver, admin | What reconciliation flagged                                                                                                                     |
| POST   | `/v1/discrepancies/:id/resolve`                    | approver, admin | Close one with a note                                                                                                                           |
| POST   | `/v1/reconcile`                                    | admin           | Run a reconciliation now; 409 if one is running                                                                                                 |
| GET    | `/v1/audit?before=&limit=`, `/v1/audit/verify`     | approver, admin | Page the audit log; recompute the hash chain                                                                                                    |
| GET    | `/healthz`, `/readyz`, `/metrics`                  | none            | Liveness, readiness (DB, fails while draining), Prometheus                                                                                      |

## Run

```bash
cp .env.example .env    # set POSTGRES_PASSWORD, ERP_TOKEN and ERP_ADMIN_TOKEN (openssl rand -hex 24)
docker compose up -d --build --wait
docker compose exec api node dist/keys.js acme ap-agent agent        # prints the key once
docker compose exec api node dist/keys.js acme controller approver
docker compose exec api node dist/keys.js acme ops admin
scripts/smoke.sh http://localhost:3000 <admin> <agent> <approver> http://localhost:4000 <ERP_TOKEN> <ERP_ADMIN_TOKEN>
```

```bash
pnpm install && pnpm build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test   # integration and chaos tests skip without it
```

## Tech

```
src/modules/decisions/   rules.ts (pure), schemas.ts, service.ts (submit, review), repository.ts, routes.ts
src/modules/posting/     poster.ts (lookup before resend), repository.ts (claim, fence, attempts)
src/modules/reconcile/   reconciler.ts, repository.ts, routes.ts
src/modules/erp/         client.ts (timeouts, outcome classification, zod-checked responses)
src/modules/audit/       chain.ts (hashing, verify), repository.ts, routes.ts
src/modules/auth/, health/
src/mock-erp/            app.ts (the fake ERP and its fault injection), server.ts
src/lib/                 http, pool, migrate, lifecycle, metrics, idempotency, retry, tx, params, errors
src/worker.ts            claims and posts decisions, reconciles on a timer
test/unit/               rules, audit chain, config, backoff, ERP client against every fault
test/integration/        api.test.ts (real Postgres, mock ERP), chaos.test.ts (SIGKILLed worker processes)
```

**Type safety:** TypeScript is strict, with `noUncheckedIndexedAccess` and typescript-eslint's type-checked rules. Every SQL query has a typed row, and int8 columns parse to numbers or fail loudly past 2^53. zod validates env, request bodies, params and queries, and every ERP response.

**Operations:**

- **The proof:** `chaos.test.ts` starts 4 real worker processes and SIGKILLs one every 150 to 400 ms. Meanwhile the ERP misbehaves on about a third of calls. It posts 200 bills and 100 payments.
  - Every run ends with exactly 300 ERP records, each matching its decision, and every bill paid once.
  - A reconciliation afterwards finds nothing to fix, and the audit chain verifies.
  - In 4 runs, between 9 and 17 workers were killed. Between 74 and 87 decisions were confirmed by lookup after an unknown outcome or a crash.
- **Tests:** 51 in all: 25 unit and 26 integration, including the chaos run.
- **Database pool:** `DB_POOL_MAX` is 10 per process. Keep (API + worker replicas) × 10 below Postgres `max_connections`: the default of 100 allows 4 API and 4 worker processes with room to spare.
- **Timeouts:** every ERP call has `ERP_TIMEOUT_MS`. The pool has a statement and query timeout, and the server has request, header and keep-alive (61 s) timeouts.
- **Shutdown:** SIGTERM fails readiness, drains requests, lets in-flight posts finish, then closes the pool under `SHUTDOWN_TIMEOUT_MS`. `docker compose stop` exits 0 for the API, the worker and the mock ERP.
- **What to watch:** `ops/prometheus/alerts.yml` covers:
  - the API or worker being down, or the worker stalled
  - the 5xx rate and p99 latency
  - a queue backlog, and the ERP unreachable for 5 minutes
  - a decision given up on
  - discrepancies open for an hour
  - reconciliation stale
  - an ERP record with our `externalId` that the ledger lacks (an old backup restored)

  Recording rules give p95 and p99 per route. `docker compose --profile monitoring up` starts Prometheus on :9090. Errors go to Sentry when `SENTRY_DSN` is set.

- **Rollback:** images are tagged with the git SHA, so a rollback redeploys the previous tag. Migrations only add (expand, then contract in a later release), so the previous image still runs.
- **Backups:** `backup.sh` and `restore.sh` use `pg_dump` and `pg_restore`. `backup-restore-test.sh` restores into a scratch database and compares row counts for every table.
- **CI:**
  - audit, circular-dependency check, ESLint, Prettier, typecheck, build
  - tests on a Postgres service, including the chaos run
  - promtool checks of the alert rules
  - a Compose e2e job: smoke test through a dropped connection, Prometheus scrape, backup and restore, graceful stop
  - a Trivy scan of the image

**Security:**

- **Keys:** API keys are random, stored as SHA-256 hashes, shown once, and scoped to an org and a role. A key never sees another org's decisions, discrepancies or audit log.
- **Limits:** rate limits apply per IP and, on submits, per key, so one looping agent is stopped without starving others. JSON bodies are capped at 32 kB.
- **Retries from clients:** `Idempotency-Key` is required on submits. A retry replays the first answer, a different body under the same key is 422, and a retry while the first is still running is 409.
- **Logs and errors:** the authorization header is redacted, and 5xx details never reach clients.
- **CORS:** only `CORS_ORIGINS` is allowed (none by default).
- **Containers:** they run as non-root and read-only, with all capabilities dropped. The ERP token comes only from env.

**Measured:** API, worker and mock ERP on the host; Postgres in Docker on a MacBook; k6 for 45 s.

- **Load:** agents submitted 100 freight bills a second, and 1 in 10 was retried with the same `Idempotency-Key`. Meanwhile 20 reviewers listed and opened decisions, and the ERP misbehaved on 10% of creates (hangs, dropped connections, 503s).
- **Result:** 138,193 requests at 3,065 req/s, with 0 failures. All 480 retries were replayed and none became a second decision.
- **p95:** 129 ms to submit, 8.5 ms for a list page and 11 ms for one decision with its trail.
- **Posting:**
  - All 4,501 decisions were posted, and the ERP held exactly 4,501 records.
  - 358 were confirmed by lookup after 443 injected faults, and no second create ever reached the ERP.
  - Submit to posted took 69 ms at the median, 210 ms at p95 and 1.16 s at p99 (the retries).
- **One PO for everything:** a first run put every bill on a single PO, and submit p95 rose to 165 ms. Each submit locks its PO and sums its bills, so one PO serialises every agent. Spread over 50 POs, as in real AP, the same load gave 48 ms.
- **Query plans:**
  - Claiming work is a BitmapOr over the two partial indexes (0.8 ms with 4,500 rows).
  - A list page is an index scan (0.14 ms).
  - A PO's billed total takes 0.38 ms, the look-alike check 0.08 ms, and one decision's audit trail 0.1 ms.

## Tradeoffs

- **The ERP is a mock.** A real adapter maps `externalId` to NetSuite's `externalId` (unique per record type). For SAP it maps it to a reference field plus a lookup by it. The guarantee needs the ERP to either refuse a duplicate id or let us look one up.
- **No LLM:** the agents are the clients. This service is the deterministic layer they call, so it has nothing to ask a model.
- **No frontend:** the role is backend, and reviewers work through the API. A review queue UI or a Slack approval button would sit on `/approve` and `/reject`.
- **Rules are checked at submit time:** a vendor blocked after approval is not re-checked before posting.
- **What the reconciler cannot see:**
  - It finds changes through the ERP's `updatedAfter`, so a record deleted outright (not voided) goes unseen.
  - A posted decision whose record vanished from the ERP is not flagged.
- **Writes serialise per org:** one hash chain per org means every write in an org waits on the chain head. That is measured above at 100 submits a second while posting. A busier org would chain per day or per partition.
- **Left out:** one currency per vendor and no FX, no credit notes or partial-payment scheduling, and idempotency keys kept for 24 hours.
