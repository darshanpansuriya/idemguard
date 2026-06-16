import { describe, it, expect } from 'vitest';
import { IdemGuard } from '../../src/core/index';
import { InMemoryStorage, InMemoryLock } from '../helpers/fakes';

const gc = (globalThis as { gc?: () => void }).gc;
const REPLAYS = 50_000;
const MAX_GROWTH_MB = 5;

describe('Stress — memory stability', () => {
    it('does not leak across many cache-hit replays', async () => {
        const storage = new InMemoryStorage();
        const lock = new InMemoryLock();
        const guard = new IdemGuard({ storage, lock });

        // Seed one COMPLETED record; every later call is a pure replay.
        await guard.execute({ key: 'hot', fn: () => ({ payload: 'x'.repeat(512) }) });

        // Warm up so lazily-allocated structures are already sized.
        for (let i = 0; i < 5_000; i += 1) {
            await guard.execute({ key: 'hot', fn: () => ({}) });
        }

        gc?.();
        const before = process.memoryUsage().heapUsed;

        for (let i = 0; i < REPLAYS; i += 1) {
            await guard.execute({ key: 'hot', fn: () => ({}) });
        }

        gc?.();
        const after = process.memoryUsage().heapUsed;

        // Replays must not accumulate records or locks.
        expect(storage.records.size).toBe(1);
        expect(lock.held.size).toBe(0);

        if (gc) {
            const growthMb = (after - before) / (1024 * 1024);
            expect(growthMb).toBeLessThan(MAX_GROWTH_MB);
        }
    });

    it('releases every lock and stores one record per key after a large batch', async () => {
        const storage = new InMemoryStorage();
        const lock = new InMemoryLock();
        const guard = new IdemGuard({ storage, lock });

        const OPERATIONS = 10_000;
        for (let i = 0; i < OPERATIONS; i += 1) {
            await guard.execute({ key: `batch-${i}`, fn: () => i });
        }

        // No lock is left held (no per-operation leak), and exactly one record per key.
        expect(lock.held.size).toBe(0);
        expect(storage.records.size).toBe(OPERATIONS);
    });
});
