import { AssetNameLabel } from '../../types';
import { ICreatorDefaults } from '../../handles/interfaces';
import { AccountAsset, AddressInfo, ChainProtocolParameters, ChainProvider, ChainProviderAsset, ChainProviderUtxo } from '../failover/interfaces';
import { fetchProviderJson, providerNotFoundError, ProviderRequestOptions } from '../transport/fetchProviderJson';
import { getImageDataFromDatum } from '../datum/imageDatum';
import { ChainProviderConfig, defaultApiHost, normalizeNetwork } from '../providerConfig';

export interface DrepMetadataValue {
    '@value': string;
}

export interface DrepReference {
    '@type': string;
    label: string | DrepMetadataValue;
    uri: string | DrepMetadataValue;
}

interface DrepMetadata {
    drep_id: string;
    json_metadata: {
        body: {
            paymentAddress: string | DrepMetadataValue;
            givenName: string | DrepMetadataValue;
            image: { contentUrl: string | DrepMetadataValue };
            objectives: string | DrepMetadataValue;
            motivations: string | DrepMetadataValue;
            qualifications: string | DrepMetadataValue;
            references: DrepReference[];
        };
    };
}

/**
 * The one way to address Demeter's Blockfrost-format REST port: a fixed origin per network, the key in the header only, and one
 * rate-limit hold per network.
 */
export const demeterRest = (network: string, apiKey: string | undefined) => {
    const net = normalizeNetwork(network);
    const key = apiKey?.trim();
    if (!key) throw new Error('DEMETER_BLOCKFROST_API_KEY is required for Demeter REST');
    return {
        provider: 'Demeter' as const,
        network: net as 'mainnet' | 'preview' | 'preprod',
        baseUrl: `https://cardano-${net}.blockfrost-m1.dmtr.host`,
        headers: { 'dmtr-api-key': key },
        rateLimitKey: `DemeterREST:${net}`
    };
};

const NETWORK_MAGIC = { mainnet: 764824073, preview: 2, preprod: 1 };
const provenKeys = new Set<string>();

/**
 * Demeter's key, not the host, decides which network answers: a preprod key sent to the mainnet host returns preprod data. Harness
 * and tx-building callers, which read absence as a fact, prove the key's network before their first request (once per process).
 */
export const assertDemeterKeyNetwork = async (demeter: ReturnType<typeof demeterRest>, fetcher?: ProviderRequestOptions['fetcher']) => {
    const proof = `${demeter.network}\n${demeter.headers['dmtr-api-key']}`;
    if (provenKeys.has(proof)) return;
    const genesis = await fetchProviderJson<{ network_magic?: number }>({
        provider: demeter.provider,
        url: `${demeter.baseUrl}/genesis`,
        headers: demeter.headers,
        rateLimitKey: demeter.rateLimitKey,
        fetcher
    });
    if (genesis?.network_magic !== NETWORK_MAGIC[demeter.network]) {
        throw new Error(`The Demeter key does not serve ${demeter.network} (network magic ${genesis?.network_magic})`);
    }
    provenKeys.add(proof);
};

/** Read a Blockfrost-format route on Demeter. Network selects a fixed origin; the port key is header-only. */
export const fetchDemeterJson = async <T>(config: Pick<ChainProviderConfig, 'network' | 'demeterBlockfrostApiKey'>, path: string): Promise<T> => {
    const demeter = demeterRest(config.network, config.demeterBlockfrostApiKey);
    return fetchProviderJson<T>({
        provider: demeter.provider,
        url: `${demeter.baseUrl}/${path.replace(/^\/+/, '')}`,
        headers: { ...demeter.headers, 'Content-Type': 'application/json' },
        rateLimitKey: demeter.rateLimitKey
    });
};

export class Demeter implements ChainProvider {
    readonly name = 'Demeter';

    constructor(private readonly config: ChainProviderConfig) {}

    private fetchBlockfrost(path: string): Promise<any> {
        return fetchDemeterJson(this.config, path);
    }

    async getDrepMetadata(drepId: string): Promise<DrepMetadata> {
        return await this.fetchBlockfrost(`/governance/dreps/${drepId}/metadata`);
    }

