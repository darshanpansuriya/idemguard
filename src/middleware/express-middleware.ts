import { FingerprintGenerator } from '../hashing/index';
import type { FingerprintInput } from '../hashing/index';
import {
    HashMismatchError,
    IdempotencyKeyRequiredError,
    LockAcquisitionError,
    WaitTimeoutError,
} from '../errors/index';

/**
 * Minimal structural view of an Express request. The real Express `Request`
 * satisfies this, so the middleware never imports `express`.
 */
export interface ExpressRequest {
    method: string;
    headers: Record<string, string | string[] | undefined>;
    body?: unknown;
    query?: unknown;
    path?: string;
    originalUrl?: string;
    url?: string;
}

/** Minimal structural view of an Express response. */
export interface ExpressResponse {
    statusCode: number;
    status(code: number): ExpressResponse;
    json(body: unknown): ExpressResponse;
    send(body: unknown): ExpressResponse;
    setHeader(name: string, value: string): void;
    /**
     * Low-level terminator (also reached by `res.sendFile`, `res.render`, and
     * piped streams). Wrapped only so the middleware can observe that the
     * handler responded — such responses are passed through but never cached,
     * because a streamed body cannot be faithfully replayed.
     */
    end?(...args: unknown[]): unknown;
}

/** Express `next` callback. */
export type NextFunction = (err?: unknown) => void;

/** The Express middleware signature produced by {@link createExpressMiddleware}. */
export type ExpressMiddleware = (req: ExpressRequest, res: ExpressResponse, next: NextFunction) => void;

/**
 * The subset of {@link IdemGuard} the middleware needs. Declared locally so the
 * middleware module never imports the core (avoiding a dependency cycle); the
 * core's `IdemGuard` satisfies it structurally.
 */
export interface IdempotencyExecutor {
    execute<T>(params: {
        key: string;
        fingerprint?: FingerprintInput;
        fn: () => T | Promise<T>;
        ttlMs?: number | null;
        lockTtlMs?: number;
        namespace?: string;
        retryOnFailure?: boolean;
    }): Promise<T>;
}

/** Key-resolution strategy. */
export type IdempotencyKeyMode =
    /** Require the header; respond 400 when it is absent. */
    | 'header'
    /** Always derive the key from the request fingerprint (ignore the header). */
    | 'fingerprint'
    /** Use the header when present, otherwise derive from the fingerprint. */
    | 'auto';

/** What to do when a duplicate of an already-completed request arrives. */
export type DuplicateBehavior =
    /** Re-send the stored response (the default). */
    | 'replay'
    /** Respond `409 Conflict` with `{ error: "duplicate_request" }` instead of replaying. */
    | 'reject';

/**
 * Source of the {@link IdempotencyExecutor}: the executor itself, or a factory
 * invoked lazily on the first request (and memoized). The lazy form lets the
 * middleware be created at module/decorator evaluation time, before the
 * executor's backing connections (DB, Redis) are available.
 */
export type IdempotencyExecutorSource = IdempotencyExecutor | (() => IdempotencyExecutor);

/** Options for {@link createExpressMiddleware}. */
export interface ExpressMiddlewareOptions {
    /**
     * Derive the idempotency key from the request itself (e.g. an order id in
     * the body). When it returns a non-empty string it takes precedence over
     * the header and fingerprint strategies; when it returns `undefined` (or
     * an empty string) resolution falls through to `keyFrom`, then `mode`.
     */
    key?: (req: ExpressRequest) => string | undefined;
    /**
     * Declarative alternative to `key`: a dot-path into the request resolved
     * to the idempotency key (e.g. `"body.order_id"`, `"query.session_id"`).
     * String and number values are accepted; anything else (missing, empty,
     * object) falls through to `mode`. Ignored when `key` resolves first.
     */
    keyFrom?: string;
    /**
     * Prefix applied to whichever key is resolved (custom, `keyFrom`, header,
     * or fingerprint), as `"<scope>:<key>"`. Use one scope per route so keys
     * from different routes can never collide.
     */
    scope?: string;
    /** Header carrying the idempotency key. Defaults to `"Idempotency-Key"`. */
    header?: string;
    /** How the key is resolved. Defaults to `"auto"`. */
    mode?: IdempotencyKeyMode;
    /** TTL (ms) for the stored response (`null` = no expiry). */
    ttlMs?: number | null;
    /**
     * Processing-lock TTL (ms) for this route, overriding the guard's default.
     * Size it **above this route's worst-case handler duration**: a lock that
     * expires mid-run is read as "the holder crashed" and may let a duplicate
     * reclaim and re-execute the handler. Keep it `>= handlerTimeoutMs`.
     */
    lockTtlMs?: number;
    /** Namespace applied to the key. */
    namespace?: string;
    /** Extract the acting user/tenant id to scope the fingerprint. */
    userId?: (req: ExpressRequest) => string | undefined;
    /**
     * Whether a response with the given status should be cached. Defaults to
     * caching only 2xx responses — errors are sent but not cached, so the
     * client can retry.
     */
    isCacheable?: (statusCode: number) => boolean;
    /** Max time (ms) to wait for the handler to respond. Defaults to 30000. */
    handlerTimeoutMs?: number;
    /** Header set on a replayed response, or `false` to disable. Defaults to `"Idempotency-Replayed"`. */
    replayHeader?: string | false;
    /**
     * What a duplicate of a *completed* request receives: `'replay'` (default)
     * re-sends the stored response; `'reject'` responds `409` with
     * `{ error: "duplicate_request" }`. The handler is never re-run in either
     * mode, and in-flight duplicates (`409 request_in_progress`) and payload
     * mismatches (`422`) are unaffected.
     */
    onDuplicate?: DuplicateBehavior;
}

