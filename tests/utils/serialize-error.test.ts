import { describe, it, expect } from 'vitest';
import { toSerializedError, reconstructError, SystemClock, sleep } from '../../src/utils/index';

describe('toSerializedError', () => {
    it('captures name, message and stack from an Error', () => {
        const err = new TypeError('bad input');
        const serialized = toSerializedError(err);
        expect(serialized.name).toBe('TypeError');
        expect(serialized.message).toBe('bad input');
        expect(typeof serialized.stack).toBe('string');
    });

    it('captures a string error code', () => {
        const err = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
        expect(toSerializedError(err).code).toBe('ECONNREFUSED');
    });

    it('captures a numeric error code', () => {
        const err = Object.assign(new Error('unavailable'), { code: 503 });
        expect(toSerializedError(err).code).toBe(503);
    });

    it('ignores a non-primitive code', () => {
        const err = Object.assign(new Error('weird'), { code: { nested: true } });
        expect(toSerializedError(err).code).toBeUndefined();
    });

    it('handles a bare string', () => {
        expect(toSerializedError('plain failure')).toEqual({
            name: 'Error',
            message: 'plain failure',
        });
    });

    it('handles an error-like object with a string message', () => {
        expect(toSerializedError({ message: 'duck typed' })).toEqual({
            name: 'Error',
            message: 'duck typed',
        });
    });

    it('falls back for objects without a usable message', () => {
        expect(toSerializedError({ nope: 1 })).toEqual({ name: 'Error', message: 'Unknown error' });
        expect(toSerializedError(null)).toEqual({ name: 'Error', message: 'Unknown error' });
        expect(toSerializedError({ message: 42 })).toEqual({ name: 'Error', message: 'Unknown error' });
    });
});

describe('reconstructError', () => {
    it('rebuilds a throwable Error preserving name, message and stack', () => {
        const error = reconstructError({ name: 'PaymentError', message: 'declined', stack: 'trace' });
        expect(error).toBeInstanceOf(Error);
        expect(error.name).toBe('PaymentError');
        expect(error.message).toBe('declined');
        expect(error.stack).toBe('trace');
    });

    it('round-trips with toSerializedError', () => {
        const original = new RangeError('out of range');
        const rebuilt = reconstructError(toSerializedError(original));
        expect(rebuilt.name).toBe('RangeError');
        expect(rebuilt.message).toBe('out of range');
    });

    it('reattaches a string or numeric code so callers can branch on it', () => {
        const withString = reconstructError({ name: 'Error', message: 'refused', code: 'ECONNREFUSED' });
        expect((withString as { code?: unknown }).code).toBe('ECONNREFUSED');

        const withNumber = reconstructError({ name: 'HttpError', message: 'unavailable', code: 503 });
        expect((withNumber as { code?: unknown }).code).toBe(503);
    });

    it('round-trips the code through serialize/reconstruct', () => {
        const original = Object.assign(new Error('declined'), { code: 'card_declined' });
        const rebuilt = reconstructError(toSerializedError(original));
        expect((rebuilt as { code?: unknown }).code).toBe('card_declined');
    });

    it('does not add a code property when none was stored', () => {
        const rebuilt = reconstructError({ name: 'Error', message: 'plain' });
        expect('code' in rebuilt).toBe(false);
    });
});

describe('SystemClock', () => {
    it('returns the current time as a Date', () => {
        const before = Date.now();
        const now = new SystemClock().now();
        expect(now).toBeInstanceOf(Date);
        expect(now.getTime()).toBeGreaterThanOrEqual(before);
    });
});

describe('sleep', () => {
    it('resolves after the requested delay', async () => {
        const start = Date.now();
        await sleep(15);
        expect(Date.now() - start).toBeGreaterThanOrEqual(10);
    });
});
