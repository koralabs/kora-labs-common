import { canonicalLogicalRenderInput, digestLogicalRenderInput, logicalRenderV1Vectors } from './index';

// Invariant: browser and server callers derive the same v1 logical identity from trusted network and input.
// A changed ordering, encoding, digest or network makes the fixed golden values or negative comparison fail.
test('matches v1 canonical bytes and SHA-256 vectors', async () => {
    for (const vector of logicalRenderV1Vectors) {
        expect(canonicalLogicalRenderInput(vector.network, vector.input)).toBe(vector.canonical);
        expect(await digestLogicalRenderInput(vector.network, vector.input)).toBe(vector.sha256);
    }
    const first = logicalRenderV1Vectors[0];
    expect(await digestLogicalRenderInput('mainnet', first.input)).not.toBe(first.sha256);
    expect(await digestLogicalRenderInput(first.network, { ...first.input, handle: 'bob' })).not.toBe(first.sha256);
});

// Invariant: object insertion order cannot change identity, but array order and string normalization do.
// Removing key sorting or normalizing Unicode makes the corresponding equality or inequality fail.
test('sorts nested keys without normalizing strings or arrays', () => {
    const input = { handle: 'alice', size: 2048, disableDollarSymbol: false };
    const first = canonicalLogicalRenderInput('preview', { ...input, options: { z: 2, a: { y: 1, x: 2 }, list: [1, 2] } });
    const reordered = canonicalLogicalRenderInput('preview', { ...input, options: { list: [1, 2], a: { x: 2, y: 1 }, z: 2 } });
    expect(first).toBe(reordered);
    expect(canonicalLogicalRenderInput('preview', { ...input, options: { list: [2, 1], a: { x: 2, y: 1 }, z: 2 } })).not.toBe(first);
    expect(canonicalLogicalRenderInput('preview', { ...input, options: { name: 'é' } })).not.toBe(canonicalLogicalRenderInput('preview', { ...input, options: { name: 'e\u0301' } }));
});

// Invariant: malformed logical inputs and traversed non-JSON values cannot acquire an operation identity.
// Removing validation or coercing traversed unsupported values makes at least one rejection fail.
test('rejects invalid logical inputs and non-JSON structures', () => {
    const input = { handle: 'alice', options: {}, size: 2048, disableDollarSymbol: false };
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    const sparse = Array(2); sparse[1] = 1;
    for (const options of [{ value: undefined }, { value: Infinity }, { value: BigInt(1) }, { value: sparse }, cycle, new Date()]) {
        expect(() => canonicalLogicalRenderInput('preview', { ...input, options: options as unknown as Record<string, unknown> })).toThrow();
    }
    expect(() => canonicalLogicalRenderInput('preview', { ...input, size: 1 })).toThrow();
    expect(() => canonicalLogicalRenderInput('preview', { ...input, handle: '' })).toThrow();
    expect(() => canonicalLogicalRenderInput('other' as never, input)).toThrow();
});

// Invariant: v1 only traverses enumerable string keys and array indices, as the original codec did.
// Enumerating symbol, non-enumerable, or extra array properties changes the expected identity.
test('preserves v1 treatment of untraversed properties', () => {
    const options: Record<string | symbol, unknown> = { items: [1] };
    options[Symbol('ignored')] = BigInt(1);
    Object.defineProperty(options, 'hidden', { value: BigInt(1), enumerable: false });
    (options.items as number[] & { extra?: unknown }).extra = BigInt(1);
    const input = { handle: 'alice', options, size: 2048, disableDollarSymbol: false };
    expect(canonicalLogicalRenderInput('preview', input)).toBe(canonicalLogicalRenderInput('preview', { ...input, options: { items: [1] } }));
});
