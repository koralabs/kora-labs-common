import { HANDLES_API_KEY, KORA_USER_AGENT } from './constants';
import { IHandle } from './interfaces';
import { fetchRateLimitedResponse } from '../chain/transport/fetchProviderJson';
import { RateLimitedError, rateLimitWaitRemainingMs } from '../chain/transport/rateLimit';

export class HandlesApiUnavailableError extends Error {
    constructor(public readonly status: number) {
        super(`Handles API response unavailable (HTTP ${status})`);
        this.name = 'HandlesApiUnavailableError';
    }
}

// WHEN WE REVAMP THE SDK, THIS CAN ALL MOVE THERE
export class HandlesApi {
    private static _network?: string;
    private static _host?: string;

    static init(options:{network?: string, host?: string} = {network: 'mainnet'} ) {
        if (options.host) {
            HandlesApi._host = options.host;
        }
        else {
            HandlesApi._host = `https://${options.network == 'mainnet' ? '' : `${options.network}.`}api.handle.me`;
        }
        HandlesApi._network = options.network;
    }

    /** HTTP 200 is required when requested, but does not prove ownership at a canonical chain point. */
    static async getHandle(handle: string, options: { requireHttp200?: boolean } = {}) {
        if (!handle){
            throw new Error('handle is required');
        }
        const handleJson = (options.requireHttp200 ? await this.readyHandleResponse(handle) : await this.apiRequest(`/handles/${handle}`)) as IHandle;
        // This should be coming from the API. The API needs to start setting this
        handleJson.policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
        return handleJson;
    }

    private static async readyHandleResponse(handle: string): Promise<unknown> {
        const host = HandlesApi._host;
        if (!host) throw new Error('HandlesApi has not been initialized. Please call HandlesApi.init(<network>)');
        const key = `HandlesApi:${host}`;
        const { response, body } = await fetchRateLimitedResponse({
            rateLimitKey: key,
            maxRateLimitWaitMs: 0,
            dispatch: ({ redirect, signal }) => fetch(`${host}/handles/${handle}`, {
                headers: { 'Accepts': 'application/json', 'User-Agent': KORA_USER_AGENT, 'api-key': HANDLES_API_KEY }, redirect, signal
            })
        });
        const wait = rateLimitWaitRemainingMs(key);
        if (wait > 0) throw new RateLimitedError(key, wait);
        if (response.status !== 200 || !body.ok || body.parseError || !body.parsed || typeof body.parsed !== 'object' || Array.isArray(body.parsed)) {
            throw new HandlesApiUnavailableError(response.status);
        }
        return body.parsed;
    }

    static async apiRequest(url: string, headers?: Record<string, string>, body?: any) {
        if (!HandlesApi._host) {
            throw new Error('HandlesApi has not been initialized. Please call HandlesApi.init(<network>)');
        }
        if (!headers){
            headers = {
                'Accepts': 'application/json',
                'User-Agent': KORA_USER_AGENT,
                'api-key': HANDLES_API_KEY
            }
        }
        // We should probably use cross-fetch since this might get called on the front-end as well
        const response = (await fetch(`${HandlesApi._host}${url}`, {headers})).json();
        return response;
    }
}