interface CapturedResponse {
    statusCode: number;
    body: unknown;
    type: 'json' | 'send' | 'end';
}

/** Internal sentinel: the handler responded, but the status is not cacheable. */
class NonCacheableResponse extends Error {
    constructor() {
        super('Response is not cacheable.');
        this.name = 'NonCacheableResponse';
    }
}

/** Internal: the handler did not respond within the timeout. */
class HandlerTimeoutError extends Error {
    constructor() {
        super('Timed out waiting for the route handler to respond.');
        this.name = 'HandlerTimeoutError';
    }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value;
}

/** Resolve a dot-path (e.g. `"body.order_id"`) against the request to a non-empty string key. */
function keyAtPath(req: ExpressRequest, path: string): string | undefined {
    let current: unknown = req;
    for (const segment of path.split('.')) {
        if (current === null || typeof current !== 'object') {
            return undefined;
        }
        current = (current as Record<string, unknown>)[segment];
    }
    if (typeof current === 'string') {
        return current === '' ? undefined : current;
    }
    if (typeof current === 'number' && Number.isFinite(current)) {
        return String(current);
    }
    return undefined;
}

function buildFingerprint(req: ExpressRequest, options: ExpressMiddlewareOptions): FingerprintInput {
    const path = req.path ?? req.originalUrl ?? req.url ?? '';
    const fingerprint: FingerprintInput = { method: req.method, path };
    if (req.body !== undefined) {
        fingerprint.body = req.body;
    }
    if (req.query !== undefined) {
        fingerprint.query = req.query;
    }
    const userId = options.userId?.(req);
    if (userId !== undefined) {
        fingerprint.userId = userId;
    }
    return fingerprint;
}

function installCapture(res: ExpressResponse): {
    promise: Promise<CapturedResponse>;
    settled: () => boolean;
    restore: () => void;
} {
    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);
    const originalEnd = res.end?.bind(res);
    let isSettled = false;
    let resolveCapture: (value: CapturedResponse) => void = () => undefined;
    const promise = new Promise<CapturedResponse>((resolve) => {
        resolveCapture = resolve;
    });

    const capture = (body: unknown, type: CapturedResponse['type']): void => {
        if (isSettled) {
            return;
        }
        isSettled = true;
        resolveCapture({ statusCode: res.statusCode, body, type });
    };

    res.json = (body: unknown): ExpressResponse => {
        capture(body, 'json');
        return originalJson(body);
    };
    res.send = (body: unknown): ExpressResponse => {
        capture(body, 'send');
        return originalSend(body);
    };
    if (originalEnd) {
        // `res.send`/`res.json` also call `end` internally; the isSettled guard
        // ensures only a *direct* end (sendFile, render, streams, bare end)
        // is captured as type 'end'. The first argument may be a callback
        // rather than a chunk — never treat a function as a body.
        res.end = (...args: unknown[]): unknown => {
            capture(typeof args[0] === 'function' ? undefined : args[0], 'end');
            return originalEnd(...args);
        };
    }

    return {
        promise,
        settled: () => isSettled,
        restore: () => {
            res.json = originalJson;
            res.send = originalSend;
            if (originalEnd) {
                res.end = originalEnd;
            }
        },
    };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new HandlerTimeoutError());
        }, ms);
        void promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error: unknown) => {
                clearTimeout(timer);
                reject(error instanceof Error ? error : new Error(String(error)));
            },
        );
    });
}

function sendStored(res: ExpressResponse, captured: CapturedResponse, options: ExpressMiddlewareOptions): void {
    const replayHeader = options.replayHeader ?? 'Idempotency-Replayed';
    if (replayHeader !== false) {
        res.setHeader(replayHeader, 'true');
    }
    res.status(captured.statusCode);
    if (captured.type === 'json') {
        res.json(captured.body);
    } else {
        res.send(captured.body);
    }
}

function sendGuardError(error: unknown, res: ExpressResponse, next: NextFunction): void {
    if (error instanceof IdempotencyKeyRequiredError) {
        res.status(400).json({ error: 'idempotency_key_required', message: error.message });
        return;
    }
    if (error instanceof HashMismatchError) {
        res.status(422).json({ error: 'idempotency_key_reuse', message: error.message });
        return;
    }
    if (error instanceof LockAcquisitionError) {
        res.status(409).json({ error: 'request_in_progress', message: error.message });
        return;
    }
    if (error instanceof WaitTimeoutError) {
        res.status(409).json({ error: 'request_in_progress', message: error.message });
        return;
    }
    // Handler failure, storage failure, or timeout — defer to the app's error handler.
    next(error);
}

