/**
 * Live CIP-30 wallet emulator for browser journey suites (Playwright).
 *
 * Real keys derived from a mnemonic (CIP-1852), real UTxOs from Blockfrost, real signatures, real
 * submission. It behaves like a real CIP-30 wallet on purpose:
 *   - getUtxos returns the FULL paginated UTxO set (no hidden/"parked" collateral),
 *   - it CHAINS like Eternl/Lace: once it has submitted a tx, getUtxos (and getBalance, and the
 *     signing-key choice) return that tx's outputs to this wallet and drop the inputs it spent, until
 *     the tx is in a block — then chain truth takes over. A dapp therefore receives UTxOs that exist
 *     on no provider yet, exactly as real users' wallets hand them over (HAL minting depends on it),
 *   - getCollateral returns null (the common real-wallet case — the app must resolve collateral),
 *   - signTx returns a witness set holding ONLY this wallet's vkey witnesses (the app merges it),
 *   - signTx refuses non-canonical tx structure (hardware wallets / Eternl do).
 * Runs in Node; bridge it into a page with `installLiveCip30Wallet`.
 */
import { blake2b } from 'blakejs';
import { bech32 } from 'bech32';
import cbor from 'cbor';
import { assertCanonicalCbor, txHashFromCbor } from '../tx';
import { BlockfrostSubmitError, blockfrostGet, blockfrostSubmit, LiveNetwork } from './blockfrost';

const HARDENED = 0x80000000;

/** A submission failure names only the public body hash, never signed bytes or provider text. */
export class LiveWalletSubmitError extends Error {
    constructor(public readonly txHash: string, public readonly status?: number, public readonly retryAfterMs?: number, public readonly rateLimitUnknown = false) {
        super(`${status === undefined ? 'Submit failed' : `Submit failed: ${status}`} (transaction ${txHash})`);
        this.name = 'LiveWalletSubmitError';
    }
}

export interface LiveWalletConfig {
    mnemonic: string;
    network: LiveNetwork;
    blockfrostApiKey: string;
    /** CIP-1852 account index (m/1852'/1815'/<account>'). Separate suites should use separate accounts so they never contend for UTxOs. */
    accountIndex?: number;
    /** When set, every submitted signed tx is written here for post-mortem. */
    submitDumpDir?: string;
    /** Injectable for tests. Defaults to global fetch. */
    fetchFn?: typeof fetch;
}

/** One tx this wallet submitted, with the chaining facts a suite asserts on. */
export interface LiveSubmission {
    txHash: string;
    /** Local clock (ms) when the submission was accepted. */
    submittedAt: number;
    /**
     * Inputs (`txHash#index`) that were outputs of this wallet's OWN earlier submissions that were not
     * in a block yet when this tx was submitted — i.e. the tx is chained on unconfirmed change.
     */
    chainedInputs: string[];
}

export interface LiveWallet {
    /** Payment addresses whose outputs this wallet includes in its UTxO view. */
    readonly ownedAddresses: readonly string[];
    address: string;
    addressHex: string;
    rewardAddress: string;
    rewardAddressHex: string;
    networkId: number;
    paymentKeyHash: string;
    stakeKeyHash: string;
    dRepId: string;
    call: (method: string, params?: unknown) => Promise<unknown>;
    submittedTxHashes: string[];
    /** Every accepted submission, in order (`submittedTxHashes` is the hash-only view). */
    submissions: LiveSubmission[];
    /** Hashes of submitted txs this wallet has not yet seen in a block. */
    pendingTxHashes: () => string[];
    countUtxos: () => Promise<number>;
}

interface BlockfrostUtxo {
    tx_hash: string;
    output_index: number;
    amount: { unit: string; quantity: string }[];
    inline_datum?: string | null;
    data_hash?: string | null;
    _sourceAddr?: string;
}

let sdkPromise: Promise<{
    Cardano: typeof import('@cardano-sdk/core').Cardano;
    Serialization: typeof import('@cardano-sdk/core').Serialization;
    Crypto: typeof import('@cardano-sdk/crypto');
    bip39: typeof import('bip39');
}> | null = null;

