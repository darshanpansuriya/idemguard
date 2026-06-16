import type { IdemGuardErrorCode } from './error-codes';

/** Arbitrary, serializable context attached to an error. */
export type ErrorMetadata = Record<string, unknown>;

/** Optional construction context shared by every IdemGuard error. */
export interface IdemGuardErrorOptions {
    /** Structured context describing the failure (key, fingerprints, ttl, ...). */
    metadata?: ErrorMetadata;
    /** The underlying error that triggered this one, preserved for diagnostics. */
    cause?: unknown;
}

/**
 * Base class for every error thrown by IdemGuard.
 *
 * Extends the native {@link Error} and adds a stable {@link IdemGuardErrorCode}
 * and a free-form `metadata` bag. All concrete errors extend this class, so a
 * single `catch (e) { if (e instanceof IdemGuardError) ... }` discriminates
 * IdemGuard failures from everything else, while `e.code` discriminates between
 * them.
 */
export class IdemGuardError extends Error {
    /** Stable, machine-readable failure code. */
    readonly code: IdemGuardErrorCode;

    /** Structured context for logging / debugging. Never `undefined`. */
    readonly metadata: ErrorMetadata;

    constructor(message: string, code: IdemGuardErrorCode, options: IdemGuardErrorOptions = {}) {
        super(message, options.cause !== undefined ? { cause: options.cause } : undefined);

        // `new.target` is the most-derived constructor, so subclasses get the
        // correct `name` and a clean stack without any per-class boilerplate.
        this.name = new.target.name;
        this.code = code;
        this.metadata = options.metadata ?? {};

        // Restore the prototype chain so `instanceof` is reliable even when the
        // output is down-levelled by a bundler/transpiler.
        Object.setPrototypeOf(this, new.target.prototype);

        if (typeof Error.captureStackTrace === 'function') {
            Error.captureStackTrace(this, new.target);
        }
    }

    /** Plain, serializable representation (safe for logs and JSON transport). */
    toJSON(): {
        name: string;
        code: IdemGuardErrorCode;
        message: string;
        metadata: ErrorMetadata;
    } {
        return {
            name: this.name,
            code: this.code,
            message: this.message,
            metadata: this.metadata,
        };
    }
}
