/**
 * Instance-level configuration for an IdemGuard.
 *
 * Pure, serializable policy data — no ports or callbacks live here (those are
 * injected separately). Per-operation overrides are expressed via the fields
 * of `ExecuteParams`.
 */
export interface IdemGuardConfig {
    /**
     * Default time-to-live, in milliseconds, applied to a new record when an
     * execution does not override it. `null` requests "never expire", but the
     * effective TTL is always clamped into the {@link minTtlMs}–{@link maxTtlMs}
     * window — so `null` resolves to {@link maxTtlMs}, not an unbounded record.
     */
    defaultTtlMs: number | null;

    /**
     * Lower bound, in milliseconds, for a record's TTL. Any resolved TTL below
     * this is raised to it, so a record is always kept long enough for a
     * legitimate retry to be deduplicated. Defaults to `3_600_000` (1 hour).
     */
    minTtlMs?: number;

    /**
     * Upper bound, in milliseconds, for a record's TTL. Any resolved TTL above
     * this — including a `null` ("never expire") request — is capped to it, so
     * no record outlives the dedup window. Defaults to `86_400_000` (1 day).
     */
    maxTtlMs?: number;

    /**
     * TTL, in milliseconds, for the *processing lock* — deliberately separate
     * from the record TTL. Size it slightly above your worst-case operation
     * duration (seconds, not the hours/days of a dedup window) so a crashed
     * holder frees the key quickly without the lock ever expiring mid-run.
     * When omitted, the lock provider's own default applies (e.g. 30s for
     * `RedisLockProvider`).
     */
    lockTtlMs?: number;

    /**
     * Optional namespace prefixed to every key, isolating tenants or operation
     * types that might otherwise collide on the same backend.
     */
    namespace?: string;

    /**
     * Whether a record in {@link RecordStatus.FAILED} may be re-executed on a
     * subsequent call with the same key. When `false` (default), the stored
     * failure is replayed instead of retried.
     */
    retryOnFailure?: boolean;

    /**
     * Behavior when a duplicate arrives while the original is still
     * {@link RecordStatus.PROCESSING}. When `true`, the guard waits for the
     * in-flight execution to settle; when `false` (default), it rejects
     * immediately so the caller can decide.
     */
    waitForInFlight?: boolean;

    /**
     * Poll interval, in milliseconds, used while waiting on an in-flight
     * execution. Only meaningful when `waitForInFlight` is `true`.
     */
    pollIntervalMs?: number;

    /**
     * Maximum time, in milliseconds, to wait for an in-flight execution before
     * giving up. Only meaningful when `waitForInFlight` is `true`.
     */
    maxWaitMs?: number;
}
