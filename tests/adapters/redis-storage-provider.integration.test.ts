import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Redis from 'ioredis';
import { RedisStorageProvider } from '../../src/adapters/redis/index';
import type { RedisStorageClient } from '../../src/adapters/redis/index';
import { RecordStatus } from '../../src/types/index';
import { sleep } from '../../src/utils/index';
import { makeRecord } from '../helpers/fakes';

/**
 * Integration tests against a real Redis. They only run when `REDIS_URL` is set
 * (e.g. `REDIS_URL=redis://localhost:6379 pnpm test`), and are skipped
 * otherwise so CI stays green without a Redis service. Requires Redis 6.0+ for
 * `SET ... KEEPTTL`.
 */
const REDIS_URL = process.env.REDIS_URL;
const describeRedis = REDIS_URL ? describe : describe.skip;

describeRedis('RedisStorageProvider (integration)', () => {
    const keyPrefix = 'idemguard:itest:rec:';
    let client: Redis;
    let storage: RedisStorageProvider;

    beforeAll(() => {
        client = new Redis(REDIS_URL ?? '');
        storage = new RedisStorageProvider(client satisfies RedisStorageClient, { keyPrefix });
    });

    afterAll(async () => {
        await client.quit();
    });

    beforeEach(async () => {
        const keys = await client.keys(`${keyPrefix}*`);
        if (keys.length > 0) {
            await client.del(...keys);
        }
    });

    it('round-trips a record through save and get (Dates revived)', async () => {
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
        expect(fetched?.createdAt).toEqual(new Date(1_000));
    });

    it('applies a native PX expiry so the record is reaped automatically', async () => {
        await storage.saveRecord(makeRecord({ key: 'short', expiresAt: new Date(Date.now() + 200) }));
        expect(await storage.getRecord('short')).not.toBeNull();

        await sleep(350);
        expect(await storage.getRecord('short')).toBeNull();
    });

    it('preserves the expiry across an update (KEEPTTL) and applies a fenced update', async () => {
        await storage.saveRecord(
            makeRecord({
                key: 'k',
                status: RecordStatus.PROCESSING,
                lockToken: 'tok-1',
                expiresAt: new Date(Date.now() + 3_600_000),
            }),
        );
        const updated = await storage.updateRecord(
            'k',
            { status: RecordStatus.COMPLETED, response: { items: [] } },
            { expectedLockToken: 'tok-1' },
        );
        expect(updated?.status).toBe(RecordStatus.COMPLETED);
        // Arbitrary payloads (including empty arrays) survive intact.
        expect(updated?.response).toEqual({ items: [] });

        const pttl = await client.pttl(`${keyPrefix}k`);
        expect(pttl).toBeGreaterThan(0); // KEEPTTL kept the original window
    });

    it('refuses a fenced update when the lock token differs', async () => {
        await storage.saveRecord(
            makeRecord({
                key: 'k',
                status: RecordStatus.PROCESSING,
                lockToken: 'tok-2',
                expiresAt: new Date(Date.now() + 3_600_000),
            }),
        );
        const updated = await storage.updateRecord(
            'k',
            { status: RecordStatus.COMPLETED, response: 'stale' },
            { expectedLockToken: 'tok-1' },
        );
        expect(updated).toBeNull();
        expect((await storage.getRecord('k'))?.status).toBe(RecordStatus.PROCESSING);
    });

    it('deletes records and reports prior existence', async () => {
        await storage.saveRecord(makeRecord({ key: 'k', expiresAt: new Date(Date.now() + 3_600_000) }));
        expect(await storage.deleteRecord('k')).toBe(true);
        expect(await storage.deleteRecord('k')).toBe(false);
    });
});
