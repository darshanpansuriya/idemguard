import { createHash } from 'node:crypto';
import type { IdempotencyRecord, RecordStatus, SerializedError } from '../../types/index';
import type { RecordUpdate, StorageProvider, UpdateRecordOptions } from '../../providers/index';
import { StorageError } from '../../errors/index';
import { SystemClock } from '../../utils/index';
import type { Clock } from '../../utils/index';

/** The JSON-serialized shape of a record stored under a Redis key. */
interface RedisRecordDocument {
    key: string;
    fingerprint: string;
    status: RecordStatus;
    /** Fencing token of the lock held by the execution that created the record. */
    lockToken?: string;
    response?: unknown;
    error?: SerializedError;
    /** ISO-8601 timestamps (Dates do not survive JSON on their own). */
    createdAt: string;
    updatedAt: string;
    /** ISO-8601, or `null` when the record never expires. */
    expiresAt: string | null;
}

/**
 * The minimal Redis command surface {@link RedisStorageProvider} depends on.
 *
 * Both `ioredis`'s `Redis` (standalone or Sentinel-backed) and `Cluster`
 * clients structurally satisfy this interface. Only single-key commands are
 * used, which keeps it Cluster-safe (no cross-slot operations). All writes are
 * routed through Lua so the client surface stays tiny — just `get`, `del` and
 * `eval`/`evalsha`.
 */
export interface RedisStorageClient {
    /** `GET key` — the raw stored JSON, or `null` when absent/expired. */
    get(key: string): Promise<string | null>;
    /** `DEL key` — number of keys removed (0 or 1). */
    del(key: string): Promise<number>;
    /** Evaluate a Lua script (used for atomic save and fenced compare-and-set). */
    eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
    /**
     * Evaluate a server-cached script by its SHA-1. Optional: when present
     * (ioredis exposes it), writes avoid re-sending the script body, falling
     * back to `eval` on `NOSCRIPT`.
     */
    evalsha?(sha: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
}

/** Options for {@link RedisStorageProvider}. */
export interface RedisStorageProviderOptions {
    /** Prefix applied to every record key. Defaults to `"idemguard:rec:"`. */
    keyPrefix?: string;
    /** Optional clock (injected for deterministic TTL math in tests). */
    clock?: Clock;
}

/**
 * Save script: write the record, applying a `PX` expiry only when one is given.
 * `ARGV[1]` is the JSON blob; `ARGV[2]` is the TTL in ms, or `""`/`"0"` for a
 * non-expiring record.
 */
const SAVE_SCRIPT = `
local ttl = tonumber(ARGV[2])
if ttl and ttl > 0 then
  redis.call("SET", KEYS[1], ARGV[1], "PX", ttl)
else
  redis.call("SET", KEYS[1], ARGV[1])
end
return "OK"
`;

/**
 * Fenced update script: overwrite the record only if it still exists and (when
 * a fencing token is supplied) still carries that token. The merged blob is
 * built in JS and written verbatim — the script only *decodes* the current blob
 * to read `lockToken`, never re-encodes it, so arbitrary `response` payloads are
 * never mangled by Lua's JSON handling.
 *
 * `ARGV[1]` merged blob · `ARGV[2]` expected token (`""` = unfenced) ·
 * `ARGV[3]` TTL directive: `"keep"` (preserve current PX), `"none"` (clear
 * expiry) or a positive number of ms.
 */
const UPDATE_SCRIPT = `
local cur = redis.call("GET", KEYS[1])
if not cur then return nil end
if ARGV[2] ~= "" then
  local ok, rec = pcall(cjson.decode, cur)
  if not ok or rec.lockToken ~= ARGV[2] then return nil end
end
if ARGV[3] == "keep" then
  redis.call("SET", KEYS[1], ARGV[1], "KEEPTTL")
elseif ARGV[3] == "none" then
  redis.call("SET", KEYS[1], ARGV[1])
else
  redis.call("SET", KEYS[1], ARGV[1], "PX", tonumber(ARGV[3]))
end
return 1
`;

const SAVE_SCRIPT_SHA = createHash('sha1').update(SAVE_SCRIPT).digest('hex');
const UPDATE_SCRIPT_SHA = createHash('sha1').update(UPDATE_SCRIPT).digest('hex');

/** Redis raises `NOSCRIPT` when an EVALSHA references a script it has not cached. */
function isNoScriptError(error: unknown): boolean {
    return error instanceof Error && error.message.includes('NOSCRIPT');
}

/**
 * Redis-backed {@link StorageProvider}.
 *
 * Each record is stored as a single JSON string under `keyPrefix + key`, with a
 * native Redis `PX` expiry derived from the record's `expiresAt` — so expiry is
 * exact and reaping is automatic (no TTL monitor, unlike Mongo). Status
 * transitions use an atomic Lua compare-and-set fenced on the lock token, so a
 * stale execution can never clobber a record a newer execution owns.
 *
 * Requires Redis 6.0+ (`SET ... KEEPTTL`). Because everything lives in RAM,
 * size `maxmemory` for your peak and prefer `maxmemory-policy noeviction` (or
 * enough headroom) so idempotency keys are never silently evicted; enable AOF
 * if the dedup window must survive a restart.
 *
 * @example
 * ```ts
 * import Redis from 'ioredis';
 * const storage = new RedisStorageProvider(new Redis(process.env.REDIS_URL));
 * ```
 */
export class RedisStorageProvider implements StorageProvider {
    private readonly client: RedisStorageClient;
    private readonly keyPrefix: string;
    private readonly clock: Clock;

