// Published golden vectors for the v1 JavaScript logical-request encoding.
export const logicalRenderV1Vectors = [
    {
        network: 'preview' as const,
        input: { handle: 'alice', options: {}, size: 2048, disableDollarSymbol: false },
        canonical: '{"disableDollarSymbol":false,"handle":"alice","network":"preview","options":{},"size":2048,"version":1}',
        sha256: '920b7ac7943d1ab997978433c848178acf9d738784c06c8576551b2a583d1bfd'
    },
    {
        network: 'preprod' as const,
        input: { handle: 'é', options: { '2': 1e-7, '10': -0, a: { b: true }, '😀': '\ud800' }, size: 2048, disableDollarSymbol: true },
        canonical: '{"disableDollarSymbol":true,"handle":"é","network":"preprod","options":{"10":0,"2":1e-7,"a":{"b":true},"😀":"\\ud800"},"size":2048,"version":1}',
        sha256: '9a022ce656b42bf62424da315bf0469ef8f1dc61c9c85c418cd7699b7fa451a8'
    }
];
