export * from './gallery';
export * from './profile-header';

export type BoolInt = 0 | 1;
export type HexString = `0x${string}`;
export type HexStringOrEmpty = HexString | '';

export interface KeyPair {
    key: string;
    value: any;
}

/**
 * The Cip67Label is a string that is used to identify the asset type.
 * First, remove the first and last 0.
 * Next, use the first 4 characters as the hex and convert to decimal. https://www.rapidtables.com/convert/number/hex-to-decimal.html
 * Finally, use the decimal number and convert to CRC8. It should match the last 2 characters. https://crccalc.com/
 */
export enum AssetNameLabel {
    NONE = '',
    LBL_000 = '00000000',
    LBL_001 = '00001070',
    LBL_002 = '000020e0',
    LBL_003 = '00003090',
    LBL_004 = '000041c0',
    LBL_100 = '000643b0',
    LBL_222 = '000de140',
    LBL_444 = '001bc280'
}

export enum CardanoNetwork {
    MAINNET = 'MAINNET',
    PREPROD = 'PREPROD',
    PREVIEW = 'PREVIEW',
    UNSET = 'UNSET'
}

export type Network = 'preview' | 'preprod' | 'mainnet';

export type Sort = 'asc' | 'desc' | 'ASC' | 'DESC';
export type SortWithRandom = Sort | 'random';

export enum AddressType {
    Wallet = 'wallet',
    Enterprise = 'enterprise',
    Script = 'script',
    Reward = 'reward',
    Other = 'other',
    Drep = 'drep'
}

export enum StakeAddressType {
    Script = 'f',
    Key = 'e'
}

export interface KnownContract {
    name: string;
    projectName: string;
}

export interface AddressDetails {
    address: string;
    type: string;
    knownOwnerName?: KnownContract;
}