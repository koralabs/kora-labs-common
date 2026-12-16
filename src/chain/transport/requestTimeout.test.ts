import { createServer, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { fetchProviderJson, fetchRateLimitedResponse, RequestTimeoutError } from './fetchProviderJson';
import { RateLimitedError, UnknownRateLimitError, resetRateLimits } from './rateLimit';

type Mode = 'headers-stall' | 'body-stall' | 'healthy';
let server: Server;
let base: string;
let mode: Mode;
const stalled: ServerResponse[] = [];
const closedStalledRequests: number[] = [];

beforeAll(async () => {
    server = createServer((request, response) => {
        const requestMode = (request.url === '/healthy' ? 'healthy' : mode) as Mode;
        if (requestMode === 'healthy') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"ok":true}'); return; }
        stalled.push(response);
        response.on('close', () => closedStalledRequests.push(stalled.length));
        if (requestMode === 'body-stall') { response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' }); response.write('{"partial":'); }
        // headers-stall: never respond
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
    stalled.forEach(response => response.destroy());
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});
beforeEach(() => { resetRateLimits(); stalled.length = 0; closedStalledRequests.length = 0; });

// Invariant: a stalled upstream is cut off at the per-call deadline with a clear error, never a silent hang.
// Failure caught: the shared transport waited for the runtime's 300s default, hanging a whole cron run.
// Negative control: removing the deadline makes these promises outlive the 1s test bound and the jest timeout.
describe.each<Mode>(['headers-stall', 'body-stall'])('a %s upstream', stallMode => {
    it('rejects with RequestTimeoutError, cancels the socket, and does not block the next same-key request', async () => {
        mode = stallMode;
        const started = Date.now();
        await expect(fetchProviderJson({ provider: 'Koios', url: `${base}/stall`, maxRetries: 0, requestTimeoutMs: 150, rateLimitKey: `stall-${stallMode}` }))
            .rejects.toBeInstanceOf(RequestTimeoutError);
        expect(Date.now() - started).toBeLessThan(1500);
        // The same key's queue is free: a healthy request on that key completes immediately.
        const healthy = await fetchProviderJson<{ ok: boolean }>({ provider: 'Koios', url: `${base}/healthy`, maxRetries: 0, requestTimeoutMs: 1000, rateLimitKey: `stall-${stallMode}` });
        expect(healthy).toEqual({ ok: true });
        // The default fetch received the signal, so the server saw the connection torn down.
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(closedStalledRequests.length).toBeGreaterThan(0);
    });
});

// Invariant: serialized same-key requests are released even when the dispatcher IGNORES the abort signal.
// Failure caught: a consumer's own fetch wrapper (raw Response callers) holding the queue forever.
// Negative control: relying on the signal alone leaves this never-resolving promise holding the queue.
it('releases the queue when the dispatcher never settles and ignores the signal', async () => {
    const hang = fetchRateLimitedResponse({
        rateLimitKey: 'ignores-signal', maxRps: 50, requestTimeoutMs: 100,
        dispatch: () => new Promise<never>(() => undefined),
        readText: async () => ''
    });
    await expect(hang).rejects.toBeInstanceOf(RequestTimeoutError);
    const next = await fetchRateLimitedResponse({
        rateLimitKey: 'ignores-signal', maxRps: 50, requestTimeoutMs: 1000,
        dispatch: async () => new Response('{"ok":true}', { status: 200 }),
        readText: response => response.clone().text()
    });
    expect(next.body).toMatchObject({ ok: true, text: '{"ok":true}' });
});

// Invariant: an unresolved physical attempt fences its key through timeout, before its late 429 is observable.
// Negative control: the old deadline-race observer releases admission and dispatches the second request.
it.each(['header', 'body'] as const)('fences an unresolved late %s 429 before and after the signal', async kind => {
    for (const maxRps of [undefined, 1000]) {
        const key = `unresolved-${kind}-${maxRps ?? 'unpaced'}`;
        let deliver!: (response: Response) => void;
        let calls = 0;
        const first = fetchRateLimitedResponse({ rateLimitKey: key, maxRps, requestTimeoutMs: 30, holdUnknown429: true, fenceUnresolvedAttempts: true,
            dispatch: () => { calls++; return new Promise<Response>(resolve => { deliver = resolve; }); } });
        const firstError = await first.catch(error => error);
        const next = () => fetchRateLimitedResponse({ rateLimitKey: key, maxRps, maxRateLimitWaitMs: 0,
            dispatch: async () => { calls++; return new Response('unexpected'); } });
        await expect(next()).rejects.toBeInstanceOf(UnknownRateLimitError);
        expect(calls).toBe(1);
        expect(firstError).toBeInstanceOf(UnknownRateLimitError);
        deliver(new Response(kind === 'body' ? '{"retry_after":60}' : '{}', {
            status: 429, headers: kind === 'header' ? { 'Retry-After': '60' } : {}
        }));
        await new Promise(resolve => setTimeout(resolve, 15));
        await expect(next()).rejects.toBeInstanceOf(RateLimitedError);
        expect(calls).toBe(1);
    }
});

// Invariant: a never-settling dispatch cannot permit another same-key attempt, but unrelated keys proceed.
// Negative control: clearing the fence at the caller timeout dispatches the second same-key request.
it('holds a never-settling attempt without blocking another key', async () => {
    let calls = 0;
    await expect(fetchRateLimitedResponse({ rateLimitKey: 'never-settles', requestTimeoutMs: 30, fenceUnresolvedAttempts: true,
        dispatch: () => { calls++; return new Promise<never>(() => undefined); } })).rejects.toBeInstanceOf(UnknownRateLimitError);
    await expect(fetchRateLimitedResponse({ rateLimitKey: 'never-settles', dispatch: async () => { calls++; return new Response('wrong'); } }))
        .rejects.toBeInstanceOf(UnknownRateLimitError);
    const other = await fetchRateLimitedResponse({ rateLimitKey: 'another-key', dispatch: async () => new Response('ok') });
    expect(await other.response.text()).toBe('ok');
    expect(calls).toBe(1);
});

// Invariant: an opt-in caller cannot overlap earlier same-key legacy physical attempts.
// Negative control: ignoring legacy in-flight requests dispatches the opt-in request before both responses arrive.
it.each([undefined, 1000])('waits for all earlier concurrent legacy attempts before opted-in dispatch (maxRps=%s)', async maxRps => {
    const key = `legacy-before-opt-in-${maxRps}`;
    const releases: ((response: Response) => void)[] = [];
    let calls = 0;
    const legacy = () => fetchRateLimitedResponse({ rateLimitKey: key, dispatch: () => {
        calls++; return new Promise<Response>(resolve => { releases.push(resolve); });
    } });
    const first = legacy(); const second = legacy();
    await new Promise(resolve => setImmediate(resolve));
    expect(calls).toBe(2);
    const fenced = fetchRateLimitedResponse({ rateLimitKey: key, maxRps, fenceUnresolvedAttempts: true,
        dispatch: async () => { calls++; return new Response('fenced'); } });
    await new Promise(resolve => setImmediate(resolve));
    const before = calls;
    releases[0](new Response('one'));
    await new Promise(resolve => setImmediate(resolve));
    const afterOne = calls;
    releases[1](new Response('two'));
    expect(await (await first).response.text()).toBe('one');
    expect(await (await second).response.text()).toBe('two');
    expect(await (await fenced).response.text()).toBe('fenced');
    expect([before, afterOne, calls]).toEqual([2, 2, 3]);
});

// Invariant: a legacy timeout remains ambiguous to a later opt-in caller until its complete late response is observed.
// Negative control: ignoring an earlier legacy attempt allows the opt-in request to dispatch immediately.
it('holds a prior legacy timeout for opt-in callers but preserves its original error', async () => {
    const key = 'legacy-timeout-before-opt-in';
    let release!: (response: Response) => void;
    let calls = 0;
    await expect(fetchRateLimitedResponse({ rateLimitKey: key, requestTimeoutMs: 30, dispatch: () => {
        calls++; return new Promise<Response>(resolve => { release = resolve; });
    } })).rejects.toBeInstanceOf(RequestTimeoutError);
    const attempt = () => fetchRateLimitedResponse({ rateLimitKey: key, fenceUnresolvedAttempts: true, maxRateLimitWaitMs: 0,
        dispatch: async () => { calls++; return new Response('unexpected'); } });
    const error = await attempt().catch(error => error);
    const legacyAfterOptIn = await fetchRateLimitedResponse({ rateLimitKey: key,
        dispatch: async () => { calls++; return new Response('wrong'); } }).catch(error => error);
    const before = calls;
    release(new Response('{}', { status: 429, headers: { 'retry-after': '60' } }));
    await new Promise(resolve => setImmediate(resolve));
    expect(error).toBeInstanceOf(UnknownRateLimitError);
    expect(legacyAfterOptIn).toBeInstanceOf(UnknownRateLimitError);
    expect(before).toBe(1);
    await expect(attempt()).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toBe(1);
});

// Invariant: opting into bare-429 holds recognizes an earlier legacy bare 429 without changing legacy-only behavior.
// Negative control: discarding the legacy bare 429 allows the opt-in and subsequent legacy requests to dispatch.
it('promotes an earlier bare legacy 429 only when the stricter hold is requested', async () => {
    const key = 'legacy-bare-before-opt-in';
    let calls = 0;
    const legacy = () => fetchRateLimitedResponse({ rateLimitKey: key, dispatch: async () => {
        calls++; return new Response('{}', { status: calls === 1 ? 429 : 200 });
    } });
    expect((await legacy()).response.status).toBe(429);
    expect((await legacy()).response.status).toBe(200);
    await expect(fetchRateLimitedResponse({ rateLimitKey: key, fenceUnresolvedAttempts: true, holdUnknown429: true,
        dispatch: async () => { calls++; return new Response('wrong'); } })).rejects.toBeInstanceOf(UnknownRateLimitError);
    await expect(legacy()).rejects.toBeInstanceOf(UnknownRateLimitError);
    expect(calls).toBe(2);
});

// Invariant: one ambiguous legacy attempt cannot be erased by an independent successful legacy response.
// Negative control: treating a successful sibling as clearing the key allows the opt-in request through.
it('retains legacy dispatch ambiguity after an independently valid response', async () => {
    const key = 'legacy-failure-sibling';
    let reject!: (error: Error) => void;
    let release!: (response: Response) => void;
    let calls = 0;
    const failed = fetchRateLimitedResponse({ rateLimitKey: key, dispatch: () => {
        calls++; return new Promise<Response>((_resolve, rejectPromise) => { reject = rejectPromise; });
    } }).catch(error => error);
    const valid = fetchRateLimitedResponse({ rateLimitKey: key, dispatch: () => {
        calls++; return new Promise<Response>(resolve => { release = resolve; });
    } });
    await new Promise(resolve => setImmediate(resolve));
    const failure = Object.assign(new Error('socket lost'), { code: 'ECONNRESET' });
    reject(failure);
    release(new Response('valid'));
    expect(await failed).toBe(failure);
    expect(await (await valid).response.text()).toBe('valid');
    await expect(fetchRateLimitedResponse({ rateLimitKey: key, fenceUnresolvedAttempts: true,
        dispatch: async () => { calls++; return new Response('wrong'); } })).rejects.toBeInstanceOf(UnknownRateLimitError);
    expect(calls).toBe(2);
});

// Invariant: a legacy body-read failure remains ambiguous to an opt-in attempt while preserving its original response contract.
// Negative control: forgetting the failed legacy body lets the opt-in attempt physically dispatch.
it('preserves legacy failed-body output while fencing later opt-in admission', async () => {
    const key = 'legacy-body-failure-before-opt-in';
    let calls = 0;
    const failure = new Error('lost body');
    const first = await fetchRateLimitedResponse({ rateLimitKey: key, dispatch: async () => {
        calls++; return { status: 200, headers: new Headers(), text: async () => { throw failure; } };
    } });
    expect(first.body).toEqual({ ok: false, error: failure });
    await expect(fetchRateLimitedResponse({ rateLimitKey: key, fenceUnresolvedAttempts: true,
        dispatch: async () => { calls++; return new Response('wrong'); } })).rejects.toBeInstanceOf(UnknownRateLimitError);
    expect(calls).toBe(1);
});

// Invariant: an opted-in in-flight body serializes same-key callers without blocking an unrelated key.
// Negative control: removing the attempt gate dispatches the second same-key request before the body completes.
it('fences a pending successful body and then preserves both response bytes', async () => {
    let deliver!: (text: string) => void;
    let entered!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const body = new Promise<string>(resolve => { deliver = resolve; });
    let calls = 0;
    const key = 'pending-success-body';
    const first = fetchRateLimitedResponse({ rateLimitKey: key, fenceUnresolvedAttempts: true,
        dispatch: async () => { calls++; return { status: 200, headers: new Headers(), text: async () => { entered(); return body; } }; } });
    await reading;
    const second = fetchRateLimitedResponse({ rateLimitKey: key, dispatch: async () => { calls++; return new Response('second'); } });
    const other = await fetchRateLimitedResponse({ rateLimitKey: `${key}-other`, dispatch: async () => new Response('other') });
    expect(await other.response.text()).toBe('other');
    expect(calls).toBe(1);
    deliver('first');
    const firstResult = await first;
    expect(firstResult.body).toMatchObject({ ok: true, text: 'first' });
    expect(await (await second).response.text()).toBe('second');
    expect(calls).toBe(2);
});

// Invariant: a timeout during a body read does not discard a later 429 body wait.
// Negative control: clearing the attempt at the deadline lets the second request through before the body resolves.
it('retains the fence through a stalled body and applies its late 429 wait', async () => {
    let deliver!: (text: string) => void;
    const body = new Promise<string>(resolve => { deliver = resolve; });
    let calls = 0;
    const key = 'late-stalled-body';
    await expect(fetchRateLimitedResponse({ rateLimitKey: key, requestTimeoutMs: 30, fenceUnresolvedAttempts: true, holdUnknown429: true,
        dispatch: async () => { calls++; return { status: 429, headers: new Headers(), text: () => body }; } })).rejects.toBeInstanceOf(UnknownRateLimitError);
    const next = () => fetchRateLimitedResponse({ rateLimitKey: key, maxRateLimitWaitMs: 0,
        dispatch: async () => { calls++; return new Response('wrong'); } });
    await expect(next()).rejects.toBeInstanceOf(UnknownRateLimitError);
    deliver('{"retry_after":60}');
    await new Promise(resolve => setImmediate(resolve));
    await expect(next()).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toBe(1);
});

// Invariant: a response produced synchronously by an abort listener still contributes its actual wait.
// Negative control: aborting before attaching or checking the late observer allows a same-key redispatch.
it('observes a 429 delivered synchronously by the deadline abort', async () => {
    const key = 'abort-listener-late-signal';
    let calls = 0;
    await expect(fetchRateLimitedResponse({ rateLimitKey: key, requestTimeoutMs: 30, fenceUnresolvedAttempts: true, holdUnknown429: true,
        dispatch: ({ signal }) => { calls++; return new Promise<Response>(resolve => {
            signal.addEventListener('abort', () => resolve(new Response('{}', { status: 429, headers: { 'retry-after': '60' } })));
        }); } })).rejects.toBeInstanceOf(UnknownRateLimitError);
    await new Promise(resolve => setImmediate(resolve));
    await expect(fetchRateLimitedResponse({ rateLimitKey: key, maxRateLimitWaitMs: 0,
        dispatch: async () => { calls++; return new Response('wrong'); } })).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toBe(1);
});

// Invariant: an opted-in body failure is an unknown outcome, even when headers were received successfully.
// Negative control: returning the native body error or releasing the key permits fallback or a subsequent dispatch.
it('holds an opted-in failed body as unknown', async () => {
    const key = 'fenced-body-failure';
    let calls = 0;
    await expect(fetchRateLimitedResponse({ rateLimitKey: key, fenceUnresolvedAttempts: true,
        dispatch: async () => { calls++; return { status: 200, headers: new Headers(), text: async () => { throw new Error('broken stream'); } }; } }))
        .rejects.toBeInstanceOf(UnknownRateLimitError);
    await expect(fetchRateLimitedResponse({ rateLimitKey: key,
        dispatch: async () => { calls++; return new Response('wrong'); } })).rejects.toBeInstanceOf(UnknownRateLimitError);
    expect(calls).toBe(1);
});

// Invariant: a fully observed successful late response clears the transient fence without inventing a wait.
// Negative control: retaining the pending fence after successful observation rejects the next request.
it('releases the transient fence only after a late success body is observed', async () => {
    let deliver!: (response: Response) => void;
    let calls = 0;
    const key = 'late-success-fence';
    const first = fetchRateLimitedResponse({ rateLimitKey: key, requestTimeoutMs: 30, fenceUnresolvedAttempts: true,
        dispatch: () => { calls++; return new Promise<Response>(resolve => { deliver = resolve; }); } });
    await expect(first).rejects.toBeInstanceOf(UnknownRateLimitError);
    deliver(new Response('{"ok":true}'));
    await new Promise(resolve => setImmediate(resolve));
    const next = await fetchRateLimitedResponse({ rateLimitKey: key, dispatch: async () => { calls++; return new Response('next'); } });
    expect(await next.response.text()).toBe('next');
    expect(calls).toBe(2);
});

// Invariant: a dispatch failure under the opt-in cannot trigger a second same-key attempt or be mistaken for a retryable native error.
// Negative control: propagating the native failure or clearing the gate permits reroute/retry.
it.each(['sync', 'async'] as const)('holds a %s dispatch failure as unknown', async kind => {
    const key = `failed-dispatch-${kind}`;
    let calls = 0;
    const failure = new Error('socket failed');
    const dispatch = () => { calls++; if (kind === 'sync') throw failure; return Promise.reject(failure); };
    await expect(fetchRateLimitedResponse({ rateLimitKey: key, fenceUnresolvedAttempts: true, dispatch })).rejects.toBeInstanceOf(UnknownRateLimitError);
    await expect(fetchRateLimitedResponse({ rateLimitKey: key, dispatch: async () => { calls++; return new Response('wrong'); } }))
        .rejects.toBeInstanceOf(UnknownRateLimitError);
    expect(calls).toBe(1);
});

// Invariant: JSON transport returns an opted-in ambiguous native failure without scheduling an automatic retry.
// Negative control: removing the UnknownRateLimitError retry guard leaves the result pending on the configured retry delay.
it('does not retry an opted-in JSON transport ambiguity', async () => {
    let calls = 0;
    const failure = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
    const result = fetchProviderJson({ provider: 'Blockfrost', url: 'https://offline.invalid', rateLimitKey: 'fenced-json-retry',
        fenceUnresolvedAttempts: true, maxRetries: 2, retryBaseDelayMs: 5000,
        fetcher: async () => { calls++; throw failure; } }).catch(error => error);
    const outcome = await Promise.race([result, new Promise(resolve => setImmediate(() => resolve('retry delay')))]);
    expect(outcome).toBeInstanceOf(UnknownRateLimitError);
    expect(calls).toBe(1);
});

// Invariant: rate signals arriving after a timeout still stop later same-key dispatches.
// Negative control: removing the late-response observer allows the second fake request to return 200.
it.each(['bare', 'header', 'body', 'failed-body'] as const)('honors a late %s 429 from an abort-ignoring dispatcher', async kind => {
    let deliver!: (response: Response) => void;
    let read!: () => void;
    let finish!: (text: string) => void;
    let fail!: (error: Error) => void;
    const reading = new Promise<void>(resolve => { read = resolve; });
    const body = new Promise<string>((resolve, reject) => { finish = resolve; fail = reject; });
    let calls = 0;
    const key = `late-${kind}`;
    const first = fetchRateLimitedResponse({ rateLimitKey: key, holdUnknown429: true, requestTimeoutMs: 30,
        dispatch: () => { calls++; return new Promise<Response>(resolve => { deliver = resolve; }); },
        readText: async () => { read(); return body; } });
    await expect(first).rejects.toBeInstanceOf(RequestTimeoutError);
    deliver(new Response('', { status: 429, headers: kind === 'header' ? { 'Retry-After': '30' } : {} }));
    await reading;
    const next = () => fetchRateLimitedResponse({ rateLimitKey: key, maxRateLimitWaitMs: 0,
        dispatch: async () => { calls++; return new Response('unexpected'); } });
    await expect(next()).rejects.toBeInstanceOf(UnknownRateLimitError);
    if (kind === 'failed-body') fail(new Error('unreadable'));
    else finish(kind === 'body' ? '{"retry_after":30}' : '{}');
    await new Promise(resolve => setImmediate(resolve));
    await expect(next()).rejects.toBeInstanceOf(kind === 'header' || kind === 'body' ? RateLimitedError : UnknownRateLimitError);
    expect(calls).toBe(1);
});

// Invariant: a dispatcher that resolves synchronously from its abort event is observed once as late.
// Negative control: aborting before settling the deadline lets the response win and its body be read twice.
it('settles the deadline before an abort listener can resolve a response', async () => {
    let reads = 0;
    const first = fetchRateLimitedResponse({ rateLimitKey: 'abort-resolution', holdUnknown429: true, requestTimeoutMs: 30,
        dispatch: ({ signal }) => new Promise<Response>(resolve => signal.addEventListener('abort', () => resolve(new Response('{}', { status: 429 })))),
        readText: async () => { reads++; return '{}'; } });
    await expect(first).rejects.toBeInstanceOf(RequestTimeoutError);
    await new Promise(resolve => setImmediate(resolve));
    await expect(fetchRateLimitedResponse({ rateLimitKey: 'abort-resolution', dispatch: async () => new Response('unexpected') }))
        .rejects.toBeInstanceOf(UnknownRateLimitError);
    expect(reads).toBe(1);
});

// Invariant: a late Node stream is read from its original body, not cloned by the caller's reader.
// Negative control: using readText for a Node stream throws and leaves an unknown rather than the stated hold.
it('preserves a late streamed 429 body wait without reading a clone', async () => {
    let deliver!: (response: { status: number; headers: Headers; body: Readable; text: () => Promise<string> }) => void;
    let calls = 0;
    const key = 'late-stream';
    const first = fetchRateLimitedResponse({ rateLimitKey: key, holdUnknown429: true, requestTimeoutMs: 30,
        dispatch: () => { calls++; return new Promise<{ status: number; headers: Headers; body: Readable; text: () => Promise<string> }>(resolve => { deliver = resolve; }); },
        readText: async () => { throw new Error('must not read clone'); } });
    await expect(first).rejects.toBeInstanceOf(RequestTimeoutError);
    const body = Readable.from(['{"retry_after":30}']);
    deliver({ status: 429, headers: new Headers(), body,
        text: async () => { let text = ''; for await (const part of body) text += part; return text; } });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    await expect(fetchRateLimitedResponse({ rateLimitKey: key, maxRateLimitWaitMs: 0,
        dispatch: async () => { calls++; return new Response('unexpected'); } })).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toBe(1);
});

// Invariant: a body that completes after the deadline cannot lose a stated delay.
// Negative control: removing the late-body observer lets the second fake request dispatch.
it('honors a stated wait from a body that arrives after its response timed out', async () => {
    let finish!: (text: string) => void;
    const body = new Promise<string>(resolve => { finish = resolve; });
    let calls = 0;
    const first = await fetchRateLimitedResponse({ rateLimitKey: 'late-body-only', requestTimeoutMs: 30,
        dispatch: async () => { calls++; return new Response('', { status: 503 }); }, readText: () => body });
    expect(first.body.ok).toBe(false);
    finish('{"retry_after":30}');
    await new Promise(resolve => setImmediate(resolve));
    await expect(fetchRateLimitedResponse({ rateLimitKey: 'late-body-only', maxRateLimitWaitMs: 0,
        dispatch: async () => { calls++; return new Response('unexpected'); } })).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toBe(1);
});

it('reports a stalled body read as the timeout, preserving the response for raw callers', async () => {
    const result = await fetchRateLimitedResponse({
        rateLimitKey: 'body-timeout', requestTimeoutMs: 100,
        dispatch: async () => new Response('x', { status: 200 }),
        readText: () => new Promise<string>(() => undefined)
    });
    expect(result.response.status).toBe(200);
    expect(result.body.ok).toBe(false);
    expect((result.body as { error: unknown }).error).toBeInstanceOf(RequestTimeoutError);
});

// Invariant: a timed-out write is not replayed (it may have been applied); a timed-out read is retried.
// Failure caught: tx-submit style POSTs duplicated after a timeout.
// Negative control: dropping the non-GET guard makes the POST case dispatch twice.
it('does not retry a timed-out POST but retries a timed-out GET', async () => {
    mode = 'headers-stall';
    let calls = 0;
    const counting = (_url: string) => { calls++; return new Promise<never>(() => undefined); };
    await expect(fetchProviderJson({ provider: 'Blockfrost', url: 'https://x.invalid', method: 'POST', body: '{}', maxRetries: 2,
        retryBaseDelayMs: 1, requestTimeoutMs: 50, rateLimitKey: 'post-timeout', fetcher: counting as never })).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(calls).toBe(1);
    calls = 0;
    await expect(fetchProviderJson({ provider: 'Blockfrost', url: 'https://x.invalid', method: 'GET', maxRetries: 2,
        retryBaseDelayMs: 1, requestTimeoutMs: 50, rateLimitKey: 'get-timeout', fetcher: counting as never })).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(calls).toBe(3);
});
