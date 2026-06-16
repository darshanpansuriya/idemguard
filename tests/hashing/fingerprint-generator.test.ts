import { describe, it, expect, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { FingerprintGenerator } from '../../src/hashing/index';
import type { FingerprintInput } from '../../src/hashing/index';

describe('FingerprintGenerator', () => {
    let gen: FingerprintGenerator;

    beforeEach(() => {
        gen = new FingerprintGenerator();
    });

    describe('order independence (the core requirement)', () => {
        it('produces identical fingerprints when body property order differs', () => {
            const a = gen.generate({ method: 'POST', path: '/pay', body: { amount: 100, currency: 'usd' } });
            const b = gen.generate({ method: 'POST', path: '/pay', body: { currency: 'usd', amount: 100 } });
            expect(a).toBe(b);
        });

        it('produces identical fingerprints when query property order differs', () => {
            const a = gen.generate({ query: { page: 1, limit: 20, sort: 'asc' } });
            const b = gen.generate({ query: { sort: 'asc', page: 1, limit: 20 } });
            expect(a).toBe(b);
        });

        it('is order-independent for deeply nested objects', () => {
            const a = gen.generate({
                body: { user: { id: 1, name: 'a' }, meta: { x: true, y: false } },
            });
            const b = gen.generate({
                body: { meta: { y: false, x: true }, user: { name: 'a', id: 1 } },
            });
            expect(a).toBe(b);
        });

        it('is order-independent across the top-level input facets', () => {
            const a = gen.generate({ method: 'GET', path: '/x', userId: 'u1' });
            // Same facets, supplied in a different literal order.
            const b = gen.generate({ userId: 'u1', path: '/x', method: 'GET' });
            expect(a).toBe(b);
        });
    });

    describe('array order is significant', () => {
        it('produces different fingerprints when array element order differs', () => {
            const a = gen.generate({ body: { items: [1, 2, 3] } });
            const b = gen.generate({ body: { items: [3, 2, 1] } });
            expect(a).not.toBe(b);
        });
    });

    describe('determinism', () => {
        it('returns the same fingerprint for repeated calls with equal input', () => {
            const input = { method: 'POST', path: '/p', body: { a: 1 }, query: { q: 'x' }, userId: 'u' };
            expect(gen.generate(input)).toBe(gen.generate(input));
        });

        it('two separate instances agree on the same input', () => {
            const input = { method: 'PUT', path: '/r', body: { k: 'v' } };
            expect(new FingerprintGenerator().generate(input)).toBe(new FingerprintGenerator().generate(input));
        });
    });

    describe('field sensitivity', () => {
        const baseline = { method: 'POST', path: '/pay', body: { amount: 100 }, query: { t: 1 }, userId: 'u1' };

        it.each([
            ['method', { method: 'GET' }],
            ['path', { path: '/refund' }],
            ['body', { body: { amount: 200 } }],
            ['query', { query: { t: 2 } }],
            ['userId', { userId: 'u2' }],
        ])('changing %s changes the fingerprint', (_field, override) => {
            expect(gen.generate(baseline)).not.toBe(gen.generate({ ...baseline, ...override }));
        });

        it('treats an omitted field the same as an explicit undefined', () => {
            const omitted = gen.generate({ method: 'POST', path: '/p' });
            // Simulate an untyped JS caller that sets fields to explicit
            // `undefined` (a literal is rejected under exactOptionalPropertyTypes).
            const withExplicitUndefined: FingerprintInput = { method: 'POST', path: '/p' };
            Object.assign(withExplicitUndefined, { body: undefined, userId: undefined });
            const explicit = gen.generate(withExplicitUndefined);
            expect(omitted).toBe(explicit);
        });

        it('distinguishes a missing field from a present empty value', () => {
            expect(gen.generate({ body: {} })).not.toBe(gen.generate({}));
        });
    });

    describe('SHA-256 contract', () => {
        it('returns a 64-character lowercase hex digest by default', () => {
            const fp = gen.generate({ method: 'POST', path: '/p' });
            expect(fp).toMatch(/^[0-9a-f]{64}$/);
        });

        it('matches a hand-computed SHA-256 of the canonical serialization', () => {
            const fp = gen.generate({ method: 'POST', path: '/p', body: { b: 2, a: 1 } });
            // Keys are sorted; only the supported, defined facets are present.
            const canonical = '{"body":{"a":1,"b":2},"method":"POST","path":"/p"}';
            const expected = createHash('sha256').update(canonical).digest('hex');
            expect(fp).toBe(expected);
        });

        it('produces an empty-input digest equal to the hash of "{}"', () => {
            const expected = createHash('sha256').update('{}').digest('hex');
            expect(gen.generate({})).toBe(expected);
        });
    });

    describe('options', () => {
        it('honors a custom digest encoding', () => {
            const hexGen = new FingerprintGenerator({ encoding: 'hex' });
            const b64Gen = new FingerprintGenerator({ encoding: 'base64' });
            const input = { method: 'POST', path: '/p' };

            const hex = hexGen.generate(input);
            const b64 = b64Gen.generate(input);

            expect(b64).not.toBe(hex);
            // base64 of the same digest decodes back to the hex bytes.
            expect(Buffer.from(b64, 'base64').toString('hex')).toBe(hex);
        });

        it('honors a custom hash algorithm', () => {
            const sha512Gen = new FingerprintGenerator({ algorithm: 'sha512' });
            const fp = sha512Gen.generate({ method: 'POST', path: '/p' });
            expect(fp).toMatch(/^[0-9a-f]{128}$/);
        });
    });
});
