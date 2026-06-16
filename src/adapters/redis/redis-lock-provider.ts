import { createHash, randomUUID } from 'node:crypto';
import type { LockAcquireOptions, LockHandle, LockProvider } from '../../providers/index';
import { StorageError } from '../../errors/index';

/**
 * The minimal Redis command surface {@link RedisLockProvider} depends on.
 *
 * Both `ioredis`'s `Redis` (standalone or Sentinel-backed) and `Cluster`
 * clients structurally satisfy this interface, so the same provider works
 * across every topology. Only single-key commands are used, which keeps it
 * Cluster-safe (no cross-slot operations).
 */
export interface RedisLockClient {
    /**
     * `SET key value PX ttl NX` — atomically set the key only if absent, with a
     * millisecond expiry. Resolves to `"OK"` when set, or `null` when the key
     * already exists. The `PX`-before-`NX` argument order matches ioredis's
     * typed overloads, so an `ioredis` client satisfies this structurally.
     */
    set(key: string, value: string, px: 'PX', ttlMs: number, nx: 'NX'): Promise<'OK' | null>;
    /** Evaluate a Lua script (used for the atomic compare-and-delete release). */
    eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
    /**
     * Evaluate a server-cached script by its SHA-1. Optional: when present
     * (ioredis exposes it), release avoids re-sending the script body on every
     * call, falling back to `eval` on `NOSCRIPT`.
     */
    evalsha?(sha: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
}

/** Options for {@link RedisLockProvider}. */
export interface RedisLockProviderOptions {
    /** Prefix applied to every lock key. Defaults to `"idemguard:lock:"`. */
    keyPrefix?: string;
    /**
     * TTL (ms) used when {@link LockAcquireOptions.ttlMs} is not supplied. A TTL
     * is mandatory — the lock is always set with `PX` so a crashed holder cannot
     * deadlock the key. Defaults to `30000`.
     */
    defaultTtlMs?: number;
}

/**
 * Release script: delete the key only if it still holds *our* token. Running
 * the check and delete inside Lua makes it a single atomic step, so we never
 * release a lock that has expired and been re-acquired by another holder.
 */
const RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

/** SHA-1 of {@link RELEASE_SCRIPT}, for `EVALSHA` (Redis keys scripts by it). */
const RELEASE_SCRIPT_SHA = createHash('sha1').update(RELEASE_SCRIPT).digest('hex');

/** Redis raises `NOSCRIPT` when an EVALSHA references a script it has not cached. */
function isNoScriptError(error: unknown): boolean {
    return error instanceof Error && error.message.includes('NOSCRIPT');
}

/**
 * Redis-backed {@link LockProvider}.
 *
 * Acquisition is a single atomic `SET key value PX ttl NX` (never GET-then-SET),
 * and release is an atomic Lua compare-and-delete keyed on a per-acquisition
 * fencing token. The client is injected, so it composes with standalone,
 * Sentinel, or Cluster `ioredis` connections.
 *
 * @example
 * ```ts
 * import Redis from 'ioredis';
 * const lock = new RedisLockProvider(new Redis(process.env.REDIS_URL));
 * // Sentinel:
 * const lock = new RedisLockProvider(new Redis({ sentinels, name: 'mymaster' }));
 * // Cluster:
 * const lock = new RedisLockProvider(new Redis.Cluster(nodes));
 * ```
 */
export class RedisLockProvider implements LockProvider {
    private readonly client: RedisLockClient;
    private readonly keyPrefix: string;
    private readonly defaultTtlMs: number;

    constructor(client: RedisLockClient, options: RedisLockProviderOptions = {}) {
        this.client = client;
        this.keyPrefix = options.keyPrefix ?? 'idemguard:lock:';
        this.defaultTtlMs = options.defaultTtlMs ?? 30_000;
    }

    async acquire(key: string, options?: LockAcquireOptions): Promise<LockHandle | null> {
        const ttlMs = options?.ttlMs ?? this.defaultTtlMs;
        const token = randomUUID();
        const redisKey = this.keyPrefix + key;

        let result: 'OK' | null;
        try {
            result = await this.client.set(redisKey, token, 'PX', ttlMs, 'NX');
        } catch (cause) {
            throw new StorageError('Failed to acquire Redis lock.', {
                cause,
                metadata: { key, operation: 'acquire' },
            });
        }

        if (result !== 'OK') {
            return null;
        }

        return {
            key,
            token,
            expiresAt: new Date(Date.now() + ttlMs),
        };
    }

    async release(handle: LockHandle): Promise<boolean> {
        const redisKey = this.keyPrefix + handle.key;

        let result: unknown;
        try {
            result = await this.runReleaseScript(redisKey, handle.token);
        } catch (cause) {
            throw new StorageError('Failed to release Redis lock.', {
                cause,
                metadata: { key: handle.key, operation: 'release' },
            });
        }

        return result === 1;
    }

    /**
     * Prefer `EVALSHA` (no script body on the wire) when the client supports
     * it, falling back to `EVAL` the first time a node reports `NOSCRIPT` —
     * which also caches the script server-side for subsequent calls.
     */
    private async runReleaseScript(redisKey: string, token: string): Promise<unknown> {
        if (this.client.evalsha) {
            try {
                return await this.client.evalsha(RELEASE_SCRIPT_SHA, 1, redisKey, token);
            } catch (error) {
                if (!isNoScriptError(error)) {
                    throw error;
                }
            }
        }
        return this.client.eval(RELEASE_SCRIPT, 1, redisKey, token);
    }
}
