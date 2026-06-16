import { describe, it, expect, beforeEach } from 'vitest';
import { RedisLockProvider } from '../../src/adapters/redis/index';
import type { RedisLockClient } from '../../src/adapters/redis/index';
import { StorageError } from '../../src/errors/index';

interface SetCall {
    key: string;
    value: string;
    nx: string;
    px: string;
    ttl: number;
}

interface EvalCall {
    script: string;
    numkeys: number;
    args: (string | number)[];
}

/** In-memory Redis double implementing the exact NX/PX + Lua semantics used. */
class FakeRedis implements RedisLockClient {
    readonly store = new Map<string, { value: string; expireAt: number }>();
    clock = 0;
    readonly setCalls: SetCall[] = [];
    readonly evalCalls: EvalCall[] = [];
    failSet = false;
    failEval = false;

    set(key: string, value: string, px: 'PX', ttlMs: number, nx: 'NX'): Promise<'OK' | null> {
        this.setCalls.push({ key, value, nx, px, ttl: ttlMs });
        if (this.failSet) {
            return Promise.reject(new Error('redis unavailable'));
        }
        const existing = this.store.get(key);
        if (existing && existing.expireAt > this.clock) {
            return Promise.resolve(null); // NX: key already present and live
        }
        this.store.set(key, { value, expireAt: this.clock + ttlMs });
        return Promise.resolve('OK');
    }

    eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown> {
        this.evalCalls.push({ script, numkeys, args });
        if (this.failEval) {
            return Promise.reject(new Error('redis unavailable'));
        }
        const key = String(args[0]);
        const token = String(args[1]);
        const existing = this.store.get(key);
        if (existing?.value === token && existing.expireAt > this.clock) {
            this.store.delete(key);
            return Promise.resolve(1);
        }
        return Promise.resolve(0);
    }

    advance(ms: number): void {
        this.clock += ms;
    }
}

describe('RedisLockProvider.acquire', () => {
    let redis: FakeRedis;
    let lock: RedisLockProvider;

    beforeEach(() => {
        redis = new FakeRedis();
        lock = new RedisLockProvider(redis);
    });

    it('acquires with a single SET ... NX PX call and returns a handle', async () => {
        const handle = await lock.acquire('order:1');

        expect(handle).not.toBeNull();
        expect(handle?.key).toBe('order:1');
        expect(typeof handle?.token).toBe('string');
        expect(handle?.expiresAt).toBeInstanceOf(Date);

        expect(redis.setCalls).toHaveLength(1);
        const call = redis.setCalls[0];
        expect(call?.nx).toBe('NX');
        expect(call?.px).toBe('PX');
        expect(call?.key).toBe('idemguard:lock:order:1');
        expect(call?.ttl).toBe(30_000); // default
    });

    it('never reads before writing (no GET-then-SET)', async () => {
        await lock.acquire('k');
        expect(redis.evalCalls).toHaveLength(0); // acquisition uses only SET
        expect(redis.setCalls).toHaveLength(1);
    });

    it('returns null when the lock is already held', async () => {
        const first = await lock.acquire('k');
        const second = await lock.acquire('k');

        expect(first).not.toBeNull();
        expect(second).toBeNull();
        expect(redis.setCalls).toHaveLength(2);
    });

    it('honors a per-acquire ttlMs', async () => {
        await lock.acquire('k', { ttlMs: 5_000 });
        expect(redis.setCalls[0]?.ttl).toBe(5_000);
    });

    it('honors custom keyPrefix and defaultTtlMs options', async () => {
        const custom = new RedisLockProvider(redis, { keyPrefix: 'app:locks:', defaultTtlMs: 1_234 });
        await custom.acquire('k');
        expect(redis.setCalls[0]?.key).toBe('app:locks:k');
        expect(redis.setCalls[0]?.ttl).toBe(1_234);
    });

    it('re-acquires once the previous lock has expired', async () => {
        await lock.acquire('k', { ttlMs: 1_000 });
        expect(await lock.acquire('k')).toBeNull(); // still held

        redis.advance(1_500); // PX window elapses
        expect(await lock.acquire('k')).not.toBeNull();
    });

    it('issues a distinct fencing token per acquisition', async () => {
        const a = await lock.acquire('a');
        const b = await lock.acquire('b');
        expect(a?.token).not.toBe(b?.token);
    });

    it('wraps backend failures in a StorageError', async () => {
        redis.failSet = true;
        await expect(lock.acquire('k')).rejects.toBeInstanceOf(StorageError);
        await lock.acquire('k').catch((error: unknown) => {
            if (error instanceof StorageError) {
                expect(error.metadata).toMatchObject({ key: 'k', operation: 'acquire' });
                expect(error.cause).toBeInstanceOf(Error);
            }
        });
    });
});

