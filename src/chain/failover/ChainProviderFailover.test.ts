import { Blockfrost } from '../providers/Blockfrost';
import { Koios } from '../providers/Koios';
import { RateLimitedError, UnknownRateLimitError, resetRateLimits } from '../transport/rateLimit';
import { fetchRateLimitedResponse } from '../transport/fetchProviderJson';
import { ChainProviderFailover } from './ChainProviderFailover';
import { ChainProvider } from './interfaces';

// Minimal fake provider: only the methods under test are real; the rest satisfy the interface.
const makeProvider = (name: string, impl: Partial<ChainProvider>): ChainProvider =>
    ({
        name,
        getLatestTransactionForAsset: async () => null,
        getLatestBlock: async () => ({ height: 0, slot: 0, time: 0 }),
        getAssets: async () => [],
        getAssetDatum: async () => null,
        getCip25AssetImage: async () => null,
        getRefScriptCbor: async () => '',
        getTxUtxos: async () => ({ outputs: [] }),
        getAssetUtxo: async () => null,
        getAssetsByStakeKey: async () => [],
        getDatumFromHash: async () => null,
        getBackgroundImageDetails: async () => ({ image: '' }),
        getAddressInfo: async () => ({ address: '', amount: [], script: false }),
        getAddressUTxOs: async () => [],
        ...impl
    }) as ChainProvider;

