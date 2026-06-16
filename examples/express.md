# Express middleware examples

The `idemguard.middleware()` helper makes any Express route idempotent. It works
with the bundled in-memory providers, or with the Redis lock + Mongo storage
adapters in production.

> These snippets assume `express` and (optionally) `ioredis` / `mongodb` are
> installed in your app.

## 1. Idempotency-Key header mode (payment / checkout)

Clients send a unique `Idempotency-Key` header. Retried requests with the same
key replay the stored response instead of charging twice.

```ts
import express from 'express';
import { IdemGuard, InMemoryMetrics } from 'idemguard';
import { RedisLockProvider } from 'idemguard';
import { MongoStorageProvider } from 'idemguard';
import Redis from 'ioredis';
import { MongoClient } from 'mongodb';

const redis = new Redis(process.env.REDIS_URL!);
const mongo = await MongoClient.connect(process.env.MONGODB_URL!);

const storage = new MongoStorageProvider(mongo.db('shop'));
await storage.ensureIndexes();

const guard = new IdemGuard(
    { storage, lock: new RedisLockProvider(redis), metrics: new InMemoryMetrics() },
    { defaultTtlMs: 24 * 60 * 60 * 1000 }, // keep keys for 24h
);

const app = express();
app.use(express.json());

app.post(
    '/checkout',
    guard.middleware(), // reads the `Idempotency-Key` header
    async (req, res) => {
        const charge = await paymentGateway.charge(req.body);
        res.status(201).json(charge);
    },
);

// First call  -> 201 { ... }              (handler runs)
// Retry       -> 201 { ... } + header     `Idempotency-Replayed: true` (handler skipped)
// Same key, different body -> 422 idempotency_key_reuse
// While in flight -> 409 request_in_progress
```

## 2. Automatic fingerprint mode (no client header)

When clients can't send a header, derive the key from the request itself
(method + path + body + query + user). Identical requests dedupe automatically.

```ts
app.post(
    '/webhooks/stripe',
    guard.middleware({
        mode: 'auto', // header if present, otherwise fingerprint (this is the default)
        userId: (req) => req.header('x-tenant-id'),
        ttlMs: 60 * 60 * 1000,
    }),
    async (req, res) => {
        await processWebhook(req.body);
        res.json({ received: true });
    },
);
```

Use `mode: 'fingerprint'` to always derive the key (ignore any header), or
`mode: 'header'` to require the header (missing header → `400`).

## 3. Declarative per-route config (`keyFrom` + `scope`)

When the key lives in the request (an order id, a session id), declare it as a
dot-path instead of writing a resolver function. `scope` prefixes the key so
two routes keyed on the same field can never collide.

```ts
app.post(
    '/subscriptions',
    guard.middleware({
        scope: 'subscriptions', // stored key: "subscriptions:<order_id>"
        keyFrom: 'body.order_id', // falls through to `mode` when missing/empty
        ttlMs: 24 * 60 * 60 * 1000,
    }),
    handler,
);
```

Key resolution order: `key` function → `keyFrom` dot-path → `mode`
(header / fingerprint). `scope` applies to whichever key wins.

## 4. Lazy executor — DI containers & deferred connections

`createExpressMiddleware` accepts the guard **or a factory returning it**. The
factory runs on the first request and is memoized, so middleware can be created
at module / decorator evaluation time — before the DB or Redis connection
exists. Define one app-wide helper, then every route is a one-liner:

```ts
import { createExpressMiddleware, type ExpressMiddlewareOptions } from 'idemguard';

export const idempotent = (options: ExpressMiddlewareOptions = {}) =>
    createExpressMiddleware(() => container.get(GuardService).guard, options);

// routing-controllers:
@UseBefore(idempotent({ scope: 'checkout', keyFrom: 'body.order_id' }))
@Post('/checkout')
async checkout() { /* ... */ }

// plain Express:
app.post('/checkout', idempotent({ scope: 'checkout', keyFrom: 'body.order_id' }), handler);
```

## 5. Reject duplicates instead of replaying (`onDuplicate`)

By default a duplicate of a completed request replays the stored response.
Set `onDuplicate: 'reject'` to return an error instead — useful when a
duplicate signals a client bug or a double submission you want surfaced,
not silently absorbed:

```ts
app.post(
    '/forms/contact',
    guard.middleware({ onDuplicate: 'reject' }),
    async (req, res) => {
        await saveSubmission(req.body);
        res.status(201).json({ ok: true });
    },
);

// First call  -> 201 { ok: true }          (handler runs, response cached)
// Duplicate   -> 409 duplicate_request     (handler skipped, nothing replayed)
// Same key, different body -> 422 idempotency_key_reuse (unchanged)
// While in flight          -> 409 request_in_progress   (unchanged)
```

Stick with the default `'replay'` for payment-style APIs — a client that
timed out and retried can still recover the original result.

## 6. Local / testing setup (no external services)

```ts
import { IdemGuard } from 'idemguard';
// Bring your own in-memory StorageProvider + LockProvider, or the test fakes.

const guard = new IdemGuard({ storage, lock });
app.post('/orders', guard.middleware(), createOrderHandler);
```

## Response codes

| Situation                                                    | Status | Body `error`               |
| ------------------------------------------------------------ | ------ | -------------------------- |
| Duplicate of a completed request                              | cached | replayed response          |
| Duplicate of a completed request (`onDuplicate: 'reject'`)    | 409    | `duplicate_request`        |
| Duplicate in flight                                           | 409    | `request_in_progress`      |
| Key reused with a different payload                           | 422    | `idempotency_key_reuse`    |
| Header required (`mode: 'header'`) but absent                 | 400    | `idempotency_key_required` |

Only `2xx` responses are cached by default (override with `isCacheable`), so
errors are returned to the client but never replayed.
