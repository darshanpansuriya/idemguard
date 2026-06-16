import { describe, it, expect, expectTypeOf } from 'vitest';
import { RecordStatus } from '../../src/types/index';
import type { IdempotencyRecord } from '../../src/types/index';
import type {
    StorageProvider,
    RecordUpdate,
    LockProvider,
    LockHandle,
    MetricsProvider,
    MetricTags,
    LoggerProvider,
    LogContext,
} from '../../src/providers/index';

const sampleRecord = (key = 'k'): IdempotencyRecord => ({
    key,
    fingerprint: 'fp',
    status: RecordStatus.PROCESSING,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    expiresAt: null,
});

// --- Conformant mock implementations (proves each port is implementable) ---

const makeStore = (): StorageProvider => {
    const map = new Map<string, IdempotencyRecord>();
    return {
        getRecord<TResponse = unknown>(key: string): Promise<IdempotencyRecord<TResponse> | null> {
            return Promise.resolve((map.get(key) ?? null) as IdempotencyRecord<TResponse> | null);
        },
        saveRecord<TResponse = unknown>(record: IdempotencyRecord<TResponse>): Promise<void> {
            map.set(record.key, record);
            return Promise.resolve();
        },
        updateRecord<TResponse = unknown>(
            key: string,
            update: RecordUpdate<TResponse>,
        ): Promise<IdempotencyRecord<TResponse> | null> {
            const existing = map.get(key);
            if (!existing) return Promise.resolve(null);
            const merged = { ...existing, ...update } as IdempotencyRecord;
            map.set(key, merged);
            return Promise.resolve(merged as IdempotencyRecord<TResponse>);
        },
        deleteRecord(key: string): Promise<boolean> {
            return Promise.resolve(map.delete(key));
        },
    };
};

const makeLock = (): LockProvider => {
    const held = new Set<string>();
    let counter = 0;
    return {
        acquire(key, options): Promise<LockHandle | null> {
            if (held.has(key)) return Promise.resolve(null);
            held.add(key);
            counter += 1;
            const handle: LockHandle = {
                key,
                token: `tok-${counter}`,
                expiresAt: options?.ttlMs != null ? new Date(options.ttlMs) : null,
            };
            return Promise.resolve(handle);
        },
        release(handle): Promise<boolean> {
            return Promise.resolve(held.delete(handle.key));
        },
    };
};

interface MetricCall {
    type: 'increment' | 'gauge';
    metric: string;
    value: number | undefined;
    tags: MetricTags | undefined;
}

const makeMetrics = (): { metrics: MetricsProvider; calls: MetricCall[] } => {
    const calls: MetricCall[] = [];
    const metrics: MetricsProvider = {
        increment(metric, value, tags): void {
            calls.push({ type: 'increment', metric, value, tags });
        },
        gauge(metric, value, tags): void {
            calls.push({ type: 'gauge', metric, value, tags });
        },
    };
    return { metrics, calls };
};

interface LogCall {
    level: 'info' | 'warn' | 'error';
    message: string;
    context: LogContext | undefined;
}

const makeLogger = (): { logger: LoggerProvider; calls: LogCall[] } => {
    const calls: LogCall[] = [];
    const logger: LoggerProvider = {
        info(message, context): void {
            calls.push({ level: 'info', message, context });
        },
        warn(message, context): void {
            calls.push({ level: 'warn', message, context });
        },
        error(message, context): void {
            calls.push({ level: 'error', message, context });
        },
    };
    return { logger, calls };
};

describe('StorageProvider contract', () => {
    it('is implementable and round-trips a record', async () => {
        const store = makeStore();
        expect(await store.getRecord('missing')).toBeNull();

        await store.saveRecord(sampleRecord('a'));
        const fetched = await store.getRecord('a');
        expect(fetched?.key).toBe('a');
        expect(fetched?.status).toBe(RecordStatus.PROCESSING);
    });

    it('updateRecord patches mutable fields and returns the updated record', async () => {
        const store = makeStore();
        await store.saveRecord(sampleRecord('b'));

        const updated = await store.updateRecord('b', {
            status: RecordStatus.COMPLETED,
            response: { ok: true },
        });
        expect(updated?.status).toBe(RecordStatus.COMPLETED);
        expect(updated?.response).toEqual({ ok: true });
    });

    it('updateRecord returns null for an unknown key', async () => {
        const store = makeStore();
        expect(await store.updateRecord('nope', { status: RecordStatus.FAILED })).toBeNull();
    });

    it('deleteRecord reports whether a record existed', async () => {
        const store = makeStore();
        await store.saveRecord(sampleRecord('c'));
        expect(await store.deleteRecord('c')).toBe(true);
        expect(await store.deleteRecord('c')).toBe(false);
    });

    it('exposes the documented method signatures', async () => {
        const store = makeStore();

        const got = await store.getRecord<{ amount: number }>('k');
        expectTypeOf(got).toEqualTypeOf<IdempotencyRecord<{ amount: number }> | null>();

        const saved = await store.saveRecord(sampleRecord());
        expectTypeOf(saved).toEqualTypeOf<void>();

        const updated = await store.updateRecord('k', { status: RecordStatus.COMPLETED });
        expectTypeOf(updated).toEqualTypeOf<IdempotencyRecord<unknown> | null>();

        const deleted = await store.deleteRecord('k');
        expectTypeOf(deleted).toEqualTypeOf<boolean>();
    });

    it('RecordUpdate only exposes mutable fields (never identity fields)', () => {
        expectTypeOf<keyof RecordUpdate>().toEqualTypeOf<'status' | 'response' | 'error' | 'updatedAt' | 'expiresAt'>();
    });
});

