import { describe, it, expect, vi } from 'vitest';
import { IdemGuard } from '../../src/core/index';
import type { IdemGuardDependencies, ExecuteParams } from '../../src/core/index';
import { RecordStatus } from '../../src/types/index';
import type { IdempotencyRecord, IdemGuardConfig } from '../../src/types/index';
import { FingerprintGenerator } from '../../src/hashing/index';
import {
    HashMismatchError,
    IdempotencyKeyRequiredError,
    LockAcquisitionError,
    WaitTimeoutError,
} from '../../src/errors/index';
import {
    InMemoryStorage,
    InMemoryLock,
    AlwaysContendedLock,
    RecordingLogger,
    FakeClock,
    makeRecord,
} from '../helpers/fakes';
import { InMemoryMetrics } from '../../src/metrics/index';

const FP_EMPTY = new FingerprintGenerator().generate({});

/** Storage that returns `null` for its first `hideReads` getRecord calls. */
class DelayedReadStorage extends InMemoryStorage {
    hideReads = 0;

    override getRecord<TResponse = unknown>(key: string): Promise<IdempotencyRecord<TResponse> | null> {
        if (this.hideReads > 0) {
            this.hideReads -= 1;
            return Promise.resolve(null);
        }
        return super.getRecord<TResponse>(key);
    }
}

interface Harness {
    guard: IdemGuard;
    storage: InMemoryStorage;
    lock: InMemoryLock | AlwaysContendedLock;
    metrics: InMemoryMetrics;
    logger: RecordingLogger;
    clock: FakeClock;
}

function setup(
    opts: {
        config?: Partial<IdemGuardConfig>;
        storage?: InMemoryStorage;
        lock?: InMemoryLock | AlwaysContendedLock;
        clock?: FakeClock;
    } = {},
): Harness {
    const storage = opts.storage ?? new InMemoryStorage();
    const lock = opts.lock ?? new InMemoryLock();
    const metrics = new InMemoryMetrics();
    const logger = new RecordingLogger();
    const clock = opts.clock ?? new FakeClock(1_000);
    const deps: IdemGuardDependencies = { storage, lock, metrics, logger, clock };
    const guard = new IdemGuard(deps, opts.config);
    return { guard, storage, lock, metrics, logger, clock };
}

describe('IdemGuard.execute — new execution', () => {
    it('runs fn once and returns its response', async () => {
        const { guard, storage } = setup();
        const fn = vi.fn(() => Promise.resolve({ ok: true }));

        const result = await guard.execute({ key: 'k', fn });

        expect(result).toEqual({ ok: true });
        expect(fn).toHaveBeenCalledTimes(1);

        const record = storage.records.get('k');
        expect(record?.status).toBe(RecordStatus.COMPLETED);
        expect(record?.response).toEqual({ ok: true });
        expect(record?.fingerprint).toBe(FP_EMPTY);
    });

    it('supports synchronous functions', async () => {
        const { guard } = setup();
        const result = await guard.execute({ key: 'k', fn: () => 42 });
        expect(result).toBe(42);
    });

    it('releases the lock after a successful execution', async () => {
        const { guard, lock } = setup();
        await guard.execute({ key: 'k', fn: () => 'done' });
        expect((lock as InMemoryLock).held.size).toBe(0);
    });

    it('records metrics and logs on a new execution', async () => {
        const { guard, metrics, logger } = setup();
        await guard.execute({ key: 'k', fn: () => 'x' });

        expect(metrics.snapshot()).toMatchObject({
            requests: 1,
            cacheMisses: 1,
            lockAcquired: 1,
            completed: 1,
            cacheHits: 0,
            failed: 0,
        });
        expect(logger.calls).toContainEqual({
            level: 'info',
            message: 'idemguard.completed',
            context: { key: 'k' },
        });
    });
});

