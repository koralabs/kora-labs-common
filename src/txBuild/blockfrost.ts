// Blockfrost-format access for building/evaluating/submitting script transactions, returning @cardano-sdk/core
// types: hosted Blockfrost by default, or Demeter's compatible REST port when `demeterBlockfrostApiKey` is given
// (then hosted is never contacted). Every call goes through the shared rate-limited transport
// (fetchProviderJson), which honors Retry-After and friends process-wide.
import { Cardano, Serialization } from '@cardano-sdk/core';
import { assertDemeterKeyNetwork, demeterRest } from '../chain/providers/Blockfrost';
import { fetchProviderJson, ProviderRequestOptions } from '../chain/transport/fetchProviderJson';
import { waitForRateLimit } from '../chain/transport/rateLimit';
import { ChainProtocolParameters } from '../chain/failover/interfaces';
import { ExUnits, ratio } from './fees';
import { localEvaluator } from './scalus';
import { RedeemerKey, ScriptTxProtocolParameters } from './scriptTx';

type BlockfrostAmount = { unit: string; quantity: string }[];
interface BlockfrostUtxo {
    address?: string;
    tx_hash?: string;
    output_index: number;
    amount: BlockfrostAmount;
    data_hash?: string | null;
    inline_datum?: string | null;
    reference_script_hash?: string | null;
    consumed_by_tx?: string | null;
}

export interface BlockfrostScript {
    hash: string;
    language: Cardano.PlutusLanguageVersion | 'native';
    /** Serialized size (the ledger's reference-script size). */
    size: number;
    script?: Cardano.Script;
}

const PLUTUS_LANGUAGE: Record<string, Cardano.PlutusLanguageVersion> = {
    plutusV1: Cardano.PlutusLanguageVersion.V1,
    plutusV2: Cardano.PlutusLanguageVersion.V2,
    plutusV3: Cardano.PlutusLanguageVersion.V3
};

const OGMIOS_PURPOSE: Record<string, string> = {
    spend: 'spend',
    mint: 'mint',
    certificate: 'certificate',
    withdrawal: 'withdrawal',
    withdraw: 'withdrawal',
    reward: 'withdrawal'
};

export class BlockfrostEvaluationError extends Error {
    constructor(public readonly failure: unknown) {
        super(`Transaction failed evaluation: ${JSON.stringify(failure)}`);
        this.name = 'BlockfrostEvaluationError';
    }
}

export const valueFromBlockfrost = (amount: BlockfrostAmount): Cardano.Value => {
    let coins = BigInt(0);
    const assets = new Map<Cardano.AssetId, bigint>();
    for (const { unit, quantity } of amount) {
        if (unit === 'lovelace') coins = BigInt(quantity);
        else assets.set(Cardano.AssetId.fromParts(Cardano.PolicyId(unit.slice(0, 56)), Cardano.AssetName(unit.slice(56))), BigInt(quantity));
    }
    return { coins, ...(assets.size ? { assets } : {}) };
};

/** Additional-UTxO shape Blockfrost's evaluator accepts: Ogmios value `{ ada: { lovelace }, [policy]: { [asset]: qty } }`. */
export const toOgmiosUtxo = ([txIn, txOut]: Cardano.Utxo) => {
    const value: Record<string, Record<string, number>> = { ada: { lovelace: Number(txOut.value.coins) } };
    for (const [id, qty] of txOut.value.assets ?? []) {
        const policy = Cardano.AssetId.getPolicyId(id);
        value[policy] = { ...(value[policy] ?? {}), [Cardano.AssetId.getAssetName(id)]: Number(qty) };
    }
    return [
        { txId: txIn.txId, index: txIn.index },
        {
            address: txOut.address,
            value,
            ...(txOut.datum ? { datum: Serialization.PlutusData.fromCore(txOut.datum).toCbor() } : {}),
            ...(txOut.datumHash ? { datumHash: txOut.datumHash } : {})
        }
    ];
};

