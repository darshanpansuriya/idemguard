import { describe, it, expect, expectTypeOf, assertType } from 'vitest';
import {
    RecordStatus,
    type SerializedError,
    type IdempotencyRecord,
    type IdemGuardConfig,
} from '../../src/types/index';

describe('RecordStatus', () => {
    it('exposes exactly the four lifecycle states', () => {
        expect(Object.keys(RecordStatus).sort()).toEqual(['COMPLETED', 'EXPIRED', 'FAILED', 'PROCESSING']);
    });

    it('maps each member to its string literal value', () => {
        expect(RecordStatus.PROCESSING).toBe('PROCESSING');
        expect(RecordStatus.COMPLETED).toBe('COMPLETED');
        expect(RecordStatus.FAILED).toBe('FAILED');
        expect(RecordStatus.EXPIRED).toBe('EXPIRED');
    });

    it('uses string-valued members (serialization-friendly)', () => {
        for (const value of Object.values(RecordStatus)) {
            expect(typeof value).toBe('string');
        }
    });
});

describe('SerializedError', () => {
    it('accepts a minimal name + message shape', () => {
        const err: SerializedError = { name: 'Error', message: 'boom' };
        expect(err.message).toBe('boom');
    });

    it('accepts optional stack and string/number codes', () => {
        const withStringCode: SerializedError = {
            name: 'NetworkError',
            message: 'refused',
            stack: 'NetworkError: refused\n    at <anonymous>',
            code: 'ECONNREFUSED',
        };
        const withNumberCode: SerializedError = {
            name: 'HttpError',
            message: 'unavailable',
            code: 503,
        };
        expect(withStringCode.code).toBe('ECONNREFUSED');
        expect(withNumberCode.code).toBe(503);
        expectTypeOf<SerializedError['code']>().toEqualTypeOf<string | number | undefined>();
    });
});

describe('IdempotencyRecord', () => {
    const base = {
        key: 'payment:42',
        fingerprint: 'a1b2c3',
        status: RecordStatus.PROCESSING,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        expiresAt: new Date('2026-01-01T01:00:00Z'),
    } satisfies IdempotencyRecord;

    it('defaults its response type parameter to unknown', () => {
        expectTypeOf<IdempotencyRecord['response']>().toEqualTypeOf<unknown>();
    });

    it('is generic over the response shape', () => {
        interface Charge {
            id: string;
            amount: number;
        }
        const completed: IdempotencyRecord<Charge> = {
            ...base,
            status: RecordStatus.COMPLETED,
            response: { id: 'ch_1', amount: 1000 },
        };
        expectTypeOf(completed.response).toEqualTypeOf<Charge | undefined>();
        expect(completed.response?.amount).toBe(1000);
    });

    it('carries a serialized error on failure', () => {
        const failed: IdempotencyRecord = {
            ...base,
            status: RecordStatus.FAILED,
            error: { name: 'Error', message: 'declined' },
        };
        expect(failed.error?.message).toBe('declined');
    });

    it('allows a null expiry for non-expiring records', () => {
        const eternal: IdempotencyRecord = { ...base, expiresAt: null };
        assertType<Date | null>(eternal.expiresAt);
        expect(eternal.expiresAt).toBeNull();
    });

    it('types key, fingerprint and createdAt as readonly', () => {
        expectTypeOf<IdempotencyRecord>().toMatchTypeOf<{
            readonly key: string;
            readonly fingerprint: string;
            readonly createdAt: Date;
        }>();
    });
});

describe('IdemGuardConfig', () => {
    it('requires only defaultTtlMs (number or null)', () => {
        const withTtl: IdemGuardConfig = { defaultTtlMs: 60_000 };
        const noExpiry: IdemGuardConfig = { defaultTtlMs: null };
        expect(withTtl.defaultTtlMs).toBe(60_000);
        expect(noExpiry.defaultTtlMs).toBeNull();
    });

    it('accepts the full set of optional policy fields', () => {
        const full: IdemGuardConfig = {
            defaultTtlMs: 30_000,
            lockTtlMs: 45_000,
            namespace: 'orders',
            retryOnFailure: true,
            waitForInFlight: true,
            pollIntervalMs: 50,
            maxWaitMs: 5_000,
        };
        expect(full.namespace).toBe('orders');
        expectTypeOf<IdemGuardConfig['defaultTtlMs']>().toEqualTypeOf<number | null>();
        expectTypeOf<IdemGuardConfig['lockTtlMs']>().toEqualTypeOf<number | undefined>();
    });
});
