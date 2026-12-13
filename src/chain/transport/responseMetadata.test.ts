import { fetchProviderJson } from './fetchProviderJson';
import { resetRateLimits } from './rateLimit';
afterEach(resetRateLimits);
it('exposes successful status and count headers without changing the returned JSON', async () => {
    let meta = '';
    const result = await fetchProviderJson<{ value: number }[]>({
        provider: 'Koios', url: 'https://preview.koios.rest/api/v1/test', maxRps: 1000,
        fetcher: async () => new Response('[{"value":7}]', { status: 206, headers: { 'content-range': '0-0/1' } }),
        onSuccessResponse: response => { meta = `${response.status} ${response.headers?.get('content-range')}`; }
    });
    expect(result).toEqual([{ value: 7 }]);
    expect(meta).toBe('206 0-0/1');
});
it('does not report provider error payloads as successful metadata', async () => {
    let called = false;
    await expect(fetchProviderJson({
        provider: 'Koios', url: 'https://preview.koios.rest/api/v1/test', maxRetries: 0,
        fetcher: async () => new Response('{"code":"failure","message":"bad"}', { status: 200 }),
        onSuccessResponse: () => { called = true; }
    })).rejects.toThrow();
    expect(called).toBe(false);
});
