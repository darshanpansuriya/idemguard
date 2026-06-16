import { describe, it, expect, beforeEach, expectTypeOf } from 'vitest';
import { InMemoryMetrics, IdemGuardMetric } from '../../src/metrics/index';
import type { MetricsSnapshot } from '../../src/metrics/index';
import type { MetricsProvider } from '../../src/providers/index';

describe('InMemoryMetrics', () => {
    let metrics: InMemoryMetrics;

    beforeEach(() => {
        metrics = new InMemoryMetrics();
    });

    it('satisfies the MetricsProvider contract', () => {
        expectTypeOf<InMemoryMetrics>().toMatchTypeOf<MetricsProvider>();
    });

    describe('counters', () => {
        it('defaults the increment amount to 1', () => {
            metrics.increment('m');
            expect(metrics.count('m')).toBe(1);
        });

        it('accumulates increments, including custom amounts', () => {
            metrics.increment('m');
            metrics.increment('m', 4);
            expect(metrics.count('m')).toBe(5);
        });

        it('returns 0 for an unknown counter', () => {
            expect(metrics.count('never-touched')).toBe(0);
        });

        it('tracks arbitrary metric names independently', () => {
            metrics.increment('a');
            metrics.increment('b', 2);
            expect(metrics.count('a')).toBe(1);
            expect(metrics.count('b')).toBe(2);
        });
    });

    describe('gauges', () => {
        it('records the latest gauge value', () => {
            metrics.gauge('g', 3);
            metrics.gauge('g', 7);
            expect(metrics.gaugeValue('g')).toBe(7);
        });

        it('returns undefined for an unrecorded gauge', () => {
            expect(metrics.gaugeValue('missing')).toBeUndefined();
        });
    });

    describe('snapshot', () => {
        it('starts at zero for all eight counters', () => {
            expect(metrics.snapshot()).toEqual<MetricsSnapshot>({
                requests: 0,
                cacheHits: 0,
                cacheMisses: 0,
                lockAcquired: 0,
                lockFailed: 0,
                timeouts: 0,
                completed: 0,
                failed: 0,
            });
        });

        it('maps each canonical metric name to its snapshot field', () => {
            metrics.increment(IdemGuardMetric.Requests, 5);
            metrics.increment(IdemGuardMetric.CacheHits, 4);
            metrics.increment(IdemGuardMetric.CacheMisses, 1);
            metrics.increment(IdemGuardMetric.LockAcquired, 1);
            metrics.increment(IdemGuardMetric.LockFailed, 2);
            metrics.increment(IdemGuardMetric.Timeouts, 3);
            metrics.increment(IdemGuardMetric.Completed, 1);
            metrics.increment(IdemGuardMetric.Failed, 6);

            expect(metrics.snapshot()).toEqual<MetricsSnapshot>({
                requests: 5,
                cacheHits: 4,
                cacheMisses: 1,
                lockAcquired: 1,
                lockFailed: 2,
                timeouts: 3,
                completed: 1,
                failed: 6,
            });
        });
    });

    describe('reset', () => {
        it('clears every counter and gauge', () => {
            metrics.increment(IdemGuardMetric.Requests, 3);
            metrics.gauge('g', 9);

            metrics.reset();

            expect(metrics.count(IdemGuardMetric.Requests)).toBe(0);
            expect(metrics.gaugeValue('g')).toBeUndefined();
            expect(metrics.snapshot().requests).toBe(0);
        });
    });
});

describe('IdemGuardMetric', () => {
    it('exposes the eight canonical metric names as distinct strings', () => {
        const values = Object.values(IdemGuardMetric);
        expect(values).toHaveLength(8);
        expect(new Set(values).size).toBe(8);
        for (const value of values) {
            expect(value.startsWith('idemguard.')).toBe(true);
        }
    });
});
