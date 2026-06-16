import { IdemGuardError } from './idem-guard-error';
import type { IdemGuardErrorOptions } from './idem-guard-error';
import { IdemGuardErrorCode } from './error-codes';

/**
 * Thrown when an idempotency key is reused with a request payload whose
 * fingerprint differs from the one recorded on first use — a likely client bug
 * or replay attack. Attach `{ expected, actual }` via `metadata` for diagnosis.
 */
export class HashMismatchError extends IdemGuardError {
    constructor(
        message = 'The request payload does not match the original request for this idempotency key.',
        options?: IdemGuardErrorOptions,
    ) {
        super(message, IdemGuardErrorCode.HASH_MISMATCH, options);
    }
}