/**
 * Tx-builder parameters from provider protocol parameters (Blockfrost `/epochs/latest/parameters`, or
 * any `ChainProvider.getProtocolParameters()`, e.g. through `ChainProviderFailover`).
 */
export const protocolParametersFromChain = (p: ChainProtocolParameters): ScriptTxProtocolParameters => {
    const raw = p.cost_models_raw as Record<string, number[]> | undefined;
    if (!raw) throw new Error('Protocol parameters carry no cost_models_raw');
    // cost_models_raw is the LEDGER-ordered array; the named `cost_models` object is not (its
    // alphabetical order produced script_data_hash mismatches once the models were extended).
    const costModels = new Map<Cardano.PlutusLanguageVersion, number[]>();
    for (const [name, model] of Object.entries(raw)) {
        const language = PLUTUS_LANGUAGE[name.charAt(0).toLowerCase() + name.slice(1)];
        if (language !== undefined) costModels.set(language, model);
    }
    return {
        minFeeA: BigInt(p.min_fee_a),
        minFeeB: BigInt(p.min_fee_b),
        priceMemory: ratio(p.price_mem),
        priceSteps: ratio(p.price_step),
        minFeeRefScriptCostPerByte: ratio(p.min_fee_ref_script_cost_per_byte ?? 0),
        coinsPerUtxoByte: BigInt(p.coins_per_utxo_size),
        stakeKeyDeposit: BigInt(p.key_deposit),
        maxTxSize: Number(p.max_tx_size),
        maxTxExUnits: { memory: Number(p.max_tx_ex_mem), steps: Number(p.max_tx_ex_steps) },
        costModels
    };
};

export class BlockfrostTxClient {
    private readonly scripts = new Map<string, Promise<BlockfrostScript>>();
    private readonly host: string;

    constructor(
        private readonly config: {
            network: string;
            /** Hosted Blockfrost project key. Unused when `demeterBlockfrostApiKey` is given. */
            blockfrostApiKey?: string;
            /** Demeter REST port key for this network. When present (even blank), hosted Blockfrost is never contacted. */
            demeterBlockfrostApiKey?: string;
            fetcher?: ProviderRequestOptions['fetcher'];
        }
    ) {
        this.host = `https://cardano-${config.network.toLowerCase()}.blockfrost.io/api/v0`;
    }

    private demeter() {
        return this.config.demeterBlockfrostApiKey === undefined ? undefined : demeterRest(this.config.network, this.config.demeterBlockfrostApiKey);
    }

    private async request<T>(path: string, init: { method?: string; body?: string | Uint8Array; contentType?: string } = {}): Promise<T> {
        const demeter = this.demeter();
        if (demeter) {
            await assertDemeterKeyNetwork(demeter, this.config.fetcher);
            // A Demeter submit is sent once: wait out any hold first, then no stated wait, however short, leads to a resend.
            if (init.method === 'POST') await waitForRateLimit(demeter.rateLimitKey, 30_000);
        }
        return fetchProviderJson<T>({
            provider: demeter?.provider ?? 'Blockfrost',
            url: `${demeter?.baseUrl ?? this.host}/${path.replace(/^\//, '')}`,
            method: init.method ?? 'GET',
            headers: {
                ...(demeter ? demeter.headers : { project_id: this.config.blockfrostApiKey ?? '' }),
                'Content-Type': init.contentType ?? 'application/json'
            },
            body: init.body,
            fetcher: this.config.fetcher,
            ...(demeter ? { rateLimitKey: demeter.rateLimitKey } : {}),
            // Submission/evaluation are not idempotent-safe to blind-retry on 5xx; rate limits are still honored.
            ...(init.method === 'POST' ? { maxRetries: 0 } : {}),
            ...(demeter && init.method === 'POST' ? { maxRateLimitWaitMs: -1 } : {})
        });
    }

