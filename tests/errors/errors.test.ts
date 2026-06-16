import { describe, it, expect } from 'vitest';
import {
    IdemGuardError,
    IdemGuardErrorCode,
    IdempotencyKeyRequiredError,
    HashMismatchError,
    LockAcquisitionError,
    WaitTimeoutError,
    StorageError,
    type IdemGuardErrorOptions,
} from '../../src/errors/index';

type GuardErrorCtor = new (message?: string, options?: IdemGuardErrorOptions) => IdemGuardError;

const cases: readonly {
    name: string;
    Ctor: GuardErrorCtor;
    code: IdemGuardErrorCode;
}[] = [
    {
        name: 'IdempotencyKeyRequiredError',
        Ctor: IdempotencyKeyRequiredError,
        code: IdemGuardErrorCode.IDEMPOTENCY_KEY_REQUIRED,
    },
    {
        name: 'HashMismatchError',
        Ctor: HashMismatchError,
        code: IdemGuardErrorCode.HASH_MISMATCH,
    },
    {
        name: 'LockAcquisitionError',
        Ctor: LockAcquisitionError,
        code: IdemGuardErrorCode.LOCK_ACQUISITION_FAILED,
    },
    {
        name: 'WaitTimeoutError',
        Ctor: WaitTimeoutError,
        code: IdemGuardErrorCode.WAIT_TIMEOUT,
    },
    {
        name: 'StorageError',
        Ctor: StorageError,
        code: IdemGuardErrorCode.STORAGE_ERROR,
    },
];

describe('IdemGuardError (base)', () => {
    it('extends the native Error', () => {
        const err = new IdemGuardError('boom', IdemGuardErrorCode.STORAGE_ERROR);
        expect(err).toBeInstanceOf(Error);
        expect(err).toBeInstanceOf(IdemGuardError);
        expect(err.name).toBe('IdemGuardError');
        expect(err.message).toBe('boom');
        expect(err.code).toBe(IdemGuardErrorCode.STORAGE_ERROR);
        expect(err.stack).toContain('IdemGuardError');
    });

    it('defaults metadata to an empty object', () => {
        const err = new IdemGuardError('m', IdemGuardErrorCode.WAIT_TIMEOUT);
        expect(err.metadata).toEqual({});
    });

    it('stores supplied metadata and cause', () => {
        const cause = new Error('root');
        const err = new IdemGuardError('m', IdemGuardErrorCode.STORAGE_ERROR, {
            metadata: { key: 'order:1', attempt: 3 },
            cause,
        });
        expect(err.metadata).toEqual({ key: 'order:1', attempt: 3 });
        expect(err.cause).toBe(cause);
    });

    it('does not set a cause when none is provided', () => {
        const err = new IdemGuardError('m', IdemGuardErrorCode.STORAGE_ERROR);
        expect(err.cause).toBeUndefined();
    });

    it('gives every instance an independent metadata object', () => {
        const a = new IdemGuardError('a', IdemGuardErrorCode.WAIT_TIMEOUT);
        const b = new IdemGuardError('b', IdemGuardErrorCode.WAIT_TIMEOUT);
        expect(a.metadata).not.toBe(b.metadata);
    });

    it('serializes to a plain object via toJSON', () => {
        const err = new IdemGuardError('nope', IdemGuardErrorCode.HASH_MISMATCH, {
            metadata: { expected: 'a', actual: 'b' },
        });
        expect(err.toJSON()).toEqual({
            name: 'IdemGuardError',
            code: IdemGuardErrorCode.HASH_MISMATCH,
            message: 'nope',
            metadata: { expected: 'a', actual: 'b' },
        });
    });

    it('is catchable and round-trips through throw', () => {
        const thrown = (): never => {
            throw new IdemGuardError('x', IdemGuardErrorCode.WAIT_TIMEOUT);
        };
        expect(thrown).toThrow(IdemGuardError);
        expect(thrown).toThrow('x');
    });
});

describe.each(cases)('$name', ({ name, Ctor, code }) => {
    it('extends IdemGuardError and Error', () => {
        const err = new Ctor();
        expect(err).toBeInstanceOf(Error);
        expect(err).toBeInstanceOf(IdemGuardError);
        expect(err).toBeInstanceOf(Ctor);
    });

    it('reports the correct name and code', () => {
        const err = new Ctor();
        expect(err.name).toBe(name);
        expect(err.code).toBe(code);
    });

    it('has a non-empty default message', () => {
        const err = new Ctor();
        expect(typeof err.message).toBe('string');
        expect(err.message.length).toBeGreaterThan(0);
    });

    it('accepts a custom message', () => {
        const err = new Ctor('custom message');
        expect(err.message).toBe('custom message');
    });

    it('supports metadata', () => {
        const err = new Ctor('m', { metadata: { key: 'k', detail: 42 } });
        expect(err.metadata).toEqual({ key: 'k', detail: 42 });
    });

    it('supports wrapping a cause', () => {
        const cause = new Error('underlying');
        const err = new Ctor('m', { cause });
        expect(err.cause).toBe(cause);
    });

    it('defaults metadata to an empty object', () => {
        expect(new Ctor().metadata).toEqual({});
    });

    it('serializes its concrete name and code via toJSON', () => {
        const json = new Ctor('msg', { metadata: { a: 1 } }).toJSON();
        expect(json).toMatchObject({ name, code, message: 'msg', metadata: { a: 1 } });
    });
});

describe('instanceof discrimination', () => {
    it('distinguishes sibling error types', () => {
        const err: IdemGuardError = new HashMismatchError();
        expect(err).toBeInstanceOf(HashMismatchError);
        expect(err).not.toBeInstanceOf(LockAcquisitionError);
        expect(err).not.toBeInstanceOf(StorageError);
    });

    it('allows branching on code after catching the base type', () => {
        const classify = (e: unknown): string => (e instanceof IdemGuardError ? e.code : 'NOT_IDEMGUARD');

        expect(classify(new WaitTimeoutError())).toBe(IdemGuardErrorCode.WAIT_TIMEOUT);
        expect(classify(new StorageError())).toBe(IdemGuardErrorCode.STORAGE_ERROR);
        expect(classify(new Error('other'))).toBe('NOT_IDEMGUARD');
    });
});
