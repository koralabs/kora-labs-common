// strictAbsence (#120) together with the bounded Koios consumer search and Demeter (#121): the real Koios and
// Demeter adapters, transport and failover. Only `fetch` is fake.
import { buildChainProviders } from '../config';
import { Demeter } from '../providers/Blockfrost';
import { ConsumerUnknownError, Koios } from '../providers/Koios';
import { RateLimitedError, resetRateLimits } from '../transport/rateLimit';
import { ChainProviderFailover, FailoverOptions } from './ChainProviderFailover';

type Reply = { status?: number; body: unknown; headers?: Record<string, string> };
type Answer = (url: string) => Reply;

const TX = 'aa'.repeat(32);
const CONSUMER = 'cc'.repeat(32);
const ADDR = 'addr_test1wzrm0kphxfu8c45j5ktnm4dsy3r5qc3yzp46yfmra6pk34sg8yh67';
const cfg = { network: 'preview', demeterBlockfrostApiKey: 'port' };

const spentRow = (is_spent: boolean) => ({ tx_hash: TX, tx_index: 0, address: ADDR, block_height: 1, is_spent });

const koiosAnswers = {
    /** `[]` is how Koios says "not on chain"; the adapter turns it into a 404. */
    notFound: (() => ({ body: [] })) as Answer,
    unspent: (() => ({ body: [spentRow(false)] })) as Answer,
    spent: ((url) => {
        if (url.includes('/utxo_info')) return { body: [spentRow(true)] };
        if (url.includes('/address_txs')) return { body: [{ tx_hash: CONSUMER }] };
        return { body: [{ tx_hash: CONSUMER, inputs: [{ tx_hash: TX, tx_index: 0 }], outputs: [] }] };
    }) as Answer,
    /**
     * Spent, with a full page every time, so the search ends at its bound. Every row is the output's own tx, which the
     * search skips, so the walk costs 6 requests here, not 106 (the full walk is covered in chainReads.test.ts).
     */
    consumerUnknown: ((url) =>
        url.includes('/utxo_info') ? { body: [spentRow(true)] } : { body: Array.from({ length: 1000 }, () => ({ tx_hash: TX })) }) as Answer,
    throttled: (() => ({ status: 429, headers: { 'retry-after': '90' }, body: { message: 'quota' } })) as Answer,
    /** The wait is stated part-way through the consumer search, not on its first request. */
    throttledMidSearch: ((url) =>
        url.includes('/utxo_info')
            ? { body: [spentRow(true)] }
            : { status: 429, headers: { 'retry-after': '90' }, body: { message: 'quota' } }) as Answer
};

const output = (consumed_by_tx: string | null) => ({ body: { hash: TX, outputs: [{ output_index: 0, address: ADDR, amount: [], consumed_by_tx }] } });
const demeterAnswers = {
    notFound: (() => ({ status: 404, body: { status_code: 404, error: 'Not Found', message: 'missing' } })) as Answer,
    unspent: (() => output(null)) as Answer,
    spent: (() => output(CONSUMER)) as Answer,
    throttled: (() => ({ status: 429, headers: { 'retry-after': '120' }, body: { message: 'quota' } })) as Answer
};

const originalFetch = (globalThis as any).fetch;
let urls: string[] = [];
const answer = (koios: Answer, demeter: Answer) => {
    (globalThis as any).fetch = async (url: string) => {
        urls.push(url);
        const host = new URL(url).hostname;
        if (host !== 'preview.koios.rest' && host !== 'cardano-preview.blockfrost-m1.dmtr.host') throw new Error(`unexpected host ${host}`);
        const reply = (host === 'preview.koios.rest' ? koios : demeter)(url);
        return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers });
    };
};
const asked = (host: string) => urls.filter((url) => url.includes(host)).length;

beforeEach(() => {
    urls = [];
    resetRateLimits();
});
afterEach(() => {
    (globalThis as any).fetch = originalFetch;
    resetRateLimits();
});

const orders = ['Koios listed first', 'Demeter listed first'] as const;
const failover = (order: (typeof orders)[number], options: FailoverOptions) => {
    const providers = [new Koios(cfg), new Demeter(cfg)];
    return new ChainProviderFailover(order === orders[0] ? providers : providers.reverse(), { unhealthyCooldownMs: 0, random: () => 0, ...options });
};
const outcome = (read: Promise<unknown>): Promise<any> => read.then((value) => ({ value }), (error) => error);