describe('ChainProviderFailover', () => {
    it('falls over to the next provider when the first throws', async () => {
        const koios = makeProvider('Koios', {
            getAssetDatum: async () => {
                throw new Error('koios down');
            }
        });
        let bfCalls = 0;
        const blockfrost = makeProvider('Blockfrost', {
            getAssetDatum: async () => {
                bfCalls++;
                return 'datum';
            }
        });
        const failover = new ChainProviderFailover([koios, blockfrost], { unhealthyCooldownMs: 0 });
        expect(await failover.getAssetDatum('p', 'h')).toBe('datum');
        expect(bfCalls).toBe(1);
    });

    // Invariant: an unknown hold cannot cause a safety-stopped read to fall over to another provider.
    // Negative control: removing the unknown-hold guard returns the other provider's datum.
    it('does not fall over when the selected provider has an unknown hold', async () => {
        const held = makeProvider('Koios', { getAssetDatum: async () => { throw new UnknownRateLimitError('Koios'); } });
        let otherCalls = 0;
        const other = makeProvider('Blockfrost', { getAssetDatum: async () => { otherCalls++; return 'unexpected'; } });
        const failover = new ChainProviderFailover([held, other], { random: () => 0 });
        await expect(failover.getAssetDatum('p', 'h')).rejects.toBeInstanceOf(UnknownRateLimitError);
        expect(otherCalls).toBe(0);
    });

    // Invariant: an opt-in transport timeout stops failover on the first ambiguous physical attempt.
    // Negative control: returning RequestTimeoutError instead causes the fallback provider to return its datum.
    it('does not reroute the first ambiguous opt-in transport timeout', async () => {
        let physical = 0;
        let fallback = 0;
        const held = makeProvider('Koios', { getAssetDatum: async () => {
            await fetchRateLimitedResponse({ rateLimitKey: 'failover-unresolved', requestTimeoutMs: 20, fenceUnresolvedAttempts: true,
                dispatch: () => { physical++; return new Promise<Response>(() => undefined); } });
            return 'unexpected';
        } });
        const other = makeProvider('Blockfrost', { getAssetDatum: async () => { fallback++; return 'fallback'; } });
        const failover = new ChainProviderFailover([held, other], { random: () => 0 });
        await expect(failover.getAssetDatum('p', 'h')).rejects.toBeInstanceOf(UnknownRateLimitError);
        expect(physical).toBe(1);
        expect(fallback).toBe(0);
    });

    it('throws only after every provider fails', async () => {
        const p1 = makeProvider('Koios', { getAssetDatum: async () => { throw new Error('a'); } });
        const p2 = makeProvider('Blockfrost', { getAssetDatum: async () => { throw new Error('b'); } });
        const failover = new ChainProviderFailover([p1, p2], { unhealthyCooldownMs: 0 });
        await expect(failover.getAssetDatum('p', 'h')).rejects.toThrow();
    });

    it('getAssetUtxo prefers Blockfrost as the start provider (burn-freshness invariant)', async () => {
        const order: string[] = [];
        const koios = makeProvider('Koios', { getAssetUtxo: async () => { order.push('Koios'); return null; } });
        const blockfrost = makeProvider('Blockfrost', {
            getAssetUtxo: async () => {
                order.push('Blockfrost');
                return { address: 'a', amount: [], inline_datum: null, output_index: 0, tx_hash: 't', data_hash: null };
            }
        });
        // Put Koios first so a random/positional start could pick it; the preference must still hit BF first.
        const failover = new ChainProviderFailover([koios, blockfrost]);
        const utxo = await failover.getAssetUtxo('p', 'h');
        expect(utxo?.tx_hash).toBe('t');
        expect(order[0]).toBe('Blockfrost');
    });

    it('marks a failed provider unhealthy so it is skipped as the start provider during cooldown', async () => {
        let now = 0;
        const calls = { Koios: 0, Blockfrost: 0 };
        const koios = makeProvider('Koios', {
            getAssetDatum: async () => {
                calls.Koios++;
                throw new Error('koios down');
            }
        });
        const blockfrost = makeProvider('Blockfrost', {
            getAssetDatum: async () => {
                calls.Blockfrost++;
                return 'ok';
            }
        });
        // random=()=>0 deterministically starts on the first healthy provider.
        const failover = new ChainProviderFailover([koios, blockfrost], {
            unhealthyCooldownMs: 30_000,
            now: () => now,
            random: () => 0
        });

        // First call: starts on Koios (healthy pool [0,1] -> index 0), fails -> marked unhealthy -> BF serves.
        await failover.getAssetDatum('p', 'h');
        expect(calls.Koios).toBe(1);
        expect(calls.Blockfrost).toBe(1);

        // Within cooldown: healthy pool is [1] only, so start is BF and Koios is NOT re-hit.
        now = 10_000;
        await failover.getAssetDatum('p', 'h');
        await failover.getAssetDatum('p', 'h');
        expect(calls.Koios).toBe(1); // Koios not retried while unhealthy
        expect(calls.Blockfrost).toBe(3);

        // After cooldown expires, Koios is eligible again (healthy pool [0,1], random=0 -> Koios).
        now = 50_000;
        await failover.getAssetDatum('p', 'h');
        expect(calls.Koios).toBe(2); // Koios tried again (then falls over to BF)
        expect(calls.Blockfrost).toBe(4);
    });

    // Each public read must forward its own arguments to the provider method of the same name and
    // return that provider's answer; a wrong method name or dropped arg would break callers.
    it.each([
        ['getLatestTransactionForAsset', ['pol', 'hex']],
        ['getLatestBlock', []],
        ['getAssets', ['pol']],
        ['getAssetDatum', ['pol', 'hex']],
        ['getCip25AssetImage', ['pol', 'hex']],
        ['getRefScriptCbor', ['tx', 'pol', 'hex']],
        ['getTxUtxos', ['tx']],
        ['getAssetUtxo', ['pol', 'hex']],
        ['getAssetsByStakeKey', ['stake1']],
        ['getDatumFromHash', ['hash']],
        ['getBackgroundImageDetails', ['pol', 'hex']],
        ['getAddressInfo', ['addr1']],
        ['getAddressUTxOs', ['addr1']],
        ['getProtocolParameters', []],
        ['getTxOutputConsumer', ['tx', 3]],
        ['getAssetOnchainMetadata', ['pol', 'hex']]
    ] as [keyof ChainProvider, any[]][])('%s forwards args and returns the provider answer', async (method, args) => {
        const seen: any[][] = [];
        const impl = { [method]: async (...a: any[]) => { seen.push(a); return `answer-${method}`; } };
        const failover = new ChainProviderFailover([makeProvider('Blockfrost', impl)], { unhealthyCooldownMs: 0 });
        expect(await (failover as any)[method](...args)).toBe(`answer-${method}`);
        expect(seen).toEqual([args]);
    });

    it('a 404 outranks another provider outage but does not bench the 404 provider', async () => {
        const notFound = Object.assign(new Error('nf'), { status: 404 });
        const p1 = makeProvider('Koios', { getAssetDatum: async () => { throw notFound; } });
        const p2 = makeProvider('Blockfrost', { getAssetDatum: async () => { throw new Error('outage'); } });
        const failover = new ChainProviderFailover([p1, p2], { unhealthyCooldownMs: 0, random: () => 0 });
        await expect(failover.getAssetDatum('p', 'h')).rejects.toBe(notFound);
    });
});