// @cardano-sdk/crypto ships its own nested libsodium-wrappers-sumo; it must be `ready` before any
// Bip32 operation or it throws "libsodium was not correctly initialized".
const loadSdk = () => {
    sdkPromise ??= (async () => {
        const cryptoDir = require.resolve('@cardano-sdk/crypto').replace(/\/dist\/.*/, '');
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const sodium = require(require.resolve('libsodium-wrappers-sumo', { paths: [cryptoDir] }));
        await sodium.ready;
        const core = await import('@cardano-sdk/core');
        // Conway set tagging (tag 258) is required for valid tx CBOR on Conway networks.
        core.setInConwayEra(true);
        const Crypto = await import('@cardano-sdk/crypto');
        const bip39 = await import('bip39');
        return { Cardano: core.Cardano, Serialization: core.Serialization, Crypto, bip39 };
    })();
    return sdkPromise;
};

export const createLiveWallet = async (config: LiveWalletConfig): Promise<LiveWallet> => {
    const { Cardano, Serialization, Crypto, bip39 } = await loadSdk();
    const access = { network: config.network, blockfrostApiKey: config.blockfrostApiKey, fetchFn: config.fetchFn };
    const networkId = config.network === 'mainnet' ? 1 : 0;
    const account = config.accountIndex ?? 0;

    const root = Crypto.Bip32PrivateKey.fromBip39Entropy(Buffer.from(bip39.mnemonicToEntropy(config.mnemonic), 'hex'), '');
    const accountKey = root.derive([1852 + HARDENED, 1815 + HARDENED, account + HARDENED]);
    const paymentKey = accountKey.derive([0, 0]).toRawKey();
    const stakeKey = accountKey.derive([2, 0]).toRawKey();
    const paymentKeyHash = paymentKey.toPublic().hash().hex();
    const stakeKeyHash = stakeKey.toPublic().hash().hex();

    const paymentCredential = { type: Cardano.CredentialType.KeyHash, hash: paymentKeyHash as never };
    const stakeCredential = { type: Cardano.CredentialType.KeyHash, hash: stakeKeyHash as never };
    const baseAddress = Cardano.BaseAddress.fromCredentials(networkId, paymentCredential, stakeCredential).toAddress();
    const address = baseAddress.toBech32();
    const addressHex = baseAddress.toBytes();
    // Some handle.me flows park tokens at EnterpriseAddress(stakeCredential); a real wallet owning
    // the stake key reports those UTxOs too.
    const enterpriseStakeAddress = Cardano.EnterpriseAddress.fromCredentials(networkId, stakeCredential).toAddress().toBech32();
    const rewardAddress = Cardano.RewardAccount.fromCredential(stakeCredential, networkId) as string;
    const rewardAddressHex = Cardano.Address.fromString(rewardAddress)!.toBytes();

    // CIP-95: DRep id = bech32('drep', 0x22 || blake2b-224(pubkey)).
    const dRepPubKeyHex = stakeKey.toPublic().hex();
    const dRepKeyHash = blake2b(Buffer.from(dRepPubKeyHex, 'hex'), undefined, 28);
    const dRepId = bech32.encode('drep', bech32.toWords(Uint8Array.from([0x22, ...dRepKeyHash])), 128);

    const ownAddresses = new Set([address, enterpriseStakeAddress]);
    const ownedAddresses = Object.freeze([...ownAddresses]);

    const submittedTxHashes: string[] = [];
    const submissions: LiveSubmission[] = [];

    // ── Chaining state: this wallet's submitted txs that are not in a block yet ─────────────────
    // `spends` are the inputs it consumed; `outputs` are its outputs back to this wallet (exact
    // ledger CBOR, keyed `txHash#index`, with the address so the signer choice can use them).
    interface PendingTx {
        spends: Set<string>;
        outputs: Map<string, { cbor: string; address: string; lovelace: bigint }>;
    }
    const pending = new Map<string, PendingTx>();

    const fetchAddressUtxos = async (addr: string, seen: Set<string>): Promise<BlockfrostUtxo[]> => {
        const all: BlockfrostUtxo[] = [];
        const pageSize = 100;
        const maxPages = 1000;
        for (let page = 1; page <= maxPages; page++) {
            const batch = await blockfrostGet<unknown>(access, `/addresses/${addr}/utxos?count=${pageSize}&page=${page}`);
            // Blockfrost uses 404 for an address with no history; after a full page it is ambiguous.
            if (batch === null && page === 1) return all;
            if (!Array.isArray(batch) || batch.length > pageSize) throw new Error('Incomplete or malformed wallet UTxO page');
            for (const u of batch) {
                if (!u || typeof u !== 'object' || typeof u.tx_hash !== 'string' || !/^[0-9a-f]{64}$/.test(u.tx_hash) ||
                    !Number.isSafeInteger(u.output_index) || u.output_index < 0 || u.output_index > 65535 || !Array.isArray(u.amount) || !u.amount.length ||
                    (u.data_hash != null && (typeof u.data_hash !== 'string' || !/^[0-9a-f]{64}$/.test(u.data_hash))) ||
                    (u.inline_datum != null && (typeof u.inline_datum !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(u.inline_datum))) ||
                    (u.reference_script_hash != null && (typeof u.reference_script_hash !== 'string' || !/^[0-9a-f]{56}$/.test(u.reference_script_hash)))) {
                    throw new Error('Malformed wallet UTxO');
                }
                const units = new Set<string>();
                for (const amount of u.amount) {
                    if (!amount || typeof amount.unit !== 'string' ||
                        (amount.unit !== 'lovelace' && !/^[0-9a-f]{56}(?:[0-9a-f]{2}){0,32}$/.test(amount.unit)) ||
                        typeof amount.quantity !== 'string' || !/^[1-9][0-9]*$/.test(amount.quantity) || units.has(amount.unit)) {
                        throw new Error('Malformed wallet UTxO amount');
                    }
                    units.add(amount.unit);
                }
                if (!units.has('lovelace')) throw new Error('Malformed wallet UTxO amount');
                const ref = `${u.tx_hash}#${u.output_index}`;
                if (seen.has(ref)) throw new Error('Duplicate wallet UTxO reference');
                seen.add(ref);
                all.push({ ...u, _sourceAddr: addr });
            }
            if (batch.length < pageSize) return all;
        }
        throw new Error('Wallet UTxO pagination limit exceeded');
    };

    const originalOutput = async (u: BlockfrostUtxo, parents: Map<string, InstanceType<typeof Serialization.Transaction>>) => {
        if (!/^[0-9a-f]{64}$/.test(u.tx_hash) || !Number.isSafeInteger(u.output_index) || u.output_index < 0) throw new Error('Invalid wallet UTxO reference');
        let parent = parents.get(u.tx_hash);
        if (!parent) {
            const response = await blockfrostGet<{ cbor: string }>(access, `/txs/${u.tx_hash}/cbor`);
            if (!response || typeof response.cbor !== 'string' || !/^(?:[0-9a-f]{2})+$/i.test(response.cbor)) throw new Error('Wallet UTxO parent CBOR unavailable');
            cbor.decodeFirstSync(Buffer.from(response.cbor, 'hex'));
            parent = Serialization.Transaction.fromCbor(response.cbor as never);
            if (txHashFromCbor(response.cbor) !== u.tx_hash || parent.getId() !== u.tx_hash) throw new Error('Wallet UTxO parent identity mismatch');
            parents.set(u.tx_hash, parent);
        }
        const outputs = parent.body().outputs();
        const output = parent.isValid() ? outputs[u.output_index] : u.output_index === outputs.length ? parent.body().collateralReturn() : undefined;
        if (!output || output.address().toBech32() !== u._sourceAddr) throw new Error('Wallet UTxO parent output mismatch');
        return output;
    };

    /** A pending tx that is now in a block leaves the overlay: chain truth takes over. */
    const settlePending = async () => {
        for (const txHash of [...pending.keys()]) {
            if (await blockfrostGet(access, `/txs/${txHash}`)) pending.delete(txHash);
        }
    };

    interface OwnUtxo {
        cbor: string;
        address: string;
        lovelace: bigint;
    }

    /** The wallet's own view: chain UTxOs, minus what its pending txs spent, plus their unspent change. */
    const ownUtxos = async (): Promise<Map<string, OwnUtxo>> => {
        await settlePending();
        const seen = new Set<string>();
        const chainUtxos = [...(await fetchAddressUtxos(address, seen)), ...(await fetchAddressUtxos(enterpriseStakeAddress, seen))];
        const spent = new Set([...pending.values()].flatMap((p) => [...p.spends]));
        const view = new Map<string, OwnUtxo>();
        const parents = new Map<string, InstanceType<typeof Serialization.Transaction>>();
        for (const u of chainUtxos) {
            const ref = `${u.tx_hash}#${u.output_index}`;
            if (spent.has(ref)) continue;
            const output = await originalOutput(u, parents);
            const cbor = new Serialization.TransactionUnspentOutput(Serialization.TransactionInput.fromCore({ txId: u.tx_hash as never, index: u.output_index }), output).toCbor() as string;
            view.set(ref, { cbor, address: output.address().toBech32(), lovelace: output.amount().coin() });
        }
        for (const p of pending.values()) {
            for (const [ref, out] of p.outputs) if (!spent.has(ref)) view.set(ref, out);
        }
        return view;
    };

    const getUtxos = async (): Promise<string[]> => [...(await ownUtxos()).values()].map((u) => u.cbor);

    const getBalance = async (): Promise<string> => {
        const coins = [...(await ownUtxos()).values()].filter((u) => u.address === address).reduce((sum, u) => sum + u.lovelace, BigInt(0));
        return Serialization.Value.fromCore({ coins }).toCbor() as string;
    };

    // The stake key must sign when it is a required signer, or when the tx spends/collateralizes one of
    // this wallet's UTxOs whose PAYMENT credential is the stake key (EnterpriseAddress(stakeCredential)).
    // Resolved from the wallet's own view, like a real wallet: chained inputs are on no provider yet.
    const needsStakeKeySignature = async (body: ReturnType<InstanceType<typeof Serialization.TransactionBody>['toCore']>) => {
        if ((body.requiredExtraSignatures ?? []).some((s) => s === stakeKeyHash)) return true;
        const inputs = [...(body.inputs ?? []), ...(body.collaterals ?? [])];
        if (inputs.length === 0) return false;
        const view = await ownUtxos();
        return inputs.some((input) => view.get(`${input.txId}#${input.index}`)?.address === enterpriseStakeAddress);
    };

    const signTx = async (txCborHex: string): Promise<string> => {
        assertCanonicalCbor(txCborHex, 'signTx');
        const tx = Serialization.Transaction.fromCbor(txCborHex as never);
        const bodyHash = tx.body().hash() as string;
        const signatures = new Map<never, never>();
        signatures.set(paymentKey.toPublic().hex() as never, paymentKey.sign(bodyHash as never).hex() as never);
        if (await needsStakeKeySignature(tx.body().toCore())) {
            signatures.set(stakeKey.toPublic().hex() as never, stakeKey.sign(bodyHash as never).hex() as never);
        }
        return Serialization.TransactionWitnessSet.fromCore({ signatures } as never).toCbor() as string;
    };

    const signTxs = async (txs: (string | { cbor?: string; tx?: string })[]): Promise<string[]> => {
        const out: string[] = [];
        for (const entry of txs) out.push(await signTx(typeof entry === 'string' ? entry : ((entry.cbor ?? entry.tx) as string)));
        return out;
    };

    /** Record an accepted submission: its spent inputs leave the view, its own outputs join it. */
    const trackSubmitted = (txHash: string, signedTxCbor: string) => {
        const body = Serialization.Transaction.fromCbor(signedTxCbor as never).body();
        const spends = new Set(body.inputs().values().map((i) => `${i.transactionId()}#${Number(i.index())}`));
        const chainedInputs = [...spends].filter((ref) => pending.has(ref.split('#')[0]));
        const outputs = new Map<string, OwnUtxo>();
        body.outputs().forEach((output, index) => {
            const outAddress = output.address().toBech32();
            if (!ownAddresses.has(outAddress)) return;
            const cbor = new Serialization.TransactionUnspentOutput(Serialization.TransactionInput.fromCore({ txId: txHash as never, index }), output).toCbor() as string;
            outputs.set(`${txHash}#${index}`, { cbor, address: outAddress, lovelace: output.amount().coin() });
        });
        pending.set(txHash, { spends, outputs });
        submittedTxHashes.push(txHash);
        submissions.push({ txHash, submittedAt: Date.now(), chainedInputs });
    };

    const submitTx = async (signedTxCbor: string): Promise<string> => {
        if (typeof signedTxCbor !== 'string' || !/^(?:[0-9a-f]{2})+$/i.test(signedTxCbor)) throw new Error('Invalid signed transaction CBOR');
        let expected: string;
        try {
            cbor.decodeFirstSync(Buffer.from(signedTxCbor, 'hex'));
            expected = txHashFromCbor(signedTxCbor);
            if (Serialization.Transaction.fromCbor(signedTxCbor as never).getId() !== expected) throw new Error();
        } catch { throw new Error('Invalid signed transaction CBOR'); }
        if (config.submitDumpDir) {
            const fs = await import('node:fs');
            const path = await import('node:path');
            fs.mkdirSync(config.submitDumpDir, { recursive: true });
            fs.writeFileSync(path.join(config.submitDumpDir, `submit-${Date.now()}.cbor.hex`), signedTxCbor);
        }
        // A failed or lost acknowledgement is ambiguous: the submit transport does not replay it.
        // Stated rate-limit waits are still recorded for subsequent requests.
        let hash: string;
        try { hash = await blockfrostSubmit(access, signedTxCbor); }
        catch (error) {
            if (error instanceof BlockfrostSubmitError) throw new LiveWalletSubmitError(expected, error.status, error.retryAfterMs, error.rateLimitUnknown);
            throw new LiveWalletSubmitError(expected);
        }
        if (hash !== expected) throw new LiveWalletSubmitError(expected);
        trackSubmitted(hash, signedTxCbor);
        return hash;
    };

    // CIP-8 COSE_Sign1 over the payload with the key controlling the requested address.
    const signData = async (addrHex: string, payloadHex: string): Promise<{ signature: string; key: string }> => {
        const normalized = addrHex.toLowerCase();
        const key = normalized === addressHex ? paymentKey : normalized === rewardAddressHex || normalized === Cardano.Address.fromString(enterpriseStakeAddress)!.toBytes() ? stakeKey : null;
        if (!key) throw new Error('signData: address is not owned by this wallet');
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const cms = require('@emurgo/cardano-message-signing-nodejs');
        const protectedHeaders = cms.HeaderMap.new();
        protectedHeaders.set_algorithm_id(cms.Label.from_algorithm_id(cms.AlgorithmId.EdDSA));
        protectedHeaders.set_header(cms.Label.new_text('address'), cms.CBORValue.new_bytes(Buffer.from(addrHex, 'hex')));
        const headers = cms.Headers.new(cms.ProtectedHeaderMap.new(protectedHeaders), cms.HeaderMap.new());
        const builder = cms.COSESign1Builder.new(headers, Buffer.from(payloadHex, 'hex'), false);
        const toSign = Buffer.from(builder.make_data_to_sign().to_bytes()).toString('hex');
        const coseSign1 = builder.build(Buffer.from(key.sign(toSign as never).hex(), 'hex'));

        const coseKey = cms.COSEKey.new(cms.Label.from_key_type(cms.KeyType.OKP));
        coseKey.set_algorithm_id(cms.Label.from_algorithm_id(cms.AlgorithmId.EdDSA));
        coseKey.set_header(cms.Label.new_int(cms.Int.new_i32(-1)), cms.CBORValue.from_label(cms.Label.from_curve_type(cms.CurveType.Ed25519)));
        coseKey.set_header(cms.Label.new_int(cms.Int.new_i32(-2)), cms.CBORValue.new_bytes(Buffer.from(key.toPublic().hex(), 'hex')));
        return {
            signature: Buffer.from(coseSign1.to_bytes()).toString('hex'),
            key: Buffer.from(coseKey.to_bytes()).toString('hex')
        };
    };

    const call = async (method: string, params?: unknown): Promise<unknown> => {
        switch (method) {
            case 'getUtxos':
                return getUtxos();
            case 'getCollateral':
                return null;
            case 'getBalance':
                return getBalance();
            case 'getNetworkId':
                return networkId;
            case 'getRewardAddresses':
                return [rewardAddressHex];
            case 'getChangeAddress':
                return addressHex;
            case 'getUsedAddresses':
                return [addressHex];
            case 'getUnusedAddresses':
                return [];
            case 'getExtensions':
                return [{ cip: 8 }, { cip: 95 }, { cip: 103 }];
            case 'signTx':
                return signTx(params as string);
            case 'signTxs':
                return signTxs(params as string[]);
            case 'signData': {
                const p = params as { addr: string; payload: string };
                return signData(p.addr, p.payload);
            }
            case 'submitTx':
                return submitTx(params as string);
            case 'getPubDRepKey':
                return dRepPubKeyHex;
            default:
                throw new Error(`Unknown CIP-30 method: ${method}`);
        }
    };

    const wallet: LiveWallet = {
        ownedAddresses,
        address,
        addressHex,
        rewardAddress,
        rewardAddressHex,
        networkId,
        paymentKeyHash,
        stakeKeyHash,
        dRepId,
        call,
        submittedTxHashes,
        submissions,
        pendingTxHashes: () => [...pending.keys()],
        countUtxos: async () => [...(await ownUtxos()).values()].filter((u) => u.address === address).length
    };
    Object.defineProperty(wallet, 'ownedAddresses', { writable: false, configurable: false });
    return wallet;
};

