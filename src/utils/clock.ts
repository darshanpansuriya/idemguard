/**
 * Abstraction over the current time, so time-dependent behavior (TTL, expiry)
 * is deterministic and testable. Inject a fake in tests; production uses
 * {@link SystemClock}.
 */
export interface Clock {
    /** The current instant. */
    now(): Date;
}

/** Default {@link Clock} backed by the system wall clock. */
export class SystemClock implements Clock {
    now(): Date {
        return new Date();
    }
}
