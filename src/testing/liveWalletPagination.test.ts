import assert from 'node:assert/strict';
import { Cardano, Serialization } from '@cardano-sdk/core';
import { createLiveWallet } from './liveWallet';

jest.setTimeout(30000);
import { resetRateLimits } from '../chain/transport/rateLimit';
import { txHashFromCbor } from '../tx';

const mnemonic = 'test walk nut penalty hip pave soap entry language right filter choice';
const row = (hash: string, index: number) => ({ tx_hash: hash, output_index: index, amount: [{ unit: 'lovelace', quantity: '2000000' }] });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const missing = () => json({ status_code: 404 }, 404);

async function fixture(mode: string) {
    await (await import('libsodium-wrappers-sumo')).default.ready;
    let address = '', enterprise = '', parent = '', id = '';
    const calls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
        const url = new URL(String(input)); calls.push(url.pathname + url.search);
        if (url.pathname.endsWith('/cbor')) {
            assert.equal(url.pathname, `/api/v0/txs/${id}/cbor`);
            return json({ cbor: parent });
        }
        assert.match(url.pathname, /\/addresses\/.*\/utxos$/);
        const target = url.pathname.split('/')[4];
        const page = Number(url.searchParams.get('page'));
        if (target === enterprise) {
            if (mode === 'cross-address duplicate') return json([row(id, 0)]);
            return missing();
        }
        assert.equal(target, address);
        if (mode === 'first 404') return missing();
        if (mode === 'malformed page') return json({ rows: [] });
        if (mode === 'malformed entry') return json([{ tx_hash: id, output_index: 0 }]);
        if (mode === 'malformed amount') return json([{ ...row(id, 0), amount: [{ unit: 'lovelace', quantity: 'oops' }] }]);
        if (mode === 'malformed datum') return json([{ ...row(id, 0), inline_datum: 'z' }]);
        if (mode === 'oversized page') return json(Array.from({ length: 101 }, (_, i) => row(id, i)));
        if (mode === 'runaway') return json(Array.from({ length: 100 }, (_, i) => row((page * 100 + i).toString(16).padStart(64, '0'), 0)));
        if (page === 1) return json(Array.from({ length: 100 }, (_, i) => row(id, i)));
        if (mode === 'later 404') return missing();
        if (mode === 'duplicate') return json([row(id, 0)]);
        if (mode === 'last item') return json([row(id, 100)]);
        return json([]);
    };
    const wallet = await createLiveWallet({ mnemonic, network: 'preview', blockfrostApiKey: 'synthetic', fetchFn });
    [address, enterprise] = wallet.ownedAddresses;
    const tx = Serialization.Transaction.fromCore({
        body: { inputs: [{ txId: '11'.repeat(32), index: 0 }], outputs: Array.from({ length: 101 }, () => ({ address: Cardano.PaymentAddress(address), value: { coins: BigInt(2000000) } })), fee: BigInt(0) },
        witness: { signatures: new Map() }, isValid: true
    } as unknown as Cardano.Tx);
    parent = tx.toCbor(); id = tx.getId();
    return { wallet, calls, id };
}

test('full page followed by a real empty page or a final output gives the complete inventory', async () => {
    for (const [mode, count] of [['terminal empty', 100], ['last item', 101]] as const) {
        const { wallet, calls, id } = await fixture(mode);
        const outputs = await wallet.call('getUtxos') as string[];
        assert.equal(outputs.length, count);
        const last = Serialization.TransactionUnspentOutput.fromCbor(outputs[count - 1] as never).toCore()[0];
        assert.deepEqual({ txId: last.txId, index: last.index }, { txId: id, index: count - 1 });
        assert.equal(calls.filter(c => c.includes('/cbor')).length, 1);
    }
});

test('first page HTTP 404 means empty for an unused address', async () => {
    const { wallet } = await fixture('first 404');
    assert.deepEqual(await wallet.call('getUtxos'), []);
});

