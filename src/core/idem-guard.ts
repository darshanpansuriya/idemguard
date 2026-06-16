import { FingerprintGenerator } from '../hashing/index';
import type { FingerprintInput } from '../hashing/index';
import { RecordStatus } from '../types/index';
import type { IdemGuardConfig, IdempotencyRecord } from '../types/index';
import type { LockHandle, LockProvider, LoggerProvider, MetricsProvider, StorageProvider } from '../providers/index';
import {
    HashMismatchError,
    IdempotencyKeyRequiredError,
    LockAcquisitionError,
    WaitTimeoutError,
} from '../errors/index';
import { SystemClock, reconstructError, sleep, toSerializedError } from '../utils/index';
import type { Clock } from '../utils/index';
import { IdemGuardMetric } from '../metrics/index';
import { createExpressMiddleware } from '../middleware/index';
import type { ExpressMiddleware, ExpressMiddlewareOptions } from '../middleware/index';

/**
 * The collaborators an {@link IdemGuard} depends on. Only `storage` and `lock`
 * are required; everything else has a sensible default or is optional.
 */
export interface IdemGuardDependencies {
    /** Durable record persistence. */
    storage: StorageProvider;
    /** Distributed mutual exclusion around a key. */
    lock: LockProvider;
    /** Request fingerprinting. Defaults to a SHA-256 {@link FingerprintGenerator}. */
    fingerprintGenerator?: FingerprintGenerator;
    /** Optional metrics sink. */
    metrics?: MetricsProvider;
    /** Optional structured logger. */
    logger?: LoggerProvider;
    /** Optional clock (injected for deterministic time in tests). */
    clock?: Clock;
}

/**
 * A single guarded operation.
 *
 * @typeParam TResponse - The shape of the operation's successful result.
 */
export interface ExecuteParams<TResponse = unknown> {
    /** The idempotency key uniquely identifying the operation. */
    key: string;
    /** Request facets fingerprinted to detect key reuse with a different payload. */
    fingerprint?: FingerprintInput;
    /** The operation to run at most once. May be sync or async. */
    fn: () => TResponse | Promise<TResponse>;
    /** Overrides the configured TTL for this operation's record (`null` = no expiry). */
    ttlMs?: number | null;
    /**
     * Overrides the configured processing-lock TTL for this operation. Size it
     * slightly above the operation's worst-case duration.
     */
    lockTtlMs?: number;
    /** Overrides the configured namespace for this operation. */
    namespace?: string;
    /** Overrides whether a stored failure is retried rather than replayed. */
    retryOnFailure?: boolean;
}

/** Fully-resolved configuration (every field has a concrete value). */
interface ResolvedConfig {
    defaultTtlMs: number | null;
    /** Lower bound applied to every record TTL. */
    minTtlMs: number;
    /** Upper bound applied to every record TTL (and the value `null` resolves to). */
    maxTtlMs: number;
    /** `undefined` defers to the lock provider's own default TTL. */
    lockTtlMs: number | undefined;
    namespace: string | undefined;
    retryOnFailure: boolean;
    waitForInFlight: boolean;
    pollIntervalMs: number;
    maxWaitMs: number;
}

/** Default lower bound for a record TTL (1 hour). */
const DEFAULT_MIN_TTL_MS = 60 * 60 * 1000;
/** Default upper bound for a record TTL (1 day). */
const DEFAULT_MAX_TTL_MS = 24 * 60 * 60 * 1000;

const DEFAULT_CONFIG: ResolvedConfig = {
    defaultTtlMs: null,
    minTtlMs: DEFAULT_MIN_TTL_MS,
    maxTtlMs: DEFAULT_MAX_TTL_MS,
    lockTtlMs: undefined,
    namespace: undefined,
    retryOnFailure: false,
    waitForInFlight: false,
    pollIntervalMs: 50,
    maxWaitMs: 5_000,
};

/** Internal outcome of inspecting an already-existing record. */
type ExistingOutcome<TResponse> = { kind: 'replay'; value: TResponse } | { kind: 'supersede' };

