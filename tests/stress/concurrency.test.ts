import { describe, it, expect, vi } from 'vitest';
import { IdemGuard } from '../../src/core/index';
import { RecordStatus } from '../../src/types/index';
import { InMemoryStorage, InMemoryLock } from '../helpers/fakes';

const CONCURRENCY = 1_000;

describe('Stress — exactly-once execution', () => {
    it('runs the business logic exactly once under 1000 concurrent requests on the same key', async () => {
        const storage = new InMemoryStorage();
        const lock = new InMemoryLock();
        const guard = new IdemGuard({ storage, lock }, { waitForInFlight: true, pollIntervalMs: 2, maxWaitMs: 5_000 });

        let executions = 0;
        const fn = vi.fn(async () => {
            executions += 1;
            // Simulate real work so the lock is held while the herd arrives.
            await new Promise((resolve) => setTimeout(resolve, 10));
            return { chargeId: 'ch_once' };
        });

        const settled = await Promise.allSettled(
            Array.from({ length: CONCURRENCY }, () =>
                guard.execute({ key: 'order-42', fingerprint: { body: { amount: 100 } }, fn }),
            ),
        );

        // THE GUARANTEE: business logic executed exactly once.
        expect(executions).toBe(1);
        expect(fn).toHaveBeenCalledTimes(1);

        const fulfilled = settled.filter(
            (r): r is PromiseFulfilledResult<{ chargeId: string }> => r.status === 'fulfilled',
        );
        const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

        // With waitForInFlight, EVERY caller receives the single result — the
        // herd that lost the lock race waits and replays instead of erroring.
        expect(rejected).toEqual([]);
        expect(fulfilled.length).toBe(CONCURRENCY);

        // Every caller observed the identical single result.
        for (const r of fulfilled) {
            expect(r.value.chargeId).toBe('ch_once');
        }

        // The single stored record is COMPLETED, and the lock is fully released.
        expect(storage.records.size).toBe(1);
        expect(storage.records.get('order-42')?.status).toBe(RecordStatus.COMPLETED);
        expect(lock.held.size).toBe(0);
    });

    it('runs 1000 concurrent distinct keys exactly once each, with no leaked locks', async () => {
        const storage = new InMemoryStorage();
        const lock = new InMemoryLock();
        const guard = new IdemGuard({ storage, lock });

        const perKeyExecutions = new Map<string, number>();

        await Promise.all(
            Array.from({ length: CONCURRENCY }, (_unused, index) => {
                const key = `key-${index}`;
                return guard.execute({
                    key,
                    fn: () => {
                        perKeyExecutions.set(key, (perKeyExecutions.get(key) ?? 0) + 1);
                        return key;
                    },
                });
            }),
        );

        expect(perKeyExecutions.size).toBe(CONCURRENCY);
        for (const count of perKeyExecutions.values()) {
            expect(count).toBe(1);
        }
        expect(storage.records.size).toBe(CONCURRENCY);
        expect([...storage.records.values()].every((r) => r.status === RecordStatus.COMPLETED)).toBe(true);
        expect(lock.held.size).toBe(0);
    });
});
