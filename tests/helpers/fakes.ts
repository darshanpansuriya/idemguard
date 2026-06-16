import { randomUUID } from 'node:crypto';
import { RecordStatus } from '../../src/types/index';
import type { IdempotencyRecord } from '../../src/types/index';
import type {
    LockAcquireOptions,
    LockHandle,
    LockProvider,
    RecordUpdate,
    StorageProvider,
    UpdateRecordOptions,
    MetricsProvider,
    MetricTags,
    LoggerProvider,
    LogContext,
} from '../../src/providers/index';
import { SystemClock } from '../../src/utils/index';
import type { Clock } from '../../src/utils/index';

/**
 * In-process {@link StorageProvider} backed by a `Map`. Single-process only —
 * it lives here purely as a deterministic test double for the core/middleware
 * suites (the shipped backends are Redis and MongoDB).
 */
export class InMemoryStorage implements StorageProvider {
    /** The live record map, exposed for direct assertions in tests. */
    readonly records = new Map<string, IdempotencyRecord>();

    getRecord<TResponse = unknown>(key: string): Promise<IdempotencyRecord<TResponse> | null> {
        return Promise.resolve((this.records.get(key) ?? null) as IdempotencyRecord<TResponse> | null);
    }

    saveRecord<TResponse = unknown>(record: IdempotencyRecord<TResponse>): Promise<void> {
        this.records.set(record.key, record);
        return Promise.resolve();
    }

    updateRecord<TResponse = unknown>(
        key: string,
        update: RecordUpdate<TResponse>,
        options?: UpdateRecordOptions,
    ): Promise<IdempotencyRecord<TResponse> | null> {
        const existing = this.records.get(key);
        if (!existing) {
            return Promise.resolve(null);
        }
        if (options?.expectedLockToken !== undefined && existing.lockToken !== options.expectedLockToken) {
            return Promise.resolve(null);
        }
        const merged = { ...existing, ...update } as IdempotencyRecord;
        this.records.set(key, merged);
        return Promise.resolve(merged as IdempotencyRecord<TResponse>);
    }

    deleteRecord(key: string): Promise<boolean> {
        return Promise.resolve(this.records.delete(key));
    }
}

interface HeldLock {
    token: string;
    expiresAt: number;
}

/** Options for {@link InMemoryLock}. */
export interface InMemoryLockOptions {
    defaultTtlMs?: number;
    clock?: Clock;
}

/**
 * In-process {@link LockProvider} with single-holder mutual exclusion. Mirrors
 * the TTL-bounded acquire / token-checked release semantics of the real
 * backends, but only within one process — a deterministic test double.
 */
export class InMemoryLock implements LockProvider {
    /** The live lock map, exposed for direct assertions in tests. */
    readonly held = new Map<string, HeldLock>();
    private readonly defaultTtlMs: number;
    private readonly clock: Clock;

    constructor(options: InMemoryLockOptions = {}) {
        this.defaultTtlMs = options.defaultTtlMs ?? 30_000;
        this.clock = options.clock ?? new SystemClock();
    }

    acquire(key: string, options?: LockAcquireOptions): Promise<LockHandle | null> {
        const now = this.clock.now().getTime();
        const existing = this.held.get(key);
        if (existing && existing.expiresAt > now) {
            return Promise.resolve(null);
        }
        const ttlMs = options?.ttlMs ?? this.defaultTtlMs;
        const token = randomUUID();
        this.held.set(key, { token, expiresAt: now + ttlMs });
        return Promise.resolve({ key, token, expiresAt: new Date(now + ttlMs) });
    }

    release(handle: LockHandle): Promise<boolean> {
        const existing = this.held.get(handle.key);
        if (existing?.token !== handle.token) {
            return Promise.resolve(false);
        }
        this.held.delete(handle.key);
        return Promise.resolve(true);
    }
}

/** A {@link LockProvider} that always refuses to grant the lock. */
export class AlwaysContendedLock implements LockProvider {
    acquire(): Promise<LockHandle | null> {
        return Promise.resolve(null);
    }

    release(): Promise<boolean> {
        return Promise.resolve(false);
    }
}

export interface MetricCall {
    type: 'increment' | 'gauge';
    metric: string;
    value: number | undefined;
    tags: MetricTags | undefined;
}

/** {@link MetricsProvider} that records every call for assertions. */
export class RecordingMetrics implements MetricsProvider {
    readonly calls: MetricCall[] = [];

    increment(metric: string, value?: number, tags?: MetricTags): void {
        this.calls.push({ type: 'increment', metric, value, tags });
    }

    gauge(metric: string, value: number, tags?: MetricTags): void {
        this.calls.push({ type: 'gauge', metric, value, tags });
    }

    /** Tags recorded for `increment` calls whose metric matches. */
    incrementsFor(metric: string): MetricTags[] {
        return this.calls.filter((c) => c.type === 'increment' && c.metric === metric).map((c) => c.tags ?? {});
    }
}

export interface LogCall {
    level: 'info' | 'warn' | 'error';
    message: string;
    context: LogContext | undefined;
}

/** {@link LoggerProvider} that records every call for assertions. */
export class RecordingLogger implements LoggerProvider {
    readonly calls: LogCall[] = [];

    info(message: string, context?: LogContext): void {
        this.calls.push({ level: 'info', message, context });
    }

    warn(message: string, context?: LogContext): void {
        this.calls.push({ level: 'warn', message, context });
    }

    error(message: string, context?: LogContext): void {
        this.calls.push({ level: 'error', message, context });
    }
}

/** A manually-advanced {@link Clock} for deterministic time in tests. */
export class FakeClock implements Clock {
    private current: number;

    constructor(epochMs = 0) {
        this.current = epochMs;
    }

    now(): Date {
        return new Date(this.current);
    }

    advance(ms: number): void {
        this.current += ms;
    }
}

/** Build a record directly (for seeding storage in tests). */
export function makeRecord<TResponse>(
    overrides: Partial<IdempotencyRecord<TResponse>> & { key: string },
): IdempotencyRecord<TResponse> {
    return {
        fingerprint: 'seed-fp',
        status: RecordStatus.PROCESSING,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        expiresAt: null,
        ...overrides,
    };
}
