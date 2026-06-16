import type { MetricsProvider } from '../providers/index';
import { IdemGuardMetric } from './metric-names';

/** A typed point-in-time view of the tracked idempotency counters. */
export interface MetricsSnapshot {
    requests: number;
    cacheHits: number;
    cacheMisses: number;
    lockAcquired: number;
    lockFailed: number;
    timeouts: number;
    completed: number;
    failed: number;
}

/**
 * In-memory {@link MetricsProvider}.
 *
 * Accumulates counters and the latest gauge values in process memory, and
 * exposes a typed {@link InMemoryMetrics.snapshot} of the eight idempotency
 * counters. Useful for tests, local development, and low-volume deployments;
 * swap in a StatsD/Prometheus adapter for production aggregation.
 */
export class InMemoryMetrics implements MetricsProvider {
    private readonly counters = new Map<string, number>();
    private readonly gauges = new Map<string, number>();

    increment(metric: string, value = 1): void {
        this.counters.set(metric, (this.counters.get(metric) ?? 0) + value);
    }

    gauge(metric: string, value: number): void {
        this.gauges.set(metric, value);
    }

    /** Current value of a counter (`0` if never incremented). */
    count(metric: string): number {
        return this.counters.get(metric) ?? 0;
    }

    /** Latest value of a gauge, or `undefined` if never recorded. */
    gaugeValue(metric: string): number | undefined {
        return this.gauges.get(metric);
    }

    /** Typed snapshot of the eight tracked idempotency counters. */
    snapshot(): MetricsSnapshot {
        return {
            requests: this.count(IdemGuardMetric.Requests),
            cacheHits: this.count(IdemGuardMetric.CacheHits),
            cacheMisses: this.count(IdemGuardMetric.CacheMisses),
            lockAcquired: this.count(IdemGuardMetric.LockAcquired),
            lockFailed: this.count(IdemGuardMetric.LockFailed),
            timeouts: this.count(IdemGuardMetric.Timeouts),
            completed: this.count(IdemGuardMetric.Completed),
            failed: this.count(IdemGuardMetric.Failed),
        };
    }

    /** Clear every counter and gauge. */
    reset(): void {
        this.counters.clear();
        this.gauges.clear();
    }
}
