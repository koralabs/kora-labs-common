import { Serialization } from '@cardano-sdk/core';
import type { LiveWallet } from './liveWallet';
import { AttemptAuthority, AttemptRequest, FixturePolicy, ReservedAttempt, beginAttemptDispatch, bindAttempt, reserveAttempt } from './attemptAuthority';

/** Explicitly unselected harness wrapper; callers must supply real evidence and an independently trusted fixture policy. */
export const withAttemptAuthority = (wallet: LiveWallet, authority: AttemptAuthority, fixturePolicy: FixturePolicy,
    evidence: (unsignedCbor: string) => Promise<AttemptRequest>): LiveWallet => {
    const reservations = new Map<string, { attempt: ReservedAttempt; witness: string }>();
    return { ...wallet, call: async (method, params) => {
        if (method === 'signTxs') throw new Error('Guarded batch signing is unsupported');
        if (method === 'signTx') {
            const unsignedCbor = params as string;
            const request = await evidence(unsignedCbor);
            if (request.unsignedCbor !== unsignedCbor) throw new Error('Attempt evidence body mismatch');
            const reserved = await reserveAttempt(authority, fixturePolicy, request);
            if (reserved.state !== 'reserved') throw new Error(`Attempt reservation ${reserved.state}`);
            const witness = await wallet.call(method, params);
            if (typeof witness !== 'string') throw new Error('Invalid wallet witness');
            reservations.set(reserved.attempt.txId, { attempt: reserved.attempt, witness });
            return witness;
        }
        if (method === 'submitTx') {
            const signedCbor = params as string;
            const txId = Serialization.Transaction.fromCbor(signedCbor as never).getId();
            const reservation = reservations.get(txId);
            if (!reservation) throw new Error('Attempt reservation missing');
            const signatures = Serialization.Transaction.fromCbor(signedCbor as never).witnessSet().toCore().signatures;
            const required = Serialization.TransactionWitnessSet.fromCbor(reservation.witness as never).toCore().signatures;
            if (!required?.size || [...required].some(([key, signature]) => signatures?.get(key) !== signature)) throw new Error('Attempt wallet witness missing');
            const bound = await bindAttempt(authority, reservation.attempt, signedCbor);
            if (bound.state !== 'bound') throw new Error(`Attempt binding ${bound.state}`);
            const dispatch = await beginAttemptDispatch(authority, bound.attempt);
            if (dispatch.state !== 'dispatch') throw new Error(`Attempt dispatch ${dispatch.state}`);
            return wallet.call(method, signedCbor);
        }
        return wallet.call(method, params);
    } };
};
