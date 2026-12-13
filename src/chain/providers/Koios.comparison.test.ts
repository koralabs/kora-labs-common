import { Koios } from './Koios';
const policy = 'ab'.repeat(28), address = 'addr_test1_example';
const a = '01'.repeat(32), b = '02'.repeat(32);
const orig = globalThis.fetch;
afterEach(() => { globalThis.fetch = orig; });
it.each(['assets', 'address'] as const)('%s publicly returns all rows when server caps page below requested limit', async kind => {
    const offsets: number[] = [];
    globalThis.fetch = (async input => {
        const offset = Number(new URL(String(input)).searchParams.get('offset'));
        offsets.push(offset);
        const output = (tx_hash: string) => ({ tx_hash, tx_index: 0, address, value: '2000000', is_spent: false, asset_list: [], datum_hash: null, inline_datum: null, reference_script: null });
        const rows = kind === 'assets' ? [{ asset_name: '01', total_supply: '1' }, { asset_name: '02', total_supply: '1' }] : [output(a), output(b)];
        if (offset >= rows.length) return new Response('range not satisfiable', { status: 416 });
        return new Response(JSON.stringify([rows[offset]]), { status: 206, headers: { 'content-range': `${offset}-${offset}/2` } });
    }) as typeof fetch;
    const c = new Koios({ network: 'preview' });
    const result = kind === 'assets' ? await c.getAssets(policy) : await c.getAddressUTxOs(address);
    expect(result).toHaveLength(2);
    expect(offsets).toEqual([0, 1]);
    if (kind === 'assets') expect(result).toEqual([{ policyId: policy, hex: '01' }, { policyId: policy, hex: '02' }]);
    else expect(result).toMatchObject([{ tx_hash: a, output_index: 0 }, { tx_hash: b, output_index: 0 }]);
});
