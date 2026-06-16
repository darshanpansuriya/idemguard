/**
 * Lifecycle state of a stored idempotency record.
 *
 * A record moves PROCESSING -> COMPLETED | FAILED. EXPIRED is a terminal
 * marker applied when a record has outlived its TTL and is eligible for
 * eviction / re-execution.
 *
 * String-valued so records remain human-readable and stable when serialized
 * to any backend (in-memory, Redis, MongoDB, ...).
 */
export enum RecordStatus {
    /** The operation is currently executing; the key is locked. */
    PROCESSING = 'PROCESSING',
    /** The operation finished successfully; `response` holds the result. */
    COMPLETED = 'COMPLETED',
    /** The operation threw; `error` holds the serialized failure. */
    FAILED = 'FAILED',
    /** The record outlived its TTL and may be evicted or replayed. */
    EXPIRED = 'EXPIRED',
}
