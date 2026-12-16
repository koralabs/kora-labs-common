import { RateLimitedError, UnknownRateLimitError } from '../transport/rateLimit';
import {
    AccountAsset,
    AddressInfo,
    BackgroundImageDetails,
    ChainProtocolParameters,
    ChainProvider,
    ChainProviderAsset,
    ChainProviderUtxo
} from './interfaces';

export interface FailoverOptions {
    /**
     * Cooldown (ms) during which a provider that just failed is skipped as the *start* provider,
     * so a throttled/down provider doesn't add latency to every subsequent call. It is still used
     * as a fallback if the others also fail. Set 0 to disable (pure random start = legacy behavior).
     */
    unhealthyCooldownMs?: number;
    now?: () => number;
    /** Injectable RNG in [0,1) for deterministic start selection in tests. Defaults to Math.random. */
    random?: () => number;
    /**
     * Absence needs every provider's agreement. By default a 404 from any provider outranks the other
     * providers' failures, so "one provider said 404, the other was throttled or down" reads as "not on
     * chain". With `strictAbsence` a 404 is thrown only when EVERY consulted provider completed a 404; if any
     * provider failed instead, that failure is thrown (a `RateLimitedError` with its stated wait is preferred,
     * the longest wait if several) because the failed provider's answer is unknown. Success still wins.
     */
    strictAbsence?: boolean;
}

/**
 * Health-aware failover across interchangeable ChainProviders. Reads start on a healthy provider
 * (random among healthy, else random overall) and fall through to the next on error — giving mutual
 * Koios/Demeter redundancy from a single call site. Ported from the handle.me BFF and generalized
 * (no app-level constants) so every repo shares it via kora-labs-common.
 */
export class ChainProviderFailover {
    private providers: ChainProvider[] = [];
    private unhealthyUntil: number[] = [];
    private readonly cooldownMs: number;
    private readonly now: () => number;
    private readonly random: () => number;
    private readonly strictAbsence: boolean;

    constructor(providers: ChainProvider[], options: FailoverOptions = {}) {
        this.providers = providers;
        this.unhealthyUntil = providers.map(() => 0);
        this.cooldownMs = options.unhealthyCooldownMs ?? 30_000;
        this.now = options.now ?? Date.now;
        this.random = options.random ?? Math.random;
        this.strictAbsence = options.strictAbsence ?? false;
    }

    private isHealthy(index: number): boolean {
        return this.unhealthyUntil[index] <= this.now();
    }

    private getStartIndex(): number {
        const healthy = this.providers.map((_, i) => i).filter((i) => this.isHealthy(i));
        const pool = healthy.length > 0 ? healthy : this.providers.map((_, i) => i);
        return pool[Math.floor(this.random() * pool.length)];
    }

    private getNextProviderIndex(currentIndex: number): number {
        return (currentIndex + 1) % this.providers.length;
    }

    private async getResponse<T>(funcName: keyof ChainProvider, args: any[], startIndex?: number): Promise<T> {
        if (!this.providers.length) throw new Error('No chain providers configured');
        const first = startIndex ?? this.getStartIndex();
        let notFound: unknown;
        const failures: unknown[] = [];

        for (let num = 0; num < this.providers.length; num++) {
            const index = (first + num) % this.providers.length;
            try {
                return await (this.providers[index][funcName] as any)(...args);
            } catch (error: any) {
                if (error instanceof UnknownRateLimitError) throw error;
                // A 404 is an answer ("not on chain (yet)"), not a provider failure: it still falls
                // through, but without benching the provider.
                if (error?.status === 404) {
                    notFound ??= error;
                    continue;
                }
                // Mark the failed provider unhealthy for the cooldown window so it isn't chosen as the
                // start provider again immediately; it remains a valid fallback.
                if (this.cooldownMs > 0) this.unhealthyUntil[index] = this.now() + this.cooldownMs;
                failures.push(error);
            }
        }

        // Default: a 404 outranks another provider's outage. Strict: only unanimous 404s are absence.
        if (notFound !== undefined && (!this.strictAbsence || failures.length === 0)) throw notFound;
        throw this.strictAbsence ? this.mostActionableFailure(failures) : failures[failures.length - 1];
    }

