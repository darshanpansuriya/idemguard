import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Redis from 'ioredis';
import { RedisLockProvider } from '../../src/adapters/redis/index';
import type { RedisLockClient } from '../../src/adapters/redis/index';
import { sleep } from '../../src/utils/index';

/**
 * Integration tests against a real Redis. They only run when `REDIS_URL` is set
 * (e.g. `REDIS_URL=redis://localhost:6379 pnpm test`), and are skipped
 * otherwise so CI stays green without a Redis service.
 *
 * The same provider works against Sentinel (`new Redis({ sentinels, name })`)
 * and Cluster (`new Redis.Cluster(nodes)`) connections — only the client
 * construction differs.
 */
const REDIS_URL = process.env.REDIS_URL;
const describeRedis = REDIS_URL ? describe : describe.skip;

describeRedis('RedisLockProvider (integration)', () => {
    const keyPrefix = 'idemguard:itest:lock:';
    let client: Redis;
    let lock: RedisLockProvider;

    beforeAll(() => {
        client = new Redis(REDIS_URL ?? '');
        lock = new RedisLockProvider(client satisfies RedisLockClient, {
            keyPrefix,
            defaultTtlMs: 2_000,
        });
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

    it('acquires a lock and writes a key with a PX expiry', async () => {
        const handle = await lock.acquire('k');
        expect(handle).not.toBeNull();

        const pttl = await client.pttl(`${keyPrefix}k`);
        expect(pttl).toBeGreaterThan(0);
        expect(pttl).toBeLessThanOrEqual(2_000);

        const stored = await client.get(`${keyPrefix}k`);
        expect(stored).toBe(handle?.token);
    });

    it('refuses a concurrent acquire while held', async () => {
        const first = await lock.acquire('k');
        const second = await lock.acquire('k');
        expect(first).not.toBeNull();
        expect(second).toBeNull();
    });

    it('releases only when the token matches', async () => {
        const handle = await lock.acquire('k');

        const wrong = await lock.release({ key: 'k', token: 'not-mine', expiresAt: null });
        expect(wrong).toBe(false);
        expect(await client.exists(`${keyPrefix}k`)).toBe(1); // still held

        const right = await lock.release(handle!);
        expect(right).toBe(true);
        expect(await client.exists(`${keyPrefix}k`)).toBe(0);
    });

    it('auto-expires via PX so a crashed holder cannot deadlock', async () => {
        const first = await lock.acquire('k', { ttlMs: 200 });
        expect(first).not.toBeNull();
        expect(await lock.acquire('k')).toBeNull();

        await sleep(350);
        const afterExpiry = await lock.acquire('k');
        expect(afterExpiry).not.toBeNull();
    });
});
