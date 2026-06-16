import { describe, it, expect, beforeEach } from 'vitest';
import { RedisStorageProvider } from '../../src/adapters/redis/index';
import type { RedisStorageClient } from '../../src/adapters/redis/index';
import { RecordStatus } from '../../src/types/index';
import { StorageError } from '../../src/errors/index';
import { makeRecord, FakeClock } from '../helpers/fakes';

interface Stored {
    value: string;
    /** Absolute expiry on the fake clock, or `null` for a persistent key. */
    expireAt: number | null;
}

/**
 * In-memory Redis double implementing the GET/DEL + Lua (SET PX/KEEPTTL)
 * semantics the provider relies on. It branches on the script body to tell the
 * save script (no `cjson`) from the fenced update script (uses `cjson`).
 */
class FakeRedis implements RedisStorageClient {
    readonly store = new Map<string, Stored>();
    clock = 0;
    failGet = false;
    failDel = false;
    failEval = false;

    private live(key: string): Stored | null {
        const cur = this.store.get(key);
        if (!cur) return null;
        if (cur.expireAt !== null && cur.expireAt <= this.clock) {
            this.store.delete(key);
            return null;
        }
        return cur;
    }

    get(key: string): Promise<string | null> {
        if (this.failGet) return Promise.reject(new Error('redis unavailable'));
        return Promise.resolve(this.live(key)?.value ?? null);
    }

    del(key: string): Promise<number> {
        if (this.failDel) return Promise.reject(new Error('redis unavailable'));
        return Promise.resolve(this.store.delete(key) ? 1 : 0);
    }

    eval(script: string, _numkeys: number, ...args: (string | number)[]): Promise<unknown> {
        if (this.failEval) return Promise.reject(new Error('redis unavailable'));
        const key = String(args[0]);
        if (script.includes('cjson')) {
            return Promise.resolve(this.runUpdate(key, args));
        }
        return Promise.resolve(this.runSave(key, args));
    }

    private runSave(key: string, args: (string | number)[]): string {
        const blob = String(args[1]);
        const ttl = String(args[2]);
        const ttlNum = Number(ttl);
        const expireAt = ttl === '' || !Number.isFinite(ttlNum) || ttlNum <= 0 ? null : this.clock + ttlNum;
        this.store.set(key, { value: blob, expireAt });
        return 'OK';
    }

    private runUpdate(key: string, args: (string | number)[]): number | null {
        const cur = this.live(key);
        if (!cur) return null;
        const blob = String(args[1]);
        const expectedToken = String(args[2]);
        const directive = String(args[3]);
        if (expectedToken !== '') {
            const rec = JSON.parse(cur.value) as { lockToken?: string };
            if (rec.lockToken !== expectedToken) return null;
        }
        let expireAt: number | null;
        if (directive === 'keep') {
            expireAt = cur.expireAt;
        } else if (directive === 'none') {
            expireAt = null;
        } else {
            expireAt = this.clock + Number(directive);
        }
        this.store.set(key, { value: blob, expireAt });
        return 1;
    }

    advance(ms: number): void {
        this.clock += ms;
    }
}

const PREFIX = 'idemguard:rec:';

function setup(): { provider: RedisStorageProvider; redis: FakeRedis; clock: FakeClock } {
    const redis = new FakeRedis();
    const clock = new FakeClock(0);
    const provider = new RedisStorageProvider(redis, { clock });
    return { provider, redis, clock };
}

