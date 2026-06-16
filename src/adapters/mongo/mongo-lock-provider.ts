import { randomUUID } from 'node:crypto';
import type { LockAcquireOptions, LockHandle, LockProvider } from '../../providers/index';
import { StorageError } from '../../errors/index';
import { SystemClock } from '../../utils/index';
import type { Clock } from '../../utils/index';

/** The persisted shape of a lock in the `idemguard_locks` collection. */
export interface MongoLockDocument {
    /** The (namespaced) key the lock guards — the document's natural identity. */
    _id: string;
    /** Fencing token issued at acquisition time. */
    token: string;
    /** When the lock auto-expires. */
    expiresAt: Date;
}

/** Result of a delete operation (subset of the driver's `DeleteResult`). */
export interface MongoLockDeleteResult {
    deletedCount?: number;
}

/** Options accepted by `createIndex` (subset of the driver's `CreateIndexesOptions`). */
export interface MongoLockCreateIndexOptions {
    expireAfterSeconds?: number;
    name?: string;
}

/**
 * The minimal collection surface {@link MongoLockProvider} depends on. The
 * official driver's `Collection` satisfies this structurally, so the provider
 * never imports `mongodb` at runtime.
 */
export interface MongoLockCollection {
    findOneAndUpdate(
        filter: { _id: string; expiresAt: { $lte: Date } },
        update: { $set: { token: string; expiresAt: Date } },
        options: { upsert: true; returnDocument: 'after' },
    ): Promise<MongoLockDocument | null>;
    deleteOne(filter: { _id: string; token: string }): Promise<MongoLockDeleteResult>;
    createIndex(spec: Record<string, 1 | -1>, options?: MongoLockCreateIndexOptions): Promise<string>;
}

/** The minimal database surface needed to obtain the locks collection. */
export interface MongoLockDatabase {
    collection(name: string): MongoLockCollection;
}

/** Options for {@link MongoLockProvider}. */
export interface MongoLockProviderOptions {
    /** Collection name. Defaults to `"idemguard_locks"`. */
    collectionName?: string;
    /**
     * TTL (ms) used when {@link LockAcquireOptions.ttlMs} is not supplied. A TTL
     * is mandatory — every lock carries an `expiresAt` so a crashed holder
     * cannot deadlock the key. Defaults to `30000`.
     */
    defaultTtlMs?: number;
    /** Optional clock (injected for deterministic time in tests). */
    clock?: Clock;
}

const DEFAULT_COLLECTION = 'idemguard_locks';

/** MongoDB raises code `11000` (E11000) on a unique-index / `_id` conflict. */
function isDuplicateKeyError(error: unknown): boolean {
    if (typeof error === 'object' && error !== null && 'code' in error) {
        if ((error as { code?: unknown }).code === 11000) {
            return true;
        }
    }
    return error instanceof Error && error.message.includes('E11000');
}

/**
 * MongoDB-backed {@link LockProvider} using the official driver.
 *
 * Each lock is a document in the `idemguard_locks` collection keyed by `_id`
 * (the guarded key). Acquisition is a single atomic `findOneAndUpdate` that
 * matches only an absent-or-expired lock and upserts ours: a live lock makes
 * the upsert collide on `_id` (duplicate key) and acquisition returns `null`.
 * Release is a token-checked `deleteOne`, so a holder only ever frees the lock
 * it still owns.
 *
 * Use it when you want a single backend for both records and locks. Note this
 * is a single-node lock (no consensus), exactly like {@link RedisLockProvider};
 * IdemGuard's fencing tokens make that sufficient for idempotency.
 *
 * @example
 * ```ts
 * import { MongoClient } from 'mongodb';
 * const client = await MongoClient.connect(process.env.MONGODB_URL);
 * const lock = new MongoLockProvider(client.db('app'));
 * await lock.ensureIndexes(); // TTL index that reaps dead lock documents
 * ```
 */
export class MongoLockProvider implements LockProvider {
    private readonly collection: MongoLockCollection;
    private readonly defaultTtlMs: number;
    private readonly clock: Clock;

    constructor(db: MongoLockDatabase, options: MongoLockProviderOptions = {}) {
        this.collection = db.collection(options.collectionName ?? DEFAULT_COLLECTION);
        this.defaultTtlMs = options.defaultTtlMs ?? 30_000;
        this.clock = options.clock ?? new SystemClock();
    }

    /**
     * Create the `expiresAt` TTL index so MongoDB reaps lock documents whose
     * holder crashed without releasing. Acquisition already treats an expired
     * lock as free, so this is defense-in-depth (and keeps the collection
     * small). Idempotent — safe to call on every startup.
     */
    async ensureIndexes(): Promise<void> {
        try {
            await this.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'idemguard_lock_ttl' });
        } catch (cause) {
            throw new StorageError('Failed to ensure IdemGuard lock indexes.', {
                cause,
                metadata: { operation: 'ensureIndexes' },
            });
        }
    }

    async acquire(key: string, options?: LockAcquireOptions): Promise<LockHandle | null> {
        const ttlMs = options?.ttlMs ?? this.defaultTtlMs;
        const now = this.clock.now();
        const expiresAt = new Date(now.getTime() + ttlMs);
        const token = randomUUID();

        try {
            // Match only an absent or already-expired lock. When one is live the
            // filter misses, the upsert tries to insert `_id: key`, and Mongo
            // rejects it with a duplicate-key error — i.e. the lock is held.
            await this.collection.findOneAndUpdate(
                { _id: key, expiresAt: { $lte: now } },
                { $set: { token, expiresAt } },
                { upsert: true, returnDocument: 'after' },
            );
        } catch (cause) {
            if (isDuplicateKeyError(cause)) {
                return null;
            }
            throw new StorageError('Failed to acquire MongoDB lock.', {
                cause,
                metadata: { key, operation: 'acquire' },
            });
        }

        return { key, token, expiresAt };
    }

    async release(handle: LockHandle): Promise<boolean> {
        try {
            // Token-checked compare-and-delete: never release a lock that has
            // expired and been re-acquired by another holder.
            const result = await this.collection.deleteOne({ _id: handle.key, token: handle.token });
            return (result.deletedCount ?? 0) > 0;
        } catch (cause) {
            throw new StorageError('Failed to release MongoDB lock.', {
                cause,
                metadata: { key: handle.key, operation: 'release' },
            });
        }
    }
}