    async getLatestBlock(): Promise<{ height: number; slot: number; time: number }> {
        return await this.fetchBlockfrost('blocks/latest');
    }

    async getLatestTransactionForAsset(policyId: string, hex: string): Promise<string | null> {
        const res = await this.fetchBlockfrost(`/assets/${policyId}${hex}/transactions?order=desc`);
        const [tx] = res;
        return tx?.tx_hash ?? null;
    }

    async getAssets(policyId: string): Promise<{ policyId: string; hex: string }[]> {
        const assets: { policyId: string; hex: string }[] = [];
        for (let page = 1; ; page++) {
            const rows = await this.fetchBlockfrost(`/assets/policy/${policyId}?count=100&page=${page}`);
            if (!Array.isArray(rows)) throw new Error('Invalid Demeter policy assets response');
            for (const { asset, quantity } of rows) {
                if (!asset.startsWith(policyId) || !/^\d+$/.test(quantity)) throw new Error('Invalid Demeter policy asset');
                const hex = asset.slice(policyId.length);
                if (!hex.startsWith(AssetNameLabel.LBL_100) && quantity !== '0') assets.push({ policyId, hex });
            }
            if (rows.length < 100) return assets;
        }
    }

    async getAssetUtxo(policyId: string, hex: string): Promise<ChainProviderAsset | null> {
        // A BURN that only spends the asset is NOT listed by /assets/{asset}/transactions, so
        // getLatestTransactionForAsset returns the pre-burn output tx and the asset is still in its
        // (now-spent) outputs — we'd resurrect a de-indexed handle. /assets DOES reflect the burn
        // (quantity 0), so gate on current supply first: a burned (or absent) asset resolves to null.
        const info: any = await this.fetchBlockfrost(`/assets/${policyId}${hex}`);
        if (!info || info.status_code === 404 || String(info.quantity) === '0') return null;

        const tx = await this.getLatestTransactionForAsset(policyId, hex);
        if (!tx) return null;
        const res = await this.fetchBlockfrost(`/txs/${tx}/utxos`);

        const asset = res?.outputs?.find((output: any) => output.amount.some((a: any) => a.unit === `${policyId}${hex}`));
        // Defensive: if the latest tx lists the asset only in inputs, return null.
        if (!asset) return null;

        return { ...asset, tx_hash: tx };
    }

    async getDatumFromHash(datumHash: string): Promise<string | null> {
        const result = await this.fetchBlockfrost(`/scripts/datum/${datumHash}/cbor`);
        if (result.status) return null;
        return result.cbor;
    }

    async getAssetDatum(policyId: string, hex: string): Promise<string | null> {
        const asset = await this.getAssetUtxo(policyId, hex);
        return asset?.inline_datum ?? null;
    }

    async getCip25AssetImage(policyId: string, hex: string): Promise<string | null> {
        const res = await this.fetchBlockfrost(`/assets/${policyId}${hex}`);
        let image = res?.onchain_metadata?.image ?? null;
        if (Array.isArray(image)) image = image.join('');
        return image;
    }

    async getRefScriptCbor(tx: string, policyId: string, hex: string): Promise<string> {
        const res = await this.fetchBlockfrost(`/txs/${tx}/utxos`);
        const output = res.outputs.find((o: any) => o.amount.some((a: any) => a.unit === `${policyId}${hex}`));
        const scriptHash = output?.reference_script_hash;
        const { cbor } = await this.fetchBlockfrost(`/scripts/${scriptHash}/cbor`);
        return cbor;
    }

    async getTxUtxos(tx: string): Promise<ChainProviderUtxo> {
        return await this.fetchBlockfrost(`/txs/${tx}/utxos`);
    }

    async getAssetsByStakeKey(stakeKey: string): Promise<AccountAsset[]> {
        const result: AccountAsset[] = [];
        let hasResults = true;
        let page = 1;
        while (hasResults) {
            const items = await this.fetchBlockfrost(`/accounts/${stakeKey}/addresses/assets?count=100&page=${page}`);
            if (items.length === 0) hasResults = false;
            result.push(...items.map((item: any) => ({ asset: item.unit, amount: item.quantity })));
            page++;
        }
        return result;
    }

