import { IdemGuardError } from './idem-guard-error';
import type { IdemGuardErrorOptions } from './idem-guard-error';
import { IdemGuardErrorCode } from './error-codes';

/**
 * Thrown when the underlying storage backend (in-memory, Redis, MongoDB, ...)
 * raises an error. Wrap the backend's original error via `options.cause` so the
 * root cause is preserved across the abstraction boundary.
 */
export class StorageError extends IdemGuardError {
    constructor(message = 'The idempotency storage backend operation failed.', options?: IdemGuardErrorOptions) {
        super(message, IdemGuardErrorCode.STORAGE_ERROR, options);
    }
}
