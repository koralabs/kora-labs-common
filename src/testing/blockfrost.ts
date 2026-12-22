/**
 * Blockfrost-format access for the live-suite harness: hosted Blockfrost by default, or Demeter's compatible REST port when
 * `demeterBlockfrostApiKey` is given (then hosted is never contacted). Every call goes through the shared rate-limited
 * transport (`chain/transport/fetchProviderJson`): a stated wait (Retry-After and friends) is
 * remembered process-wide and never undercut, and a wait too long to sit out surfaces as
 * `RateLimitedError` instead of a retry.
 */
import { assertDemeterKeyNetwork, demeterRest } from '../chain/providers/Blockfrost';
import { fetchProviderJson, observedProviderHttpStatus, ProviderRequestOptions } from '../chain/transport/fetchProviderJson';
import { waitForRateLimit } from '../chain/transport/rateLimit';

export type LiveNetwork = 'preview' | 'preprod' | 'mainnet';

export interface BlockfrostAccess {
    network: LiveNetwork;
    /** Hosted Blockfrost project key. Unused when `demeterBlockfrostApiKey` is given. */
    blockfrostApiKey?: string;
    /** Demeter REST port key for this network. When present (even blank), hosted Blockfrost is never contacted. */
    demeterBlockfrostApiKey?: string;
    /** Injectable for tests. Defaults to global fetch. */
    fetchFn?: typeof fetch;
}

export const blockfrostBaseUrl = (network: LiveNetwork) => `https://cardano-${network}.blockfrost.io/api/v0`;

const request = async <T>(access: BlockfrostAccess, path: string, init: { method?: string; body?: Uint8Array; contentType?: string } = {}) => {
    const method = init.method ?? 'GET';
    const fetcher = access.fetchFn as ProviderRequestOptions['fetcher'];
    const demeter = access.demeterBlockfrostApiKey === undefined ? undefined : demeterRest(access.network, access.demeterBlockfrostApiKey);
    if (!demeter && !access.blockfrostApiKey) throw new Error('No Blockfrost key: pass demeterBlockfrostApiKey (or a hosted blockfrostApiKey)');
    if (demeter) await assertDemeterKeyNetwork(demeter, fetcher);
    // A Demeter submit is sent once: wait out any hold first, then no stated wait, however short, leads to a resend.
    const once = demeter !== undefined && method === 'POST';
    if (once) await waitForRateLimit(demeter.rateLimitKey, 30_000);
    return fetchProviderJson<T>({
        provider: demeter?.provider ?? 'Blockfrost',
        url: `${demeter?.baseUrl ?? blockfrostBaseUrl(access.network)}${path}`,
        method,
        headers: {
            ...(demeter ? demeter.headers : { project_id: access.blockfrostApiKey as string }),
            ...(init.contentType ? { 'Content-Type': init.contentType } : {})
        },
        body: init.body,
        honorNonJson429: method === 'GET',
        fetcher,
        ...(demeter ? { rateLimitKey: demeter.rateLimitKey } : {}),
        ...(once ? { maxRetries: 0, maxRateLimitWaitMs: -1 } : {})
    });
};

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

/** POST a signed tx to `/tx/submit`; resolves to the tx hash, or throws with the node's reason. */
export const blockfrostSubmit = async (access: BlockfrostAccess, signedTxCbor: string): Promise<string> => {
    try {
        return await request<string>(access, '/tx/submit', { method: 'POST', body: Buffer.from(signedTxCbor, 'hex'), contentType: 'application/cbor' });
    } catch (error) {
        const e = error as { status?: number; responseText?: string; blockfrostResponse?: { message?: string }; demeterResponse?: { message?: string } };
        if (e.status === undefined) throw error;
        throw new Error(`Submit failed: ${e.status} ${(e.blockfrostResponse ?? e.demeterResponse)?.message ?? e.responseText ?? ''}`.trim(), { cause: error });
    }
};
