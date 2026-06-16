import { describe, it, expect, beforeEach } from 'vitest';
import { MongoLockProvider } from '../../src/adapters/mongo/index';
import type {
    MongoLockCollection,
    MongoLockDatabase,
    MongoLockDocument,
    MongoLockDeleteResult,
    MongoLockCreateIndexOptions,
} from '../../src/adapters/mongo/index';
import { StorageError } from '../../src/errors/index';
import { FakeClock } from '../helpers/fakes';

interface IndexCall {
    spec: Record<string, 1 | -1>;
    options: MongoLockCreateIndexOptions | undefined;
}

/**
 * In-memory collection emulating the driver semantics the lock provider relies
 * on: an upsert that collides with a live lock (duplicate `_id`) but updates an
 * absent or expired one, plus a token-checked single-document delete.
 */
class FakeMongoLockCollection implements MongoLockCollection {
    readonly store = new Map<string, MongoLockDocument>();
    readonly indexCalls: IndexCall[] = [];
    failUpdate = false;
    failDelete = false;
    failIndex = false;

    findOneAndUpdate(
        filter: { _id: string; expiresAt: { $lte: Date } },
        update: { $set: { token: string; expiresAt: Date } },
    ): Promise<MongoLockDocument | null> {
        if (this.failUpdate) {
            return Promise.reject(new Error('mongo unavailable'));
        }
        const existing = this.store.get(filter._id);
        const matchesFilter = existing !== undefined && existing.expiresAt.getTime() <= filter.expiresAt.$lte.getTime();
        if (existing && !matchesFilter) {
            // Live lock: the upsert's insert collides on `_id`.
            return Promise.reject(Object.assign(new Error('E11000 duplicate key error'), { code: 11000 }));
        }
        const doc: MongoLockDocument = { _id: filter._id, token: update.$set.token, expiresAt: update.$set.expiresAt };
        this.store.set(filter._id, doc);
        return Promise.resolve(doc);
    }

    deleteOne(filter: { _id: string; token: string }): Promise<MongoLockDeleteResult> {
        if (this.failDelete) {
            return Promise.reject(new Error('mongo unavailable'));
        }
        const existing = this.store.get(filter._id);
        if (existing?.token === filter.token) {
            this.store.delete(filter._id);
            return Promise.resolve({ deletedCount: 1 });
        }
        return Promise.resolve({ deletedCount: 0 });
    }

    createIndex(spec: Record<string, 1 | -1>, options?: MongoLockCreateIndexOptions): Promise<string> {
        if (this.failIndex) {
            return Promise.reject(new Error('mongo unavailable'));
        }
        this.indexCalls.push({ spec, options });
        return Promise.resolve(options?.name ?? 'idx');
    }
}

class FakeMongoLockDatabase implements MongoLockDatabase {
    readonly requestedNames: string[] = [];
    constructor(private readonly coll: FakeMongoLockCollection) {}
    collection(name: string): MongoLockCollection {
        this.requestedNames.push(name);
        return this.coll;
    }
}

function setup(): {
    provider: MongoLockProvider;
    collection: FakeMongoLockCollection;
    db: FakeMongoLockDatabase;
    clock: FakeClock;
} {
    const collection = new FakeMongoLockCollection();
    const db = new FakeMongoLockDatabase(collection);
    const clock = new FakeClock(1_000);
    const provider = new MongoLockProvider(db, { clock });
    return { provider, collection, db, clock };
}

describe('MongoLockProvider — construction & indexes', () => {
    it('uses the idemguard_locks collection by default', () => {
        const { db } = setup();
        expect(db.requestedNames).toEqual(['idemguard_locks']);
    });

    it('honors a custom collection name', () => {
        const collection = new FakeMongoLockCollection();
        const db = new FakeMongoLockDatabase(collection);
        new MongoLockProvider(db, { collectionName: 'custom_locks' });
        expect(db.requestedNames).toEqual(['custom_locks']);
    });

    it('ensureIndexes creates a TTL index on expiresAt', async () => {
        const { provider, collection } = setup();
        await provider.ensureIndexes();
        expect(collection.indexCalls).toContainEqual({
            spec: { expiresAt: 1 },
            options: { expireAfterSeconds: 0, name: 'idemguard_lock_ttl' },
        });
    });

    it('wraps index creation failures in a StorageError', async () => {
        const { provider, collection } = setup();
        collection.failIndex = true;
        await expect(provider.ensureIndexes()).rejects.toBeInstanceOf(StorageError);
    });
});

