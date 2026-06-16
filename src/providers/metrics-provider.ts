/**
 * Dimensional labels attached to a metric sample (e.g. `{ result: 'replayed' }`).
 * Values are restricted to primitives so any backend (StatsD, Prometheus,
 * OpenTelemetry, ...) can represent them.
 */
export type MetricTags = Record<string, string | number | boolean>;

/**
 * Port for emitting operational metrics.
 *
 * Calls are fire-and-forget and synchronous from the caller's perspective:
 * implementations must not throw and must not block the guarded operation.
 */
export interface MetricsProvider {
    /**
     * Increment a counter metric.
     *
     * @param metric - The metric name (e.g. `"idemguard.execute.count"`).
     * @param value - Amount to add. Defaults to `1` when omitted.
     * @param tags - Optional dimensional labels.
     */
    increment(metric: string, value?: number, tags?: MetricTags): void;

    /**
     * Record the current value of a gauge metric.
     *
     * @param metric - The metric name (e.g. `"idemguard.inflight"`).
     * @param value - The instantaneous value to record.
     * @param tags - Optional dimensional labels.
     */
    gauge(metric: string, value: number, tags?: MetricTags): void;
}
