import { HandlesApi, HandlesApiUnavailableError } from './api';
import { RateLimitedError, resetRateLimits } from '../chain/transport/rateLimit';

describe('Handles API opt-in HTTP readiness', () => {
    const host = 'https://preview.api.handle.me';
    const holder = { name: 'alice', holder: 'addr_test1holder' };
    const originalFetch = global.fetch;

    beforeEach(() => {
        resetRateLimits();
        HandlesApi.init({ network: 'preview', host });
    });
    afterEach(() => { global.fetch = originalFetch; resetRateLimits(); });

    it('returns an exact-200 holder response; this is not proof of canonical ownership', async () => {
        global.fetch = jest.fn(async () => new Response(JSON.stringify(holder), { status: 200 })) as typeof fetch;
        expect(await HandlesApi.getHandle('alice', { requireHttp200: true })).toMatchObject(holder);
        expect(global.fetch).toHaveBeenCalledWith(`${host}/handles/alice`, expect.objectContaining({ redirect: 'manual' }));
    });

    it.each([202, 404, 503, 302])('rejects holder-shaped HTTP %i rather than returning authority', async status => {
        global.fetch = jest.fn(async () => new Response(JSON.stringify(holder), { status })) as typeof fetch;
        await expect(HandlesApi.getHandle('alice', { requireHttp200: true })).rejects.toMatchObject({ name: 'HandlesApiUnavailableError', status });
    });

    it('rejects malformed HTTP 200 data instead of fabricating a handle', async () => {
        global.fetch = jest.fn(async () => new Response('not json', { status: 200 })) as typeof fetch;
        await expect(HandlesApi.getHandle('alice', { requireHttp200: true })).rejects.toMatchObject({ name: 'HandlesApiUnavailableError', status: 200 });
    });

    it.each([429, 503])('shares an HTTP %i stated wait without redispatching', async status => {
        global.fetch = jest.fn(async () => new Response(JSON.stringify(holder), { status, headers: { 'Retry-After': '60' } })) as typeof fetch;
        for (let i = 0; i < 2; i++) {
            const error = await HandlesApi.getHandle(i === 0 ? 'alice' : 'bob', { requireHttp200: true }).catch(e => e);
            expect(error).toBeInstanceOf(RateLimitedError);
            expect(error.key).toBe(`HandlesApi:${host}`);
            expect(error.retryAfterMs).toBeGreaterThan(59_000);
        }
        expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('retains legacy callers: a 202 JSON body is still returned without the opt-in', async () => {
        global.fetch = jest.fn(async () => new Response(JSON.stringify(holder), { status: 202 })) as typeof fetch;
        expect(await HandlesApi.getHandle('alice')).toMatchObject(holder);
    });

    it('exports a typed unavailable error with its status', () => {
        expect(new HandlesApiUnavailableError(503)).toMatchObject({ name: 'HandlesApiUnavailableError', status: 503 });
    });
});
