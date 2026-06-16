/**
 * Stable, machine-readable codes for every IdemGuard failure mode.
 *
 * Callers should branch on `error.code` rather than on class identity or
 * message text, so codes are part of the public contract and must not change.
 */
export enum IdemGuardErrorCode {
    /** No idempotency key was supplied for an operation that requires one. */
    IDEMPOTENCY_KEY_REQUIRED = 'IDEMPOTENCY_KEY_REQUIRED',
    /** A key was reused with a request payload that differs from the original. */
    HASH_MISMATCH = 'HASH_MISMATCH',
    /** The processing lock could not be acquired (a duplicate is in flight). */
    LOCK_ACQUISITION_FAILED = 'LOCK_ACQUISITION_FAILED',
    /** Timed out waiting for an in-flight operation to settle. */
    WAIT_TIMEOUT = 'WAIT_TIMEOUT',
    /** The underlying storage backend raised an error. */
    STORAGE_ERROR = 'STORAGE_ERROR',
}
