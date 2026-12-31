/**
 * Blockfrost access for the live-suite harness. Every call goes through the shared rate-limited
 * transport (`chain/transport/fetchProviderJson`): a stated wait (Retry-After and friends) is
 * remembered process-wide and never undercut, and a wait too long to sit out surfaces as
 * `RateLimitedError` instead of a retry.
 */
import { fetchProviderJson, fetchRateLimitedResponse, observedProviderHttpStatus, ProviderRequestOptions } from '../chain/transport/fetchProviderJson';
import { rateLimitWaitRemainingMs } from '../chain/transport/rateLimit';

export type LiveNetwork = 'preview' | 'preprod' | 'mainnet';

export interface BlockfrostAccess {
    network: LiveNetwork;
    blockfrostApiKey: string;
    /** Injectable for tests. Defaults to global fetch. */
    fetchFn?: typeof fetch;
}

export const blockfrostBaseUrl = (network: LiveNetwork) => `https://cardano-${network}.blockfrost.io/api/v0`;

const request = <T>(access: BlockfrostAccess, path: string, init: { method?: string; body?: Uint8Array; contentType?: string } = {}) =>
    fetchProviderJson<T>({
        provider: 'Blockfrost',
        url: `${blockfrostBaseUrl(access.network)}${path}`,
        method: init.method ?? 'GET',
        headers: { project_id: access.blockfrostApiKey, ...(init.contentType ? { 'Content-Type': init.contentType } : {}) },
        body: init.body,
        fetcher: access.fetchFn as ProviderRequestOptions['fetcher']
    });

/** GET `path`; null when Blockfrost answers 404 (never used / not on chain yet). */
export const blockfrostGet = async <T>(access: BlockfrostAccess, path: string): Promise<T | null> => {
    try {
        const result = await request<T>(access, path);
        if (result === null) throw new Error(`Blockfrost GET ${path} returned successful JSON null; absence requires HTTP 404`);
        return result;
    } catch (error) {
        if (observedProviderHttpStatus(error) === 404) return null;
        throw error;
    }
};

/** Sanitized transport failure; provider text may contain the submitted transaction. */
export class BlockfrostSubmitError extends Error {
    constructor(public readonly status?: number, public readonly retryAfterMs?: number, public readonly rateLimitUnknown = false) {
        super(status === undefined ? 'Submit failed' : `Submit failed: ${status}`);
        this.name = 'BlockfrostSubmitError';
    }
}

/** POST exactly once; never expose provider text, request bytes or the underlying error. */
export const blockfrostSubmit = async (access: BlockfrostAccess, signedTxCbor: string): Promise<string> => {
    let status: number | undefined;
    try {
        const send = access.fetchFn ?? globalThis.fetch;
        const observed = await fetchRateLimitedResponse({
            rateLimitKey: 'Blockfrost', maxRateLimitWaitMs: 0, maxRps: 5, holdUnknown429: true,
            dispatch: ({ redirect, signal }) => send(`${blockfrostBaseUrl(access.network)}/tx/submit`, {
                method: 'POST', headers: { project_id: access.blockfrostApiKey, 'Content-Type': 'application/cbor' },
                body: Buffer.from(signedTxCbor, 'hex'), redirect, signal
            })
        });
        status = observed.response.status;
        if (!observed.response.ok || !observed.body.ok || observed.body.parseError || typeof observed.body.parsed !== 'string') throw new Error();
        return observed.body.parsed;
    } catch (error) {
        const wait = rateLimitWaitRemainingMs('Blockfrost');
        const unknown = error instanceof Error && error.name === 'UnknownRateLimitError';
        throw new BlockfrostSubmitError(status ?? observedProviderHttpStatus(error), wait > 0 ? wait : undefined, unknown);
    }
};
