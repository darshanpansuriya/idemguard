/**
 * Arbitrary structured context attached to a log line (e.g. `{ key, code }`).
 */
export type LogContext = Record<string, unknown>;

/**
 * Port for structured logging.
 *
 * Framework-agnostic: adapt any logger (console, pino, winston, ...) to this
 * shape. Implementations must not throw and must not block the guarded
 * operation.
 */
export interface LoggerProvider {
    /**
     * Log an informational message.
     *
     * @param message - The human-readable message.
     * @param context - Optional structured context.
     */
    info(message: string, context?: LogContext): void;

    /**
     * Log a warning.
     *
     * @param message - The human-readable message.
     * @param context - Optional structured context.
     */
    warn(message: string, context?: LogContext): void;

    /**
     * Log an error.
     *
     * @param message - The human-readable message.
     * @param context - Optional structured context (commonly includes the error).
     */
    error(message: string, context?: LogContext): void;
}