describe('IdemGuard.execute — replay', () => {
    it('replays a completed result without re-running fn on a duplicate call', async () => {
        const { guard, metrics } = setup();
        const fn = vi.fn(() => ({ value: Math.random() }));

        const first = await guard.execute({ key: 'k', fn });
        const second = await guard.execute({ key: 'k', fn });

        expect(second).toEqual(first);
        expect(fn).toHaveBeenCalledTimes(1);
        expect(metrics.snapshot()).toMatchObject({
            requests: 2,
            cacheMisses: 1,
            completed: 1,
            cacheHits: 1,
        });
    });

    it('replays a result when the lock is contended (acquire returns null)', async () => {
        const storage = new DelayedReadStorage();
        storage.records.set(
            'k',
            makeRecord({ key: 'k', status: RecordStatus.COMPLETED, fingerprint: FP_EMPTY, response: 'cached' }),
        );
        storage.hideReads = 1; // hide from the existing-record check; reveal under the lock.

        const { guard } = setup({ storage, lock: new AlwaysContendedLock() });
        const fn = vi.fn(() => 'fresh');

        const result = await guard.execute({ key: 'k', fn });
        expect(result).toBe('cached');
        expect(fn).not.toHaveBeenCalled();
    });

    it('replays via the post-lock re-check when a concurrent run completed first', async () => {
        const storage = new DelayedReadStorage();
        storage.records.set(
            'k',
            makeRecord({ key: 'k', status: RecordStatus.COMPLETED, fingerprint: FP_EMPTY, response: 'winner' }),
        );
        storage.hideReads = 1; // hide from the existing check; visible at the post-lock re-check.

        const { guard } = setup({ storage }); // InMemoryLock grants the lock.
        const fn = vi.fn(() => 'loser');

        const result = await guard.execute({ key: 'k', fn });
        expect(result).toBe('winner');
        expect(fn).not.toHaveBeenCalled();
    });

    it('replays a stored failure when the lock is contended', async () => {
        const storage = new DelayedReadStorage();
        storage.records.set(
            'k',
            makeRecord({
                key: 'k',
                status: RecordStatus.FAILED,
                fingerprint: FP_EMPTY,
                error: { name: 'Error', message: 'prior failure' },
            }),
        );
        storage.hideReads = 1; // hide from the existing check; visible after the lock fails.

        const { guard } = setup({ storage, lock: new AlwaysContendedLock() });
        const fn = vi.fn(() => 'fresh');

        await expect(guard.execute({ key: 'k', fn })).rejects.toThrow('prior failure');
        expect(fn).not.toHaveBeenCalled();
    });
});

describe('IdemGuard.execute — fingerprint validation', () => {
    it('throws HashMismatchError when the key is reused with a different payload', async () => {
        const { guard, metrics } = setup();
        await guard.execute({ key: 'k', fingerprint: { body: { a: 1 } }, fn: () => 'first' });

        await expect(
            guard.execute({ key: 'k', fingerprint: { body: { a: 2 } }, fn: () => 'second' }),
        ).rejects.toBeInstanceOf(HashMismatchError);

        // Both calls count as requests; a mismatch is neither a hit nor a miss.
        expect(metrics.snapshot().requests).toBe(2);
        expect(metrics.snapshot().cacheHits).toBe(0);
    });

    it('attaches expected/actual fingerprints to the mismatch error', async () => {
        const { guard } = setup();
        await guard.execute({ key: 'k', fingerprint: { body: { a: 1 } }, fn: () => 'first' });

        await guard
            .execute({ key: 'k', fingerprint: { body: { a: 2 } }, fn: () => 'second' })
            .catch((error: unknown) => {
                expect(error).toBeInstanceOf(HashMismatchError);
                if (error instanceof HashMismatchError) {
                    expect(error.metadata).toMatchObject({ key: 'k' });
                    expect(error.metadata.expected).not.toBe(error.metadata.actual);
                }
            });
    });
});

describe('IdemGuard.execute — input validation', () => {
    it('rejects a missing/blank key with IdempotencyKeyRequiredError', async () => {
        const { guard } = setup();
        await expect(guard.execute({ key: '', fn: () => 1 })).rejects.toBeInstanceOf(IdempotencyKeyRequiredError);
        await expect(guard.execute({ key: '   ', fn: () => 1 })).rejects.toBeInstanceOf(IdempotencyKeyRequiredError);
    });

    it('rejects a non-string key supplied by an untyped caller', async () => {
        const { guard } = setup();
        const bad = { key: 123, fn: () => 1 } as unknown as ExecuteParams<number>;
        await expect(guard.execute(bad)).rejects.toBeInstanceOf(IdempotencyKeyRequiredError);
    });

    it('rejects a non-function fn with a TypeError', async () => {
        const { guard } = setup();
        const bad = { key: 'k', fn: 'nope' } as unknown as ExecuteParams<number>;
        await expect(guard.execute(bad)).rejects.toBeInstanceOf(TypeError);
    });
});

