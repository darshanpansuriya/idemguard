/**
 * Core domain logic.
 *
 * The framework-agnostic idempotency engine that orchestrates the storage,
 * lock, fingerprint, metrics and logger ports to guarantee at-most-once
 * execution. Depends only on ports — never on a concrete adapter or framework.
 */
export { IdemGuard } from './idem-guard';
export type { IdemGuardDependencies, ExecuteParams } from './idem-guard';
