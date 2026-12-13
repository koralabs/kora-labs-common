import { Koios } from './Koios';
import { RateLimitedError, resetRateLimits } from '../transport/rateLimit';

const POLICY = 'ab'.repeat(28);
const ADDR = 'addr_test1_example';
const asset = (hex: string, supply = '4') => ({ asset_name: hex, total_supply: supply });
const utxo = (tx: string, index: number, qty = '7') => ({ tx_hash: tx, tx_index: index, address: ADDR, value: '2000000', is_spent: false, asset_list: [{ policy_id: POLICY, asset_name: '01', quantity: qty }], datum_hash: null, inline_datum: null, reference_script: null });
const A = '01'.repeat(32), B = '02'.repeat(32);
const page = (rows: unknown[], range: string, status = 200) => new Response(JSON.stringify(rows), { status, headers: { 'content-range': range } });
let original: typeof fetch;
beforeEach(() => { original = globalThis.fetch; });
afterEach(() => { globalThis.fetch = original; resetRateLimits(); });
const client = () => new Koios({ network: 'preview', koiosBearerToken: 'synthetic' });

it.each([['assets', 206], ['assets', 200], ['address', 206], ['address', 200]] as const)('%s enumerates capped HTTP %i pages without requesting past the total', async (kind, status) => {
    const seen: number[] = [];
    globalThis.fetch = (async (input, init) => {
        const url = new URL(String(input));
        expect(url.origin).toBe('https://preview.koios.rest');
        expect(init?.redirect).toBe('manual');
        expect((init?.headers as Record<string, string>).prefer).toBe('count=exact');
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer synthetic');
        const offset = Number(url.searchParams.get('offset')); seen.push(offset);
        expect(url.searchParams.get('order')).toBe(kind === 'assets' ? 'asset_name.asc' : 'tx_hash.asc,tx_index.asc');
        const rows = kind === 'assets' ? [asset('01'), asset('02', '8')] : [utxo(A, 0), utxo(B, 1, '9')];
        return offset >= 2 ? new Response('out of range', { status: 416 }) : page([rows[offset]], `${offset}-${offset}/2`, status);
    }) as typeof fetch;
    const result = kind === 'assets' ? await client().getAssets(POLICY) : await client().getAddressUTxOs(ADDR);
    expect(seen).toEqual([0, 1]);
    if (kind === 'assets') expect(result).toEqual([{ policyId: POLICY, hex: '01' }, { policyId: POLICY, hex: '02' }]);
    else expect(result).toMatchObject([{ address: ADDR, tx_hash: A, output_index: 0, amount: [{ unit: `${POLICY}01`, quantity: '7' }, { unit: 'lovelace', quantity: '2000000' }] }, { address: ADDR, tx_hash: B, output_index: 1 }]);
});

it.each(['assets', 'address'] as const)('%s refuses incomplete, drifting, failed and duplicate pages', async kind => {
    const one = kind === 'assets' ? asset('01') : utxo(A, 0);
    const scenarios: Array<Array<Response>> = [
        [new Response(JSON.stringify([one]), { status: 200 })],
        [page([one], '0-0/2', 206), page([], '*/3')],
        [page([one], '0-0/2', 206), new Response('error', { status: 500 })],
        [page([one], '0-0/2', 206), page([one], '1-1/2', 206)],
        [page([one], '0-0/2', 200), page([], '*/2')],
        [page([], '*/0', 206)]
    ];
    for (const responses of scenarios) {
        globalThis.fetch = (async () => { const response = responses.shift(); if (!response) throw new Error('unexpected dispatch'); return response; }) as typeof fetch;
        const result = kind === 'assets' ? client().getAssets(POLICY) : client().getAddressUTxOs(ADDR);
        await expect(result).rejects.toThrow();
    }
});

it('rejects spent/wrong-address/invalid-quantity UTxOs but does not force fungible quantity one', async () => {
    for (const row of [{ ...utxo(A, 0), is_spent: true }, { ...utxo(A, 0), address: 'other' }, utxo(A, 0, '0')]) {
        globalThis.fetch = (async () => page([row], '0-0/1')) as typeof fetch;
        await expect(client().getAddressUTxOs(ADDR)).rejects.toThrow();
    }
});

// A 200 counted-empty result is complete; reference and zero-supply assets remain filtered.
it('retains legacy filtering and accepts exactly counted empty lists', async () => {
    let n = 0;
    globalThis.fetch = (async () => ++n === 1 ? page([asset('000643b0', '4'), asset('01', '0'), asset('02', '8')], '0-2/3') : page([], '*/3')) as typeof fetch;
    expect(await client().getAssets(POLICY)).toEqual([{ policyId: POLICY, hex: '02' }]);
    globalThis.fetch = (async () => page([], '*/0')) as typeof fetch;
    expect(await client().getAddressUTxOs(ADDR)).toEqual([]);
});

it('shares a provider wait across the two enumeration methods', async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return new Response('{}', { status: 429, headers: { 'retry-after': '120' } }); }) as typeof fetch;
    let first: unknown;
    try { await client().getAssets(POLICY); } catch (error) { first = error; }
    expect(first).toBeInstanceOf(RateLimitedError);
    expect((first as RateLimitedError).key).toBe('Koios');
    expect((first as RateLimitedError).retryAfterMs).toBeGreaterThan(119_000);
    expect((first as RateLimitedError).retryAfterMs).toBeLessThanOrEqual(120_000);
    await expect(client().getAddressUTxOs(ADDR)).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toBe(1);
});

// A transient HTTP error is retried by the same admission and error policy as other Koios reads.
it('retries a transient provider failure before returning a complete counted page', async () => {
    const offsets: number[] = [];
    globalThis.fetch = (async input => {
        offsets.push(Number(new URL(String(input)).searchParams.get('offset')));
        return offsets.length === 1 ? new Response('{"error":"temporary"}', { status: 500 }) : page([asset('01')], '0-0/1');
    }) as typeof fetch;
    expect(await client().getAssets(POLICY)).toEqual([{ policyId: POLICY, hex: '01' }]);
    expect(offsets).toEqual([0, 0]);
});