describe('RedisStorageProvider — CRUD round-trips', () => {
    let provider: RedisStorageProvider;
    let redis: FakeRedis;

    beforeEach(() => {
        ({ provider, redis } = setup());
    });

    it('saveRecord then getRecord round-trips every field (Dates revived)', async () => {
        const record = makeRecord<{ amount: number }>({
            key: 'k',
            fingerprint: 'fp',
            status: RecordStatus.COMPLETED,
            lockToken: 'tok-1',
            response: { amount: 100 },
            createdAt: new Date(1_000),
            updatedAt: new Date(2_000),
            expiresAt: new Date(3_600_000),
        });
        await provider.saveRecord(record);

        const fetched = await provider.getRecord<{ amount: number }>('k');
        expect(fetched).toEqual(record);
        expect(fetched?.createdAt).toBeInstanceOf(Date);
        expect(fetched?.expiresAt).toBeInstanceOf(Date);
    });

    it('writes the record under the prefixed key', async () => {
        await provider.saveRecord(makeRecord({ key: 'k', expiresAt: new Date(3_600_000) }));
        expect(redis.store.has(`${PREFIX}k`)).toBe(true);
        expect(redis.store.has('k')).toBe(false);
    });

    it('omits response/error for a PROCESSING record', async () => {
        await provider.saveRecord(makeRecord({ key: 'k', status: RecordStatus.PROCESSING, expiresAt: null }));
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

    it('deleteRecord reports whether a record existed', async () => {
        await provider.saveRecord(makeRecord({ key: 'k', expiresAt: null }));
        expect(await provider.deleteRecord('k')).toBe(true);
        expect(await provider.deleteRecord('k')).toBe(false);
    });
});

describe('RedisStorageProvider — expiry (native PX)', () => {
    it('applies a PX expiry so the record vanishes after its TTL', async () => {
        const { provider, redis } = setup();
        await provider.saveRecord(makeRecord({ key: 'k', expiresAt: new Date(3_600_000) }));

        redis.advance(3_600_001);
        expect(await provider.getRecord('k')).toBeNull();
    });

    it('a null expiry persists indefinitely', async () => {
        const { provider, redis } = setup();
        await provider.saveRecord(makeRecord({ key: 'k', expiresAt: null }));

        redis.advance(10 * 24 * 60 * 60 * 1000);
        expect(await provider.getRecord('k')).not.toBeNull();
    });
});

describe('RedisStorageProvider — updateRecord', () => {
    let provider: RedisStorageProvider;
    let redis: FakeRedis;

    beforeEach(() => {
        ({ provider, redis } = setup());
    });

    it('patches mutable fields and returns the updated record', async () => {
        await provider.saveRecord(
            makeRecord({ key: 'k', status: RecordStatus.PROCESSING, expiresAt: new Date(3_600_000) }),
        );
        const updated = await provider.updateRecord('k', {
            status: RecordStatus.COMPLETED,
            response: { ok: true },
            updatedAt: new Date(5_000),
        });
        expect(updated?.status).toBe(RecordStatus.COMPLETED);
        expect(updated?.response).toEqual({ ok: true });
        expect(updated?.updatedAt).toEqual(new Date(5_000));
    });

    it('returns null for an unknown key', async () => {
        expect(await provider.updateRecord('nope', { status: RecordStatus.FAILED })).toBeNull();
    });

    it('preserves the existing PX expiry across an update (KEEPTTL)', async () => {
        await provider.saveRecord(
            makeRecord({ key: 'k', status: RecordStatus.PROCESSING, expiresAt: new Date(3_600_000) }),
        );
        await provider.updateRecord('k', { status: RecordStatus.COMPLETED, response: 'x' });

        redis.advance(1_800_000); // halfway through the original window
        expect(await provider.getRecord('k')).not.toBeNull();
        redis.advance(1_800_001); // past it
        expect(await provider.getRecord('k')).toBeNull();
    });

    it('can clear the expiry via expiresAt: null', async () => {
        await provider.saveRecord(makeRecord({ key: 'k', expiresAt: new Date(3_600_000) }));
        const updated = await provider.updateRecord('k', { expiresAt: null });
        expect(updated?.expiresAt).toBeNull();
        redis.advance(10 * 24 * 60 * 60 * 1000);
        expect(await provider.getRecord('k')).not.toBeNull();
    });

    it('does not mangle arbitrary response payloads (empty arrays survive a fenced update)', async () => {
        await provider.saveRecord(
            makeRecord({
                key: 'k',
                status: RecordStatus.PROCESSING,
                lockToken: 'tok-1',
                expiresAt: new Date(3_600_000),
            }),
        );
        const updated = await provider.updateRecord(
            'k',
            { status: RecordStatus.COMPLETED, response: { items: [], nested: { tags: [] } } },
            { expectedLockToken: 'tok-1' },
        );
        expect(updated?.response).toEqual({ items: [], nested: { tags: [] } });

        const fetched = await provider.getRecord('k');
        expect(fetched?.response).toEqual({ items: [], nested: { tags: [] } });
    });
});

describe('RedisStorageProvider — fencing', () => {
    let provider: RedisStorageProvider;

    beforeEach(() => {
        ({ provider } = setup());
    });

    it('applies a fenced update when the lock token matches', async () => {
        await provider.saveRecord(
            makeRecord({
                key: 'k',
                status: RecordStatus.PROCESSING,
                lockToken: 'tok-1',
                expiresAt: new Date(3_600_000),
            }),
        );
        const updated = await provider.updateRecord(
            'k',
            { status: RecordStatus.COMPLETED, response: 'ok' },
            { expectedLockToken: 'tok-1' },
        );
        expect(updated?.status).toBe(RecordStatus.COMPLETED);
    });

    it('refuses a fenced update when the lock token differs and leaves the record untouched', async () => {
        await provider.saveRecord(
            makeRecord({
                key: 'k',
                status: RecordStatus.PROCESSING,
                lockToken: 'tok-2',
                expiresAt: new Date(3_600_000),
            }),
        );
        const updated = await provider.updateRecord(
            'k',
            { status: RecordStatus.COMPLETED, response: 'stale' },
            { expectedLockToken: 'tok-1' },
        );
        expect(updated).toBeNull();

        const current = await provider.getRecord('k');
        expect(current?.status).toBe(RecordStatus.PROCESSING);
    });
});

describe('RedisStorageProvider — error wrapping', () => {
    it('wraps backend failures in a StorageError with operation metadata', async () => {
        const { provider, redis } = setup();

        redis.failGet = true;
        await provider.getRecord('k').catch((error: unknown) => {
            expect(error).toBeInstanceOf(StorageError);
            if (error instanceof StorageError) {
                expect(error.metadata).toMatchObject({ key: 'k', operation: 'getRecord' });
                expect(error.cause).toBeInstanceOf(Error);
            }
        });
        await expect(provider.getRecord('k')).rejects.toBeInstanceOf(StorageError);

        redis.failGet = false;
        redis.failEval = true;
        await expect(provider.saveRecord(makeRecord({ key: 'k', expiresAt: null }))).rejects.toBeInstanceOf(
            StorageError,
        );

        redis.failDel = true;
        await expect(provider.deleteRecord('k')).rejects.toBeInstanceOf(StorageError);
    });
});

describe('RedisStorageProvider — EVALSHA script caching', () => {
    it('prefers evalsha when the client supports it (no script body on the wire)', async () => {
        let evalCalls = 0;
        const shaCalls: string[] = [];
        const client: RedisStorageClient = {
            get: () => Promise.resolve(null),
            del: () => Promise.resolve(1),
            eval: () => {
                evalCalls += 1;
                return Promise.resolve('OK');
            },
            evalsha: (sha) => {
                shaCalls.push(sha);
                return Promise.resolve('OK');
            },
        };
        const provider = new RedisStorageProvider(client);

        await provider.saveRecord(makeRecord({ key: 'k', expiresAt: null }));
        expect(evalCalls).toBe(0);
        expect(shaCalls[0]).toMatch(/^[0-9a-f]{40}$/);
    });

    it('falls back to eval when the server reports NOSCRIPT', async () => {
        let evalCalls = 0;
        const client: RedisStorageClient = {
            get: () => Promise.resolve(null),
            del: () => Promise.resolve(1),
            eval: () => {
                evalCalls += 1;
                return Promise.resolve('OK');
            },
            evalsha: () => Promise.reject(new Error('NOSCRIPT No matching script.')),
        };
        const provider = new RedisStorageProvider(client);

        await provider.saveRecord(makeRecord({ key: 'k', expiresAt: null }));
        expect(evalCalls).toBe(1);
    });

    it('depends only on get + del + eval, so a minimal client works', async () => {
        const minimal: RedisStorageClient = {
            get: () => Promise.resolve(null),
            del: () => Promise.resolve(0),
            eval: () => Promise.resolve('OK'),
        };
        const provider = new RedisStorageProvider(minimal);

        await provider.saveRecord(makeRecord({ key: 'k', expiresAt: null }));
        expect(await provider.getRecord('k')).toBeNull();
        expect(await provider.deleteRecord('k')).toBe(false);
    });
});
