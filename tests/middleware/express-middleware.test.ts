import { describe, it, expect, vi } from 'vitest';
import { IdemGuard } from '../../src/core/index';
import { RecordStatus } from '../../src/types/index';
import { createExpressMiddleware } from '../../src/middleware/index';
import type { ExpressMiddleware, ExpressRequest, ExpressResponse } from '../../src/middleware/index';
import { InMemoryStorage, InMemoryLock, AlwaysContendedLock } from '../helpers/fakes';

class FakeResponse implements ExpressResponse {
    statusCode = 200;
    body: unknown;
    bodyType: 'json' | 'send' | 'end' | undefined;
    finished = false;
    readonly headers: Record<string, string> = {};

    status(code: number): ExpressResponse {
        this.statusCode = code;
        return this;
    }

    json(body: unknown): ExpressResponse {
        this.body = body;
        this.bodyType = 'json';
        this.finished = true;
        return this;
    }

    send(body: unknown): ExpressResponse {
        this.body = body;
        this.bodyType = 'send';
        this.finished = true;
        return this;
    }

    // Like Express, a bare end() terminates the response without json/send.
    end(...args: unknown[]): unknown {
        if (!this.finished) {
            this.body = typeof args[0] === 'function' ? undefined : args[0];
            this.bodyType = 'end';
            this.finished = true;
        }
        return this;
    }

    setHeader(name: string, value: string): void {
        this.headers[name] = value;
    }
}

type Handler = (req: ExpressRequest, res: ExpressResponse) => void;

function makeReq(overrides: Partial<ExpressRequest> = {}): ExpressRequest {
    return { method: 'POST', path: '/checkout', headers: {}, body: {}, query: {}, ...overrides };
}

function makeGuard(lock: InMemoryLock | AlwaysContendedLock = new InMemoryLock()): {
    guard: IdemGuard;
    storage: InMemoryStorage;
} {
    const storage = new InMemoryStorage();
    const guard = new IdemGuard({ storage, lock });
    return { guard, storage };
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Dispatch the middleware like Express would, awaiting the async outcome. */
async function dispatch(
    mw: ExpressMiddleware,
    req: ExpressRequest,
    res: FakeResponse,
    handler?: Handler,
): Promise<ReturnType<typeof vi.fn>> {
    const next = vi.fn((err?: unknown) => {
        if (err === undefined && handler) {
            handler(req, res);
        }
    });
    mw(req, res, next);
    await vi.waitFor(
        () => {
            const erroredNext = next.mock.calls.some((c) => c[0] !== undefined);
            if (!res.finished && !erroredNext) {
                throw new Error('still pending');
            }
        },
        { timeout: 1_000, interval: 10 },
    );
    await delay(5);
    return next;
}

describe('Express middleware — Idempotency-Key header mode', () => {
    it('runs the handler once and replays the stored response on a duplicate', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware();
        const handler = vi.fn<Handler>((_req, res) => {
            res.status(201).json({ id: 1 });
        });

        const res1 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'abc' } }), res1, handler);
        expect(res1.statusCode).toBe(201);
        expect(res1.body).toEqual({ id: 1 });
        expect(res1.headers['Idempotency-Replayed']).toBeUndefined();
        expect(handler).toHaveBeenCalledTimes(1);

        const res2 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'abc' } }), res2, handler);
        expect(handler).toHaveBeenCalledTimes(1); // not re-run
        expect(res2.statusCode).toBe(201);
        expect(res2.body).toEqual({ id: 1 });
        expect(res2.headers['Idempotency-Replayed']).toBe('true');
    });

    it('returns 422 when the key is reused with a different payload', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware();
        const handler = vi.fn<Handler>((_req, res) => {
            res.status(201).json({ id: 1 });
        });

        await dispatch(
            mw,
            makeReq({ headers: { 'idempotency-key': 'k' }, body: { a: 1 } }),
            new FakeResponse(),
            handler,
        );

        const res2 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'k' }, body: { a: 2 } }), res2, handler);
        expect(res2.statusCode).toBe(422);
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('returns 400 when the header is required but missing', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({ mode: 'header' });
        const handler = vi.fn();

        const res = new FakeResponse();
        await dispatch(mw, makeReq({ headers: {} }), res, handler);
        expect(res.statusCode).toBe(400);
        expect(handler).not.toHaveBeenCalled();
    });
});

