import { Cardano, Serialization } from '@cardano-sdk/core';
import { createLiveWallet } from './liveWallet';
import { AttemptAuthority, AttemptRequest } from './attemptAuthority';
import { withAttemptAuthority } from './guardedLiveWallet';
import { mergeWitnessSet } from '../tx';

const mnemonic = 'test walk nut penalty hip pave soap entry language right filter choice';
const makeTx = (input: string, address: string) => Serialization.Transaction.fromCore({
    id: '0'.repeat(64), body: { inputs: [{ txId: input, index: 0 }], outputs: [{ address: Cardano.PaymentAddress(address), value: { coins: BigInt(2000000) } }], fee: BigInt(170000) },
    witness: { signatures: new Map() }, isValid: true
} as unknown as Cardano.Tx);

/** Process-local fake only; it does not establish distributed authority. */
const fakeAuthority = (): AttemptAuthority => {
    const held = new Set<string>();
    const records = new Map<string, { txId?: string; signedCbor?: string; dispatched: boolean }>();
    return {
        reserve: async request => {
            const ids = [...request.inputUtxos, ...request.collateralUtxos].map(cbor => {
                const input = Serialization.TransactionUnspentOutput.fromCbor(cbor as never).input();
                return `${request.network}:${input.transactionId()}#${input.index()}`;
            });
            if (records.has(request.operationId) || ids.some(id => held.has(id))) return { state: 'conflict' };
            ids.forEach(id => held.add(id));
            records.set(request.operationId, { dispatched: false });
            return { state: 'reserved', token: request.operationId };
        },
        bindSigned: async ({ token, txId, signedCbor }) => {
            const record = records.get(token);
            if (!record || (record.signedCbor && record.signedCbor !== signedCbor)) return { state: 'conflict' };
            record.txId = txId; record.signedCbor = signedCbor;
            return { state: 'bound', txId };
        },
        beginDispatch: async ({ token, txId, signedCbor }) => {
            const record = records.get(token);
            if (!record || record.dispatched || record.txId !== txId || record.signedCbor !== signedCbor) return { state: 'conflict' };
            record.dispatched = true;
            return { state: 'dispatch' };
        }
    };
};

const setup = async (submit: (cbor: string) => Promise<Response> = async cbor => new Response(JSON.stringify(Serialization.Transaction.fromCbor(cbor as never).getId()))) => {
    let posts = 0;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith('/tx/submit')) { posts++; return submit(Buffer.from(init!.body as Uint8Array).toString('hex')); }
        if (/\/txs\/[0-9a-f]{64}$/.test(String(input))) return new Response(JSON.stringify({ status_code: 404 }), { status: 404 });
        return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;
    const wallet = await createLiveWallet({ mnemonic, network: 'preview', blockfrostApiKey: 'synthetic', fetchFn });
    const parent = makeTx('11'.repeat(32), wallet.address);
    const parentId = parent.getId();
    const selected = new Serialization.TransactionUnspentOutput(Serialization.TransactionInput.fromCore({ txId: parentId, index: 0 }), parent.body().outputs()[0]).toCbor() as string;
    const tx = makeTx(parentId, wallet.address);
    const unsignedCbor = tx.toCbor() as string;
    const request = (operationId: string): AttemptRequest => ({ network: 'preview', walletPublicIdentity: wallet.address, operationId, intent: 'synthetic', unsignedCbor,
        inputUtxos: [selected], collateralUtxos: [], parents: [{ txId: parentId, signedCbor: parent.toCbor() as string }] });
    return { wallet, unsignedCbor, request, posts: () => posts };
};

