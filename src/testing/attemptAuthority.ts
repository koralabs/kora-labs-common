import { Serialization } from '@cardano-sdk/core';
import type { LiveNetwork } from './blockfrost';

/** Unselected test boundary. Implementations must atomically fence outrefs across wallets on each network. */
export interface AttemptRequest {
    network: LiveNetwork;
    walletPublicIdentity: string;
    operationId: string;
    intent: string;
    unsignedCbor: string;
    inputUtxos: string[];
    collateralUtxos: string[];
    parents: { txId: string; signedCbor: string }[];
}

type Refusal = { state: 'conflict' | 'unknown' };
export interface AttemptAuthority {
    reserve(request: AttemptRequest): Promise<{ state: 'reserved'; token: string } | Refusal>;
    bindSigned(request: { token: string; txId: string; signedCbor: string }): Promise<{ state: 'bound'; txId: string } | Refusal>;
    /** A durable one-shot transition to unknown before wire. No timeout or automatic retry. */
    beginDispatch(request: { token: string; txId: string; signedCbor: string }): Promise<{ state: 'dispatch' } | Refusal>;
}

/** Independent policy must inspect every selected input and collateral; a supplied policy is not proof of trust. */
export type FixturePolicy = (utxos: readonly string[]) => Promise<boolean>;
const hex = (value: string) => typeof value === 'string' && /^(?:[0-9a-f]{2})+$/.test(value);
const refs = (inputs: { txId: string; index: number }[]) => inputs.map(input => `${input.txId}#${input.index}`).sort();
const distinct = (values: string[]) => new Set(values).size === values.length;
const same = (a: string[], b: string[]) => a.length === b.length && a.every((value, index) => value === b[index]);

export interface ReservedAttempt {
    readonly token: string;
    readonly unsignedCbor: string;
    readonly txId: string;
}
export interface BoundAttempt extends ReservedAttempt { readonly signedCbor: string }

/** Validate exact input provenance before asking the authority to reserve, and before any signing. */
export const reserveAttempt = async (authority: AttemptAuthority, fixturePolicy: FixturePolicy, source: AttemptRequest): Promise<({ state: 'reserved'; attempt: ReservedAttempt }) | Refusal> => {
    const request = structuredClone(source);
    if (!['preview', 'preprod', 'mainnet'].includes(request.network) || !request.walletPublicIdentity?.trim() || !request.operationId?.trim() || !request.intent?.trim() || !hex(request.unsignedCbor) ||
        !Array.isArray(request.inputUtxos) || !Array.isArray(request.collateralUtxos) || !Array.isArray(request.parents)) throw new Error('Invalid attempt request');
    const tx = Serialization.Transaction.fromCbor(request.unsignedCbor as never);
    const body = tx.body().toCore();
    const normal = refs(body.inputs), collateral = refs(body.collaterals ?? []);
    if (!normal.length || !distinct([...normal, ...collateral])) throw new Error('Invalid attempt inputs');
    const parents = new Map<string, InstanceType<typeof Serialization.Transaction>>();
    for (const parent of request.parents) {
        if (!/^[0-9a-f]{64}$/.test(parent.txId) || !hex(parent.signedCbor) || parents.has(parent.txId)) throw new Error('Invalid attempt parent');
        const parsed = Serialization.Transaction.fromCbor(parent.signedCbor as never);
        if (parsed.getId() !== parent.txId) throw new Error('Attempt parent identity mismatch');
        parents.set(parent.txId, parsed);
    }
    const inspect = (cbors: string[]) => cbors.map(cbor => {
        if (!hex(cbor)) throw new Error('Invalid attempt UTxO');
        const utxo = Serialization.TransactionUnspentOutput.fromCbor(cbor as never);
        const input = utxo.input();
        const parent = parents.get(input.transactionId());
        const original = parent?.body().outputs()[Number(input.index())];
        if (!original || original.toCbor() !== utxo.output().toCbor()) throw new Error('Attempt parent output mismatch');
        return `${input.transactionId()}#${input.index()}`;
    }).sort();
    if (!same(normal, inspect(request.inputUtxos)) || !same(collateral, inspect(request.collateralUtxos))) throw new Error('Attempt input evidence mismatch');
    if (await fixturePolicy(Object.freeze([...request.inputUtxos, ...request.collateralUtxos])) !== true) throw new Error('Attempt fixture policy refused');
    const outcome = await authority.reserve(structuredClone(request));
    if (outcome.state !== 'reserved') return outcome;
    if (!outcome.token) throw new Error('Invalid attempt reservation');
    return { state: 'reserved', attempt: Object.freeze({ token: outcome.token, unsignedCbor: request.unsignedCbor, txId: tx.getId() }) };
};

/** Binding records an envelope; it is not a dispatch permission. */
export const bindAttempt = async (authority: AttemptAuthority, source: ReservedAttempt, signedCbor: string): Promise<({ state: 'bound'; attempt: BoundAttempt }) | Refusal> => {
    const attempt = { ...source };
    if (!hex(signedCbor)) throw new Error('Invalid signed attempt');
    const unsigned = Serialization.Transaction.fromCbor(attempt.unsignedCbor as never);
    const signed = Serialization.Transaction.fromCbor(signedCbor as never);
    if (signed.body().toCbor() !== unsigned.body().toCbor() || signed.getId() !== attempt.txId) throw new Error('Signed attempt body mismatch');
    const result = await authority.bindSigned({ token: attempt.token, txId: attempt.txId, signedCbor });
    if (result.state !== 'bound') return result;
    if (result.txId !== attempt.txId) throw new Error('Bound attempt identity mismatch');
    return { state: 'bound', attempt: Object.freeze({ ...attempt, signedCbor }) };
};

/** A successful claim permits one physical dispatch; it does not prove physical egress exclusion. */
export const beginAttemptDispatch = async (authority: AttemptAuthority, attempt: BoundAttempt): Promise<{ state: 'dispatch' } | Refusal> =>
    authority.beginDispatch({ token: attempt.token, txId: attempt.txId, signedCbor: attempt.signedCbor });