    /** The wait the caller must honor beats an opaque failure; with several waits the longest, so no provider is called early. */
    private mostActionableFailure(failures: unknown[]): unknown {
        const waits = failures.filter((failure): failure is RateLimitedError => failure instanceof RateLimitedError);
        return waits.length ? waits.reduce((a, b) => (b.retryAfterMs > a.retryAfterMs ? b : a)) : failures[failures.length - 1];
    }

    async getLatestTransactionForAsset(policyId: string, hex: string): Promise<string | null> {
        return this.getResponse('getLatestTransactionForAsset', [policyId, hex]);
    }

    async getLatestBlock(): Promise<{ height: number; slot: number; time: number }> {
        return this.getResponse('getLatestBlock', []);
    }

    async getAssets(policyId: string): Promise<{ policyId: string; hex: string }[]> {
        return this.getResponse('getAssets', [policyId]);
    }

    async getAssetDatum(policyId: string, hex: string): Promise<string | null> {
        return this.getResponse('getAssetDatum', [policyId, hex]);
    }

    async getCip25AssetImage(policyId: string, hex: string): Promise<string | null> {
        return this.getResponse('getCip25AssetImage', [policyId, hex]);
    }

    async getRefScriptCbor(tx: string, policyId: string, hex: string): Promise<string> {
        return this.getResponse('getRefScriptCbor', [tx, policyId, hex]);
    }

    async getTxUtxos(tx: string): Promise<ChainProviderUtxo> {
        return this.getResponse('getTxUtxos', [tx]);
    }

    async getAssetUtxo(policyId: string, hex: string): Promise<ChainProviderAsset | null> {
        // Asset resolution is correctness-critical (backs handle-resolution chain fallback): a
        // provider lagging a burn returns a stale UTxO and falsely resurrects a de-indexed handle.
        // Start at the Blockfrost-compatible port for the supply check; Koios remains independent.
        return this.getResponse('getAssetUtxo', [policyId, hex], this.restIndex());
    }

    /** Start on the REST port for freshness-critical reads (including caller-supplied legacy adapters). */
    private restIndex(): number | undefined {
        const index = this.providers.findIndex(p => p.name === 'Demeter' || (p.name ?? '').toLowerCase().includes('blockfrost'));
        return index >= 0 ? index : undefined;
    }

    async getAssetsByStakeKey(stakeKey: string): Promise<AccountAsset[]> {
        return this.getResponse('getAssetsByStakeKey', [stakeKey]);
    }

    async getDatumFromHash(datumHash: string): Promise<string | null> {
        return this.getResponse('getDatumFromHash', [datumHash]);
    }

    async getBackgroundImageDetails(policyId: string, hex: string): Promise<BackgroundImageDetails> {
        return this.getResponse('getBackgroundImageDetails', [policyId, hex]);
    }

    async getAddressInfo(bech32Address: string): Promise<AddressInfo> {
        return this.getResponse('getAddressInfo', [bech32Address]);
    }

    async getAddressUTxOs(bech32Address: string): Promise<ChainProviderAsset[]> {
        return this.getResponse('getAddressUTxOs', [bech32Address]);
    }

    async getProtocolParameters(): Promise<ChainProtocolParameters> {
        return this.getResponse('getProtocolParameters', []);
    }

    async getTxOutputConsumer(txHash: string, outputIndex: number): Promise<string | null> {
        // Use the REST output's spent-by field if available; Koios reconstructs it from address history.
        return this.getResponse('getTxOutputConsumer', [txHash, outputIndex], this.restIndex());
    }

    async getAssetOnchainMetadata(policyId: string, hex: string): Promise<Record<string, unknown> | null> {
        return this.getResponse('getAssetOnchainMetadata', [policyId, hex]);
    }
}
