import type { IdempotencyRecord } from '../types/index';

/**
 * The mutable subset of an {@link IdempotencyRecord} that may be patched after
 * creation. Immutable identity fields (`key`, `fingerprint`, `createdAt`) are
 * intentionally excluded so a storage backend can never rewrite them.
 *
 * @typeParam TResponse - The shape of the operation's successful result.
 */
export type RecordUpdate<TResponse = unknown> = Partial<
    Pick<IdempotencyRecord<TResponse>, 'status' | 'response' | 'error' | 'updatedAt' | 'expiresAt'>
>;

/** Options controlling a single {@link StorageProvider.updateRecord} call. */
export interface UpdateRecordOptions {
    /**
     * Fencing condition: apply the update only if the stored record's
     * `lockToken` equals this value. When the tokens differ (the caller's lock
     * expired and another execution superseded the record), the update is a
     * no-op and `null` is returned — a stale execution can never clobber a
     * record it no longer owns.
     */
    expectedLockToken?: string;
}

/**
 * Port for durable persistence of idempotency records.
 *
 * Implemented by adapters (in-memory, Redis, MongoDB, ...). The core depends
 * only on this contract, never on a concrete backend. Implementations should
 * surface backend failures as a `StorageError`.
 *
 * Concurrency control (locking) is deliberately a separate concern — see
 * {@link LockProvider}.
 */
export interface StorageProvider {
    /**
     * Fetch the record stored under `key`.
     *
     * @param key - The (namespaced) idempotency key.
     * @returns The record, or `null` if no record exists for the key.
     */
    getRecord<TResponse = unknown>(key: string): Promise<IdempotencyRecord<TResponse> | null>;

    /**
     * Persist a newly created record.
     *
     * @param record - The fully-formed record to store.
     */
    saveRecord<TResponse = unknown>(record: IdempotencyRecord<TResponse>): Promise<void>;

    /**
     * Apply a partial update to the record stored under `key`.
     *
     * @param key - The (namespaced) idempotency key.
     * @param update - The mutable fields to patch.
     * @param options - Optional fencing condition (see {@link UpdateRecordOptions}).
     * @returns The updated record, or `null` if no record exists for the key
     *   (or the fencing condition was not met).
     */
    updateRecord<TResponse = unknown>(
        key: string,
        update: RecordUpdate<TResponse>,
        options?: UpdateRecordOptions,
    ): Promise<IdempotencyRecord<TResponse> | null>;

    /**
     * Remove the record stored under `key`.
     *
     * @param key - The (namespaced) idempotency key.
     * @returns `true` if a record was deleted, `false` if none existed.
     */
    deleteRecord(key: string): Promise<boolean>;
}
