/**
 * Internal utilities.
 *
 * Small, dependency-free helpers (clock abstraction, sleep, error
 * (de)serialization) shared across layers. Nothing here is framework-specific.
 */
export type { Clock } from './clock';
export { SystemClock } from './clock';
export { sleep } from './sleep';
export { toSerializedError, reconstructError } from './serialize-error';