/**
 * The framework-agnostic idempotency engine.
 *
 * Guarantees that an operation identified by a key runs at most once: duplicate
 * calls replay the stored result, mismatched payloads are rejected, and
 * in-flight duplicates are either rejected or awaited per configuration. The
 * engine depends only on the provider ports — never on a concrete backend.
 *
 * @example
 * ```ts
 * const guard = new IdemGuard({ storage, lock });
 * const charge = await guard.execute({
 *   key: req.headers['idempotency-key'],
 *   fingerprint: { method: 'POST', path: '/charges', body: req.body },
 *   fn: () => paymentGateway.charge(req.body),
 * });
 * ```
 */
export class IdemGuard {
    private readonly storage: StorageProvider;
    private readonly lock: LockProvider;
    private readonly fingerprintGenerator: FingerprintGenerator;
    private readonly metrics: MetricsProvider | undefined;
    private readonly logger: LoggerProvider | undefined;
    private readonly clock: Clock;
    private readonly config: ResolvedConfig;

    constructor(deps: IdemGuardDependencies, config: Partial<IdemGuardConfig> = {}) {
        this.storage = deps.storage;
        this.lock = deps.lock;
        this.fingerprintGenerator = deps.fingerprintGenerator ?? new FingerprintGenerator();
        this.metrics = deps.metrics;
        this.logger = deps.logger;
        this.clock = deps.clock ?? new SystemClock();
        this.config = {
            defaultTtlMs: config.defaultTtlMs !== undefined ? config.defaultTtlMs : DEFAULT_CONFIG.defaultTtlMs,
            minTtlMs: config.minTtlMs ?? DEFAULT_CONFIG.minTtlMs,
            maxTtlMs: config.maxTtlMs ?? DEFAULT_CONFIG.maxTtlMs,
            lockTtlMs: config.lockTtlMs ?? DEFAULT_CONFIG.lockTtlMs,
            namespace: config.namespace ?? DEFAULT_CONFIG.namespace,
            retryOnFailure: config.retryOnFailure ?? DEFAULT_CONFIG.retryOnFailure,
            waitForInFlight: config.waitForInFlight ?? DEFAULT_CONFIG.waitForInFlight,
            pollIntervalMs: config.pollIntervalMs ?? DEFAULT_CONFIG.pollIntervalMs,
            maxWaitMs: config.maxWaitMs ?? DEFAULT_CONFIG.maxWaitMs,
        };
    }