describe('RedisLockProvider.release', () => {
    let redis: FakeRedis;
    let lock: RedisLockProvider;

    beforeEach(() => {
        redis = new FakeRedis();
        lock = new RedisLockProvider(redis);
    });

    it('atomically compare-and-deletes via a Lua script (GET then DEL)', async () => {
        const handle = await lock.acquire('k');
        const released = await lock.release(handle!);

        expect(released).toBe(true);
        expect(redis.store.has('idemguard:lock:k')).toBe(false);

        expect(redis.evalCalls).toHaveLength(1);
        const call = redis.evalCalls[0];
        expect(call?.numkeys).toBe(1);
        expect(call?.script).toContain('GET');
        expect(call?.script).toContain('DEL');
        expect(call?.args).toEqual(['idemguard:lock:k', handle?.token]);
    });

    it('frees the lock so it can be re-acquired', async () => {
        const handle = await lock.acquire('k');
        await lock.release(handle!);
        expect(await lock.acquire('k')).not.toBeNull();
    });

    it('does not release a lock owned by a different token', async () => {
        const handle = await lock.acquire('k');
        const released = await lock.release({ ...handle!, token: 'someone-elses-token' });

        expect(released).toBe(false);
        expect(redis.store.has('idemguard:lock:k')).toBe(true); // still held
    });

    it('returns false when the key no longer exists', async () => {
        const released = await lock.release({ key: 'gone', token: 't', expiresAt: null });
        expect(released).toBe(false);
    });

    it('wraps backend failures in a StorageError', async () => {
        const handle = await lock.acquire('k');
        redis.failEval = true;
        await expect(lock.release(handle!)).rejects.toBeInstanceOf(StorageError);
        await lock.release(handle!).catch((error: unknown) => {
            if (error instanceof StorageError) {
                expect(error.metadata).toMatchObject({ key: 'k', operation: 'release' });
            }
        });
    });
});

describe('RedisLockProvider — topology independence', () => {
    it('depends only on set + eval, so any standalone/Sentinel/Cluster client works', async () => {
        const minimal: RedisLockClient = {
            set: () => Promise.resolve('OK'),
            eval: () => Promise.resolve(1),
        };
        const lock = new RedisLockProvider(minimal);

        expect(await lock.acquire('k')).not.toBeNull();
        expect(await lock.release({ key: 'k', token: 't', expiresAt: null })).toBe(true);
    });
});

describe('RedisLockProvider — EVALSHA script caching', () => {
    interface ShaCall {
        sha: string;
        args: (string | number)[];
    }

    it('prefers evalsha when the client supports it (no script body on the wire)', async () => {
        const shaCalls: ShaCall[] = [];
        let evalCalls = 0;
        const client: RedisLockClient = {
            set: () => Promise.resolve('OK'),
            eval: () => {
                evalCalls += 1;
                return Promise.resolve(1);
            },
            evalsha: (sha, _numkeys, ...args) => {
                shaCalls.push({ sha, args });
                return Promise.resolve(1);
            },
        };
        const lock = new RedisLockProvider(client);

        const released = await lock.release({ key: 'k', token: 'tok', expiresAt: null });

        expect(released).toBe(true);
        expect(evalCalls).toBe(0);
        expect(shaCalls).toHaveLength(1);
        expect(shaCalls[0]?.sha).toMatch(/^[0-9a-f]{40}$/);
        expect(shaCalls[0]?.args).toEqual(['idemguard:lock:k', 'tok']);
    });

    it('falls back to eval when the server reports NOSCRIPT', async () => {
        let evalCalls = 0;
        const client: RedisLockClient = {
            set: () => Promise.resolve('OK'),
            eval: () => {
                evalCalls += 1;
                return Promise.resolve(1);
            },
            evalsha: () => Promise.reject(new Error('NOSCRIPT No matching script.')),
        };
        const lock = new RedisLockProvider(client);

        expect(await lock.release({ key: 'k', token: 'tok', expiresAt: null })).toBe(true);
        expect(evalCalls).toBe(1);
    });

    it('wraps a non-NOSCRIPT evalsha failure in a StorageError (no silent fallback)', async () => {
        const client: RedisLockClient = {
            set: () => Promise.resolve('OK'),
            eval: () => Promise.resolve(1),
            evalsha: () => Promise.reject(new Error('READONLY You cannot write against a replica.')),
        };
        const lock = new RedisLockProvider(client);

        await expect(lock.release({ key: 'k', token: 'tok', expiresAt: null })).rejects.toBeInstanceOf(StorageError);
    });
});