describe('LockProvider contract', () => {
    it('grants the lock once and refuses concurrent holders', async () => {
        const lock = makeLock();
        const first = await lock.acquire('k');
        expect(first).not.toBeNull();
        expect(first?.token).toMatch(/^tok-/);

        const second = await lock.acquire('k');
        expect(second).toBeNull();
    });

    it('release frees the lock and reports prior ownership', async () => {
        const lock = makeLock();
        const handle = await lock.acquire('k');
        expect(handle).not.toBeNull();

        expect(await lock.release(handle!)).toBe(true);
        // Already released -> no longer owned.
        expect(await lock.release(handle!)).toBe(false);

        // Lock is free again after release.
        expect(await lock.acquire('k')).not.toBeNull();
    });

    it('honors the optional ttl and exposes documented signatures', async () => {
        const lock = makeLock();

        const handle = await lock.acquire('k', { ttlMs: 1000 });
        expectTypeOf(handle).toEqualTypeOf<LockHandle | null>();
        expect(handle?.expiresAt).toBeInstanceOf(Date);

        const released = await lock.release({ key: 'k', token: 't', expiresAt: null });
        expectTypeOf(released).toEqualTypeOf<boolean>();
    });

    it('LockHandle is fully readonly with the documented shape', () => {
        expectTypeOf<LockHandle>().toEqualTypeOf<{
            readonly key: string;
            readonly token: string;
            readonly expiresAt: Date | null;
        }>();
    });
});

describe('MetricsProvider contract', () => {
    it('records counter and gauge samples with optional value/tags', () => {
        const { metrics, calls } = makeMetrics();

        metrics.increment('idemguard.execute');
        metrics.increment('idemguard.execute', 5, { result: 'replayed' });
        metrics.gauge('idemguard.inflight', 3, { region: 'us' });

        expect(calls).toEqual([
            { type: 'increment', metric: 'idemguard.execute', value: undefined, tags: undefined },
            { type: 'increment', metric: 'idemguard.execute', value: 5, tags: { result: 'replayed' } },
            { type: 'gauge', metric: 'idemguard.inflight', value: 3, tags: { region: 'us' } },
        ]);
    });

    it('exposes void-returning methods', () => {
        expectTypeOf<MetricsProvider['increment']>().returns.toEqualTypeOf<void>();
        expectTypeOf<MetricsProvider['gauge']>().returns.toEqualTypeOf<void>();
    });

    it('rejects invalid usage at compile time', () => {
        const { metrics } = makeMetrics();
        // @ts-expect-error metric name must be a string
        metrics.increment(123);
        // @ts-expect-error gauge value is required
        metrics.gauge('m');
        // @ts-expect-error tag values must be primitives
        metrics.increment('m', 1, { nested: { a: 1 } });
    });
});

describe('LoggerProvider contract', () => {
    it('logs at each level with optional context', () => {
        const { logger, calls } = makeLogger();

        logger.info('started');
        logger.warn('slow', { ms: 1200 });
        logger.error('failed', { code: 'E_BOOM' });

        expect(calls).toEqual([
            { level: 'info', message: 'started', context: undefined },
            { level: 'warn', message: 'slow', context: { ms: 1200 } },
            { level: 'error', message: 'failed', context: { code: 'E_BOOM' } },
        ]);
    });

    it('exposes void-returning methods', () => {
        expectTypeOf<LoggerProvider['info']>().returns.toEqualTypeOf<void>();
        expectTypeOf<LoggerProvider['warn']>().returns.toEqualTypeOf<void>();
        expectTypeOf<LoggerProvider['error']>().returns.toEqualTypeOf<void>();
    });

    it('rejects invalid usage at compile time', () => {
        const { logger } = makeLogger();
        // @ts-expect-error message is required
        logger.info();
        // @ts-expect-error message must be a string
        logger.error(new Error('x'));
    });
});
