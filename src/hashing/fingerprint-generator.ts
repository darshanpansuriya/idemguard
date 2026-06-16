import { createHash } from 'node:crypto';
import type { BinaryToTextEncoding } from 'node:crypto';
import { configure } from 'safe-stable-stringify';

/**
 * The request facets that contribute to an operation's fingerprint.
 *
 * Every field is optional: callers fingerprint whatever uniquely identifies the
 * request. Two inputs that are deeply equal — regardless of object property
 * order — always produce the same fingerprint.
 */
export interface FingerprintInput {
    /** HTTP method or operation verb (e.g. "POST", "charge"). */
    method?: string;
    /** Request path or logical resource (e.g. "/v1/payments"). */
    path?: string;
    /** Request body / payload. Any JSON-serializable shape. */
    body?: unknown;
    /** Query parameters. Any JSON-serializable shape. */
    query?: unknown;
    /** The acting user / tenant identifier, scoping the fingerprint. */
    userId?: string;
}

/** Construction options for {@link FingerprintGenerator}. */
export interface FingerprintGeneratorOptions {
    /** Hash algorithm passed to `crypto.createHash`. Defaults to `"sha256"`. */
    algorithm?: string;
    /** Digest output encoding. Defaults to `"hex"`. */
    encoding?: BinaryToTextEncoding;
}

/**
 * Deterministically serialize a value with recursively sorted object keys, so
 * property order never affects the output. Array order is preserved (it is
 * semantically significant).
 */
const serialize = configure({ deterministic: true });

/**
 * Produces stable, collision-resistant fingerprints of a request.
 *
 * The fingerprint lets the guard detect when an idempotency key is reused with
 * a *different* payload. Serialization is order-independent (via
 * `safe-stable-stringify`) and the digest is SHA-256 by default.
 *
 * @example
 * ```ts
 * const gen = new FingerprintGenerator();
 * gen.generate({ method: 'POST', path: '/pay', body: { a: 1, b: 2 } })
 *   === gen.generate({ method: 'POST', path: '/pay', body: { b: 2, a: 1 } }); // true
 * ```
 */
export class FingerprintGenerator {
    private readonly algorithm: string;
    private readonly encoding: BinaryToTextEncoding;

    constructor(options: FingerprintGeneratorOptions = {}) {
        this.algorithm = options.algorithm ?? 'sha256';
        this.encoding = options.encoding ?? 'hex';
    }

    /**
     * Compute the fingerprint for the supplied request facets.
     *
     * @param input - The request facets to fingerprint.
     * @returns The digest of the canonical serialization, encoded per options.
     */
    generate(input: FingerprintInput): string {
        // A fixed canonical shape: only the supported facets contribute, and
        // `undefined` facets are omitted by the serializer (so "absent" and
        // "explicitly undefined" fingerprint identically).
        const canonical = {
            method: input.method,
            path: input.path,
            body: input.body,
            query: input.query,
            userId: input.userId,
        };

        const serialized = serialize(canonical);

        return createHash(this.algorithm).update(serialized).digest(this.encoding);
    }
}