describe('MongoLockProvider.acquire', () => {
    let provider: MongoLockProvider;
    let collection: FakeMongoLockCollection;
    let clock: FakeClock;

    beforeEach(() => {
        ({ provider, collection, clock } = setup());
    });

    it('acquires a free key and returns a handle with a fencing token and expiry', async () => {
        const handle = await provider.acquire('order:1');
        expect(handle).not.toBeNull();
        expect(handle?.key).toBe('order:1');
        expect(typeof handle?.token).toBe('string');
        // default ttl 30s from the injected clock at 1_000ms.
        expect(handle?.expiresAt?.getTime()).toBe(1_000 + 30_000);
        expect(collection.store.has('order:1')).toBe(true);
    });

    it('returns null when the lock is already held (duplicate _id)', async () => {
        const first = await provider.acquire('k');
        const second = await provider.acquire('k');
        expect(first).not.toBeNull();
        expect(second).toBeNull();
    });

    it('honors a per-acquire ttlMs', async () => {
        const handle = await provider.acquire('k', { ttlMs: 5_000 });
        expect(handle?.expiresAt?.getTime()).toBe(1_000 + 5_000);
    });

    it('re-acquires once the previous lock has expired', async () => {
        await provider.acquire('k', { ttlMs: 1_000 });
        expect(await provider.acquire('k')).toBeNull(); // still held

        clock.advance(1_001); // expiresAt now in the past
        expect(await provider.acquire('k')).not.toBeNull();
    });

    it('issues a distinct fencing token per acquisition', async () => {
        const a = await provider.acquire('a');
        const b = await provider.acquire('b');
        expect(a?.token).not.toBe(b?.token);
    });

    it('honors a custom defaultTtlMs', async () => {
        const collection = new FakeMongoLockCollection();
        const db = new FakeMongoLockDatabase(collection);
        const clk = new FakeClock(0);
        const custom = new MongoLockProvider(db, { defaultTtlMs: 1_234, clock: clk });
        const handle = await custom.acquire('k');
        expect(handle?.expiresAt?.getTime()).toBe(1_234);
    });

    it('wraps a non-duplicate backend failure in a StorageError', async () => {
        collection.failUpdate = true;
        await expect(provider.acquire('k')).rejects.toBeInstanceOf(StorageError);
        await provider.acquire('k').catch((error: unknown) => {
            if (error instanceof StorageError) {
                expect(error.metadata).toMatchObject({ key: 'k', operation: 'acquire' });
                expect(error.cause).toBeInstanceOf(Error);
            }
        });
    });
});

describe('MongoLockProvider.release', () => {
    let provider: MongoLockProvider;
    let collection: FakeMongoLockCollection;

    beforeEach(() => {
        ({ provider, collection } = setup());
    });

    it('token-checked delete frees the lock so it can be re-acquired', async () => {
        const handle = await provider.acquire('k');
        expect(await provider.release(handle!)).toBe(true);
        expect(collection.store.has('k')).toBe(false);
        expect(await provider.acquire('k')).not.toBeNull();
    });

    it('does not release a lock owned by a different token', async () => {
        const handle = await provider.acquire('k');
        const released = await provider.release({ ...handle!, token: 'someone-elses-token' });
        expect(released).toBe(false);
        expect(collection.store.has('k')).toBe(true); // still held
    });

    it('returns false when the key no longer exists', async () => {
        expect(await provider.release({ key: 'gone', token: 't', expiresAt: null })).toBe(false);
    });

    it('wraps backend failures in a StorageError', async () => {
        const handle = await provider.acquire('k');
        collection.failDelete = true;
        await expect(provider.release(handle!)).rejects.toBeInstanceOf(StorageError);
        await provider.release(handle!).catch((error: unknown) => {
            if (error instanceof StorageError) {
                expect(error.metadata).toMatchObject({ key: 'k', operation: 'release' });
            }
        });
    });
});
