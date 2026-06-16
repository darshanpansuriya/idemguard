import { IdemGuardError } from './idem-guard-error';
import type { IdemGuardErrorOptions } from './idem-guard-error';
import { IdemGuardErrorCode } from './error-codes';

/**
 * Thrown when an operation that requires an idempotency key is invoked without
 * one (empty, missing, or whitespace-only).
 */
export class IdempotencyKeyRequiredError extends IdemGuardError {
    constructor(message = 'An idempotency key is required but was not provided.', options?: IdemGuardErrorOptions) {
        super(message, IdemGuardErrorCode.IDEMPOTENCY_KEY_REQUIRED, options);
    }
}