describe('IdemGuard.execute — failure handling', () => {
    it('rejects with the original error and stores a FAILED record', async () => {
        const { guard, storage, metrics, logger, lock } = setup();
        const boom = new Error('boom');

        await expect(
            guard.execute({
                key: 'k',
                fn: () => {
                    throw boom;
                },
            }),
        ).rejects.toThrow('boom');

        const record = storage.records.get('k');
        expect(record?.status).toBe(RecordStatus.FAILED);
        expect(record?.error).toMatchObject({ name: 'Error', message: 'boom' });
        expect(metrics.snapshot()).toMatchObject({ requests: 1, cacheMisses: 1, failed: 1, completed: 0 });
        expect(logger.calls.some((c) => c.level === 'error')).toBe(true);
        expect((lock as InMemoryLock).held.size).toBe(0); // lock released even on failure
    });

    it('replays a stored failure on a duplicate when retryOnFailure is false', async () => {
        const { guard } = setup();
        await expect(
            guard.execute({
                key: 'k',
                fn: () => {
                    throw new Error('boom');
                },
            }),
        ).rejects.toThrow('boom');

        const fn = vi.fn(() => 'would-succeed');
        await expect(guard.execute({ key: 'k', fn })).rejects.toThrow('boom');
        expect(fn).not.toHaveBeenCalled();
    });

    it('re-executes on a duplicate when retryOnFailure is true', async () => {
        const { guard, storage } = setup();
        await expect(
            guard.execute({
                key: 'k',
                fn: () => {
                    throw new Error('boom');
                },
            }),
        ).rejects.toThrow('boom');

        const fn = vi.fn(() => 'recovered');
        const result = await guard.execute({ key: 'k', fn, retryOnFailure: true });

        expect(result).toBe('recovered');
        expect(fn).toHaveBeenCalledTimes(1);
        expect(storage.records.get('k')?.status).toBe(RecordStatus.COMPLETED);
    });

    it('re-executes a failed attempt even when the retry payload differs (retryOnFailure true)', async () => {
        const { guard, storage } = setup();
        await expect(
            guard.execute({
                key: 'k',
                fingerprint: { body: { a: 1 } },
                fn: () => {
                    throw new Error('boom');
                },
            }),
        ).rejects.toThrow('boom');

        // Retry with a different payload: must supersede, not throw HashMismatchError.
        const fn = vi.fn(() => 'recovered');
        const result = await guard.execute({
            key: 'k',
            fingerprint: { body: { a: 2 } },
            fn,
            retryOnFailure: true,
        });

        expect(result).toBe('recovered');
        expect(fn).toHaveBeenCalledTimes(1);
        expect(storage.records.get('k')?.status).toBe(RecordStatus.COMPLETED);
    });

    it('still rejects a changed payload after failure when retryOnFailure is false', async () => {
        const { guard } = setup();
        await expect(
            guard.execute({
                key: 'k',
                fingerprint: { body: { a: 1 } },
                fn: () => {
                    throw new Error('boom');
                },
            }),
        ).rejects.toThrow('boom');

        const fn = vi.fn(() => 'never');
        await expect(guard.execute({ key: 'k', fingerprint: { body: { a: 2 } }, fn })).rejects.toBeInstanceOf(
            HashMismatchError,
        );
        expect(fn).not.toHaveBeenCalled();
    });
});

