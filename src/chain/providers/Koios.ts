import { blake2bHex } from 'blakejs';
import { AssetNameLabel } from '../../types';
import { ICreatorDefaults } from '../../handles/interfaces';
import { AccountAsset, AddressInfo, ChainProtocolParameters, ChainProvider, ChainProviderAsset, ChainProviderUtxo } from '../failover/interfaces';
import { fetchProviderJson, providerNotFoundError, RateLimitResponse } from '../transport/fetchProviderJson';
import { getImageDataFromDatum } from '../datum/imageDatum';
import { cip68OnchainMetadata, cip68ReferenceOf } from '../datum/cip68Metadata';
import { ChainProviderConfig, defaultApiHost, normalizeNetwork } from '../providerConfig';

interface KoiosAsset {
    quantity: string;
    policy_id: string;
    asset_name: string;
}

interface KoiosTxOutput {
    value: string;
    tx_hash: string;
    tx_index: number;
    asset_list: KoiosAsset[];
    datum_hash: string | null;
    stake_addr: string;
    inline_datum: { bytes: string | null; value: string | null } | null;
    /** tx_info outputs carry `payment_addr`; address_utxos / utxo_info rows carry `address` instead. */
    payment_addr?: { bech32: string };
    address?: string;
    reference_script: { bytes: string | null; hash: string | null } | null;
}

/** PostgREST page size Koios serves (its maximum). */
const KOIOS_PAGE = 1000;
/** Tx hashes per tx_info request when scanning for an output's consumer. */
const TX_INFO_BATCH = 50;
/**
 * Pages of KOIOS_PAGE address txs a consumer search reads before giving up, so 5,000 txs and at most 106 requests
 * (1 utxo_info + 5 x (1 address_txs + 20 tx_info)). The busiest address searched, HAL's Mainnet orders script,
 * held 1,140 txs in December 2026.
 */
const CONSUMER_PAGES = 5;

/**
 * Koios knows the output is spent but the bounded search did not reach the spender. It is not an absence: it carries no `status`,
 * and the output is not unspent.
 */
export class ConsumerUnknownError extends Error {
    constructor(ref: string, address: string) {
        super(`Koios: the consumer of ${ref} is unknown: not among the first ${CONSUMER_PAGES * KOIOS_PAGE} transactions at ${address} from its block`);
        this.name = 'ConsumerUnknownError';
    }
}

interface KoiosTx {
    tx_hash: string;
    outputs: KoiosTxOutput[];
    inputs?: { tx_hash: string; tx_index: number }[];
}

interface KoiosMetadata {
    '721'?: { [policyId: string]: { [assetName: string]: { image: string } } };
}

interface KoiosAddressInfo {
    address: string;
    balance: string;
    stake_address: string | null;
    script_address: boolean;
    utxo_set: {
        tx_hash: string;
        tx_index: number;
        block_height: number | null;
        block_time: number;
        value: string;
        datum_hash: string | null;
        inline_datum: { bytes: string | null; value: string | null } | null;
        reference_script: { bytes: string | null; hash: string | null } | null;
        asset_list:
            | { policy_id: string; asset_name: string | null; fingerprint: string; decimals: number; quantity: string }[]
            | null;
    }[];
}

export const buildKoiosHeaders = (bearerToken: string | undefined) => ({
    'Content-Type': 'application/json',
    ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {})
});

export const buildKoiosAddressUtxoRequestBody = (bech32Address: string) => ({
    _addresses: [bech32Address],
    _extended: true
});

export class Koios implements ChainProvider {
    name = 'Koios';

    constructor(private readonly config: ChainProviderConfig) {}

    private async fetchKoios<T>(path: string, method = 'GET', body?: string): Promise<T> {
        const network = normalizeNetwork(this.config.network);
        const host = network === 'mainnet' ? 'api' : network;
        const normalizedPath = path.startsWith('/') ? path : `/${path}`;
        const url = `https://${host}.koios.rest/api/v1${normalizedPath}`;

        return fetchProviderJson<T>({
            provider: 'Koios',
            url,
            method,
            headers: buildKoiosHeaders(this.config.koiosBearerToken),
            body
        });
    }