describe('Express middleware — automatic fingerprint mode', () => {
    it('dedupes identical requests and re-runs for a different payload', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware(); // mode 'auto', no header => fingerprint
        const handler = vi.fn<Handler>((_req, res) => {
            res.status(200).json({ run: handler.mock.calls.length });
        });

        await dispatch(mw, makeReq({ body: { a: 1 } }), new FakeResponse(), handler);
        await dispatch(mw, makeReq({ body: { a: 1 } }), new FakeResponse(), handler);
        expect(handler).toHaveBeenCalledTimes(1); // identical => deduped

        await dispatch(mw, makeReq({ body: { a: 2 } }), new FakeResponse(), handler);
        expect(handler).toHaveBeenCalledTimes(2); // different payload => new run
    });

    it("'fingerprint' mode ignores the header entirely", async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({ mode: 'fingerprint' });
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        // Same body, different (irrelevant) header values => still deduped.
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'one' } }), new FakeResponse(), handler);
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'two' } }), new FakeResponse(), handler);
        expect(handler).toHaveBeenCalledTimes(1);
    });
});

describe('Express middleware — concurrency & errors', () => {
    it('returns 409 when a duplicate is in flight (lock contended)', async () => {
        const { guard } = makeGuard(new AlwaysContendedLock());
        const mw = guard.middleware();
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        const res = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'x' } }), res, handler);
        expect(res.statusCode).toBe(409);
        expect(handler).not.toHaveBeenCalled();
    });

    it('does not cache a non-2xx response and retries it', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware();
        let calls = 0;
        const handler = vi.fn<Handler>((_req, res) => {
            calls += 1;
            if (calls === 1) {
                res.status(500).json({ error: 'boom' });
            } else {
                res.status(200).json({ ok: true });
            }
        });
        const req = (): ExpressRequest => makeReq({ headers: { 'idempotency-key': 'r' } });

        const res1 = new FakeResponse();
        await dispatch(mw, req(), res1, handler);
        expect(res1.statusCode).toBe(500);

        // 500 was not cached -> handler runs again.
        const res2 = new FakeResponse();
        await dispatch(mw, req(), res2, handler);
        expect(handler).toHaveBeenCalledTimes(2);
        expect(res2.statusCode).toBe(200);

        // The 200 is now cached -> replayed.
        const res3 = new FakeResponse();
        await dispatch(mw, req(), res3, handler);
        expect(handler).toHaveBeenCalledTimes(2);
        expect(res3.body).toEqual({ ok: true });
    });

    it('re-executes after a failed attempt even when the retry body differs (same key)', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({ keyFrom: 'body.order_id' });
        let calls = 0;
        const handler = vi.fn<Handler>((_req, res) => {
            calls += 1;
            if (calls === 1) {
                res.status(500).json({ error: 'gateway_down' });
            } else {
                res.status(200).json({ ok: true });
            }
        });

        // Attempt 1 fails (500, not cached).
        const res1 = new FakeResponse();
        await dispatch(mw, makeReq({ body: { order_id: 'ord_1', ip: '1.1.1.1' } }), res1, handler);
        expect(res1.statusCode).toBe(500);

        // Retry with the same order_id but a changed volatile field => re-executes (no 422).
        const res2 = new FakeResponse();
        await dispatch(mw, makeReq({ body: { order_id: 'ord_1', ip: '2.2.2.2' } }), res2, handler);
        expect(handler).toHaveBeenCalledTimes(2);
        expect(res2.statusCode).toBe(200);

        // After success, duplicates replay — and a *changed* payload is now rejected.
        const res3 = new FakeResponse();
        await dispatch(mw, makeReq({ body: { order_id: 'ord_1', ip: '2.2.2.2' } }), res3, handler);
        expect(handler).toHaveBeenCalledTimes(2);
        expect(res3.headers['Idempotency-Replayed']).toBe('true');

        const res4 = new FakeResponse();
        await dispatch(mw, makeReq({ body: { order_id: 'ord_1', ip: '3.3.3.3' } }), res4, handler);
        expect(res4.statusCode).toBe(422);
        expect(handler).toHaveBeenCalledTimes(2);
    });

    it('passes a res.end response through to the client without caching it', async () => {
        const { guard, storage } = makeGuard();
        const mw = guard.middleware();
        const handler = vi.fn<Handler>((_req, res) => {
            res.status(200).end?.('streamed-bytes');
        });

        // The handler's response reaches the client untouched...
        const res1 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'stream' } }), res1, handler);
        expect(res1.statusCode).toBe(200);
        expect(res1.body).toBe('streamed-bytes');
        expect(res1.bodyType).toBe('end');

        // ...but is never cached (a streamed body cannot be faithfully
        // replayed), so a duplicate re-executes the handler.
        const completed = [...storage.records.values()].filter((r) => r.status === RecordStatus.COMPLETED);
        expect(completed).toEqual([]);

        const res2 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'stream' } }), res2, handler);
        expect(handler).toHaveBeenCalledTimes(2);
        expect(res2.body).toBe('streamed-bytes');
    });

    it('does not stall for handlerTimeoutMs when the handler responds via res.end', async () => {
        const { guard } = makeGuard();
        // A long timeout: if end were not captured, dispatch would exceed its
        // own 1s waitFor and the test would fail.
        const mw = guard.middleware({ handlerTimeoutMs: 30_000 });
        const handler = vi.fn<Handler>((_req, res) => {
            res.end?.();
        });

        const res = new FakeResponse();
        const next = await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'bare-end' } }), res, handler);

        expect(res.finished).toBe(true);
        // No error was forwarded — the response simply passed through.
        expect(next.mock.calls.every((c) => c[0] === undefined)).toBe(true);
    });

    it('forwards to next(err) when the handler does not respond in time', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({ handlerTimeoutMs: 20 });
        const handler = vi.fn<Handler>(() => {
            /* never responds */
        });

        const next = await dispatch(mw, makeReq({ headers: { 'idempotency-key': 't' } }), new FakeResponse(), handler);
        const erroredCall = next.mock.calls.find((c) => c[0] !== undefined);
        expect(erroredCall?.[0]).toBeInstanceOf(Error);
    });
});