describe('IdemGuard.execute — lock contention', () => {
    it('throws LockAcquisitionError when the lock cannot be acquired and no record exists', async () => {
        const { guard, metrics } = setup({ lock: new AlwaysContendedLock() });
        await expect(guard.execute({ key: 'k', fn: () => 1 })).rejects.toBeInstanceOf(LockAcquisitionError);
        expect(metrics.snapshot().lockFailed).toBe(1);
    });

    it('throws LockAcquisitionError when a duplicate is genuinely in flight (lock held)', async () => {
        const clock = new FakeClock(1_000);
        const storage = new InMemoryStorage();
        const lock = new InMemoryLock({ clock });
        // A live holder owns the lock and has written its PROCESSING record.
        const holder = await lock.acquire('k', { ttlMs: 30_000 });
        storage.records.set(
            'k',
            makeRecord({ key: 'k', status: RecordStatus.PROCESSING, fingerprint: FP_EMPTY, lockToken: holder!.token }),
        );
        const guard = new IdemGuard({ storage, lock, clock });

        const fn = vi.fn(() => 1);
        await expect(guard.execute({ key: 'k', fn })).rejects.toBeInstanceOf(LockAcquisitionError);
        expect(fn).not.toHaveBeenCalled();
    });
});

describe('IdemGuard.execute — crashed in-flight recovery', () => {
    const SIX_HOURS = 6 * 60 * 60 * 1000;

    function seedStalledHolder(clock: FakeClock, lockTtlMs: number) {
        const storage = new InMemoryStorage();
        const lock = new InMemoryLock({ clock });
        return lock.acquire('k', { ttlMs: lockTtlMs }).then((holder) => {
            // The holder wrote a PROCESSING record whose record TTL is far away,
            // then "crashed" without releasing the lock.
            storage.records.set(
                'k',
                makeRecord({
                    key: 'k',
                    status: RecordStatus.PROCESSING,
                    fingerprint: FP_EMPTY,
                    lockToken: holder!.token,
                    expiresAt: new Date(clock.now().getTime() + SIX_HOURS),
                }),
            );
            return { storage, lock, holder: holder! };
        });
    }

    it('reclaims a stranded PROCESSING record once the holder lock expires — not at the record TTL', async () => {
        const clock = new FakeClock(1_000);
        const { storage, lock } = await seedStalledHolder(clock, 30_000);
        const guard = new IdemGuard({ storage, lock, clock });

        // While the lock is still live, the holder might be alive → reject.
        clock.advance(10_000);
        await expect(guard.execute({ key: 'k', fn: () => 'B' })).rejects.toBeInstanceOf(LockAcquisitionError);

        // Once the lock TTL lapses, the crash is confirmed: reclaim and re-run —
        // ~30s after the crash, NOT after the 6h record TTL.
        clock.advance(21_000); // total 31s > 30s lock TTL
        const fn = vi.fn(() => 'B');
        const result = await guard.execute({ key: 'k', fn });

        expect(result).toBe('B');
        expect(fn).toHaveBeenCalledTimes(1);
        expect(storage.records.get('k')?.status).toBe(RecordStatus.COMPLETED);
    });

    it('does NOT reclaim a long-running operation while its lock is still held (lockTtlMs sized above it)', async () => {
        const clock = new FakeClock(0);
        const TWO_MIN = 2 * 60 * 1000;
        const LOCK_TTL = 5 * 60 * 1000; // comfortably above the 2-minute operation
        const { storage, lock, holder } = await seedStalledHolder(clock, LOCK_TTL);
        const guard = new IdemGuard({ storage, lock, clock }, { lockTtlMs: LOCK_TTL });

        // A duplicate arrives 2 minutes in — the genuine op is still running and
        // still holds the lock. It must be rejected, never reclaimed/re-executed.
        clock.advance(TWO_MIN);
        const fn = vi.fn(() => 'duplicate');
        await expect(guard.execute({ key: 'k', fn })).rejects.toBeInstanceOf(LockAcquisitionError);
        expect(fn).not.toHaveBeenCalled();
        // The original record is untouched (still owned by the original holder).
        expect(storage.records.get('k')?.lockToken).toBe(holder.token);
    });
});

