# Quickstart (programmatic)

Use `IdemGuard.execute` directly to make any operation idempotent — payments,
job runners, queue consumers, webhooks.

## Payment processing (Redis lock + Mongo storage)

```ts
import { IdemGuard, RedisLockProvider, MongoStorageProvider, InMemoryMetrics } from 'idemguard';
import Redis from 'ioredis';
import { MongoClient } from 'mongodb';

const redis = new Redis(process.env.REDIS_URL!);
const mongo = await MongoClient.connect(process.env.MONGODB_URL!);

const storage = new MongoStorageProvider(mongo.db('payments'));
await storage.ensureIndexes();

const metrics = new InMemoryMetrics();
const guard = new IdemGuard(
    { storage, lock: new RedisLockProvider(redis), metrics },
    { defaultTtlMs: 24 * 60 * 60 * 1000 },
);

export async function charge(idempotencyKey: string, body: ChargeRequest) {
    return guard.execute({
        key: idempotencyKey,
        fingerprint: { method: 'POST', path: '/charges', body },
        fn: () => paymentGateway.charge(body), // runs at most once per key
    });
}

// Observe behaviour:
console.log(metrics.snapshot());
// { requests, cacheHits, cacheMisses, lockAcquired, lockFailed, timeouts, completed, failed }
```

## Queue / job consumer

```ts
worker.on('job', async (job) => {
    await guard.execute({
        key: `job:${job.id}`,
        fn: () => processJob(job.data),
    });
});
```

## Wait for an in-flight duplicate instead of failing fast

By default a duplicate that arrives while the original is still running throws
`LockAcquisitionError`. Opt into waiting so the duplicate receives the original's
result:

```ts
const guard = new IdemGuard({ storage, lock }, { waitForInFlight: true, pollIntervalMs: 50, maxWaitMs: 5_000 });
// Duplicates now block until the original completes, then replay its result
// (or throw `WaitTimeoutError` after `maxWaitMs`).
```

## Handling outcomes

```ts
import { HashMismatchError, LockAcquisitionError, WaitTimeoutError, StorageError } from 'idemguard';

try {
    await guard.execute({ key, fingerprint, fn });
} catch (error) {
    if (error instanceof HashMismatchError) {
        // Same key reused with a different payload (client bug / replay).
    } else if (error instanceof LockAcquisitionError) {
        // A duplicate is currently in flight.
    } else if (error instanceof WaitTimeoutError) {
        // Gave up waiting for the in-flight original.
    } else if (error instanceof StorageError) {
        // Backend failure — inspect error.cause.
    } else {
        // The operation itself threw — surfaced unchanged.
    }
}
```

## Custom single-process backend

For a single instance you can implement the small ports yourself (no Redis/Mongo
required) — `StorageProvider` has 4 methods, `LockProvider` has 2.

```ts
import type { StorageProvider, LockProvider } from 'idemguard';

// A Map-backed StorageProvider and a Set-backed LockProvider are enough for
// single-process deployments. See the port definitions in `idemguard` for the
// exact signatures.
```