    /**
     * Run `fn` at most once for the given key, returning its result. Duplicate
     * calls replay the stored result instead of re-running `fn`.
     *
     * @throws {IdempotencyKeyRequiredError} When `key` is missing/blank.
     * @throws {HashMismatchError} When the key was used with a different payload.
     * @throws {LockAcquisitionError} When a duplicate is in flight (and waiting is off).
     * @throws {WaitTimeoutError} When waiting for an in-flight duplicate times out.
     */
    async execute<TResponse>(params: ExecuteParams<TResponse>): Promise<TResponse> {
        // 1. Validate input.
        this.validate(params);
        const { key, fn } = params;
        this.metrics?.increment(IdemGuardMetric.Requests);

        // 2. Generate fingerprint.
        const fingerprint = this.fingerprintGenerator.generate(params.fingerprint ?? {});

        const namespace = params.namespace ?? this.config.namespace;
        const storageKey = namespace ? `${namespace}:${key}` : key;
        const retryOnFailure = params.retryOnFailure ?? this.config.retryOnFailure;

        // 3. Check existing record + 4. Validate fingerprint.
        const existing = await this.storage.getRecord<TResponse>(storageKey);
        if (existing) {
            const outcome = await this.handleExisting(existing, fingerprint, storageKey, retryOnFailure);
            if (outcome.kind === 'replay') {
                this.metrics?.increment(IdemGuardMetric.CacheHits);
                this.logger?.info('idemguard.replayed', { key: storageKey });
                return outcome.value;
            }
            // 'supersede' — the stale record is reclaimed below, under the lock.
        }

        // The record TTL is always bounded to [minTtlMs, maxTtlMs]; a `null`
        // ("never expire") request resolves to maxTtlMs, so no record outlives
        // the dedup window. The lock TTL is a separate, unclamped concern.
        const requestedTtlMs = params.ttlMs !== undefined ? params.ttlMs : this.config.defaultTtlMs;
        const ttlMs = this.clampTtl(requestedTtlMs);
        const lockTtlMs = params.lockTtlMs ?? this.config.lockTtlMs;

        // 5. Acquire lock. The lock TTL is independent of the record TTL: the
        // record TTL is the dedup window (hours/days); the lock TTL only bounds
        // how long a crashed holder can block the key (seconds).
        const acquired = await this.acquireLock<TResponse>(storageKey, lockTtlMs, fingerprint, retryOnFailure);
        if (acquired.kind === 'replay') {
            this.metrics?.increment(IdemGuardMetric.CacheHits);
            return acquired.value;
        }
        const lockHandle = acquired.handle;
        this.metrics?.increment(IdemGuardMetric.LockAcquired);

        try {
            // Re-check under the lock to close the read-then-lock race.
            const current = await this.storage.getRecord<TResponse>(storageKey);
            if (
                current &&
                !this.isExpired(current) &&
                current.fingerprint === fingerprint &&
                current.status === RecordStatus.COMPLETED
            ) {
                this.metrics?.increment(IdemGuardMetric.CacheHits);
                return current.response as TResponse;
            }
            if (current) {
                // Stale (expired / failed-with-retry / dead in-flight): reclaim it.
                await this.storage.deleteRecord(storageKey);
            }

            // Create the PROCESSING record so concurrent readers see the lock.
            // It carries the lock's fencing token: every status transition below
            // is conditioned on it, so if this lock expires and another
            // execution supersedes the record, our late writes become no-ops
            // instead of clobbering the new owner's record.
            const startedAt = this.clock.now();
            const processing: IdempotencyRecord<TResponse> = {
                key: storageKey,
                fingerprint,
                status: RecordStatus.PROCESSING,
                lockToken: lockHandle.token,
                createdAt: startedAt,
                updatedAt: startedAt,
                expiresAt: new Date(startedAt.getTime() + ttlMs),
            };
            await this.storage.saveRecord(processing);
            this.metrics?.increment(IdemGuardMetric.CacheMisses);

            // 6. Execute the function.
            try {
                const response = await fn();
                // 7. Save the response (fenced on our lock token).
                const updated = await this.storage.updateRecord<TResponse>(
                    storageKey,
                    {
                        status: RecordStatus.COMPLETED,
                        response,
                        updatedAt: this.clock.now(),
                    },
                    { expectedLockToken: lockHandle.token },
                );
                if (!updated) {
                    this.logger?.warn('idemguard.fenced', { key: storageKey });
                }
                this.metrics?.increment(IdemGuardMetric.Completed);
                this.logger?.info('idemguard.completed', { key: storageKey });
                // 9. Return the response.
                return response;
            } catch (error) {
                const updated = await this.storage.updateRecord<TResponse>(
                    storageKey,
                    {
                        status: RecordStatus.FAILED,
                        error: toSerializedError(error),
                        updatedAt: this.clock.now(),
                    },
                    { expectedLockToken: lockHandle.token },
                );
                if (!updated) {
                    this.logger?.warn('idemguard.fenced', { key: storageKey });
                }
                this.metrics?.increment(IdemGuardMetric.Failed);
                this.logger?.error('idemguard.failed', { key: storageKey });
                throw error;
            }
        } finally {
            // 8. Release the lock.
            await this.lock.release(lockHandle);
        }
    }