describe('unselected live wallet attempt boundary', () => {
    it('reserves before signing and prevents a competing wallet and duplicate dispatch', async () => {
        const s = await setup(); const authority = fakeAuthority();
        const a = withAttemptAuthority(s.wallet, authority, async () => true, async () => s.request('first'));
        const b = withAttemptAuthority(s.wallet, authority, async () => true, async () => s.request('second'));
        const witness = await a.call('signTx', s.unsignedCbor) as string;
        const signed = mergeWitnessSet(s.unsignedCbor, witness);
        await expect(b.call('signTx', s.unsignedCbor)).rejects.toThrow('reservation conflict');
        await expect(a.call('submitTx', signed)).resolves.toBe(Serialization.Transaction.fromCbor(s.unsignedCbor as never).getId());
        await expect(a.call('submitTx', signed)).rejects.toThrow('dispatch conflict');
        expect(s.posts()).toBe(1);
    });

    it('preserves its unconfirmed wallet change as the next input', async () => {
        const s = await setup(); const authority = fakeAuthority();
        let current = s.request('parent');
        const wallet = withAttemptAuthority(s.wallet, authority, async () => true, async () => current);
        const witness = await wallet.call('signTx', s.unsignedCbor) as string;
        const signed = mergeWitnessSet(s.unsignedCbor, witness);
        const txId = await wallet.call('submitTx', signed) as string;
        const [change] = await wallet.call('getUtxos') as string[];
        const decoded = Serialization.TransactionUnspentOutput.fromCbor(change as never);
        expect(`${decoded.input().transactionId()}#${decoded.input().index()}`).toBe(`${txId}#0`);
        const child = makeTx(txId, s.wallet.address).toCbor() as string;
        current = { ...s.request('child'), unsignedCbor: child, inputUtxos: [change], parents: [{ txId, signedCbor: signed }] };
        const childWitness = await wallet.call('signTx', child) as string;
        await wallet.call('submitTx', mergeWitnessSet(child, childWitness));
        expect(s.wallet.submissions.map(entry => entry.chainedInputs)).toEqual([[], [`${txId}#0`]]);
        expect(s.posts()).toBe(2);
    });

    it('refuses missing parent evidence and fixture inputs before signing', async () => {
        const s = await setup(); const authority = fakeAuthority();
        const missing = withAttemptAuthority(s.wallet, authority, async () => true, async () => ({ ...s.request('missing'), parents: [] }));
        await expect(missing.call('signTx', s.unsignedCbor)).rejects.toThrow('parent output mismatch');
        const fixture = withAttemptAuthority(s.wallet, authority, async utxos => !utxos.includes(s.request('fixture').inputUtxos[0]), async () => s.request('fixture'));
        await expect(fixture.call('signTx', s.unsignedCbor)).rejects.toThrow('fixture policy refused');
        expect(s.posts()).toBe(0);
    });

    it('requires exact collateral evidence and applies the fixture policy to collateral', async () => {
        const s = await setup();
        const collateralParent = makeTx('44'.repeat(32), s.wallet.address);
        const collateralId = collateralParent.getId();
        const collateral = new Serialization.TransactionUnspentOutput(Serialization.TransactionInput.fromCore({ txId: collateralId, index: 0 }), collateralParent.body().outputs()[0]).toCbor() as string;
        const base = Serialization.Transaction.fromCbor(s.unsignedCbor as never).toCore();
        base.body.collaterals = [{ txId: collateralId, index: 0 }];
        const unsignedCbor = Serialization.Transaction.fromCore(base).toCbor() as string;
        const makeRequest = () => ({ ...s.request('collateral'), unsignedCbor, collateralUtxos: [collateral],
            parents: [...s.request('collateral').parents, { txId: collateralId, signedCbor: collateralParent.toCbor() as string }] });
        const missing = withAttemptAuthority(s.wallet, fakeAuthority(), async () => true, async () => ({ ...makeRequest(), collateralUtxos: [] }));
        await expect(missing.call('signTx', unsignedCbor)).rejects.toThrow('input evidence mismatch');
        const fixture = withAttemptAuthority(s.wallet, fakeAuthority(), async utxos => !utxos.includes(collateral), async () => makeRequest());
        await expect(fixture.call('signTx', unsignedCbor)).rejects.toThrow('fixture policy refused');
        const allowed = withAttemptAuthority(s.wallet, fakeAuthority(), async utxos => utxos.includes(collateral), async () => makeRequest());
        const witness = await allowed.call('signTx', unsignedCbor);
        expect(Serialization.TransactionWitnessSet.fromCbor(witness as never).toCore().signatures?.size).toBe(1);
        expect(s.posts()).toBe(0);
    });

    it('holds unknown reservation or an unreserved transaction without submitting', async () => {
        const s = await setup();
        const unknown = { ...fakeAuthority(), reserve: async () => ({ state: 'unknown' as const }) };
        const stopped = withAttemptAuthority(s.wallet, unknown, async () => true, async () => s.request('unknown'));
        await expect(stopped.call('signTx', s.unsignedCbor)).rejects.toThrow('reservation unknown');
        const ready = withAttemptAuthority(s.wallet, fakeAuthority(), async () => true, async () => s.request('body'));
        await ready.call('signTx', s.unsignedCbor);
        const changed = makeTx('33'.repeat(32), s.wallet.address).toCbor();
        await expect(ready.call('submitTx', changed)).rejects.toThrow('reservation missing');
        expect(s.posts()).toBe(0);
    });

    it('keeps a lost acknowledgement fenced across a new wrapper sharing the same fake backing', async () => {
        const s = await setup(async () => { throw new Error('lost acknowledgement'); }); const authority = fakeAuthority();
        const first = withAttemptAuthority(s.wallet, authority, async () => true, async () => s.request('lost'));
        const witness = await first.call('signTx', s.unsignedCbor) as string;
        const signed = mergeWitnessSet(s.unsignedCbor, witness);
        await expect(first.call('submitTx', signed)).rejects.toThrow('lost acknowledgement');
        await expect(first.call('submitTx', signed)).rejects.toThrow('dispatch conflict');
        const restarted = withAttemptAuthority(s.wallet, authority, async () => true, async () => s.request('after-restart'));
        await expect(restarted.call('signTx', s.unsignedCbor)).rejects.toThrow('reservation conflict');
        expect(s.posts()).toBe(1);
    });
});
