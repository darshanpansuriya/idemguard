/**
 * Public type definitions for IdemGuard.
 *
 * Shared contracts (records, status, configuration) live here so that every
 * other layer depends on types — never on concrete implementations.
 */
export { RecordStatus } from './record-status';
export type { SerializedError } from './serialized-error';
export type { IdempotencyRecord } from './idempotency-record';
export type { IdemGuardConfig } from './config';