    /**
     * Build an Express middleware that makes a route idempotent.
     *
     * @example
     * ```ts
     * app.post('/checkout', guard.middleware(), checkoutHandler);
     * ```
     *
     * @param options - Behaviour overrides (header name, key mode, TTL, ...).
     */
    middleware(options: ExpressMiddlewareOptions = {}): ExpressMiddleware {
        return createExpressMiddleware(this, options);
    }

    /** Step 1: reject blank keys and non-function operations. */
    private validate<TResponse>(params: ExecuteParams<TResponse>): void {
        if (typeof params.key !== 'string' || params.key.trim() === '') {
            throw new IdempotencyKeyRequiredError(undefined, { metadata: { key: params.key } });
        }
        if (typeof params.fn !== 'function') {
            throw new TypeError('IdemGuard.execute requires `fn` to be a function.');
        }
    }

    /** Inspect an existing record and decide whether to replay or supersede it. */
    private async handleExisting<TResponse>(
        existing: IdempotencyRecord<TResponse>,
        fingerprint: string,
        storageKey: string,
        retryOnFailure: boolean,
    ): Promise<ExistingOutcome<TResponse>> {
        if (this.isExpired(existing)) {
            return { kind: 'supersede' };
        }
        // A failed attempt that is going to be retried is superseded *before*
        // the fingerprint is validated: it produced no replayable result, so a
        // retry with a changed payload (corrected field, volatile value) must
        // re-execute rather than be rejected as key reuse.
        if (existing.status === RecordStatus.FAILED && retryOnFailure) {
            return { kind: 'supersede' };
        }
        if (existing.fingerprint !== fingerprint) {
            throw new HashMismatchError(undefined, {
                metadata: { key: storageKey, expected: existing.fingerprint, actual: fingerprint },
            });
        }
        switch (existing.status) {
            case RecordStatus.COMPLETED:
                return { kind: 'replay', value: existing.response as TResponse };
            case RecordStatus.FAILED:
                // retryOnFailure is false here (the true case superseded above).
                throw reconstructError(existing.error ?? { name: 'Error', message: 'Unknown error' });
            case RecordStatus.PROCESSING:
                if (this.config.waitForInFlight) {
                    return await this.waitForInFlight<TResponse>(storageKey, fingerprint, retryOnFailure);
                }
                // A PROCESSING record alone does NOT prove the holder is alive:
                // if the process crashed mid-flight, the record is stranded while
                // its lock expires on its own short TTL. So don't reject here on
                // the record's say-so — defer to the lock (the source of truth on
                // liveness). 'supersede' routes us into acquireLock, which:
                //   • throws LockAcquisitionError if the lock is still HELD
                //     (holder genuinely alive — a real duplicate), or
                //   • acquires it if the lock is FREE (holder crashed), then the
                //     post-lock re-check reclaims the stale record and re-runs.
                // Recovery from a crash is thus bounded by lockTtlMs (seconds),
                // not the record TTL (hours). SAFETY: size lockTtlMs ABOVE your
                // slowest operation so a still-running holder never looks free.
                return { kind: 'supersede' };
            default:
                return { kind: 'supersede' };
        }
    }

    /** Poll until an in-flight duplicate settles, or time out. */
    private async waitForInFlight<TResponse>(
        storageKey: string,
        fingerprint: string,
        retryOnFailure: boolean,
    ): Promise<ExistingOutcome<TResponse>> {
        const deadline = this.clock.now().getTime() + this.config.maxWaitMs;
        for (;;) {
            await sleep(this.config.pollIntervalMs);
            const record = await this.storage.getRecord<TResponse>(storageKey);
            if (!record || this.isExpired(record)) {
                return { kind: 'supersede' };
            }
            // Same ordering as handleExisting: a retryable failure supersedes
            // before the fingerprint is validated.
            if (record.status === RecordStatus.FAILED && retryOnFailure) {
                return { kind: 'supersede' };
            }
            if (record.fingerprint !== fingerprint) {
                throw new HashMismatchError(undefined, {
                    metadata: { key: storageKey, expected: record.fingerprint, actual: fingerprint },
                });
            }
            if (record.status === RecordStatus.COMPLETED) {
                return { kind: 'replay', value: record.response as TResponse };
            }
            if (record.status === RecordStatus.FAILED) {
                // retryOnFailure is false here (the true case superseded above).
                throw reconstructError(record.error ?? { name: 'Error', message: 'Unknown error' });
            }
            if (this.clock.now().getTime() >= deadline) {
                this.metrics?.increment(IdemGuardMetric.Timeouts);
                throw new WaitTimeoutError(undefined, {
                    metadata: { key: storageKey, waitedMs: this.config.maxWaitMs },
                });
            }
        }
    }