    /** Collect contiguous, exactly counted pages; no partial list escapes. */
    private async fetchCountedPages<T>(path: string, method: 'GET' | 'POST' = 'GET', body?: string): Promise<T[]> {
        const network = normalizeNetwork(this.config.network);
        const host = network === 'mainnet' ? 'api' : network;
        const result: T[] = [];
        let offset = 0;
        let total: number | undefined;
        for (;;) {
            const url = new URL(`https://${host}.koios.rest/api/v1${path}`);
            url.searchParams.set('offset', String(offset));
            url.searchParams.set('limit', String(KOIOS_PAGE));
            let response: RateLimitResponse | undefined;
            const rows = await fetchProviderJson<T[]>({
                provider: 'Koios', url: url.toString(), method, body,
                headers: { ...buildKoiosHeaders(this.config.koiosBearerToken), prefer: 'count=exact' },
                onSuccessResponse: observed => { response = observed; }
            });
            if (!response || (response.status !== 200 && response.status !== 206) || !Array.isArray(rows)) {
                throw new Error(`Invalid counted Koios response: ${path.split('?')[0]}`);
            }
            const match = response.headers?.get('content-range')?.match(/^(?:(\d+)-(\d+)|\*)\/(\d+)$/);
            if (!match) throw new Error('Missing or invalid Koios content-range');
            const count = Number(match[3]);
            if (!Number.isSafeInteger(count) || count < 0 || (total !== undefined && count !== total) ||
                rows.length > KOIOS_PAGE || offset + rows.length > count) throw new Error('Invalid Koios count');
            total = count;
            if (!rows.length) {
                if (response.status !== 200 || match[1] !== undefined || offset !== 0 || count !== 0) throw new Error('Incomplete Koios page');
                return result;
            }
            if (Number(match[1]) !== offset || Number(match[2]) !== offset + rows.length - 1) throw new Error('Invalid Koios range');
            result.push(...rows);
            offset += rows.length;
            if (offset === count) return result;
        }
    }

    async getLatestBlock(): Promise<{ height: number; slot: number; time: number }> {
        const blocks = await this.fetchKoios<any>('/blocks');
        const latestBlock = blocks[0];
        return { height: latestBlock.block_height, slot: latestBlock.abs_slot, time: latestBlock.block_time };
    }

    async getLatestTransactionForAsset(policyId: string, hex: string): Promise<string | null> {
        const res = await this.fetchKoios<{ tx_hash: string }[]>(`/asset_txs?_asset_policy=${policyId}&_asset_name=${hex}`);
        const [tx] = res;
        return tx?.tx_hash ?? null;
    }

    async getAssets(policyId: string): Promise<{ policyId: string; hex: string }[]> {
        const assets: { policyId: string; hex: string }[] = [];
        const rows = await this.fetchCountedPages<{ asset_name: string; total_supply: string }>(`/policy_asset_list?_asset_policy=${encodeURIComponent(policyId)}&order=asset_name.asc`);
        let previous: string | undefined;
        for (const row of rows) {
            if (!row || typeof row.asset_name !== 'string' || !/^(?:[0-9a-f]{2}){0,32}$/.test(row.asset_name) ||
                typeof row.total_supply !== 'string' || !/^\d+$/.test(row.total_supply) || (previous !== undefined && row.asset_name <= previous)) {
                throw new Error('Invalid or duplicate Koios asset');
            }
            previous = row.asset_name;
            if (!row.asset_name.startsWith(AssetNameLabel.LBL_100) && BigInt(row.total_supply) !== BigInt(0)) assets.push({ policyId, hex: row.asset_name });
        }
        return assets;
    }

    async getAssetUtxo(policyId: string, hex: string): Promise<ChainProviderAsset | null> {
        // A historical output containing the token is not proof that it remains unspent after a transfer or burn.
        const rows = await this.fetchKoios<(KoiosTxOutput & { is_spent: boolean })[]>(
            '/asset_utxos?is_spent=eq.false&order=block_height.desc,tx_hash.asc,tx_index.asc&limit=1', 'POST',
        JSON.stringify({ _asset_list: [[policyId, hex]], _extended: true })
        );
        if (!Array.isArray(rows)) throw new Error('Invalid Koios asset_utxos response');
        if (!rows.length) return null;
        const [output] = rows;
        if (output.is_spent !== false || !output.address || !output.tx_hash || !Number.isInteger(output.tx_index) ||
            !output.asset_list.some(a => a.policy_id === policyId && a.asset_name === hex && /^[1-9]\d*$/.test(a.quantity))) {
            throw new Error('Koios returned an invalid asset UTxO');
        }

        const amount: { unit: string; quantity: string }[] = output.asset_list.map((a) => ({
            unit: `${a.policy_id}${a.asset_name}`,
            quantity: a.quantity
        }));
        amount.push({ unit: 'lovelace', quantity: output.value });

        return {
            address: output.address,
            amount,
            inline_datum: output.inline_datum?.bytes ?? null,
            output_index: output.tx_index,
            tx_hash: output.tx_hash,
            data_hash: output.datum_hash
        };
    }