    private async getOrNull<T>(path: string): Promise<T | null> {
        try {
            return await this.request<T>(path);
        } catch (error: any) {
            if (error?.status === 404) return null;
            throw error;
        }
    }

    async getProtocolParameters(): Promise<ScriptTxProtocolParameters> {
        return protocolParametersFromChain(await this.request<ChainProtocolParameters>('epochs/latest/parameters'));
    }

    getLatestBlock(): Promise<{ slot: number; time: number; hash: string; height: number }> {
        return this.request('blocks/latest');
    }

    /** Slot of a POSIX time (ms), from the tip (1-second slots since Shelley on every network). */
    async slotAt(posixMs: number): Promise<number> {
        const tip = await this.getLatestBlock();
        return tip.slot + Math.floor((posixMs - tip.time * 1000) / 1000);
    }

    getScript(hash: string): Promise<BlockfrostScript> {
        let cached = this.scripts.get(hash);
        if (!cached) {
            cached = (async () => {
                const info = await this.request<{ type: string; serialised_size: number | null }>(`scripts/${hash}`);
                if (info.type === 'timelock') return { hash, language: 'native' as const, size: Number(info.serialised_size ?? 0) };
                const language = PLUTUS_LANGUAGE[info.type];
                if (language === undefined) throw new Error(`Unknown script type ${info.type} for ${hash}`);
                const { cbor } = await this.request<{ cbor: string }>(`scripts/${hash}/cbor`);
                // Blockfrost's `cbor` is the script as the ledger hashes it (a CBOR byte string of the flat program).
                const script: Cardano.Script = { __type: Cardano.ScriptType.Plutus, version: language, bytes: cbor as never };
                if (Serialization.Script.fromCore(script).hash() !== hash) throw new Error(`Script ${hash} CBOR does not hash to ${hash}`);
                return { hash, language, size: Number(info.serialised_size ?? cbor.length / 2), script };
            })();
            cached.catch(() => this.scripts.delete(hash));
            this.scripts.set(hash, cached);
        }
        return cached;
    }

    private async toUtxo(item: BlockfrostUtxo, txHash: string, address: string): Promise<Cardano.Utxo> {
        const scriptReference = item.reference_script_hash ? (await this.getScript(item.reference_script_hash)).script : undefined;
        return [
            { txId: Cardano.TransactionId(txHash), index: item.output_index, address: address as Cardano.PaymentAddress },
            {
                address: address as Cardano.PaymentAddress,
                value: valueFromBlockfrost(item.amount),
                ...(item.inline_datum ? { datum: Serialization.PlutusData.fromCbor(item.inline_datum as never).toCore() } : {}),
                ...(!item.inline_datum && item.data_hash ? { datumHash: item.data_hash as Cardano.TxOut['datumHash'] } : {}),
                ...(scriptReference ? { scriptReference } : {})
            }
        ];
    }

    /** Every UTxO at `address` (paginated). */
    async getAddressUtxos(address: string): Promise<Cardano.Utxo[]> {
        const utxos: Cardano.Utxo[] = [];
        for (let page = 1; ; page++) {
            const items = (await this.getOrNull<BlockfrostUtxo[]>(`addresses/${address}/utxos?page=${page}&count=100`)) ?? [];
            for (const item of items) utxos.push(await this.toUtxo(item, item.tx_hash!, address));
            if (items.length < 100) return utxos;
        }
    }

    /** UTxOs at `address` holding `unit`. */
    async getAddressAssetUtxos(address: string, unit: string): Promise<Cardano.Utxo[]> {
        const items = (await this.getOrNull<BlockfrostUtxo[]>(`addresses/${address}/utxos/${unit}`)) ?? [];
        return Promise.all(items.map((item) => this.toUtxo(item, item.tx_hash!, address)));
    }

