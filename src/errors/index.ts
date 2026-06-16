/**
 * Error hierarchy for IdemGuard.
 *
 * Typed, discriminable error classes — all extending {@link IdemGuardError} —
 * so callers can branch on failure modes via `instanceof` or the stable
 * `error.code` without string matching.
 */
export { IdemGuardErrorCode } from './error-codes';
export { IdemGuardError } from './idem-guard-error';
export type { ErrorMetadata, IdemGuardErrorOptions } from './idem-guard-error';
export { IdempotencyKeyRequiredError } from './idempotency-key-required-error';
export { HashMismatchError } from './hash-mismatch-error';
export { LockAcquisitionError } from './lock-acquisition-error';
export { WaitTimeoutError } from './wait-timeout-error';
export { StorageError } from './storage-error';