describe('IdemGuard.execute — expiry', () => {
    it('re-executes when the existing record has passed its expiresAt', async () => {
        const clock = new FakeClock(1_000);
        const { guard, storage } = setup({ clock });
        storage.records.set(
            'k',
            makeRecord({
                key: 'k',
                status: RecordStatus.COMPLETED,
                fingerprint: FP_EMPTY,
                response: 'stale',
                expiresAt: new Date(500), // already in the past
            }),
        );

        const result = await guard.execute({ key: 'k', fn: () => 'fresh' });
        expect(result).toBe('fresh');
        expect(storage.records.get('k')?.response).toBe('fresh');
    });

    it('re-executes when the existing record status is EXPIRED', async () => {
        const storage = new InMemoryStorage();
        storage.records.set(
            'k',
            makeRecord({ key: 'k', status: RecordStatus.EXPIRED, fingerprint: FP_EMPTY, response: 'old' }),
        );
        const { guard } = setup({ storage });

        const result = await guard.execute({ key: 'k', fn: () => 'new' });
        expect(result).toBe('new');
    });
});

const ONE_HOUR = 60 * 60 * 1000;
const ONE_DAY = 24 * 60 * 60 * 1000;

describe('IdemGuard.execute — ttl & namespace', () => {
    it('derives expiresAt from an in-range ttlMs and the clock', async () => {
        const clock = new FakeClock(1_000);
        const { guard, storage } = setup({ config: { defaultTtlMs: 2 * ONE_HOUR }, clock });

        await guard.execute({ key: 'k', fn: () => 'x' });

        expect(storage.records.get('k')?.expiresAt?.getTime()).toBe(1_000 + 2 * ONE_HOUR);
    });

    it('clamps a null ttl to the max window instead of never expiring', async () => {
        const clock = new FakeClock(1_000);
        const { guard, storage } = setup({ config: { defaultTtlMs: null }, clock });
        await guard.execute({ key: 'k', fn: () => 'x' });
        expect(storage.records.get('k')?.expiresAt?.getTime()).toBe(1_000 + ONE_DAY);
    });

    it('honors an in-range per-call ttlMs override', async () => {
        const clock = new FakeClock(2_000);
        const { guard, storage } = setup({ config: { defaultTtlMs: null }, clock });
        await guard.execute({ key: 'k', fn: () => 'x', ttlMs: 2 * ONE_HOUR });
        expect(storage.records.get('k')?.expiresAt?.getTime()).toBe(2_000 + 2 * ONE_HOUR);
    });

    it('namespaces the storage key (from config)', async () => {
        const { guard, storage } = setup({ config: { namespace: 'pay' } });
        await guard.execute({ key: 'k', fn: () => 'x' });
        expect(storage.records.has('pay:k')).toBe(true);
        expect(storage.records.has('k')).toBe(false);
    });

    it('namespaces the storage key (per-call override)', async () => {
        const { guard, storage } = setup({ config: { namespace: 'pay' } });
        await guard.execute({ key: 'k', fn: () => 'x', namespace: 'refund' });
        expect(storage.records.has('refund:k')).toBe(true);
    });
});

describe('IdemGuard.execute — ttl clamping', () => {
    it('raises a below-minimum ttl to the default 1h floor', async () => {
        const clock = new FakeClock(1_000);
        const { guard, storage } = setup({ config: { defaultTtlMs: 5_000 }, clock });
        await guard.execute({ key: 'k', fn: () => 'x' });
        expect(storage.records.get('k')?.expiresAt?.getTime()).toBe(1_000 + ONE_HOUR);
    });

    it('caps an above-maximum ttl to the default 1-day ceiling', async () => {
        const clock = new FakeClock(1_000);
        const { guard, storage } = setup({ config: { defaultTtlMs: 7 * ONE_DAY }, clock });
        await guard.execute({ key: 'k', fn: () => 'x' });
        expect(storage.records.get('k')?.expiresAt?.getTime()).toBe(1_000 + ONE_DAY);
    });

    it('clamps a per-call ttlMs override below the floor', async () => {
        const clock = new FakeClock(1_000);
        const { guard, storage } = setup({ config: { defaultTtlMs: null }, clock });
        await guard.execute({ key: 'k', fn: () => 'x', ttlMs: 1 });
        expect(storage.records.get('k')?.expiresAt?.getTime()).toBe(1_000 + ONE_HOUR);
    });

    it('honors custom minTtlMs / maxTtlMs bounds', async () => {
        const clock = new FakeClock(1_000);
        const { guard, storage } = setup({
            config: { defaultTtlMs: 30_000, minTtlMs: 10_000, maxTtlMs: 20_000 },
            clock,
        });
        await guard.execute({ key: 'k', fn: () => 'x' });
        // 30_000 requested, capped to the custom 20_000 maximum.
        expect(storage.records.get('k')?.expiresAt?.getTime()).toBe(1_000 + 20_000);
    });
});

