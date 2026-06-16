/**
 * Metrics layer.
 *
 * Canonical metric names emitted by the core, plus an in-memory
 * {@link MetricsProvider} implementation with a typed snapshot.
 */
export { IdemGuardMetric } from './metric-names';
export type { IdemGuardMetricName } from './metric-names';
export { InMemoryMetrics } from './in-memory-metrics';
export type { MetricsSnapshot } from './in-memory-metrics';
