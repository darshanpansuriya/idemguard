/**
 * Provider ports (interfaces only).
 *
 * The dependency-injection seams the core depends on. Concrete implementations
 * live in adapters; nothing here is implemented.
 */
export type { StorageProvider, RecordUpdate, UpdateRecordOptions } from './storage-provider';
export type { LockProvider, LockHandle, LockAcquireOptions } from './lock-provider';
export type { MetricsProvider, MetricTags } from './metrics-provider';
export type { LoggerProvider, LogContext } from './logger-provider';