    async getBackgroundImageDetails(
        policyId: string,
        hex: string
    ): Promise<{ image: string; creatorDefaults?: ICreatorDefaults; metadata?: Record<string, unknown> }> {
        const data = await this.fetchBlockfrost(`/assets/${policyId}${hex}`);

        const updateHex =
            hex.startsWith(AssetNameLabel.LBL_222) || hex.startsWith(AssetNameLabel.LBL_444)
                ? `${AssetNameLabel.LBL_100}${hex.replace(AssetNameLabel.LBL_222, '').replace(AssetNameLabel.LBL_444, '')}`
                : hex;

        const datum = await this.getAssetDatum(policyId, updateHex);
        if (datum) {
            return getImageDataFromDatum(this.config.apiHost ?? defaultApiHost(this.config.network), datum, {
                headers: this.config.apiHeaders
            });
        }

        let image = '';
        if (data?.onchain_metadata && data?.onchain_metadata.image) {
            image = data?.onchain_metadata.image as string;
        }

        return { image, metadata: data?.onchain_metadata };
    }

    async getAddressInfo(bech32Address: string): Promise<AddressInfo> {
        const result = await this.fetchBlockfrost(`/addresses/${bech32Address}`);
        return {
            address: result.address,
            amount: result.amount,
            stake_address: result.stake_address,
            script: result.script
        };
    }

    async getAddressUTxOs(bech32Address: string): Promise<ChainProviderAsset[]> {
        // Blockfrost pages at 100: never truncate. An address that never received funds is a 404.
        const all: ChainProviderAsset[] = [];
        for (let page = 1; ; page++) {
            let batch: ChainProviderAsset[];
            try {
                batch = await this.fetchBlockfrost(`/addresses/${bech32Address}/utxos?count=100&page=${page}`);
            } catch (error: any) {
                if (error?.status === 404) return all;
                throw error;
            }
            all.push(...batch);
            if (batch.length < 100) return all;
        }
    }

    async getProtocolParameters(): Promise<ChainProtocolParameters> {
        const p = await this.fetchBlockfrost('epochs/latest/parameters');
        return {
            epoch: p.epoch,
            min_fee_a: p.min_fee_a,
            min_fee_b: p.min_fee_b,
            max_tx_size: p.max_tx_size,
            coins_per_utxo_size: String(p.coins_per_utxo_size),
            key_deposit: String(p.key_deposit),
            price_mem: p.price_mem,
            price_step: p.price_step,
            max_tx_ex_mem: String(p.max_tx_ex_mem),
            max_tx_ex_steps: String(p.max_tx_ex_steps),
            min_fee_ref_script_cost_per_byte: p.min_fee_ref_script_cost_per_byte ?? null,
            cost_models_raw: p.cost_models_raw
        };
    }

    async getTxOutputConsumer(txHash: string, outputIndex: number): Promise<string | null> {
        const { outputs } = await this.getTxUtxos(txHash);
        const output = (outputs as (ChainProviderAsset & { consumed_by_tx?: string | null })[]).find((o) => o.output_index === outputIndex);
        if (!output) throw providerNotFoundError('Demeter', `Output ${txHash}#${outputIndex}`);
        if (output.consumed_by_tx === null) return null;
        if (typeof output.consumed_by_tx !== 'string' || !output.consumed_by_tx) throw new Error('Demeter output lacks consumed_by_tx');
        return output.consumed_by_tx;
    }

    async getAssetOnchainMetadata(policyId: string, hex: string): Promise<Record<string, unknown> | null> {
        try {
            const asset = await this.fetchBlockfrost(`/assets/${policyId}${hex}`);
            return asset?.onchain_metadata ?? null;
        } catch (error: any) {
            if (error?.status === 404) return null;
            throw error;
        }
    }
}

/** Compatibility name for the wire format; the hosted Blockfrost service is never contacted. */
export { Demeter as Blockfrost };