describe('Express middleware — factory & options', () => {
    it('works through the createExpressMiddleware factory', async () => {
        const { guard } = makeGuard();
        const mw = createExpressMiddleware(guard);
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'f' } }), new FakeResponse(), handler);
        const res2 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'f' } }), res2, handler);

        expect(handler).toHaveBeenCalledTimes(1);
        expect(res2.body).toEqual({ ok: true });
    });

    it('captures and replays a res.send (non-JSON) response', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware();
        const handler = vi.fn<Handler>((_req, res) => {
            res.status(202).send('queued');
        });

        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 's' } }), new FakeResponse(), handler);
        const res2 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 's' } }), res2, handler);

        expect(handler).toHaveBeenCalledTimes(1);
        expect(res2.statusCode).toBe(202);
        expect(res2.body).toBe('queued');
        expect(res2.bodyType).toBe('send');
    });

    it('accepts an array-valued header (uses the first value)', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware();
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        await dispatch(mw, makeReq({ headers: { 'idempotency-key': ['a', 'b'] } }), new FakeResponse(), handler);
        const res2 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'a' } }), res2, handler);

        expect(handler).toHaveBeenCalledTimes(1); // array's first value 'a' matches
    });

    it('resolves the key via a custom `key` resolver, taking precedence over the header', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({
            key: (req) => (req.body as { order_id?: string } | undefined)?.order_id,
        });
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        // Same order_id, different header values => still deduped on order_id.
        await dispatch(
            mw,
            makeReq({ headers: { 'idempotency-key': 'one' }, body: { order_id: 'ord_1' } }),
            new FakeResponse(),
            handler,
        );
        const res2 = new FakeResponse();
        await dispatch(
            mw,
            makeReq({ headers: { 'idempotency-key': 'two' }, body: { order_id: 'ord_1' } }),
            res2,
            handler,
        );

        expect(handler).toHaveBeenCalledTimes(1);
        expect(res2.headers['Idempotency-Replayed']).toBe('true');
    });

    it('falls through to mode resolution when the `key` resolver returns undefined', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({
            key: (req) => (req.body as { order_id?: string } | undefined)?.order_id,
        });
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        // No order_id => auto mode uses the header.
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'h1' } }), new FakeResponse(), handler);
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'h1' } }), new FakeResponse(), handler);
        expect(handler).toHaveBeenCalledTimes(1);

        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'h2' } }), new FakeResponse(), handler);
        expect(handler).toHaveBeenCalledTimes(2);
    });

    it('accepts a lazy executor factory, resolved on the first request and memoized', async () => {
        const { guard } = makeGuard();
        const factory = vi.fn(() => guard);
        const mw = createExpressMiddleware(factory);
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        expect(factory).not.toHaveBeenCalled(); // not resolved at creation time

        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'lazy' } }), new FakeResponse(), handler);
        const res2 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'lazy' } }), res2, handler);

        expect(factory).toHaveBeenCalledTimes(1); // memoized
        expect(handler).toHaveBeenCalledTimes(1);
        expect(res2.body).toEqual({ ok: true });
    });

    it('forwards to next(err) when the lazy executor factory throws', async () => {
        const mw = createExpressMiddleware(() => {
            throw new Error('not connected yet');
        });
        const handler = vi.fn();

        const next = await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'x' } }), new FakeResponse(), handler);
        const erroredCall = next.mock.calls.find((c) => c[0] !== undefined);
        expect((erroredCall?.[0] as Error).message).toBe('not connected yet');
        expect(handler).not.toHaveBeenCalled();
    });

    it('resolves the key via a `keyFrom` dot-path', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({ keyFrom: 'body.order_id' });
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        // Same order_id, different header values => still deduped on order_id.
        await dispatch(
            mw,
            makeReq({ headers: { 'idempotency-key': 'one' }, body: { order_id: 'ord_1' } }),
            new FakeResponse(),
            handler,
        );
        const res2 = new FakeResponse();
        await dispatch(
            mw,
            makeReq({ headers: { 'idempotency-key': 'two' }, body: { order_id: 'ord_1' } }),
            res2,
            handler,
        );
        expect(handler).toHaveBeenCalledTimes(1);
        expect(res2.headers['Idempotency-Replayed']).toBe('true');

        // Different order_id => new run.
        await dispatch(mw, makeReq({ body: { order_id: 'ord_2' } }), new FakeResponse(), handler);
        expect(handler).toHaveBeenCalledTimes(2);
    });

    it('falls through to mode resolution when the `keyFrom` path is missing or not a string', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({ keyFrom: 'body.order_id' });
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        // No order_id => auto mode uses the header.
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'h1' }, body: {} }), new FakeResponse(), handler);
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'h1' }, body: {} }), new FakeResponse(), handler);
        expect(handler).toHaveBeenCalledTimes(1);

        // order_id present but an object => still falls through.
        await dispatch(
            mw,
            makeReq({ headers: { 'idempotency-key': 'h2' }, body: { order_id: { nested: true } } }),
            new FakeResponse(),
            handler,
        );
        expect(handler).toHaveBeenCalledTimes(2);
    });

    it('scopes keys so identical keys on different scopes never collide', async () => {
        const { guard, storage } = makeGuard();
        const mwA = guard.middleware({ scope: 'route_a', keyFrom: 'body.order_id' });
        const mwB = guard.middleware({ scope: 'route_b', keyFrom: 'body.order_id' });
        const handlerA = vi.fn<Handler>((_req, res) => {
            res.json({ route: 'a' });
        });
        const handlerB = vi.fn<Handler>((_req, res) => {
            res.json({ route: 'b' });
        });

        await dispatch(mwA, makeReq({ body: { order_id: 'ord_1' } }), new FakeResponse(), handlerA);
        const resB = new FakeResponse();
        await dispatch(mwB, makeReq({ body: { order_id: 'ord_1' } }), resB, handlerB);

        // Same order_id, different scope => B runs its own handler (no replay of A).
        expect(handlerB).toHaveBeenCalledTimes(1);
        expect(resB.body).toEqual({ route: 'b' });
        expect(await storage.getRecord('route_a:ord_1')).not.toBeNull();
        expect(await storage.getRecord('route_b:ord_1')).not.toBeNull();

        // And duplicates within a scope still replay.
        const resA2 = new FakeResponse();
        await dispatch(mwA, makeReq({ body: { order_id: 'ord_1' } }), resA2, handlerA);
        expect(handlerA).toHaveBeenCalledTimes(1);
        expect(resA2.headers['Idempotency-Replayed']).toBe('true');
    });

    it("onDuplicate: 'reject' returns 409 on a completed duplicate instead of replaying", async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({ onDuplicate: 'reject' });
        const handler = vi.fn<Handler>((_req, res) => {
            res.status(201).json({ id: 1 });
        });

        // First request runs normally.
        const res1 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'dup' } }), res1, handler);
        expect(res1.statusCode).toBe(201);
        expect(res1.body).toEqual({ id: 1 });

        // Duplicate is rejected — handler not re-run, nothing replayed.
        const res2 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'dup' } }), res2, handler);
        expect(handler).toHaveBeenCalledTimes(1);
        expect(res2.statusCode).toBe(409);
        expect((res2.body as { error: string }).error).toBe('duplicate_request');
        expect(res2.headers['Idempotency-Replayed']).toBeUndefined();
    });

    it("onDuplicate: 'reject' still returns 422 when the key is reused with a different payload", async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({ onDuplicate: 'reject' });
        const handler = vi.fn<Handler>((_req, res) => {
            res.status(201).json({ id: 1 });
        });

        await dispatch(
            mw,
            makeReq({ headers: { 'idempotency-key': 'k' }, body: { a: 1 } }),
            new FakeResponse(),
            handler,
        );

        const res2 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'k' }, body: { a: 2 } }), res2, handler);
        expect(res2.statusCode).toBe(422);
        expect((res2.body as { error: string }).error).toBe('idempotency_key_reuse');
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it("onDuplicate: 'reject' does not cache a failed attempt — the retry still re-executes", async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({ onDuplicate: 'reject' });
        let calls = 0;
        const handler = vi.fn<Handler>((_req, res) => {
            calls += 1;
            if (calls === 1) {
                res.status(500).json({ error: 'boom' });
            } else {
                res.status(200).json({ ok: true });
            }
        });
        const req = (): ExpressRequest => makeReq({ headers: { 'idempotency-key': 'retry' } });

        const res1 = new FakeResponse();
        await dispatch(mw, req(), res1, handler);
        expect(res1.statusCode).toBe(500);

        // The 500 was not cached, so the retry re-runs the handler...
        const res2 = new FakeResponse();
        await dispatch(mw, req(), res2, handler);
        expect(handler).toHaveBeenCalledTimes(2);
        expect(res2.statusCode).toBe(200);

        // ...and only now is a duplicate rejected.
        const res3 = new FakeResponse();
        await dispatch(mw, req(), res3, handler);
        expect(handler).toHaveBeenCalledTimes(2);
        expect(res3.statusCode).toBe(409);
        expect((res3.body as { error: string }).error).toBe('duplicate_request');
    });

    it("onDuplicate: 'reject' returns 409 for a completed duplicate instead of replaying", async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({ onDuplicate: 'reject' });
        const handler = vi.fn<Handler>((_req, res) => {
            res.status(201).json({ id: 1 });
        });

        // First request executes normally.
        const res1 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'dup' } }), res1, handler);
        expect(res1.statusCode).toBe(201);

        // The duplicate is rejected — handler not re-run, nothing replayed.
        const res2 = new FakeResponse();
        const next = vi.fn();
        mw(makeReq({ headers: { 'idempotency-key': 'dup' } }), res2, next);
        await vi.waitFor(() => {
            if (!res2.finished) {
                throw new Error('still pending');
            }
        });
        expect(handler).toHaveBeenCalledTimes(1);
        expect(res2.statusCode).toBe(409);
        expect(res2.body).toMatchObject({ error: 'duplicate_request' });
    });

    it('can disable the replay header', async () => {
        const { guard } = makeGuard();
        const mw = guard.middleware({ replayHeader: false });
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'h' } }), new FakeResponse(), handler);
        const res2 = new FakeResponse();
        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'h' } }), res2, handler);

        expect(res2.body).toEqual({ ok: true });
        expect(res2.headers['Idempotency-Replayed']).toBeUndefined();
    });
});

describe('Express middleware — per-route option passthrough', () => {
    it('forwards ttlMs and lockTtlMs to the executor', async () => {
        const { guard } = makeGuard();
        const spy = vi.spyOn(guard, 'execute');
        const mw = createExpressMiddleware(guard, { mode: 'header', ttlMs: 60_000, lockTtlMs: 180_000 });
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'k' } }), new FakeResponse(), handler);

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0]?.[0]).toMatchObject({ ttlMs: 60_000, lockTtlMs: 180_000 });
    });

    it('omits lockTtlMs entirely when the option is absent (defers to the guard default)', async () => {
        const { guard } = makeGuard();
        const spy = vi.spyOn(guard, 'execute');
        const mw = createExpressMiddleware(guard, { mode: 'header' });
        const handler = vi.fn<Handler>((_req, res) => {
            res.json({ ok: true });
        });

        await dispatch(mw, makeReq({ headers: { 'idempotency-key': 'k' } }), new FakeResponse(), handler);

        expect('lockTtlMs' in (spy.mock.calls[0]?.[0] ?? {})).toBe(false);
    });
});
