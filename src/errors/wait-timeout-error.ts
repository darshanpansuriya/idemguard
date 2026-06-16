import { IdemGuardError } from './idem-guard-error';
import type { IdemGuardErrorOptions } from './idem-guard-error';
import { IdemGuardErrorCode } from './error-codes';

/**
 * Thrown when waiting for an in-flight duplicate to settle exceeds the
 * configured `maxWaitMs`. Attach `{ key, waitedMs }` via `metadata`.
 */
export class WaitTimeoutError extends IdemGuardError {
    constructor(
        message = 'Timed out waiting for the in-flight operation to complete.',
        options?: IdemGuardErrorOptions,
    ) {
        super(message, IdemGuardErrorCode.WAIT_TIMEOUT, options);
    }
}
