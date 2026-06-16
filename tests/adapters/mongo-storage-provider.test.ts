import { describe, it, expect, beforeEach } from 'vitest';
import { MongoStorageProvider } from '../../src/adapters/mongo/index';
import type {
    MongoDatabase,
    MongoRecordCollection,
    MongoRecordDocument,
    MongoDeleteResult,
    MongoCreateIndexOptions,
} from '../../src/adapters/mongo/index';
import { RecordStatus } from '../../src/types/index';
import { StorageError } from '../../src/errors/index';
import { makeRecord } from '../helpers/fakes';

interface IndexCall {
    spec: Record<string, 1 | -1>;
    options: MongoCreateIndexOptions | undefined;
}

/** In-memory collection emulating the driver semantics used by the provider. */
class FakeMongoCollection implements MongoRecordCollection {
    readonly store = new Map<string, MongoRecordDocument>();
    readonly indexCalls: IndexCall[] = [];
    failFindOne = false;
    failInsert = false;
    failUpdate = false;
    failDelete = false;
    failIndex = false;

    findOne(filter: { key: string }): Promise<MongoRecordDocument | null> {
        if (this.failFindOne) {
            return Promise.reject(new Error('mongo unavailable'));
        }
        return Promise.resolve(this.store.get(filter.key) ?? null);
    }

    insertOne(doc: MongoRecordDocument): Promise<unknown> {
        if (this.failInsert) {
            return Promise.reject(new Error('mongo unavailable'));
        }
        if (this.store.has(doc.key)) {
            return Promise.reject(Object.assign(new Error('E11000 duplicate key error'), { code: 11000 }));
        }
        this.store.set(doc.key, { ...doc });
        return Promise.resolve({ acknowledged: true });
    }

    findOneAndUpdate(
        filter: { key: string; lockToken?: string },
        update: { $set: Partial<MongoRecordDocument> },
    ): Promise<MongoRecordDocument | null> {
        if (this.failUpdate) {
            return Promise.reject(new Error('mongo unavailable'));
        }
        const existing = this.store.get(filter.key);
        if (!existing) {
            return Promise.resolve(null);
        }
        // Driver semantics: every filter field must match the document.
        if ('lockToken' in filter && existing.lockToken !== filter.lockToken) {
            return Promise.resolve(null);
        }
        const merged: MongoRecordDocument = { ...existing, ...update.$set };
        this.store.set(filter.key, merged);
        return Promise.resolve(merged);
    }

    deleteOne(filter: { key: string }): Promise<MongoDeleteResult> {
        if (this.failDelete) {
            return Promise.reject(new Error('mongo unavailable'));
        }
        return Promise.resolve({ deletedCount: this.store.delete(filter.key) ? 1 : 0 });
    }

    createIndex(spec: Record<string, 1 | -1>, options?: MongoCreateIndexOptions): Promise<string> {
        if (this.failIndex) {
            return Promise.reject(new Error('mongo unavailable'));
        }
        this.indexCalls.push({ spec, options });
        return Promise.resolve(options?.name ?? 'idx');
    }
}

class FakeMongoDatabase implements MongoDatabase {
    readonly requestedNames: string[] = [];
    constructor(private readonly coll: FakeMongoCollection) {}
    collection(name: string): MongoRecordCollection {
        this.requestedNames.push(name);
        return this.coll;
    }
}

function setup(): {
    provider: MongoStorageProvider;
    collection: FakeMongoCollection;
    db: FakeMongoDatabase;
} {
    const collection = new FakeMongoCollection();
    const db = new FakeMongoDatabase(collection);
    const provider = new MongoStorageProvider(db);
    return { provider, collection, db };
}

describe('MongoStorageProvider — construction & indexes', () => {
    it('uses the idemguard_records collection by default', () => {
        const { db } = setup();
        expect(db.requestedNames).toEqual(['idemguard_records']);
    });

    it('honors a custom collection name', () => {
        const collection = new FakeMongoCollection();
        const db = new FakeMongoDatabase(collection);
        new MongoStorageProvider(db, { collectionName: 'custom_records' });
        expect(db.requestedNames).toEqual(['custom_records']);
    });

    it('ensureIndexes creates a unique key index and a TTL expiresAt index', async () => {
        const { provider, collection } = setup();
        await provider.ensureIndexes();

        expect(collection.indexCalls).toContainEqual({
            spec: { key: 1 },
            options: { unique: true, name: 'idemguard_key_unique' },
        });
        expect(collection.indexCalls).toContainEqual({
            spec: { expiresAt: 1 },
            options: { expireAfterSeconds: 0, name: 'idemguard_expiresAt_ttl' },
        });
    });

    it('wraps index creation failures in a StorageError', async () => {
        const { provider, collection } = setup();
        collection.failIndex = true;
        await expect(provider.ensureIndexes()).rejects.toBeInstanceOf(StorageError);
    });
});

