import { createPublicKey, verify } from 'node:crypto';
import { blake2b } from 'blakejs';
import * as cms from '@emurgo/cardano-message-signing-nodejs';
import { createLiveWallet } from './liveWallet';

// Public BIP-39 test vectors, never funded or used outside this offline test.
const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const otherMnemonic = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

test('signData binds each owned address to its controlling key and refuses other addresses', async () => {
    const fetchFn = (() => { throw new Error('Unexpected network access'); }) as typeof fetch;
    const wallet = await createLiveWallet({ mnemonic, network: 'preview', blockfrostApiKey: '', fetchFn });
    const other = await createLiveWallet({ mnemonic: otherMnemonic, network: 'preview', blockfrostApiKey: '', fetchFn });
    const payload = Buffer.from('offline synthetic message').toString('hex');
    for (const [address, expectedHash] of [[wallet.addressHex, wallet.paymentKeyHash], [wallet.rewardAddressHex.toUpperCase(), wallet.stakeKeyHash], [`60${wallet.stakeKeyHash}`, wallet.stakeKeyHash]]) {
        const result = await wallet.call('signData', { addr: address, payload }) as { signature: string; key: string };
        const sign1 = cms.COSESign1.from_bytes(Buffer.from(result.signature, 'hex'));
        const coseKey = cms.COSEKey.from_bytes(Buffer.from(result.key, 'hex'));
        const publicKey = Buffer.from(coseKey.header(cms.Label.new_int(cms.Int.new_i32(-2)))!.as_bytes()!);
        expect(Buffer.from(blake2b(publicKey, undefined, 28)).toString('hex')).toBe(expectedHash);
        expect(Buffer.from(sign1.payload()!).toString('hex')).toBe(payload);
        const header = sign1.headers().protected().deserialized_headers().header(cms.Label.new_text('address'))!.as_bytes()!;
        expect(Buffer.from(header).toString('hex')).toBe(address.toLowerCase());
        const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicKey]), format: 'der', type: 'spki' });
        expect(verify(null, Buffer.from(sign1.signed_data().to_bytes()), key, Buffer.from(sign1.signature()))).toBe(true);
        expect(verify(null, Buffer.from('wrong message'), key, Buffer.from(sign1.signature()))).toBe(false);
    }
    await expect(wallet.call('signData', { addr: other.addressHex, payload })).rejects.toThrow('address is not owned');
    await expect(wallet.call('signData', { addr: other.rewardAddressHex, payload })).rejects.toThrow('address is not owned');
    await expect(wallet.call('signData', { addr: `${wallet.addressHex}00`, payload })).rejects.toThrow('address is not owned');
});
