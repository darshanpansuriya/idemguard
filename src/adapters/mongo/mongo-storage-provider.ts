import type { IdempotencyRecord, RecordStatus, SerializedError } from '../../types/index';
import type { RecordUpdate, StorageProvider, UpdateRecordOptions } from '../../providers/index';
import { StorageError } from '../../errors/index';

/** The persisted shape of a record in the `idemguard_records` collection. */
export interface MongoRecordDocument {
    key: string;
    fingerprint: string;
    status: RecordStatus;
    /** Fencing token of the lock held by the execution that created the record. */
    lockToken?: string;
    response?: unknown;
    error?: SerializedError;
    createdAt: Date;
    updatedAt: Date;
    /** TTL anchor. `null` (or absent) means the document never auto-expires. */
    expiresAt: Date | null;
}

/** Result of a delete operation (subset of the driver's `DeleteResult`). */
export interface MongoDeleteResult {
    deletedCount?: number;
}

/** Options accepted by `createIndex` (subset of the driver's `CreateIndexesOptions`). */
export interface MongoCreateIndexOptions {
    unique?: boolean;
    expireAfterSeconds?: number;
    name?: string;
}

/**
 * The minimal collection surface {@link MongoStorageProvider} depends on. The
 * official driver's `Collection` satisfies this structurally, so the provider
 * never imports `mongodb` at runtime.
 */
export interface MongoRecordCollection {
    findOne(filter: { key: string }): Promise<MongoRecordDocument | null>;
    insertOne(doc: MongoRecordDocument): Promise<unknown>;
    findOneAndUpdate(
        filter: { key: string; lockToken?: string },
        update: { $set: Partial<MongoRecordDocument> },
        options: { returnDocument: 'after' },
    ): Promise<MongoRecordDocument | null>;
    deleteOne(filter: { key: string }): Promise<MongoDeleteResult>;
    createIndex(spec: Record<string, 1 | -1>, options?: MongoCreateIndexOptions): Promise<string>;
}

/** The minimal database surface needed to obtain the records collection. */
export interface MongoDatabase {
    collection(name: string): MongoRecordCollection;
}

/** Options for {@link MongoStorageProvider}. */
export interface MongoStorageProviderOptions {
    /** Collection name. Defaults to `"idemguard_records"`. */
    collectionName?: string;
}

const DEFAULT_COLLECTION = 'idemguard_records';

/**
 * MongoDB-backed {@link StorageProvider} using the official driver.
 *
 * Records live in the `idemguard_records` collection with two indexes (created
 * by {@link MongoStorageProvider.ensureIndexes}): a **unique** index on `key`
 * for at-most-once identity, and a **TTL** index on `expiresAt` so expired
 * records are reaped automatically by MongoDB.
 *
 * @example
 * ```ts
 * import { MongoClient } from 'mongodb';
 * const client = await MongoClient.connect(process.env.MONGODB_URL);
 * const storage = new MongoStorageProvider(client.db('app'));
 * await storage.ensureIndexes();
 * ```
 */
export class MongoStorageProvider implements StorageProvider {
    private readonly collection: MongoRecordCollection;

    constructor(db: MongoDatabase, options: MongoStorageProviderOptions = {}) {
        this.collection = db.collection(options.collectionName ?? DEFAULT_COLLECTION);
    }

    /**
     * Create the `key` (unique) and `expiresAt` (TTL) indexes. Idempotent —
     * safe to call on every startup.
     */
    async ensureIndexes(): Promise<void> {
        try {
            await this.collection.createIndex({ key: 1 }, { unique: true, name: 'idemguard_key_unique' });
            await this.collection.createIndex(
                { expiresAt: 1 },
                { expireAfterSeconds: 0, name: 'idemguard_expiresAt_ttl' },
            );
        } catch (cause) {
            throw new StorageError('Failed to ensure IdemGuard indexes.', {
                cause,
                metadata: { operation: 'ensureIndexes' },
            });
        }
    }

    async getRecord<TResponse = unknown>(key: string): Promise<IdempotencyRecord<TResponse> | null> {
        let doc: MongoRecordDocument | null;
        try {
            doc = await this.collection.findOne({ key });
        } catch (cause) {
            throw this.storageError('getRecord', key, cause);
        }
        return doc ? this.toRecord<TResponse>(doc) : null;
    }

    async saveRecord<TResponse = unknown>(record: IdempotencyRecord<TResponse>): Promise<void> {
        const doc: MongoRecordDocument = {
            key: record.key,
            fingerprint: record.fingerprint,
            status: record.status,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
            expiresAt: record.expiresAt,
        };
        if (record.lockToken !== undefined) {
            doc.lockToken = record.lockToken;
        }
        if (record.response !== undefined) {
            doc.response = record.response;
        }
        if (record.error !== undefined) {
            doc.error = record.error;
        }
        try {
            await this.collection.insertOne(doc);
        } catch (cause) {
            throw this.storageError('saveRecord', record.key, cause);
        }
    }

    async updateRecord<TResponse = unknown>(
        key: string,
        update: RecordUpdate<TResponse>,
        options?: UpdateRecordOptions,
    ): Promise<IdempotencyRecord<TResponse> | null> {
        const set: Partial<MongoRecordDocument> = {};
        if (update.status !== undefined) {
            set.status = update.status;
        }
        if (update.response !== undefined) {
            set.response = update.response;
        }
        if (update.error !== undefined) {
            set.error = update.error;
        }
        if (update.updatedAt !== undefined) {
            set.updatedAt = update.updatedAt;
        }
        if (update.expiresAt !== undefined) {
            set.expiresAt = update.expiresAt;
        }

        // The fencing condition rides in the filter, so check-and-update is a
        // single atomic findOneAndUpdate — a stale execution whose token no
        // longer matches updates nothing and gets `null` back.
        const filter: { key: string; lockToken?: string } =
            options?.expectedLockToken !== undefined ? { key, lockToken: options.expectedLockToken } : { key };

        let doc: MongoRecordDocument | null;
        try {
            doc = await this.collection.findOneAndUpdate(filter, { $set: set }, { returnDocument: 'after' });
        } catch (cause) {
            throw this.storageError('updateRecord', key, cause);
        }
        return doc ? this.toRecord<TResponse>(doc) : null;
    }

    async deleteRecord(key: string): Promise<boolean> {
        try {
            const result = await this.collection.deleteOne({ key });
            return (result.deletedCount ?? 0) > 0;
        } catch (cause) {
            throw this.storageError('deleteRecord', key, cause);
        }
    }

    /** Map a persisted document back to a domain record. */
    private toRecord<TResponse>(doc: MongoRecordDocument): IdempotencyRecord<TResponse> {
        const record: IdempotencyRecord<TResponse> = {
            key: doc.key,
            fingerprint: doc.fingerprint,
            status: doc.status,
            createdAt: doc.createdAt,
            updatedAt: doc.updatedAt,
            expiresAt: doc.expiresAt ?? null,
        };
        if (doc.lockToken !== undefined) {
            record.lockToken = doc.lockToken;
        }
        if (doc.response !== undefined) {
            record.response = doc.response as TResponse;
        }
        if (doc.error !== undefined) {
            record.error = doc.error;
        }
        return record;
    }

    private storageError(operation: string, key: string, cause: unknown): StorageError {
        return new StorageError(`MongoDB storage operation "${operation}" failed.`, {
            cause,
            metadata: { key, operation },
        });
    }
}
