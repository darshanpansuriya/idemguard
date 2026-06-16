import type { RecordStatus } from './record-status';
import type { SerializedError } from './serialized-error';

/**
 * The persisted unit of idempotency.
 *
 * One record represents a single logical operation, addressed by its `key`.
 * The guard creates it in {@link RecordStatus.PROCESSING}, then transitions it
 * to {@link RecordStatus.COMPLETED} (populating `response`) or
 * {@link RecordStatus.FAILED} (populating `error`).
 *
 * Invariants (enforced by the core, documented here):
 * - `response` is present iff `status` is `COMPLETED`.
 * - `error` is present iff `status` is `FAILED`.
 * - `key`, `fingerprint` and `createdAt` are immutable for the record's life.
 *
 * @typeParam TResponse - The shape of the operation's successful result.
 */
export interface IdempotencyRecord<TResponse = unknown> {
    /** The (namespaced) idempotency key uniquely identifying the operation. */
    readonly key: string;

    /**
     * Deterministic hash of the request payload. Used to detect a key being
     * reused with a different request body (a client bug or replay attack).
     */
    readonly fingerprint: string;

    /** Current lifecycle state of the record. */
    status: RecordStatus;

    /**
     * Fencing token of the lock held by the execution that created this
     * record. Status transitions are conditioned on it (via
     * `updateRecord`'s `expectedLockToken`), so an execution whose lock
     * expired can never clobber a record now owned by a newer execution.
     */
    lockToken?: string;

    /** The successful result. Present only when `status` is `COMPLETED`. */
    response?: TResponse;

    /** The captured failure. Present only when `status` is `FAILED`. */
    error?: SerializedError;

    /** When the record was first created (operation first seen). */
    readonly createdAt: Date;

    /** When the record was last mutated (status transition). */
    updatedAt: Date;

    /**
     * When the record expires and becomes eligible for eviction / replay.
     * `null` means the record never expires.
     */
    expiresAt: Date | null;
}