    constructor(client: RedisStorageClient, options: RedisStorageProviderOptions = {}) {
        this.client = client;
        this.keyPrefix = options.keyPrefix ?? 'idemguard:rec:';
        this.clock = options.clock ?? new SystemClock();
    }

    async getRecord<TResponse = unknown>(key: string): Promise<IdempotencyRecord<TResponse> | null> {
        let raw: string | null;
        try {
            raw = await this.client.get(this.keyPrefix + key);
        } catch (cause) {
            throw this.storageError('getRecord', key, cause);
        }
        return raw === null ? null : this.toRecord<TResponse>(JSON.parse(raw) as RedisRecordDocument);
    }

    async saveRecord<TResponse = unknown>(record: IdempotencyRecord<TResponse>): Promise<void> {
        const blob = JSON.stringify(this.toDocument(record));
        const ttlMs = this.ttlMsUntil(record.expiresAt);
        try {
            await this.runScript(SAVE_SCRIPT, SAVE_SCRIPT_SHA, this.keyPrefix + record.key, [
                blob,
                ttlMs === null ? '' : String(ttlMs),
            ]);
        } catch (cause) {
            throw this.storageError('saveRecord', record.key, cause);
        }
    }

    async updateRecord<TResponse = unknown>(
        key: string,
        update: RecordUpdate<TResponse>,
        options?: UpdateRecordOptions,
    ): Promise<IdempotencyRecord<TResponse> | null> {
        const redisKey = this.keyPrefix + key;

        let raw: string | null;
        try {
            raw = await this.client.get(redisKey);
        } catch (cause) {
            throw this.storageError('updateRecord', key, cause);
        }
        if (raw === null) {
            return null;
        }

        const current = this.toRecord<TResponse>(JSON.parse(raw) as RedisRecordDocument);
        // Cheap JS-side fence pre-check; the script re-checks the token under
        // the same key so the decision is atomic against a concurrent writer.
        if (options?.expectedLockToken !== undefined && current.lockToken !== options.expectedLockToken) {
            return null;
        }

        const merged: IdempotencyRecord<TResponse> = { ...current, ...update };
        const blob = JSON.stringify(this.toDocument(merged));
        const ttlDirective = this.ttlDirective(update);

        let result: unknown;
        try {
            result = await this.runScript(UPDATE_SCRIPT, UPDATE_SCRIPT_SHA, redisKey, [
                blob,
                options?.expectedLockToken ?? '',
                ttlDirective,
            ]);
        } catch (cause) {
            throw this.storageError('updateRecord', key, cause);
        }
        // The script returns `1` on success and `nil` (→ `null`) when the record
        // vanished or the fencing token no longer matched.
        return result === 1 ? merged : null;
    }