    async getDatumFromHash(datumHash: string): Promise<string | null> {
        const result = await this.fetchKoios<{ bytes: string }[]>(
            `/datum_info`,
            'POST',
            JSON.stringify({ _datum_hashes: [datumHash] })
        );
        const [firstResult] = result;
        return firstResult ? firstResult.bytes : null;
    }

    async getAssetDatum(policyId: string, hex: string): Promise<string | null> {
        const assetUtxos = await this.fetchKoios<
            { datum_hash: string | null; inline_datum?: { bytes?: string | null }; asset_list: KoiosAsset[] }[]
        >(`/asset_utxos`, 'POST', JSON.stringify({ _asset_list: [[policyId, hex]], _extended: true }));

        const utxo = assetUtxos?.find((u) => u.asset_list.some((a) => a.policy_id === policyId && a.asset_name === hex));

        if (utxo?.inline_datum?.bytes) return utxo.inline_datum.bytes;
        if (!utxo?.inline_datum?.bytes && utxo?.datum_hash) return this.getDatumFromHash(utxo.datum_hash);
        return null;
    }

    async getRefScriptCbor(tx: string, policyId: string, hex: string): Promise<string> {
        const { outputs } = await this.getTxUtxos(tx);
        const output = outputs.find((o: any) => o.amount.some((a: any) => a.unit === `${policyId}${hex}`));
        return output?.reference_script_cbor ?? '';
    }

    async buildChainProviderAsset(output: KoiosTxOutput): Promise<ChainProviderAsset> {
        const amount: { unit: string; quantity: string }[] = output.asset_list.map((a) => ({
            unit: `${a.policy_id}${a.asset_name}`,
            quantity: a.quantity
        }));
        amount.push({ unit: 'lovelace', quantity: output.value });

        // A known preimage of a datum hash does not make that datum inline on this output.
        const { datum_hash, inline_datum: inline } = output;
        if (datum_hash !== null && (typeof datum_hash !== 'string' || !/^[0-9a-f]{64}$/.test(datum_hash))) {
            throw new Error('Invalid Koios output datum hash');
        }
        let inline_datum: string | null = null;
        if (inline !== null) {
            const bytes = inline?.bytes;
            if (typeof bytes !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(bytes) ||
                blake2bHex(Buffer.from(bytes, 'hex'), undefined, 32) !== datum_hash) {
                throw new Error('Incomplete or inconsistent Koios inline datum');
            }
            inline_datum = bytes;
        }

        return {
            address: output.address ?? output.payment_addr!.bech32,
            amount,
            inline_datum,
            output_index: output.tx_index,
            tx_hash: output.tx_hash,
            data_hash: output.datum_hash,
            reference_script_hash: output.reference_script?.hash ?? null,
            reference_script_cbor: output.reference_script?.bytes ?? null
        };
    }

    async getTxUtxos(tx: string): Promise<ChainProviderUtxo> {
        const res = await this.fetchKoios<KoiosTx[]>(
            `/tx_info`,
            'POST',
            JSON.stringify({ _tx_hashes: [tx], _metadata: true, _assets: true, _scripts: true, _bytecode: true })
        );
        const [firstTransaction] = res;
        if (!firstTransaction) throw providerNotFoundError('Koios', `Transaction ${tx}`);

        const outputs: ChainProviderAsset[] = [];
        for (const output of firstTransaction?.outputs ?? []) {
            outputs.push(await this.buildChainProviderAsset(output));
        }
        return { outputs };
    }

    async getAssetsByStakeKey(stakeKey: string): Promise<AccountAsset[]> {
        const items = await this.fetchKoios<
            { stake_address: string; policy_id: string; asset_name: string; quantity: string }[]
        >(`/account_assets`, 'POST', JSON.stringify({ _stake_addresses: [stakeKey] }));

        return items.reduce((agg: AccountAsset[], item) => {
            const { policy_id, asset_name, quantity } = item;
            if (quantity === '0') return agg;
            agg.push({ asset: `${policy_id}${asset_name}`, amount: quantity });
            return agg;
        }, []);
    }