    /** The UTxO `txHash#index`; throws `already spent` when it has been consumed. */
    async getUtxo(ref: string): Promise<Cardano.Utxo> {
        const [txHash, index] = ref.split('#');
        const tx = await this.request<{ outputs: BlockfrostUtxo[] }>(`txs/${txHash}/utxos`);
        const output = tx.outputs.find((o) => o.output_index === Number(index));
        if (!output) throw new Error(`${ref} does not exist`);
        if (this.demeter() && output.consumed_by_tx === undefined) throw new Error(`Demeter output ${ref} lacks consumed_by_tx`);
        if (output.consumed_by_tx) throw new Error(`${ref} already spent by ${output.consumed_by_tx}`);
        return this.toUtxo(output, txHash, output.address!);
    }

    /** A stake address's registration state; null when the chain has never seen it. */
    getAccount(stakeAddress: string): Promise<{ stake_address: string; active: boolean } | null> {
        return this.getOrNull(`accounts/${stakeAddress}`);
    }

    /**
     * Demeter mode runs the scripts here with scalus (an optional peer dependency): every input the tx spends, references or posts
     * as collateral is taken from `additionalUtxos`, or read from the chain.
     */
    private async evaluateLocally(cbor: string, additionalUtxos: Cardano.Utxo[]): Promise<Map<RedeemerKey, ExUnits>> {
        const body = Serialization.Transaction.fromCbor(cbor as Serialization.TxCBOR).body();
        const inputs = [...body.inputs().values(), ...(body.referenceInputs()?.values() ?? []), ...(body.collateral()?.values() ?? [])];
        const supplied = new Map(additionalUtxos.map((utxo) => [`${utxo[0].txId}#${utxo[0].index}`, utxo]));
        const utxos: Cardano.Utxo[] = [];
        for (const ref of new Set(inputs.map((input) => `${input.transactionId()}#${Number(input.index())}`))) {
            utxos.push(supplied.get(ref) ?? (await this.getUtxo(ref)));
        }
        const { costModels } = await this.getProtocolParameters();
        const evaluate = localEvaluator({ utxos, costModels, network: this.demeter()!.network });
        try {
            return await evaluate(cbor);
        } catch (error) {
            if ((error as { code?: string }).code === 'MODULE_NOT_FOUND') throw error;
            throw new BlockfrostEvaluationError((error as Error).message ?? String(error));
        }
    }

    /**
     * Ex-units of every redeemer; `additionalUtxos` supplies inputs not yet on chain. Hosted Blockfrost asks its node (Ogmios);
     * with Demeter, whose evaluator is unproven for additional UTxOs, the scripts run locally (scalus).
     */
    async evaluateTx(cbor: string, additionalUtxos: Cardano.Utxo[] = []): Promise<Map<RedeemerKey, ExUnits>> {
        if (this.demeter()) return this.evaluateLocally(cbor, additionalUtxos);
        const response = await this.request<{ result?: { EvaluationResult?: Record<string, { memory: number; steps: number }>; EvaluationFailure?: unknown }; fault?: unknown }>(
            'utils/txs/evaluate/utxos',
            { method: 'POST', body: JSON.stringify({ cbor, additionalUtxoSet: additionalUtxos.map(toOgmiosUtxo) }) }
        );
        const result = response.result?.EvaluationResult;
        if (!result) throw new BlockfrostEvaluationError(response.result?.EvaluationFailure ?? response.fault ?? response);
        const units = new Map<RedeemerKey, ExUnits>();
        for (const [pointer, { memory, steps }] of Object.entries(result)) {
            const [purpose, index] = pointer.split(':');
            units.set(`${OGMIOS_PURPOSE[purpose] ?? purpose}:${index}`, { memory, steps });
        }
        return units;
    }

    /** Submit a signed tx; returns its hash. */
    submitTx(cbor: string): Promise<string> {
        return this.request<string>('tx/submit', { method: 'POST', body: Buffer.from(cbor, 'hex'), contentType: 'application/cbor' });
    }
}
