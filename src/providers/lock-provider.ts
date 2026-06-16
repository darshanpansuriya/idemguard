/**
 * An opaque handle representing ownership of an acquired lock.
 *
 * The `token` is a fencing token: {@link LockProvider.release} must verify it so
 * a holder can only release the lock it actually owns (never one that has since
 * expired and been re-acquired by someone else).
 */
export interface LockHandle {
    /** The (namespaced) key the lock guards. */
    readonly key: string;
    /** Unique ownership token issued at acquisition time. */
    readonly token: string;
    /** When the lock auto-expires, or `null` if it never does. */
    readonly expiresAt: Date | null;
}

/** Options controlling a single {@link LockProvider.acquire} attempt. */
export interface LockAcquireOptions {
    /**
     * Time-to-live for the lock, in milliseconds. After this elapses the lock
     * is considered released so a crashed holder cannot deadlock the key.
     * Omit for a non-expiring lock.
     */
    ttlMs?: number;
}

/**
 * Port for distributed mutual exclusion around an idempotency key.
 *
 * `acquire` is non-blocking: it either takes the lock and returns a handle, or
 * returns `null` immediately if another holder owns it. Waiting/retry policy is
 * the caller's concern, not the lock's.
 */
export interface LockProvider {
    /**
     * Attempt to acquire the lock for `key` without blocking.
     *
     * @param key - The (namespaced) key to lock.
     * @param options - Optional acquisition settings (e.g. TTL).
     * @returns A {@link LockHandle} on success, or `null` if already held.
     */
    acquire(key: string, options?: LockAcquireOptions): Promise<LockHandle | null>;

    /**
     * Release a previously acquired lock.
     *
     * @param handle - The handle returned by a successful `acquire`.
     * @returns `true` if this holder still owned the lock and released it;
     *   `false` if the lock had already expired or been taken over.
     */
    release(handle: LockHandle): Promise<boolean>;
}
