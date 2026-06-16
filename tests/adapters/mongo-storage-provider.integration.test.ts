import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { MongoClient } from 'mongodb';
import type { Collection, Db, Document } from 'mongodb';
import { MongoStorageProvider } from '../../src/adapters/mongo/index';
import type { MongoDatabase } from '../../src/adapters/mongo/index';
import { RecordStatus } from '../../src/types/index';
import { StorageError } from '../../src/errors/index';
import { makeRecord } from '../helpers/fakes';

/**
 * Integration tests against a real MongoDB. They run only when `MONGODB_URL` is
 * set (e.g. `MONGODB_URL=mongodb://localhost:27017 pnpm test`) and are skipped
 * otherwise, so CI stays green without a Mongo service.
 */
const MONGODB_URL = process.env.MONGODB_URL;
const describeMongo = MONGODB_URL ? describe : describe.skip;

interface IndexInfo {
    key: Record<string, unknown>;
    name?: string;
    unique?: boolean;
    expireAfterSeconds?: number;
}

describeMongo('MongoStorageProvider (integration)', () => {
    const dbName = 'idemguard_itest';
    let client: MongoClient;
    let db: Db;
    let collection: Collection<Document>;
    let storage: MongoStorageProvider;

    beforeAll(async () => {
        client = new MongoClient(MONGODB_URL ?? '');
        await client.connect();
        db = client.db(dbName);
        storage = new MongoStorageProvider(db as unknown as MongoDatabase);
        await storage.ensureIndexes();
        collection = db.collection('idemguard_records');
    });

    afterAll(async () => {
        await db.dropDatabase();
        await client.close();
    });

    beforeEach(async () => {
        await collection.deleteMany({});
    });

    it('creates a unique key index and a TTL expiresAt index', async () => {
        const indexes = (await collection.indexes()) as unknown as IndexInfo[];

        expect(indexes.some((i) => i.unique === true && 'key' in i.key)).toBe(true);
        expect(indexes.some((i) => i.expireAfterSeconds === 0 && 'expiresAt' in i.key)).toBe(true);
    });

    it('round-trips a record through save and get', async () => {
        const record = makeRecord<{ amount: number }>({
            key: 'order:1',
            fingerprint: 'fp',
            status: RecordStatus.COMPLETED,
            response: { amount: 100 },
            createdAt: new Date(1_000),
            updatedAt: new Date(2_000),
            expiresAt: new Date(Date.now() + 3_600_000),
        });
        await storage.saveRecord(record);

        const fetched = await storage.getRecord<{ amount: number }>('order:1');
        expect(fetched?.status).toBe(RecordStatus.COMPLETED);
        expect(fetched?.response).toEqual({ amount: 100 });
        expect(fetched?.fingerprint).toBe('fp');
    });

    it('returns null for an unknown key', async () => {
        expect(await storage.getRecord('nope')).toBeNull();
    });

    it('enforces the unique key index on duplicate save', async () => {
        await storage.saveRecord(makeRecord({ key: 'dup' }));
        await expect(storage.saveRecord(makeRecord({ key: 'dup' }))).rejects.toBeInstanceOf(StorageError);
    });

    it('updates mutable fields and returns the updated record', async () => {
        await storage.saveRecord(makeRecord({ key: 'k', status: RecordStatus.PROCESSING }));
        const updated = await storage.updateRecord('k', {
            status: RecordStatus.COMPLETED,
            response: { ok: true },
            updatedAt: new Date(),
        });
        expect(updated?.status).toBe(RecordStatus.COMPLETED);
        expect(updated?.response).toEqual({ ok: true });
    });

    it('updateRecord returns null for an unknown key', async () => {
        expect(await storage.updateRecord('ghost', { status: RecordStatus.FAILED })).toBeNull();
    });

    it('deletes records and reports prior existence', async () => {
        await storage.saveRecord(makeRecord({ key: 'k' }));
        expect(await storage.deleteRecord('k')).toBe(true);
        expect(await storage.deleteRecord('k')).toBe(false);
    });
});