    /**
     * Acquire the lock, replaying a completed result if the lock is contended.
     *
     * With `waitForInFlight` enabled, contention is not terminal: the loop
     * keeps polling the lock (and the record, to replay as soon as the holder
     * settles) until `maxWaitMs` elapses. This covers duplicates that arrive
     * before the holder has written its PROCESSING record — the pre-lock
     * record check alone cannot see those.
     */
    private async acquireLock<TResponse>(
        storageKey: string,
        lockTtlMs: number | undefined,
        fingerprint: string,
        retryOnFailure: boolean,
    ): Promise<{ kind: 'acquired'; handle: LockHandle } | { kind: 'replay'; value: TResponse }> {
        const waitDeadline = this.config.waitForInFlight ? this.clock.now().getTime() + this.config.maxWaitMs : null;
        for (;;) {
            const handle = await this.lock.acquire(
                storageKey,
                lockTtlMs === undefined ? undefined : { ttlMs: lockTtlMs },
            );
            if (handle) {
                return { kind: 'acquired', handle };
            }

            // Lock is held elsewhere: settle from the record when possible.
            const record = await this.storage.getRecord<TResponse>(storageKey);
            if (record && !this.isExpired(record)) {
                // A retryable failure is reclaimed under the lock, so it falls
                // through to wait/throw *before* fingerprint validation (same
                // ordering as handleExisting).
                if (!(record.status === RecordStatus.FAILED && retryOnFailure)) {
                    if (record.fingerprint !== fingerprint) {
                        throw new HashMismatchError(undefined, {
                            metadata: { key: storageKey, expected: record.fingerprint, actual: fingerprint },
                        });
                    }
                    if (record.status === RecordStatus.COMPLETED) {
                        return { kind: 'replay', value: record.response as TResponse };
                    }
                    if (record.status === RecordStatus.FAILED) {
                        throw reconstructError(record.error ?? { name: 'Error', message: 'Unknown error' });
                    }
                }
            }

            if (waitDeadline === null) {
                this.metrics?.increment(IdemGuardMetric.LockFailed);
                throw new LockAcquisitionError(undefined, { metadata: { key: storageKey } });
            }
            if (this.clock.now().getTime() >= waitDeadline) {
                this.metrics?.increment(IdemGuardMetric.Timeouts);
                throw new WaitTimeoutError(undefined, {
                    metadata: { key: storageKey, waitedMs: this.config.maxWaitMs },
                });
            }
            await sleep(this.config.pollIntervalMs);
        }
    }

    /**
     * Bound a requested TTL to the configured `[minTtlMs, maxTtlMs]` window.
     * `null` ("never expire") resolves to `maxTtlMs`, so the result is always a
     * concrete, capped duration — never an unbounded record.
     */
    private clampTtl(ttlMs: number | null): number {
        const requested = ttlMs ?? this.config.maxTtlMs;
        return Math.min(this.config.maxTtlMs, Math.max(this.config.minTtlMs, requested));
    }

    /** A record is expired if explicitly marked, or past its `expiresAt`. */
    private isExpired(record: IdempotencyRecord): boolean {
        if (record.status === RecordStatus.EXPIRED) {
            return true;
        }
        if (record.expiresAt === null) {
            return false;
        }
        return record.expiresAt.getTime() <= this.clock.now().getTime();
    }
}