test('a later 404, malformed response, duplicate or runaway pagination never returns a partial wallet', async () => {
    for (const mode of ['later 404', 'malformed page', 'malformed entry', 'malformed amount', 'malformed datum', 'oversized page', 'duplicate', 'cross-address duplicate', 'runaway']) {
        const { wallet, calls } = await fixture(mode);
        const originalTimer = globalThis.setTimeout;
        try {
            // Only the synthetic runaway case accelerates transport pacing; no rate response is involved.
            if (mode === 'runaway') globalThis.setTimeout = ((callback: (...args: any[]) => void, _ms?: number, ...args: any[]) => originalTimer(callback, 0, ...args)) as typeof setTimeout;
            await assert.rejects(wallet.call('getUtxos'), Error, mode);
        } finally { globalThis.setTimeout = originalTimer; }
        assert.equal(calls.filter(c => c.includes('/cbor')).length, 0, `${mode}: no parent read for invalid inventory`);
        if (mode === 'runaway') assert.equal(calls.length, 1000);
    }
});


test('provider stated wait is honored before the inventory retry', async () => {
    resetRateLimits();
    await (await import('libsodium-wrappers-sumo')).default.ready;
    const times: number[] = [];
    const wallet = await createLiveWallet({ mnemonic, network: 'preview', blockfrostApiKey: 'synthetic', fetchFn: async () => {
        times.push(Date.now());
        return times.length === 1 ? new Response('{"error":"limited"}', { status: 429, headers: { 'Retry-After': '1' } }) : json([]);
    } });
    assert.deepEqual(await wallet.call('getUtxos'), []);
    assert.ok(times[1] - times[0] >= 1000);
    assert.equal(times.length, 3);
    resetRateLimits();
});

test('pending change chains without provider lookups for its inputs', async () => {
    resetRateLimits();
    await (await import('libsodium-wrappers-sumo')).default.ready;
    let address = '', funding = '', fundingId = '';
    const calls: string[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
        const url = new URL(String(input)); calls.push(url.pathname);
        if (url.pathname.endsWith('/tx/submit')) return json(txHashFromCbor(Buffer.from(init!.body as Uint8Array).toString('hex')));
        if (url.pathname.endsWith(`/txs/${fundingId}/cbor`)) return json({ cbor: funding });
        if (url.pathname.includes('/addresses/') && url.pathname.includes(address)) return json([row(fundingId, 0)]);
        return missing();
    };
    const wallet = await createLiveWallet({ mnemonic, network: 'preview', blockfrostApiKey: 'synthetic', fetchFn });
    address = wallet.address;
    const transaction = (input: string, amount: bigint) => Serialization.Transaction.fromCore({
        body: { inputs: [{ txId: input, index: 0 }], outputs: [{ address: Cardano.PaymentAddress(address), value: { coins: amount } }], fee: BigInt(0) },
        witness: { signatures: new Map() }, isValid: true
    } as unknown as Cardano.Tx).toCbor();
    funding = transaction('aa'.repeat(32), BigInt(2000000)); fundingId = txHashFromCbor(funding);
    const parentId = await wallet.call('submitTx', transaction(fundingId, BigInt(1900000))) as string;
    const parentView = await wallet.call('getUtxos') as string[];
    assert.equal(parentView.length, 1);
    assert.equal(Serialization.TransactionUnspentOutput.fromCbor(parentView[0] as never).toCore()[0].txId, parentId);
    const childId = await wallet.call('submitTx', transaction(parentId, BigInt(1800000))) as string;
    const childView = await wallet.call('getUtxos') as string[];
    assert.equal(childView.length, 1);
    assert.equal(Serialization.TransactionUnspentOutput.fromCbor(childView[0] as never).toCore()[0].txId, childId);
    assert.deepEqual(wallet.submissions[1].chainedInputs, [`${parentId}#0`]);
    assert.ok(!calls.includes(`/api/v0/txs/${parentId}/cbor`) && !calls.includes(`/api/v0/txs/${childId}/cbor`));
    assert.ok(!calls.some(path => /\/txs\/[^/]+\/utxos$/.test(path)));
    resetRateLimits();
});
