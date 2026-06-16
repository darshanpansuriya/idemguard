import { IdemGuardError } from './idem-guard-error';
import type { IdemGuardErrorOptions } from './idem-guard-error';
import { IdemGuardErrorCode } from './error-codes';

/**
 * Thrown when the processing lock for a key cannot be acquired because another
 * execution already holds it (a duplicate is currently in flight) and the
 * configured policy is to fail fast rather than wait.
 */
export class LockAcquisitionError extends IdemGuardError {
    constructor(
        message = 'Failed to acquire the idempotency lock; the operation is already in progress.',
        options?: IdemGuardErrorOptions,
    ) {
        super(message, IdemGuardErrorCode.LOCK_ACQUISITION_FAILED, options);
    }
}
