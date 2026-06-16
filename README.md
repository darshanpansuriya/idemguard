# IdemGuard

> Framework-agnostic idempotency guard that prevents duplicate execution of operations in distributed systems — payments, subscriptions, checkout APIs, webhooks, job runners, and queue consumers.

IdemGuard makes "run this **exactly once**, no matter how many times it's called" a one-liner. It's built on **clean architecture** (ports & adapters), is **fully typed** (strict TypeScript, no `any`), and ships **ESM + CJS** for Node.js 22+.

- ✅ At-most-once execution with a distributed lock
- ✅ Replays the stored result for duplicates (no re-execution)
- ✅ Detects key reuse with a different payload (fingerprint mismatch)
- ✅ Pluggable storage & lock backends — **Redis** and **MongoDB** each ship as _both_ a storage and a lock adapter, mix freely
- ✅ Drop-in **Express** middleware (`Idempotency-Key` header or automatic fingerprint)
- ✅ Built-in metrics, structured logging hooks, bounded TTL/expiry (records always live 1h–1day)

## Table of contents

- [Installation](#installation)
- [Quick start](#quick-start)
- [Redis setup](#redis-setup)
- [Mongo setup](#mongo-setup)
- [Examples](#examples)
- [Architecture](#architecture)
- [Performance](#performance)
- [Troubleshooting](#troubleshooting)
- [API surface](#api-surface)

## Installation

```bash
pnpm add idemguard
# the backends are optional peer dependencies — install what you use
pnpm add ioredis mongodb
```

Requirements: **Node.js >= 22**. The package is ESM-first with a CommonJS build; types are bundled.

`ioredis` and `mongodb` are **optional peer dependencies** — IdemGuard never imports them directly (it depends on their structural shapes), so you only install the backend you actually use.

## Quick start

```ts
import { IdemGuard, RedisLockProvider, MongoStorageProvider, InMemoryMetrics } from 'idemguard';
import Redis from 'ioredis';
import { MongoClient } from 'mongodb';

const redis = new Redis(process.env.REDIS_URL!);
const mongo = await MongoClient.connect(process.env.MONGODB_URL!);

const storage = new MongoStorageProvider(mongo.db('app'));
await storage.ensureIndexes(); // unique `key` index + TTL `expiresAt` index

const guard = new IdemGuard(
    {
        storage,
        lock: new RedisLockProvider(redis),
        metrics: new InMemoryMetrics(), // optional
    },
    {
        defaultTtlMs: 24 * 60 * 60 * 1000, // dedup window: keep results for 24h
        lockTtlMs: 60_000, // processing lock: just above your slowest operation
    },
);

// Runs `chargeCard` at most once for this key. Duplicates replay the result.
const charge = await guard.execute({
    key: idempotencyKey, // e.g. from the client's `Idempotency-Key` header
    fingerprint: { method: 'POST', path: '/charges', body: requestBody },
    fn: () => chargeCard(requestBody),
});
```

`execute` returns the operation's result directly. Call it again with the same `key` and you get the stored result without re-running `fn`.

> **Two TTLs, two jobs.** `defaultTtlMs` is the **dedup window** — how long duplicates replay, counted from when the operation _starts_. `lockTtlMs` is the **processing-lock TTL** — how long a crashed process can block the key (seconds; size it slightly above your worst-case operation duration). They are independent: a long dedup window never means a long lock. When `lockTtlMs` is omitted, the lock provider's default applies (30s for `RedisLockProvider` and `MongoLockProvider`).

### Bounded record TTL (1h–1day)

Every record TTL is **clamped into `[minTtlMs, maxTtlMs]`** before it's stored — defaults **1 hour** floor and **1 day** ceiling. This means:

- A `defaultTtlMs` (or per-call `ttlMs`) **below 1h is raised to 1h** — records always live long enough for a legitimate retry to be deduplicated.
- A value **above 1 day is capped to 1 day**, and `defaultTtlMs: null` ("never expire") **resolves to 1 day** rather than living forever — no record outlives the dedup window.

Tune the bounds in config:

```ts
const guard = new IdemGuard(deps, {
    minTtlMs: 60 * 60 * 1000, // 1h floor (default)
    maxTtlMs: 24 * 60 * 60 * 1000, // 1 day ceiling (default)
});
```

The lock TTL (`lockTtlMs`) is a separate concern and is **not** clamped.

### The execution flow

```
validate → fingerprint → check existing → validate fingerprint →
acquire lock → run fn → save result → release lock → return
```

| Situation                   | Outcome                                                         |
| --------------------------- | --------------------------------------------------------------- |
| First call                  | Runs `fn`, stores the result, returns it                        |
| Duplicate (completed)       | Replays the stored result — `fn` is **not** run                 |
| Duplicate (in flight)       | Throws `LockAcquisitionError` (or waits, see `waitForInFlight`) |
| Same key, different payload | Throws `HashMismatchError`                                      |
| Record expired (TTL)        | Re-runs `fn` (supersedes the old record)                        |

## Mixing backends

IdemGuard's core depends only on the `StorageProvider` and `LockProvider` ports, so **storage and lock are chosen independently** — any combination works:

| Storage                | Lock                | When                                                               |
| ---------------------- | ------------------- | ------------------------------------------------------------------ |
| `MongoStorageProvider` | `RedisLockProvider` | Durable records on disk + fast Redis lock (the canonical setup)    |
| `RedisStorageProvider` | `RedisLockProvider` | One backend for everything; great for short windows (see TTL note) |
| `MongoStorageProvider` | `MongoLockProvider` | One backend for everything; no Redis dependency                    |
| `RedisStorageProvider` | `MongoLockProvider` | Also valid — the core never assumes the two share a backend        |

```ts
// e.g. Redis lock + Redis storage — a single Redis instance does both jobs
const guard = new IdemGuard({
    storage: new RedisStorageProvider(redis),
    lock: new RedisLockProvider(redis),
});
```

## Redis setup

Redis ships as **both** a lock and a storage adapter.

### Redis lock — `RedisLockProvider`

Atomic `SET key token NX PX ttl`, released with an atomic Lua compare-and-delete (sent as `EVALSHA` when the client supports it, with an `EVAL` fallback on `NOSCRIPT`). It works with **standalone**, **Sentinel**, and **Cluster** — only the client construction differs, because the provider depends on `set` + `eval` alone (Cluster-safe single-key commands).

> **Trade-off:** this is a single-node lock, not [Redlock](https://redis.io/docs/latest/develop/use/patterns/distributed-locks/) — a Redis failover can briefly lose mutual exclusion. IdemGuard mitigates this with a storage re-check under the lock and **fencing tokens** (an execution whose lock expired can never overwrite a record a newer execution owns), which is sufficient for idempotency. If you need strict mutual exclusion across failovers, implement `LockProvider` over a consensus-backed store.

```ts
import Redis from 'ioredis';
import { RedisLockProvider } from 'idemguard';

// Standalone
const redis = new Redis('redis://localhost:6379');

// Sentinel
const redis = new Redis({ sentinels: [{ host: 'sentinel', port: 26379 }], name: 'mymaster' });

// Cluster
const redis = new Redis.Cluster([{ host: 'node-1', port: 6379 }]);

const lock = new RedisLockProvider(redis, {
    keyPrefix: 'idemguard:lock:', // default
    defaultTtlMs: 30_000, // lock auto-expires so a crashed holder can't deadlock
});
```

### Redis storage — `RedisStorageProvider`

Each record is stored as a single JSON string under `keyPrefix + key`, with a native Redis `PX` expiry derived from the record's `expiresAt`. Status transitions use an atomic Lua compare-and-set fenced on the lock token. No `ensureIndexes()` step — Redis expiry is exact and automatic (no TTL monitor). Requires **Redis 6.0+** (`SET … KEEPTTL`).

```ts
import { RedisStorageProvider } from 'idemguard';

const storage = new RedisStorageProvider(redis, {
    keyPrefix: 'idemguard:rec:', // default
});
```

> **Memory & durability (read before a long TTL).** Redis keeps everything in RAM, so size `maxmemory` for your peak record count and prefer `maxmemory-policy noeviction` (or guarantee headroom) — under the default LRU policies Redis can **silently evict an idempotency record early**, breaking dedup. Enable **AOF** if the dedup window must survive a restart (a pure in-memory Redis loses all records on restart; MongoDB's on-disk storage doesn't). For a 1-hour window these are minor; for a 1-day window plan capacity deliberately.

Run a local Redis for development:

```bash
docker run -p 6379:6379 redis:7
```

## Mongo setup

MongoDB ships as **both** a storage and a lock adapter (official driver).

### Mongo storage — `MongoStorageProvider`

Records live in the `idemguard_records` collection with two indexes created by `ensureIndexes()`:

- a **unique** index on `key` (at-most-once identity)
- a **TTL** index on `expiresAt` (`expireAfterSeconds: 0`) so MongoDB reaps expired records automatically

```ts
import { MongoClient } from 'mongodb';
import { MongoStorageProvider } from 'idemguard';

const mongo = await MongoClient.connect('mongodb://localhost:27017');
const storage = new MongoStorageProvider(mongo.db('app'), {
    collectionName: 'idemguard_records', // default
});

// Call once on startup (idempotent — safe to run every boot).
await storage.ensureIndexes();
```

### Mongo lock — `MongoLockProvider`

Each lock is a document in `idemguard_locks` keyed by `_id` (the guarded key). Acquisition is a single atomic `findOneAndUpdate` that matches only an absent-or-expired lock and upserts ours — a live lock collides on `_id` and acquisition returns `null`. Release is a token-checked `deleteOne`. Like the Redis lock, it's a single-node lock; fencing tokens make that sufficient for idempotency.

```ts
import { MongoLockProvider } from 'idemguard';

const lock = new MongoLockProvider(mongo.db('app'), {
    collectionName: 'idemguard_locks', // default
    defaultTtlMs: 30_000,
});

// Call once on startup — creates a TTL index that reaps dead lock documents.
await lock.ensureIndexes();
```

Run a local MongoDB for development:

```bash
docker run -p 27017:27017 mongo:7
```

## Examples

### Express — `Idempotency-Key` header

```ts
app.post('/checkout', guard.middleware(), async (req, res) => {
    const order = await createOrder(req.body);
    res.status(201).json(order);
});
```

- First call → `201` + the order.
- Retry with the same header → `201` + the same order, with `Idempotency-Replayed: true` (handler skipped).
- Same key, different body → `422 idempotency_key_reuse`.
- Duplicate in flight → `409 request_in_progress`.

### Express — automatic fingerprint (no client header)

```ts
app.post(
    '/webhooks/stripe',
    guard.middleware({ mode: 'auto', userId: (req) => req.header('x-tenant-id') }),
    async (req, res) => {
        await processWebhook(req.body);
        res.json({ received: true });
    },
);
```

Modes: `'auto'` (header if present, else fingerprint — default), `'fingerprint'` (always derive), `'header'` (require the header, else `400`). See [`examples/express.md`](./examples/express.md) for more.

### Express — reject duplicates instead of replaying

By default a duplicate of a completed request **replays** the stored response. If you'd rather treat duplicates as an error (e.g. block double form submissions), set `onDuplicate: 'reject'`:

```ts
app.post('/forms/contact', guard.middleware({ onDuplicate: 'reject' }), handler);
```

- First call → handler runs, response cached as usual.
- Duplicate (same key, same payload) → `409 duplicate_request` — handler skipped, nothing replayed.
- Same key, different payload → still `422 idempotency_key_reuse`; in-flight duplicates → still `409 request_in_progress`.

Prefer the default `'replay'` for payment-style APIs: a client that timed out and retried can still recover the original result.

### Express — declarative per-route config (`keyFrom` + `scope`)

The one-liner for "key the route on a field of the request" — no custom resolver function needed:

```ts
app.post(
    '/subscriptions',
    guard.middleware({
        scope: 'subscriptions', // keys become "subscriptions:<order_id>" — routes never collide
        keyFrom: 'body.order_id', // dot-path into the request; falls through to `mode` when absent
        ttlMs: 24 * 60 * 60 * 1000,
    }),
    handler,
);
```

Key resolution order: `key` function → `keyFrom` dot-path → `mode` (header/fingerprint). `scope` prefixes whichever key wins.

### Express — lazy executor (DI containers, deferred connections)

`createExpressMiddleware` also accepts a **factory**, invoked on the first request and memoized — so middleware can be created at module/decorator evaluation time, before your DB/Redis connections exist:

```ts
import { createExpressMiddleware, type ExpressMiddlewareOptions } from 'idemguard';

// One generic helper for the whole app:
export const idempotent = (options: ExpressMiddlewareOptions = {}) =>
    createExpressMiddleware(() => container.get(GuardService).guard, options);

// Any route, one line:
app.post('/checkout', idempotent({ scope: 'checkout', keyFrom: 'body.order_id' }), handler);
```

### Programmatic — queue / job consumer

```ts
queue.process(async (job) => {
    await guard.execute({
        key: `job:${job.id}`,
        fn: () => handleJob(job.data),
    });
});
```

### Custom backends

`StorageProvider` (4 methods) and `LockProvider` (2 methods) are tiny interfaces — implement them for any backend (Postgres, DynamoDB, …). The core depends only on the ports, never on a concrete backend.

## Architecture

IdemGuard follows **ports & adapters** (hexagonal). The core engine depends only on interfaces; concrete backends and frameworks are wired in from the edges.

```
            ┌──────────────────────────────┐
            │      Express middleware        │   (structural req/res — no express import)
            └───────────────┬──────────────┘
                            │ IdempotencyExecutor
            ┌───────────────▼──────────────┐
            │        IdemGuard (core)        │   validate · fingerprint · lock · run · store
            └───┬───────┬───────┬──────┬────┘
                │       │       │      │  ports (interfaces)
     StorageProvider  LockProvider  MetricsProvider  LoggerProvider
                │       │
   ┌────────────▼──────────────▼─────────┐
   │  Redis  ·  MongoDB   (each a storage  │   (structural driver shapes — no runtime import)
   │  AND a lock adapter — mix freely)     │
   └──────────────────────────────────────┘
```

Source layout (`src/`):

| Folder        | Responsibility                                                                                              |
| ------------- | ----------------------------------------------------------------------------------------------------------- |
| `types/`      | Domain models — `IdempotencyRecord`, `RecordStatus`, config, results                                        |
| `errors/`     | Typed error hierarchy (`IdemGuardError` + discriminable subclasses)                                         |
| `hashing/`    | `FingerprintGenerator` — deterministic, order-independent SHA-256                                           |
| `providers/`  | The ports — `StorageProvider`, `LockProvider`, `MetricsProvider`, `LoggerProvider`                          |
| `core/`       | The framework-agnostic `IdemGuard` engine                                                                   |
| `adapters/`   | Redis (`RedisLockProvider`, `RedisStorageProvider`) and Mongo (`MongoStorageProvider`, `MongoLockProvider`) |
| `metrics/`    | Canonical metric names + `InMemoryMetrics`                                                                  |
| `middleware/` | Express integration                                                                                         |
| `utils/`      | `Clock`, `sleep`, error (de)serialization                                                                   |

**Principles:** clean architecture, SOLID, dependency injection, framework-agnostic core, no circular dependencies, no `any`, strict TypeScript.

### Tracked metrics

`InMemoryMetrics.snapshot()` exposes eight counters: `requests`, `cacheHits`, `cacheMisses`, `lockAcquired`, `lockFailed`, `timeouts`, `completed`, `failed`. Swap in a StatsD/Prometheus/OpenTelemetry adapter by implementing `MetricsProvider`.

## Performance

The core engine adds negligible overhead; real-world throughput is bound by your storage/lock latency (network round-trips to Redis/Mongo). Engine-only microbenchmarks (in-memory test doubles, isolating IdemGuard's own cost) on a typical dev machine:

| Operation                                         | Throughput (approx.) |
| ------------------------------------------------- | -------------------- |
| `FingerprintGenerator.generate` (typical payload) | ~285k ops/sec        |
| `execute` — replay (cache hit)                    | ~430k ops/sec        |
| `execute` — new (cache miss)                      | ~230k ops/sec        |

Reproduce locally:

```bash
pnpm bench
```

**Exactly-once under load** is verified by a stress test: 1000 concurrent requests on the same key run the business logic **exactly once** (see `tests/stress/concurrency.test.ts`), and memory stays flat across 50k replays (`tests/stress/memory.test.ts`).

Tuning tips:

- Set `defaultTtlMs` to the longest window a client might legitimately retry within (the value is clamped to `[minTtlMs, maxTtlMs]`, default 1h–1day). Shorter TTLs reclaim storage faster. The window counts from when the operation **starts**, not when it completes.
- Set `lockTtlMs` (guard config, or per-call on `execute`) comfortably above your slowest operation so the lock never expires mid-run — but no higher, since it also bounds how long a crashed process can block the key.
- Enable `waitForInFlight` if you'd rather have duplicates wait for the original than receive a `409`.

## Troubleshooting

**`LockAcquisitionError` on duplicate requests.**
A duplicate arrived while the original was genuinely still in flight (its lock is held). This is correct fail-fast behaviour. To make duplicates wait for the original result instead, construct the guard with `{ waitForInFlight: true, pollIntervalMs, maxWaitMs }`. Waiting applies in every duplicate path (including those that lose the initial lock race): callers receive the stored result, or a `WaitTimeoutError` if the original takes longer than `maxWaitMs`.

**A crashed in-flight request blocks its key — but only for `lockTtlMs`.**
If a process dies mid-execution, it leaves a stranded `PROCESSING` record and never releases its lock. IdemGuard treats the **lock**, not the record, as the source of truth on liveness: a later duplicate tries to acquire the lock, and if it's still held it gets a `LockAcquisitionError`, but once the lock expires (after `lockTtlMs`) the crash is confirmed — the duplicate reclaims the stranded record and re-executes. So a crash blocks the key for roughly `lockTtlMs` (seconds), **not** the much longer record TTL.

**`HashMismatchError` (HTTP `422`).**
The same `key` was used with a different payload — usually a client bug (key reused across distinct operations) or a replay attack. Ensure each logical operation gets its own key. Inspect `error.metadata.expected` / `error.metadata.actual`.

**Duplicates still execute twice.**
Confirm both calls use the **same** `key`, that the lock and storage point at the **same** backend instance across all app servers, and (with `MongoStorageProvider`) that you `await storage.ensureIndexes()` so the unique `key` index is present.

**Records expire too soon / too late.**
Every TTL is clamped to `[minTtlMs, maxTtlMs]` (default 1h–1day), and `defaultTtlMs: null` resolves to `maxTtlMs` rather than never expiring. Widen the window by raising `maxTtlMs`; shorten the floor by lowering `minTtlMs`. With `MongoStorageProvider`, reaping also needs the MongoDB TTL monitor (runs ~every 60s) and the `expiresAt` index from `ensureIndexes()`; `RedisStorageProvider` expires keys natively (exactly, no monitor).

**Express handler "headers already sent".**
The middleware caches only `2xx` responses by default and never double-sends. If you send a response and then call `next()`, return after sending. Customize cacheability with `isCacheable: (status) => boolean`.

**Lock TTL expired during a long handler.**
Set `lockTtlMs` (guard config, per-call on `execute`, or per-route on the Express middleware) **above your worst-case handler duration** — this is now safety-critical, not just hygiene. The Express middleware accepts `lockTtlMs` so a slow route can carry its own long lock while fast routes keep quick crash-recovery; keep it `>= handlerTimeoutMs`. Because a free lock is read as "the holder crashed," a still-running operation whose lock has expired could be reclaimed and **re-executed** by a duplicate (double side effect). Fencing tokens still protect the stored _record_ (the stale write becomes a no-op), but they cannot un-run a side effect, so size the lock above the operation. Example: a 2-minute operation → `lockTtlMs: 5 * 60_000`. For operations that can outlast any reasonable lock TTL, propagate the same idempotency key to the downstream system (e.g. the payment gateway's own `Idempotency-Key`) so even a re-execution is deduplicated at the source.

**Handler responds via `res.sendFile` / `res.render` / streams.**
The response passes through to the client but is **not cached** — only `res.json` / `res.send` responses can be faithfully replayed. Duplicates of a streamed response re-execute the handler.

**Errors crossing the storage boundary.**
Backend failures are wrapped in `StorageError` with the original error on `.cause` and `{ key, operation }` in `.metadata`. Branch on `error instanceof StorageError` and inspect `.cause` for the driver error.

## API surface

Everything is exported from the package root:

- **Core:** `IdemGuard`, `IdemGuardDependencies`, `ExecuteParams`
- **Adapters:** `RedisLockProvider`, `RedisStorageProvider`, `MongoStorageProvider`, `MongoLockProvider` (+ their option/shape types)
- **Ports:** `StorageProvider`, `LockProvider`, `MetricsProvider`, `LoggerProvider` (+ `RecordUpdate`, `UpdateRecordOptions`, `LockHandle`)
- **Metrics:** `InMemoryMetrics`, `IdemGuardMetric`, `MetricsSnapshot`
- **Middleware:** `createExpressMiddleware`, `ExpressMiddlewareOptions`
- **Hashing:** `FingerprintGenerator`
- **Errors:** `IdemGuardError`, `IdempotencyKeyRequiredError`, `HashMismatchError`, `LockAcquisitionError`, `WaitTimeoutError`, `StorageError`, `IdemGuardErrorCode`
- **Types:** `IdempotencyRecord`, `RecordStatus`, `IdemGuardConfig`

## License

MIT
