import { bench, describe } from 'vitest';
import { IdemGuard } from '../../src/core/index';
import { FingerprintGenerator } from '../../src/hashing/index';
import { InMemoryStorage, InMemoryLock } from '../helpers/fakes';

describe('FingerprintGenerator', () => {
    const generator = new FingerprintGenerator();
    const input = {
        method: 'POST',
        path: '/v1/payments',
        body: { amount: 1000, currency: 'usd', metadata: { orderId: 'o_123' } },
        query: { expand: 'charges' },
        userId: 'user_42',
    };

    bench('generate (typical payload)', () => {
        generator.generate(input);
    });
});

describe('IdemGuard.execute — replay (cache hit)', () => {
    const guard = new IdemGuard({ storage: new InMemoryStorage(), lock: new InMemoryLock() });
    const response = { ok: true, id: 'res_1' };
    let seeded = false;

    bench(
        'replay a completed result',
        async () => {
            await guard.execute({ key: 'hot', fn: () => response });
        },
        {
            async setup() {
                if (!seeded) {
                    await guard.execute({ key: 'hot', fn: () => response });
                    seeded = true;
                }
            },
        },
    );
});

describe('IdemGuard.execute — new (cache miss)', () => {
    const guard = new IdemGuard({ storage: new InMemoryStorage(), lock: new InMemoryLock() });
    let counter = 0;

    bench('execute a fresh operation (unique key)', async () => {
        counter += 1;
        await guard.execute({ key: `bench-${counter}`, fn: () => counter });
    });
});
