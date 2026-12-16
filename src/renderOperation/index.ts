export type RenderNetwork = 'preview' | 'preprod' | 'mainnet';

export interface LogicalRenderInput {
    handle: string;
    options: Record<string, unknown>;
    size: number;
    disableDollarSymbol: boolean;
}

// This is the experimental v1 JavaScript encoding, not JCS or an authorization proof.
const canonical = (value: unknown, stack: Set<object>): string => {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
    if (!value || typeof value !== 'object') throw new TypeError('Non-JSON value');
    if (stack.has(value)) throw new TypeError('Cyclic JSON value');
    stack.add(value);
    try {
        if (Array.isArray(value)) {
            const items: string[] = [];
            for (let i = 0; i < value.length; i++) {
                if (!Object.prototype.hasOwnProperty.call(value, i)) throw new TypeError('Sparse array');
                items.push(canonical(value[i], stack));
            }
            return `[${items.join(',')}]`;
        }
        if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError('Non-plain JSON object');
        const object = value as Record<string, unknown>;
        return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key], stack)}`).join(',')}}`;
    } finally {
        stack.delete(value);
    }
};

// Network is supplied separately so a server can use its own configured network.
export const canonicalLogicalRenderInput = (network: RenderNetwork, input: LogicalRenderInput): string => {
    if (!['preview', 'preprod', 'mainnet'].includes(network) || !input || typeof input.handle !== 'string' || !input.handle ||
        !input.options || typeof input.options !== 'object' || Array.isArray(input.options) || input.size !== 2048 ||
        typeof input.disableDollarSymbol !== 'boolean') throw new TypeError('Invalid logical image input');
    return canonical({ version: 1, network, handle: input.handle, options: input.options, size: input.size, disableDollarSymbol: input.disableDollarSymbol }, new Set());
};

export const digestLogicalRenderInput = async (network: RenderNetwork, input: LogicalRenderInput): Promise<string> => {
    const bytes = new TextEncoder().encode(canonicalLogicalRenderInput(network, input));
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
};

export { logicalRenderV1Vectors } from './vectors';