    async deleteRecord(key: string): Promise<boolean> {
        try {
            const removed = await this.client.del(this.keyPrefix + key);
            return removed > 0;
        } catch (cause) {
            throw this.storageError('deleteRecord', key, cause);
        }
    }

    /** Remaining ms until `expiresAt`, or `null` for a non-expiring record. */
    private ttlMsUntil(expiresAt: Date | null): number | null {
        if (expiresAt === null) {
            return null;
        }
        // Floor at 1ms: `SET ... PX 0` is rejected by Redis, and an already-past
        // expiry should still set the key (the engine treats it as expired on read).
        return Math.max(1, expiresAt.getTime() - this.clock.now().getTime());
    }

    /** Translate an update's `expiresAt` change into a script TTL directive. */
    private ttlDirective(update: RecordUpdate): string {
        if (update.expiresAt === undefined) {
            return 'keep';
        }
        if (update.expiresAt === null) {
            return 'none';
        }
        return String(Math.max(1, update.expiresAt.getTime() - this.clock.now().getTime()));
    }

    /** Map a domain record to its persisted document (Dates → ISO strings). */
    private toDocument<TResponse>(record: IdempotencyRecord<TResponse>): RedisRecordDocument {
        const doc: RedisRecordDocument = {
            key: record.key,
            fingerprint: record.fingerprint,
            status: record.status,
            createdAt: record.createdAt.toISOString(),
            updatedAt: record.updatedAt.toISOString(),
            expiresAt: record.expiresAt === null ? null : record.expiresAt.toISOString(),
        };
        if (record.lockToken !== undefined) {
            doc.lockToken = record.lockToken;
        }
        if (record.response !== undefined) {
            doc.response = record.response;
        }
        if (record.error !== undefined) {
            doc.error = record.error;
        }
        return doc;
    }

    /** Map a persisted document back to a domain record (ISO strings → Dates). */
    private toRecord<TResponse>(doc: RedisRecordDocument): IdempotencyRecord<TResponse> {
        const record: IdempotencyRecord<TResponse> = {
            key: doc.key,
            fingerprint: doc.fingerprint,
            status: doc.status,
            createdAt: new Date(doc.createdAt),
            updatedAt: new Date(doc.updatedAt),
            expiresAt: doc.expiresAt === null ? null : new Date(doc.expiresAt),
        };
        if (doc.lockToken !== undefined) {
            record.lockToken = doc.lockToken;
        }
        if (doc.response !== undefined) {
            record.response = doc.response as TResponse;
        }
        if (doc.error !== undefined) {
            record.error = doc.error;
        }
        return record;
    }

    /**
     * Prefer `EVALSHA` (no script body on the wire) when the client supports it,
     * falling back to `EVAL` the first time a node reports `NOSCRIPT` — which
     * also caches the script server-side for subsequent calls.
     */
    private async runScript(
        script: string,
        sha: string,
        redisKey: string,
        args: (string | number)[],
    ): Promise<unknown> {
        if (this.client.evalsha) {
            try {
                return await this.client.evalsha(sha, 1, redisKey, ...args);
            } catch (error) {
                if (!isNoScriptError(error)) {
                    throw error;
                }
            }
        }
        return this.client.eval(script, 1, redisKey, ...args);
    }

    private storageError(operation: string, key: string, cause: unknown): StorageError {
        return new StorageError(`Redis storage operation "${operation}" failed.`, {
            cause,
            metadata: { key, operation },
        });
    }
}