describe('MongoStorageProvider — CRUD', () => {
    let provider: MongoStorageProvider;
    let collection: FakeMongoCollection;

    beforeEach(() => {
        ({ provider, collection } = setup());
    });

    it('saveRecord then getRecord round-trips every field', async () => {
        const record = makeRecord<{ amount: number }>({
            key: 'k',
            fingerprint: 'fp',
            status: RecordStatus.COMPLETED,
            response: { amount: 100 },
            createdAt: new Date(1_000),
            updatedAt: new Date(2_000),
            expiresAt: new Date(9_000),
        });
        await provider.saveRecord(record);

        const fetched = await provider.getRecord<{ amount: number }>('k');
        expect(fetched).toEqual(record);
    });

    it('omits response/error for a PROCESSING record', async () => {
        await provider.saveRecord(makeRecord({ key: 'k', status: RecordStatus.PROCESSING }));
        const fetched = await provider.getRecord('k');
        expect(fetched?.status).toBe(RecordStatus.PROCESSING);
        expect(fetched && 'response' in fetched).toBe(false);
        expect(fetched && 'error' in fetched).toBe(false);
    });

    it('round-trips a stored error and a null expiry', async () => {
        await provider.saveRecord(
            makeRecord({
                key: 'k',
                status: RecordStatus.FAILED,
                error: { name: 'Error', message: 'boom' },
                expiresAt: null,
            }),
        );
        const fetched = await provider.getRecord('k');
        expect(fetched?.error).toEqual({ name: 'Error', message: 'boom' });
        expect(fetched?.expiresAt).toBeNull();
    });

    it('getRecord returns null when absent', async () => {
        expect(await provider.getRecord('missing')).toBeNull();
    });

    it('saveRecord rejects a duplicate key (unique index) with StorageError', async () => {
        await provider.saveRecord(makeRecord({ key: 'k' }));
        await expect(provider.saveRecord(makeRecord({ key: 'k' }))).rejects.toBeInstanceOf(StorageError);
    });

    it('updateRecord patches mutable fields and returns the updated record', async () => {
        await provider.saveRecord(makeRecord({ key: 'k', status: RecordStatus.PROCESSING }));
        const updated = await provider.updateRecord('k', {
            status: RecordStatus.COMPLETED,
            response: { ok: true },
            updatedAt: new Date(5_000),
        });
        expect(updated?.status).toBe(RecordStatus.COMPLETED);
        expect(updated?.response).toEqual({ ok: true });
        expect(updated?.updatedAt).toEqual(new Date(5_000));
    });

    it('updateRecord can clear the expiry', async () => {
        await provider.saveRecord(makeRecord({ key: 'k', expiresAt: new Date(9_000) }));
        const updated = await provider.updateRecord('k', { expiresAt: null });
        expect(updated?.expiresAt).toBeNull();
    });

    it('updateRecord returns null for an unknown key', async () => {
        expect(await provider.updateRecord('nope', { status: RecordStatus.FAILED })).toBeNull();
    });

    it('round-trips the lock token', async () => {
        await provider.saveRecord(makeRecord({ key: 'k', lockToken: 'tok-1' }));
        const fetched = await provider.getRecord('k');
        expect(fetched?.lockToken).toBe('tok-1');
    });

    it('updateRecord applies a fenced update when the lock token matches', async () => {
        await provider.saveRecord(makeRecord({ key: 'k', status: RecordStatus.PROCESSING, lockToken: 'tok-1' }));
        const updated = await provider.updateRecord(
            'k',
            { status: RecordStatus.COMPLETED, response: 'ok' },
            { expectedLockToken: 'tok-1' },
        );
        expect(updated?.status).toBe(RecordStatus.COMPLETED);
    });

    it('updateRecord refuses a fenced update when the lock token differs', async () => {
        await provider.saveRecord(makeRecord({ key: 'k', status: RecordStatus.PROCESSING, lockToken: 'tok-2' }));
        const updated = await provider.updateRecord(
            'k',
            { status: RecordStatus.COMPLETED, response: 'stale' },
            { expectedLockToken: 'tok-1' },
        );
        expect(updated).toBeNull();
        // The record is untouched.
        const current = await provider.getRecord('k');
        expect(current?.status).toBe(RecordStatus.PROCESSING);
    });

    it('deleteRecord reports whether a record existed', async () => {
        await provider.saveRecord(makeRecord({ key: 'k' }));
        expect(await provider.deleteRecord('k')).toBe(true);
        expect(await provider.deleteRecord('k')).toBe(false);
    });

    it('wraps backend failures in a StorageError with operation metadata', async () => {
        collection.failFindOne = true;
        await provider.getRecord('k').catch((error: unknown) => {
            expect(error).toBeInstanceOf(StorageError);
            if (error instanceof StorageError) {
                expect(error.metadata).toMatchObject({ key: 'k', operation: 'getRecord' });
                expect(error.cause).toBeInstanceOf(Error);
            }
        });

        collection.failUpdate = true;
        await expect(provider.updateRecord('k', {})).rejects.toBeInstanceOf(StorageError);

        collection.failDelete = true;
        await expect(provider.deleteRecord('k')).rejects.toBeInstanceOf(StorageError);

        collection.failInsert = true;
        await expect(provider.saveRecord(makeRecord({ key: 'x' }))).rejects.toBeInstanceOf(StorageError);
    });
});
