/**
 * A plain, serializable snapshot of an error.
 *
 * Native `Error` instances do not round-trip cleanly through storage backends,
 * so a failed operation's error is captured in this structural form. Kept
 * dependency-free and `any`-free so it can be persisted by any adapter.
 */
export interface SerializedError {
    /** The error's `name` (e.g. "Error", "TypeError", a custom class name). */
    name: string;
    /** Human-readable error message. */
    message: string;
    /** Optional stack trace, when available. */
    stack?: string;
    /** Optional machine-readable error code (e.g. "ECONNREFUSED", 503). */
    code?: string | number;
}