describe('IdemGuard.execute — waitForInFlight', () => {
    it('waits for an in-flight duplicate to complete, then replays it', async () => {
        const { guard, storage } = setup({
            config: { waitForInFlight: true, pollIntervalMs: 5, maxWaitMs: 1_000 },
        });
        storage.records.set('k', makeRecord({ key: 'k', status: RecordStatus.PROCESSING, fingerprint: FP_EMPTY }));

        setTimeout(() => {
            storage.records.set(
                'k',
                makeRecord({
                    key: 'k',
                    status: RecordStatus.COMPLETED,
                    fingerprint: FP_EMPTY,
                    response: 'settled',
                }),
            );
        }, 20);

        const fn = vi.fn(() => 'fresh');
        const result = await guard.execute({ key: 'k', fn });
        expect(result).toBe('settled');
        expect(fn).not.toHaveBeenCalled();
    });

    it('supersedes and re-executes when the in-flight record disappears', async () => {
        const { guard, storage } = setup({
            config: { waitForInFlight: true, pollIntervalMs: 5, maxWaitMs: 1_000 },
        });
        storage.records.set('k', makeRecord({ key: 'k', status: RecordStatus.PROCESSING, fingerprint: FP_EMPTY }));

        setTimeout(() => storage.records.delete('k'), 20);

        const result = await guard.execute({ key: 'k', fn: () => 'rebuilt' });
        expect(result).toBe('rebuilt');
    });

    it('supersedes a retryable failure with a different fingerprint while waiting', async () => {
        const { guard, storage } = setup({
            config: { waitForInFlight: true, retryOnFailure: true, pollIntervalMs: 5, maxWaitMs: 1_000 },
        });
        storage.records.set('k', makeRecord({ key: 'k', status: RecordStatus.PROCESSING, fingerprint: FP_EMPTY }));

        // The in-flight attempt settles as FAILED with a *different* fingerprint.
        const otherFp = new FingerprintGenerator().generate({ body: { other: true } });
        setTimeout(() => {
            storage.records.set('k', makeRecord({ key: 'k', status: RecordStatus.FAILED, fingerprint: otherFp }));
        }, 20);

        const result = await guard.execute({ key: 'k', fn: () => 'recovered' });
        expect(result).toBe('recovered');
    });

    it('times out waiting for an in-flight duplicate', async () => {
        const clock = new FakeClock(1_000);
        const { guard, storage, metrics } = setup({
            config: { waitForInFlight: true, pollIntervalMs: 5, maxWaitMs: 30 },
            clock,
        });
        storage.records.set('k', makeRecord({ key: 'k', status: RecordStatus.PROCESSING, fingerprint: FP_EMPTY }));

        // The wait deadline is measured on the injected clock.
        setTimeout(() => {
            clock.advance(31);
        }, 15);

        await expect(guard.execute({ key: 'k', fn: () => 1 })).rejects.toBeInstanceOf(WaitTimeoutError);
        expect(metrics.snapshot().timeouts).toBe(1);
    });

    it('waits in the lock-contended path too (duplicate that lost the lock race replays)', async () => {
        // The duplicate's pre-lock read happens before the original writes its
        // PROCESSING record, so only the acquire loop can make it wait.
        const storage = new DelayedReadStorage();
        const lock = new InMemoryLock();
        const guard = new IdemGuard({ storage, lock }, { waitForInFlight: true, pollIntervalMs: 5, maxWaitMs: 1_000 });

        let resolveFirst!: (value: string) => void;
        const first = guard.execute({
            key: 'k',
            fn: () => new Promise<string>((resolve) => (resolveFirst = resolve)),
        });
        await new Promise((resolve) => setImmediate(resolve)); // original holds the lock

        storage.hideReads = 1; // duplicate's pre-lock check sees no record
        const duplicateFn = vi.fn(() => 'dup');
        const duplicate = guard.execute({ key: 'k', fn: duplicateFn });

        setTimeout(() => {
            resolveFirst('original');
        }, 25);

        await expect(first).resolves.toBe('original');
        await expect(duplicate).resolves.toBe('original');
        expect(duplicateFn).not.toHaveBeenCalled();
        expect(lock.held.size).toBe(0);
    });

    it('times out in the lock-contended path when the holder never settles', async () => {
        const clock = new FakeClock(1_000);
        const { guard, metrics } = setup({
            lock: new AlwaysContendedLock(),
            config: { waitForInFlight: true, pollIntervalMs: 5, maxWaitMs: 30 },
            clock,
        });

        setTimeout(() => {
            clock.advance(31);
        }, 15);

        await expect(guard.execute({ key: 'k', fn: () => 1 })).rejects.toBeInstanceOf(WaitTimeoutError);
        expect(metrics.snapshot().timeouts).toBe(1);
    });
});