    async getAssetMetadata(policyId: string, hex: string): Promise<Record<string, unknown> | undefined> {
        const assetInfo = await this.fetchKoios<
            { minting_tx_metadata?: KoiosMetadata; token_registry_metadata?: { logo?: string } }[]
        >(`/asset_info`, 'POST', JSON.stringify({ _asset_list: [[policyId, hex]] }));
        const [result] = assetInfo;

        let metadata = result?.minting_tx_metadata?.['721']?.[policyId]?.[hex];
        if (!metadata) {
            const assetName = Buffer.from(hex, 'hex').toString('utf-8');
            metadata = result?.minting_tx_metadata?.['721']?.[policyId]?.[assetName];
            if (!metadata && result?.token_registry_metadata) {
                metadata = { image: `data:image/png;base64,${result.token_registry_metadata.logo ?? ''}` };
            }
        }
        return metadata;
    }

    async getCip25AssetImage(policyId: string, hex: string): Promise<string | null> {
        const metadata = await this.getAssetMetadata(policyId, hex);
        if (!metadata) return null;

        let image = (metadata.image as string | string[] | null | undefined) ?? null;
        if (Array.isArray(image)) image = image.join('');
        return image;
    }

    async getBackgroundImageDetails(
        policyId: string,
        hex: string
    ): Promise<{ image: string; creatorDefaults?: ICreatorDefaults; metadata?: Record<string, unknown> }> {
        const updateHex =
            hex.startsWith(AssetNameLabel.LBL_222) || hex.startsWith(AssetNameLabel.LBL_444)
                ? `${AssetNameLabel.LBL_100}${hex.replace(AssetNameLabel.LBL_222, '').replace(AssetNameLabel.LBL_444, '')}`
                : hex;

        const datum = await this.getAssetDatum(policyId, updateHex);
        const metadata = await this.getAssetMetadata(policyId, hex);

        let image = '';
        if (metadata && metadata.image) image = metadata.image as string;

        if (datum) {
            return getImageDataFromDatum(this.config.apiHost ?? defaultApiHost(this.config.network), datum, {
                headers: this.config.apiHeaders
            });
        }

        return { image, metadata };
    }

    async getAddressInfo(bech32Address: string): Promise<AddressInfo> {
        const result = (
            await this.fetchKoios<KoiosAddressInfo[]>(`/address_info`, 'POST', JSON.stringify({ _addresses: [bech32Address] }))
        )[0];

        const balance: Record<string, bigint> = {};
        result.utxo_set.forEach((utxo) => {
            (utxo.asset_list || []).forEach((asset) => {
                const { policy_id, asset_name, quantity } = asset;
                const unit = `${policy_id}${asset_name || ''}`;
                balance[unit] = (balance[unit] || BigInt(0)) + BigInt(quantity);
            });
        });
        const amount: { unit: string; quantity: string }[] = Object.entries(balance).reduce(
            (acc, cur) => [...acc, { unit: cur[0], quantity: cur[1].toString() }],
            [] as { unit: string; quantity: string }[]
        );

        return {
            address: result.address,
            amount: [{ unit: 'lovelace', quantity: result.balance }].concat(amount.sort((a, b) => (a.unit > b.unit ? 1 : -1))),
            stake_address: result.stake_address,
            script: result.script_address
        };
    }

    async getAddressUTxOs(bech32Address: string): Promise<ChainProviderAsset[]> {
        const utxos: ChainProviderAsset[] = [];
        const rows = await this.fetchCountedPages<KoiosTxOutput & { is_spent: boolean }>(
            '/address_utxos?order=tx_hash.asc,tx_index.asc', 'POST', JSON.stringify(buildKoiosAddressUtxoRequestBody(bech32Address))
        );
        let previous: { hash: string; index: number } | undefined;
        for (const output of rows) {
            if (!output || output.address !== bech32Address || output.is_spent !== false || !/^[0-9a-f]{64}$/.test(output.tx_hash) ||
                !Number.isSafeInteger(output.tx_index) || output.tx_index < 0 || typeof output.value !== 'string' || !/^[1-9]\d*$/.test(output.value) ||
                (previous && (output.tx_hash < previous.hash || (output.tx_hash === previous.hash && output.tx_index <= previous.index))) ||
                !(output.asset_list === null || Array.isArray(output.asset_list))) throw new Error('Invalid or duplicate Koios address UTxO');
            const seen = new Set<string>();
            for (const asset of output.asset_list ?? []) {
                if (!asset || typeof asset.policy_id !== 'string' || !/^[0-9a-f]{56}$/.test(asset.policy_id) || typeof asset.asset_name !== 'string' ||
                    !/^(?:[0-9a-f]{2}){0,32}$/.test(asset.asset_name) || typeof asset.quantity !== 'string' || !/^[1-9]\d*$/.test(asset.quantity) ||
                    seen.has(asset.policy_id + asset.asset_name)) throw new Error('Invalid Koios UTxO asset');
                seen.add(asset.policy_id + asset.asset_name);
            }
            previous = { hash: output.tx_hash, index: output.tx_index };
            utxos.push(await this.buildChainProviderAsset({ ...output, asset_list: output.asset_list ?? [] }));
        }
        return utxos;
    }