describe.each(orders)('consumer lookup with Koios and Demeter (%s)', (order) => {
    const consumer = (strictAbsence?: boolean) => outcome(failover(order, { strictAbsence }).getTxOutputConsumer(TX, 0));

    describe('Koios gives up its bounded search, Demeter answers 404', () => {
        beforeEach(() => answer(koiosAnswers.consumerUnknown, demeterAnswers.notFound));

        it('strictAbsence on: ConsumerUnknownError, never "not found"', async () => {
            const error = await consumer(true);
            expect(error).toBeInstanceOf(ConsumerUnknownError);
            expect(error.status).toBeUndefined();
            expect([asked('koios.rest'), asked('dmtr.host')]).toEqual([6, 1]);
        });

        // Recorded, not endorsed: the default is 7.0.0's rule, so the spent output is reported as absent.
        it.each([false, undefined])('strictAbsence %s: the Demeter 404 hides it', async (strictAbsence) => {
            const error = await consumer(strictAbsence);
            expect(error).not.toBeInstanceOf(ConsumerUnknownError);
            expect(error.status).toBe(404);
        });
    });

    describe.each(['throttled', 'throttledMidSearch'] as const)('Koios is rate limited for 90s (%s), Demeter answers 404', (koios) => {
        beforeEach(() => answer(koiosAnswers[koios], demeterAnswers.notFound));

        it('strictAbsence on: the stated wait is returned, and Koios is not called again inside it', async () => {
            const error = await consumer(true);
            expect(error).toBeInstanceOf(RateLimitedError);
            expect(error.status).toBeUndefined();
            expect(error.retryAfterMs).toBeGreaterThan(85_000);
            expect(error.retryAfterMs).toBeLessThanOrEqual(90_000);
            const before = asked('koios.rest');
            expect(await consumer(true)).toBeInstanceOf(RateLimitedError);
            expect(asked('koios.rest')).toBe(before);
        });

        it('strictAbsence off: the Demeter 404 hides the wait', async () => {
            expect((await consumer(false)).status).toBe(404);
        });
    });

    it('strictAbsence on: a stated Demeter wait beats ConsumerUnknownError, because the caller must honor it', async () => {
        answer(koiosAnswers.consumerUnknown, demeterAnswers.throttled);
        const error = await consumer(true);
        expect(error).toBeInstanceOf(RateLimitedError);
        expect(error.retryAfterMs).toBeGreaterThan(115_000);
    });

    it.each([true, false])('both answer 404: the result is 404 (strictAbsence %s)', async (strictAbsence) => {
        answer(koiosAnswers.notFound, demeterAnswers.notFound);
        const error = await consumer(strictAbsence);
        expect(error.status).toBe(404);
        expect([asked('koios.rest'), asked('dmtr.host')]).toEqual([1, 1]);
    });

    describe.each([true, false])('a healthy answer wins (strictAbsence %s)', (strictAbsence) => {
        // `null` (unspent) is an answer too: a falsy result must not fall through to the other provider's failure.
        it.each([
            ['Koios spent, Demeter 404', 'spent', 'notFound', CONSUMER],
            ['Koios unspent, Demeter 404', 'unspent', 'notFound', null],
            ['Koios spent, Demeter rate limited', 'spent', 'throttled', CONSUMER],
            ['Koios 404, Demeter spent', 'notFound', 'spent', CONSUMER],
            ['Koios 404, Demeter unspent', 'notFound', 'unspent', null],
            ['Koios consumer unknown, Demeter spent', 'consumerUnknown', 'spent', CONSUMER],
            ['Koios rate limited, Demeter unspent', 'throttled', 'unspent', null]
        ] as const)('%s', async (_, koios, demeter, value) => {
            answer(koiosAnswers[koios], demeterAnswers[demeter]);
            expect(await consumer(strictAbsence)).toEqual({ value });
        });
    });
});

// getTxOutputConsumer always starts at Demeter. getTxUtxos starts at the first listed provider here, so these prove that a
// healthy second provider is reached whichever one is asked first.
describe.each(orders)('a read that can start on either provider (%s)', (order) => {
    const read = (strictAbsence: boolean) => outcome(failover(order, { strictAbsence }).getTxUtxos(TX));
    const koiosTx: Answer = () => ({ body: [{ tx_hash: TX, outputs: [] }] });

    it.each([true, false])('either healthy provider wins over the other 404 (strictAbsence %s)', async (strictAbsence) => {
        answer(koiosTx, demeterAnswers.notFound);
        expect(await read(strictAbsence)).toEqual({ value: { outputs: [] } });
        expect(urls[0]).toContain(order === orders[0] ? 'koios.rest' : 'dmtr.host');
        answer(koiosAnswers.notFound, demeterAnswers.spent);
        expect((await read(strictAbsence)).value.outputs).toHaveLength(1);
    });
});

describe('no Demeter key: 7.0.0 behavior', () => {
    it.each([undefined, '', '   '])('selects Koios alone (key %j)', (demeterBlockfrostApiKey) => {
        expect(buildChainProviders({ network: 'preview', demeterBlockfrostApiKey }).map((p) => p.name)).toEqual(['Koios']);
    });

    it('selects Koios then Demeter when a key is given', () => {
        expect(buildChainProviders(cfg).map((p) => p.name)).toEqual(['Koios', 'Demeter']);
    });

    // With one provider there is nothing for a 404 to hide, so strictAbsence must not change any result.
    it.each([undefined, false, true])('default failover returns what Koios said and calls nothing else (strictAbsence %s)', async (strictAbsence) => {
        const consumer = () => outcome(new ChainProviderFailover(buildChainProviders({ network: 'preview' }), { strictAbsence }).getTxOutputConsumer(TX, 0));
        answer(koiosAnswers.spent, demeterAnswers.spent);
        expect(await consumer()).toEqual({ value: CONSUMER });
        answer(koiosAnswers.unspent, demeterAnswers.spent);
        expect(await consumer()).toEqual({ value: null });
        answer(koiosAnswers.notFound, demeterAnswers.spent);
        expect((await consumer()).status).toBe(404);
        answer(koiosAnswers.throttled, demeterAnswers.spent);
        expect(await consumer()).toBeInstanceOf(RateLimitedError);
        expect(asked('dmtr.host')).toBe(0);
    });
});