/**
 * Build an Express middleware that makes the wrapped route idempotent.
 *
 * Place it before the route handler:
 * ```ts
 * app.post('/checkout', guard.middleware(), handler);
 * ```
 *
 * Duplicate requests (same key, same payload) replay the stored response
 * without re-running the handler — or are rejected with `409` when
 * `onDuplicate: 'reject'`; an in-flight duplicate gets `409`; reusing a key
 * with a different payload gets `422`.
 *
 * @param executor - An {@link IdempotencyExecutor} (e.g. an `IdemGuard`), or a
 * factory returning one — invoked lazily on the first request and memoized,
 * so the middleware can be built before the executor's backing connections
 * (DB, Redis) exist.
 * @param options - Behaviour overrides.
 */
export function createExpressMiddleware(
    executor: IdempotencyExecutorSource,
    options: ExpressMiddlewareOptions = {},
): ExpressMiddleware {
    const fingerprintGenerator = new FingerprintGenerator();
    const headerName = options.header ?? 'Idempotency-Key';
    const mode = options.mode ?? 'auto';
    const isCacheable = options.isCacheable ?? ((status: number) => status >= 200 && status < 300);
    const handlerTimeoutMs = options.handlerTimeoutMs ?? 30_000;
    const onDuplicate = options.onDuplicate ?? 'replay';

    let resolvedExecutor: IdempotencyExecutor | null = typeof executor === 'function' ? null : executor;
    const resolveExecutor = (): IdempotencyExecutor => {
        resolvedExecutor ??= (executor as () => IdempotencyExecutor)();
        return resolvedExecutor;
    };

    return (req, res, next) => {
        const fingerprint = buildFingerprint(req, options);

        // Resolve the key: custom resolver first, then `keyFrom`, then per mode.
        let key: string;
        const customKey = options.key?.(req) ?? (options.keyFrom ? keyAtPath(req, options.keyFrom) : undefined);
        if (customKey !== undefined && customKey !== '') {
            key = customKey;
        } else if (mode === 'fingerprint') {
            key = fingerprintGenerator.generate(fingerprint);
        } else {
            const headerValue = firstHeader(req.headers[headerName.toLowerCase()]);
            if (headerValue !== undefined && headerValue !== '') {
                key = headerValue;
            } else if (mode === 'header') {
                res.status(400).json({
                    error: 'idempotency_key_required',
                    message: `Missing required "${headerName}" header.`,
                });
                return;
            } else {
                key = fingerprintGenerator.generate(fingerprint);
            }
        }
        if (options.scope) {
            key = `${options.scope}:${key}`;
        }

        const capture = installCapture(res);
        let handlerInvoked = false;

        const run = async (): Promise<void> => {
            try {
                const params: {
                    key: string;
                    fingerprint: FingerprintInput;
                    fn: () => Promise<CapturedResponse>;
                    ttlMs?: number | null;
                    lockTtlMs?: number;
                    namespace?: string;
                    retryOnFailure: boolean;
                } = {
                    key,
                    fingerprint,
                    // Non-cacheable / failed operations are superseded on retry,
                    // never replayed as a cached error.
                    retryOnFailure: true,
                    fn: async () => {
                        handlerInvoked = true;
                        next();
                        const captured = await withTimeout(capture.promise, handlerTimeoutMs);
                        // A response that bypassed json/send (sendFile, render,
                        // streams, bare end) reached the client but cannot be
                        // faithfully replayed — pass it through uncached.
                        if (captured.type === 'end' || !isCacheable(captured.statusCode)) {
                            throw new NonCacheableResponse();
                        }
                        return captured;
                    },
                };
                if (options.ttlMs !== undefined) {
                    params.ttlMs = options.ttlMs;
                }
                if (options.lockTtlMs !== undefined) {
                    params.lockTtlMs = options.lockTtlMs;
                }
                if (options.namespace !== undefined) {
                    params.namespace = options.namespace;
                }
                const stored = await resolveExecutor().execute<CapturedResponse>(params);

                capture.restore();
                if (!handlerInvoked) {
                    // Duplicate request: replay the cached response, or reject it.
                    if (onDuplicate === 'reject') {
                        res.status(409).json({
                            error: 'duplicate_request',
                            message: 'This request was already completed; duplicates are rejected.',
                        });
                        return;
                    }
                    sendStored(res, stored, options);
                }
                // Otherwise the handler already sent the (cacheable) response.
            } catch (error) {
                capture.restore();
                if (error instanceof NonCacheableResponse) {
                    // The handler already sent a non-cacheable response to the client.
                    return;
                }
                if (capture.settled()) {
                    // A response was already sent; avoid double-sending.
                    return;
                }
                sendGuardError(error, res, next);
            }
        };

        void run();
    };
}