describe('IdemGuard.execute — lock TTL decoupling', () => {
    it('never reuses the record TTL as the lock TTL (defers to the provider default)', async () => {
        const lock = new InMemoryLock();
        const acquireSpy = vi.spyOn(lock, 'acquire');
        const { guard } = setup({ lock, config: { defaultTtlMs: 24 * 60 * 60 * 1000 } });

        await guard.execute({ key: 'k', fn: () => 'x' });

        expect(acquireSpy).toHaveBeenCalledWith('k', undefined);
    });

    it('passes the configured lockTtlMs to the lock provider', async () => {
        const lock = new InMemoryLock();
        const acquireSpy = vi.spyOn(lock, 'acquire');
        const { guard } = setup({ lock, config: { defaultTtlMs: 60_000, lockTtlMs: 45_000 } });

        await guard.execute({ key: 'k', fn: () => 'x' });

        expect(acquireSpy).toHaveBeenCalledWith('k', { ttlMs: 45_000 });
    });

    it('honors a per-call lockTtlMs override', async () => {
        const lock = new InMemoryLock();
        const acquireSpy = vi.spyOn(lock, 'acquire');
        const { guard } = setup({ lock, config: { defaultTtlMs: null, lockTtlMs: 45_000 } });

        await guard.execute({ key: 'k', fn: () => 'x', lockTtlMs: 1_000 });

        expect(acquireSpy).toHaveBeenCalledWith('k', { ttlMs: 1_000 });
    });
});

describe('IdemGuard.execute — fencing', () => {
    it('a stale execution cannot clobber a record superseded by a newer one', async () => {
        const clock = new FakeClock(1_000);
        const storage = new InMemoryStorage();
        const lock = new InMemoryLock({ clock });
        // Record TTL is clamped to the 1h floor; the lock TTL stays small and
        // unclamped. Both must lapse mid-flight for the stale write to be fenced.
        const guard = new IdemGuard({ storage, lock, clock }, { defaultTtlMs: 60 * 60 * 1000, lockTtlMs: 50 });

        // The first execution stalls past both its lock TTL and record TTL.
        let resolveFirst!: (value: string) => void;
        const first = guard.execute({
            key: 'k',
            fn: () => new Promise<string>((resolve) => (resolveFirst = resolve)),
        });
        await new Promise((resolve) => setImmediate(resolve)); // PROCESSING written
        clock.advance(60 * 60 * 1000 + 1); // lock + record expire mid-flight

        // A duplicate supersedes the expired record and completes.
        await expect(guard.execute({ key: 'k', fn: () => 'second' })).resolves.toBe('second');

        // The stale first execution settles late: its caller still gets its own
        // result, but the fenced update must not overwrite the new record.
        resolveFirst('first');
        await expect(first).resolves.toBe('first');
        expect(storage.records.get('k')?.response).toBe('second');
        expect(storage.records.get('k')?.status).toBe(RecordStatus.COMPLETED);
    });
});

describe('IdemGuard — construction', () => {
    it('works with only storage and lock (defaults for everything else)', async () => {
        const guard = new IdemGuard({ storage: new InMemoryStorage(), lock: new InMemoryLock() });
        const result = await guard.execute({ key: 'k', fn: () => 'ok' });
        expect(result).toBe('ok');
    });
});
