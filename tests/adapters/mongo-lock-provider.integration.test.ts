import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { MongoClient } from 'mongodb';
import type { Collection, Db, Document } from 'mongodb';
import { MongoLockProvider } from '../../src/adapters/mongo/index';
import { sleep } from '../../src/utils/index';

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
    expireAfterSeconds?: number;
}

describeMongo('MongoLockProvider (integration)', () => {
    const dbName = 'idemguard_itest';
    let client: MongoClient;
    let db: Db;
    let collection: Collection<Document>;
    let lock: MongoLockProvider;

    beforeAll(async () => {
        client = new MongoClient(MONGODB_URL ?? '');
        await client.connect();
        db = client.db(dbName);
        lock = new MongoLockProvider(db);
        await lock.ensureIndexes();
        collection = db.collection('idemguard_locks');
    });

    afterAll(async () => {
        await db.dropDatabase();
        await client.close();
    });

    beforeEach(async () => {
        await collection.deleteMany({});
    });

    it('creates a TTL index on expiresAt', async () => {
        const indexes = (await collection.indexes()) as unknown as IndexInfo[];
        expect(indexes.some((i) => i.expireAfterSeconds === 0 && 'expiresAt' in i.key)).toBe(true);
    });

    it('acquires a free key and refuses a concurrent acquire while held', async () => {
        const first = await lock.acquire('k');
        const second = await lock.acquire('k');
        expect(first).not.toBeNull();
        expect(second).toBeNull();
    });

    it('releases only when the token matches', async () => {
        const handle = await lock.acquire('k');

        const wrong = await lock.release({ key: 'k', token: 'not-mine', expiresAt: null });
        expect(wrong).toBe(false);
        expect(await lock.acquire('k')).toBeNull(); // still held

        const right = await lock.release(handle!);
        expect(right).toBe(true);
        expect(await lock.acquire('k')).not.toBeNull(); // free again
    });

    it('auto-expires so a crashed holder cannot deadlock', async () => {
        const first = await lock.acquire('k', { ttlMs: 200 });
        expect(first).not.toBeNull();
        expect(await lock.acquire('k')).toBeNull();

        await sleep(350);
        const afterExpiry = await lock.acquire('k');
        expect(afterExpiry).not.toBeNull();
    });
});
