/**
 * Canonical metric names emitted by the IdemGuard core.
 *
 * Stable strings so any {@link MetricsProvider} (StatsD, Prometheus, the bundled
 * {@link InMemoryMetrics}, ...) can record them consistently.
 */
export const IdemGuardMetric = {
    /** Every guarded `execute` call that passes validation. */
    Requests: 'idemguard.requests',
    /** A stored result was replayed instead of re-running the operation. */
    CacheHits: 'idemguard.cache_hits',
    /** No usable stored result; the operation had to run. */
    CacheMisses: 'idemguard.cache_misses',
    /** The processing lock was acquired. */
    LockAcquired: 'idemguard.lock_acquired',
    /** The processing lock could not be acquired (duplicate in flight). */
    LockFailed: 'idemguard.lock_failed',
    /** Timed out waiting for an in-flight duplicate to settle. */
    Timeouts: 'idemguard.timeouts',
    /** The operation ran and completed successfully. */
    Completed: 'idemguard.completed',
    /** The operation ran and threw. */
    Failed: 'idemguard.failed',
} as const;

/** Union of the canonical metric name string literals. */
export type IdemGuardMetricName = (typeof IdemGuardMetric)[keyof typeof IdemGuardMetric];