    async getProtocolParameters(): Promise<ChainProtocolParameters> {
        // The tip's epoch, not the newest epoch_params row: rows for the next epoch can appear before it starts.
        const [tip] = await this.fetchKoios<{ epoch_no: number }[]>('/tip');
        if (!Number.isSafeInteger(tip?.epoch_no) || tip.epoch_no < 0) throw new Error('Invalid Koios tip epoch');
        const [p] = await this.fetchKoios<any[]>(`/epoch_params?_epoch_no=${tip.epoch_no}`);
        if (!p || p.epoch_no !== tip.epoch_no) throw new Error(`Koios did not return protocol parameters for epoch ${tip.epoch_no}`);
        return {
            epoch: p.epoch_no,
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
            cost_models_raw: p.cost_models
        };
    }

    async getTxOutputConsumer(txHash: string, outputIndex: number): Promise<string | null> {
        const ref = `${txHash}#${outputIndex}`;
        const rows = await this.fetchKoios<{ tx_hash: string; tx_index: number; address: string; block_height: number; is_spent: boolean }[]>(
            '/utxo_info',
            'POST',
            JSON.stringify({ _utxo_refs: [ref], _extended: false })
        );
        if (Array.isArray(rows) && rows.length === 0) throw providerNotFoundError('Koios', `Output ${ref}`);
        const utxo = rows?.[0];
        if (!Array.isArray(rows) || rows.length !== 1 || utxo?.tx_hash !== txHash || utxo.tx_index !== outputIndex || typeof utxo.is_spent !== 'boolean') {
            throw new Error(`Invalid Koios utxo_info response for ${ref}`);
        }
        if (utxo.is_spent === false) return null;

        // Koios has no spent-by index: walk the txs touching the output's address from its block on (inclusive: a chained
        // spend can land in the same block), page by page, oldest first, stopping at the one that consumes it.
        for (let page = 0; page < CONSUMER_PAGES; page++) {
            const txs = await this.fetchKoios<{ tx_hash: string }[]>(
                `/address_txs?order=block_height.asc,tx_hash.asc&offset=${page * KOIOS_PAGE}&limit=${KOIOS_PAGE}`,
                'POST',
                JSON.stringify({ _addresses: [utxo.address], _after_block_height: utxo.block_height })
            );
            const candidates = txs.map((t) => t.tx_hash).filter((h) => h !== txHash);
            for (let i = 0; i < candidates.length; i += TX_INFO_BATCH) {
                const infos = await this.fetchKoios<KoiosTx[]>(
                    '/tx_info',
                    'POST',
                    JSON.stringify({ _tx_hashes: candidates.slice(i, i + TX_INFO_BATCH), _inputs: true, _metadata: false, _assets: false, _withdrawals: false, _certs: false, _scripts: false, _bytecode: false, _governance: false })
                );
                const consumer = infos.find((t) => t.inputs?.some((input) => input.tx_hash === txHash && input.tx_index === outputIndex));
                if (consumer) return consumer.tx_hash;
            }
            if (txs.length < KOIOS_PAGE) throw new Error(`Koios reports ${ref} spent but no tx at ${utxo.address} consumes it`);
        }
        throw new ConsumerUnknownError(ref, utxo.address);
    }

    async getAssetOnchainMetadata(policyId: string, hex: string): Promise<Record<string, unknown> | null> {
        // Blockfrost's precedence: a CIP-68 user token's reference datum, else the CIP-25 721 entry.
        const cip68 = cip68ReferenceOf(hex);
        if (cip68) {
            const datum = await this.getAssetDatum(policyId, cip68.referenceHex);
            const metadata = datum ? cip68OnchainMetadata(datum, cip68.standard) : null;
            if (metadata) return metadata;
        }
        const [info] = await this.fetchKoios<{ minting_tx_metadata?: KoiosMetadata }[]>(
            '/asset_info',
            'POST',
            JSON.stringify({ _asset_list: [[policyId, hex]] })
        );
        const byPolicy = info?.minting_tx_metadata?.['721']?.[policyId] as Record<string, Record<string, unknown>> | undefined;
        return byPolicy?.[hex] ?? byPolicy?.[Buffer.from(hex, 'hex').toString('utf8')] ?? null;
    }
}
