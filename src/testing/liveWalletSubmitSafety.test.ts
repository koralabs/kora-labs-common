import { Cardano, Serialization } from '@cardano-sdk/core';
import { inspect } from 'node:util';
import { createLiveWallet } from './liveWallet';
import { rateLimitWaitRemainingMs, resetRateLimits } from '../chain/transport/rateLimit';
import { txHashFromCbor } from '../tx';

const mnemonic = 'test walk nut penalty hip pave soap entry language right filter choice';
const address = Cardano.PaymentAddress('addr_test1vz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzerspjrlsz');
const transaction = () => Serialization.Transaction.fromCore({
    body: { inputs: [{ txId: 'ab'.repeat(32), index: 0 }], outputs: [{ address, value: { coins: BigInt(2000000) } }], fee: BigInt(0) },
    witness: { signatures: new Map() }, isValid: true
} as unknown as Cardano.Tx).toCbor() as string;

jest.setTimeout(30000);
afterEach(() => resetRateLimits());

it.each(['socket', '403', '408', '425', '500', '503', '429-header', '429-body', '429-nonjson', '429-zero', 'wrong-hash'] as const)(
    'one dispatch for %s, with public identity and no request or response data in the error', async failure => {
        resetRateLimits();
        const tx = transaction(), id = txHashFromCbor(tx);
        const requests: RequestInit[] = [];
        const fetchFn: typeof fetch = async (_url, init) => {
            requests.push(init!);
            if (requests.length > 1) return new Response(JSON.stringify(id), { status: 200 });
            if (failure === 'socket') throw Object.assign(new Error(`socket lost ${tx}`), { code: 'ECONNRESET' });
            if (failure === 'wrong-hash') return new Response(JSON.stringify(tx), { status: 200 });
            const status = failure.startsWith('429') ? 429 : Number(failure);
            const headers: Record<string, string> = failure === '429-zero' ? { 'Retry-After': '0' } : failure === '429-header' || failure === '429-nonjson' ? { 'Retry-After': '60' } : {};
            const body = failure === '429-nonjson' ? `unsafe ${tx}` : JSON.stringify({ error: tx, retry_after: failure === '429-body' ? 60 : undefined });
            return new Response(body, { status, headers });
        };
        const wallet = await createLiveWallet({ mnemonic, network: 'preview', blockfrostApiKey: 'synthetic-secret', fetchFn });
        let caught: unknown;
        try { await wallet.call('submitTx', tx); } catch (error) { caught = error; }
        expect(caught).toBeInstanceOf(Error);
        const error = caught as Error & { txHash?: string; status?: number; retryAfterMs?: number };
        expect(error.name).toBe('LiveWalletSubmitError');
        expect(error.txHash).toBe(id);
        expect(error.message).toContain(id);
        expect(inspect(error, { showHidden: true, depth: 5 })).not.toContain(tx);
        expect(inspect(error, { showHidden: true, depth: 5 })).not.toContain('synthetic-secret');
        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe('POST');
        expect(requests[0].redirect).toBe('manual');
        expect(wallet.submittedTxHashes).toEqual([]);
        expect(wallet.pendingTxHashes()).toEqual([]);
        if (failure === '429-zero') expect(error.status).toBe(429);
        else if (failure.startsWith('429')) {
            expect(error.status).toBe(429);
            expect(error.retryAfterMs).toBeGreaterThan(59000);
            expect(rateLimitWaitRemainingMs('Blockfrost')).toBeGreaterThan(59000);
            await expect(wallet.call('submitTx', tx)).rejects.toMatchObject({ txHash: id });
            expect(requests).toHaveLength(1);
        } else if (failure !== 'socket' && failure !== 'wrong-hash') expect(error.status).toBe(Number(failure));
    }
);

it('holds an unstated 429 instead of guessing a retry time', async () => {
    resetRateLimits();
    const tx = transaction(), id = txHashFromCbor(tx);
    let calls = 0;
    const wallet = await createLiveWallet({ mnemonic, network: 'preview', blockfrostApiKey: 'synthetic-secret', fetchFn: async () => {
        calls++;
        return new Response('{"error":"limited"}', { status: 429 });
    } });
    await expect(wallet.call('submitTx', tx)).rejects.toMatchObject({ txHash: id, rateLimitUnknown: true });
    await expect(wallet.call('submitTx', tx)).rejects.toMatchObject({ txHash: id, rateLimitUnknown: true });
    expect(calls).toBe(1);
});

it.each(['socket', '503', '429'] as const)('never redispatches an ambiguous %s response', async failure => {
    resetRateLimits();
    const tx = transaction(), id = txHashFromCbor(tx);
    let calls = 0;
    const wallet = await createLiveWallet({ mnemonic, network: 'preview', blockfrostApiKey: 'synthetic-secret', fetchFn: async () => {
        calls++;
        if (calls > 1) return new Response(JSON.stringify(id), { status: 200 });
        if (failure === 'socket') throw Object.assign(new Error('connection dropped'), { code: 'ECONNRESET' });
        const headers: Record<string, string> = failure === '429' ? { 'Retry-After': '1' } : {};
        return new Response(JSON.stringify({ error: 'unavailable' }), { status: Number(failure), headers });
    } });
    await wallet.call('submitTx', tx).catch(() => undefined);
    expect(calls).toBe(1);
    expect(wallet.submittedTxHashes).toEqual([]);
});

it('updates the pending overlay only after the matching successful acknowledgement', async () => {
    resetRateLimits();
    const tx = transaction(), id = txHashFromCbor(tx);
    let calls = 0;
    const wallet = await createLiveWallet({ mnemonic, network: 'preview', blockfrostApiKey: 'synthetic-secret', fetchFn: async (_url, init) => {
        calls++;
        expect(init?.redirect).toBe('manual');
        return new Response(JSON.stringify(id), { status: 200 });
    } });
    await expect(wallet.call('submitTx', tx)).resolves.toBe(id);
    expect(calls).toBe(1);
    expect(wallet.submittedTxHashes).toEqual([id]);
    expect(wallet.pendingTxHashes()).toEqual([id]);
    expect(wallet.submissions.map(s => [s.txHash, s.chainedInputs])).toEqual([[id, []]]);
});
