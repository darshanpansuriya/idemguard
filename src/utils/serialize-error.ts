import type { SerializedError } from '../types/index';

/**
 * Convert an arbitrary thrown value into a persistable {@link SerializedError}.
 * Handles `Error` instances (preserving `name`, `message`, `stack` and a
 * numeric/string `code` when present), bare strings, and error-like objects.
 *
 * @param error - The thrown value (typically from a `catch`).
 */
export function toSerializedError(error: unknown): SerializedError {
    if (error instanceof Error) {
        const serialized: SerializedError = { name: error.name, message: error.message };
        if (error.stack !== undefined) {
            serialized.stack = error.stack;
        }
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string' || typeof code === 'number') {
            serialized.code = code;
        }
        return serialized;
    }
    if (typeof error === 'string') {
        return { name: 'Error', message: error };
    }
    if (typeof error === 'object' && error !== null && 'message' in error) {
        const message = (error as { message?: unknown }).message;
        if (typeof message === 'string') {
            return { name: 'Error', message };
        }
    }
    return { name: 'Error', message: 'Unknown error' };
}

/**
 * Rebuild a throwable `Error` from a {@link SerializedError}, so a stored
 * failure can be replayed to later callers. The persisted `code` is reattached
 * so callers can branch on `error.code` exactly as they would for a fresh
 * failure. (Class identity is not restored — replayed errors are plain
 * `Error` instances carrying the original `name`.)
 *
 * @param serialized - The persisted error snapshot.
 */
export function reconstructError(serialized: SerializedError): Error {
    const error = new Error(serialized.message) as Error & { code?: string | number };
    error.name = serialized.name;
    if (serialized.stack !== undefined) {
        error.stack = serialized.stack;
    }
    if (serialized.code !== undefined) {
        error.code = serialized.code;
    }
    return error;
}