// Strict absence: "not on chain" needs every consulted provider to complete a 404. A provider that
// was throttled or down has given no answer, so one provider's 404 must not hide its failure.
describe('ChainProviderFailover strictAbsence', () => {
    const notFound = () => Object.assign(new Error('nf'), { status: 404 });
    const throttled = (waitMs: number) => new RateLimitedError('Provider', waitMs);
    const reads = ['getTxUtxos', 'getTxOutputConsumer'] as const;
    const read = (failover: ChainProviderFailover, method: (typeof reads)[number]) =>
        method === 'getTxUtxos' ? failover.getTxUtxos('tx') : failover.getTxOutputConsumer('tx', 0);
    const provider = (name: string, method: (typeof reads)[number], outcome: () => unknown, calls: string[]) =>
        makeProvider(name, {
            [method]: async () => {
                calls.push(name);
                const result = outcome();
                if (result instanceof Error) throw result;
                return result;
            }
        } as Partial<ChainProvider>);
    // Both provider orders: the start provider is random in production.
    const strict = (method: (typeof reads)[number], first: () => unknown, second: () => unknown, options = {}) => {
        const calls: string[] = [];
        const failover = new ChainProviderFailover([provider('First', method, first, calls), provider('Second', method, second, calls)], {
            unhealthyCooldownMs: 0,
            random: () => 0,
            strictAbsence: true,
            ...options
        });
        return { calls, failover, read: () => read(failover, method) };
    };

    describe.each(reads)('%s', (method) => {
        it('reports absence when every provider answered 404, consulting each once', async () => {
            const first = notFound();
            const { calls, read } = strict(method, () => first, notFound);
            await expect(read()).rejects.toBe(first);
            expect(calls).toEqual(['First', 'Second']);
        });

        it.each([
            ['404 then throttled', notFound, () => throttled(90_000)],
            ['throttled then 404', () => throttled(90_000), notFound]
        ])('keeps the stated wait when a provider is throttled (%s)', async (_name, first, second) => {
            const { calls, read } = strict(method, first, second);
            const error = await read().catch((e) => e);
            expect(error).toBeInstanceOf(RateLimitedError);
            expect(error.retryAfterMs).toBe(90_000);
            expect(error.status).toBeUndefined();
            expect(calls).toHaveLength(2); // each provider asked once: nobody is called again inside its wait
        });

        it.each([
            ['404 then 503', notFound, () => Object.assign(new Error('down'), { status: 503 }), 503],
            ['503 then 404', () => Object.assign(new Error('down'), { status: 503 }), notFound, 503],
            ['404 then unstated 429', notFound, () => Object.assign(new Error('quota'), { status: 429 }), 429],
            ['timeout then 404', () => Object.assign(new Error('timed out'), { name: 'RequestTimeoutError' }), notFound, undefined]
        ])('does not report absence when a provider failed (%s)', async (_name, first, second, status) => {
            const { read } = strict(method, first, second);
            const error = await read().catch((e) => e);
            expect(error.status).toBe(status);
            expect(error.status).not.toBe(404);
        });

        it('returns the longest stated wait when several providers are throttled', async () => {
            const { read } = strict(method, () => throttled(30_000), () => throttled(120_000));
            expect(await read().catch((e) => e.retryAfterMs)).toBe(120_000);
            const reversed = strict(method, () => throttled(120_000), () => throttled(30_000));
            expect(await reversed.read().catch((e) => e.retryAfterMs)).toBe(120_000);
        });

        it('prefers a typed wait over an opaque failure', async () => {
            const { read } = strict(method, () => throttled(45_000), () => Object.assign(new Error('boom'), { status: 500 }));
            expect(await read().catch((e) => e)).toBeInstanceOf(RateLimitedError);
        });

        it.each([
            ['404', notFound],
            ['throttle', () => throttled(60_000)]
        ])('a healthy answer still wins after a %s', async (_name, failure) => {
            const { read } = strict(method, failure, () => (method === 'getTxUtxos' ? { outputs: [] } : 'consumer'));
            expect(await read()).toEqual(method === 'getTxUtxos' ? { outputs: [] } : 'consumer');
        });

        it('default behavior is unchanged: a 404 still outranks a throttled provider', async () => {
            const first = notFound();
            const { read } = strict(method, () => first, () => throttled(90_000), { strictAbsence: false });
            await expect(read()).rejects.toBe(first);
        });
    });

    it('still benches a failed provider but not a 404 provider', async () => {
        let now = 0;
        const { calls, read } = strict('getTxUtxos', notFound, () => throttled(10_000), { unhealthyCooldownMs: 30_000, now: () => now });
        await read().catch(() => undefined);
        await read().catch(() => undefined);
        // The throttled provider is benched as a start provider; the 404 provider keeps starting the read.
        expect(calls).toEqual(['First', 'Second', 'First', 'Second']);
        now = 1;
        const healthy = strict('getTxUtxos', () => throttled(10_000), notFound, { unhealthyCooldownMs: 30_000, now: () => now });
        await healthy.read().catch(() => undefined);
        await healthy.read().catch(() => undefined);
        expect(healthy.calls).toEqual(['First', 'Second', 'Second', 'First']);
    });

    // End to end through the real providers and transport: the stated Retry-After survives and is not an absence.
    describe('through the real providers and transport', () => {
        const txHash = 'ab'.repeat(32);
        const original = (globalThis as any).fetch;
        let urls: string[];
        beforeEach(() => {
            resetRateLimits();
            urls = [];
        });
        afterEach(() => {
            (globalThis as any).fetch = original;
            resetRateLimits();
        });
        const stub = (koios: () => Response, blockfrost: () => Response) => {
            (globalThis as any).fetch = async (url: string) => {
                urls.push(url);
                return url.includes('koios.rest') ? koios() : blockfrost();
            };
        };
        const missing = () => new Response(JSON.stringify({ status_code: 404, error: 'Not Found', message: 'missing' }), { status: 404 });
        const quota = () => new Response(JSON.stringify({ message: 'quota' }), { status: 429, headers: { 'Retry-After': '90' } });
        const build = (strictAbsence: boolean, order: 'koios-first' | 'blockfrost-first') => {
            const providers = [new Koios({ network: 'preview' }), new Blockfrost({ network: 'preview', demeterBlockfrostApiKey: 'k' })];
            return new ChainProviderFailover(order === 'koios-first' ? providers : providers.reverse(), { unhealthyCooldownMs: 0, random: () => 0, strictAbsence });
        };

        it.each(['koios-first', 'blockfrost-first'] as const)('Koios 429 Retry-After 90 + Blockfrost 404 is a 90s wait, not absence (%s)', async (order) => {
            stub(quota, missing);
            const error = await build(true, order).getTxUtxos(txHash).catch((e) => e);
            expect(error).toBeInstanceOf(RateLimitedError);
            expect(error.retryAfterMs).toBeGreaterThan(80_000);
            expect(error.retryAfterMs).toBeLessThanOrEqual(90_000);
            // A second read inside the wait dispatches nothing to the throttled provider.
            const before = urls.filter((u) => u.includes('koios.rest')).length;
            await build(true, order).getTxUtxos(txHash).catch(() => undefined);
            expect(urls.filter((u) => u.includes('koios.rest')).length).toBe(before);
        });

        it('Blockfrost 429 Retry-After 90 + Koios empty (404) is a wait, while the default still says absent', async () => {
            stub(() => new Response('[]', { status: 200 }), quota);
            const strictError = await build(true, 'koios-first').getTxUtxos(txHash).catch((e) => e);
            expect(strictError).toBeInstanceOf(RateLimitedError);
            resetRateLimits();
            const legacyError = await build(false, 'koios-first').getTxUtxos(txHash).catch((e) => e);
            expect(legacyError.status).toBe(404);
        });

        it('both providers 404 is absence', async () => {
            stub(() => new Response('[]', { status: 200 }), missing);
            const error = await build(true, 'koios-first').getTxUtxos(txHash).catch((e) => e);
            expect(error.status).toBe(404);
            expect(error).not.toBeInstanceOf(RateLimitedError);
        });
    });
});
