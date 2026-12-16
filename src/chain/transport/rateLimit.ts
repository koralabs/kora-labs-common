// Rate-limit signals are law: every provider call honors the wait a server states, remembers it for
// the whole process (so other callers don't hit the same limit), and never retries early. When the
// stated wait is too long to hold the caller, it stops and hands the wait back (RateLimitedError).

export interface HeaderReader {
    get(name: string): string | null | undefined;
}

export class RateLimitedError extends Error {
    constructor(public readonly key: string, public readonly retryAfterMs: number, detail = '') {
        super(`Rate limited by ${key}: retry after ${Math.ceil(retryAfterMs / 1000)}s${detail ? ` (${detail})` : ''}`);
        this.name = 'RateLimitedError';
    }
}

export class UnknownRateLimitError extends Error {
    constructor(public readonly key: string) {
        super(`Rate limited by ${key}: retry time is unknown`);
        this.name = 'UnknownRateLimitError';
    }
}

const blockedUntilByKey = new Map<string, number>();
const unknownByKey = new Set<string>();
const pendingUnknownByKey = new Map<string, number>();

export const beginUnknownRateLimit = (key: string) => pendingUnknownByKey.set(key, (pendingUnknownByKey.get(key) ?? 0) + 1);
export const finishUnknownRateLimit = (key: string, unknown: boolean) => {
    if (unknown) unknownByKey.add(key);
    const pending = (pendingUnknownByKey.get(key) ?? 1) - 1;
    if (pending) pendingUnknownByKey.set(key, pending);
    else pendingUnknownByKey.delete(key);
};
export const assertKnownRateLimit = (key: string) => {
    if (unknownByKey.has(key) || pendingUnknownByKey.has(key)) throw new UnknownRateLimitError(key);
};

const toMs = (seconds: number) => Math.max(0, Math.ceil(seconds * 1000));

const parseSeconds = (raw: unknown): number | null => {
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    if (String(raw).trim() === '') return null;
    const value = Number(String(raw).trim().replace(/s$/i, ''));
    return !Number.isNaN(value) && value >= 0 ? value : null;
};

/** `Retry-After` is either delta-seconds or an HTTP date. */
const parseRetryAfter = (raw: string | null | undefined, now: number): number | null => {
    const seconds = parseSeconds(raw);
    if (seconds !== null) return toMs(seconds);
    if (!raw || Number.isFinite(Number(raw))) return null;
    const date = Date.parse(raw);
    return Number.isFinite(date) ? Math.max(0, date - now) : null;
};

/** `X-RateLimit-Reset` is an epoch (seconds or ms) on most APIs, a delta on a few; disambiguate by size. */
const parseReset = (raw: string | null | undefined, now: number): number | null => {
    const value = parseSeconds(raw);
    if (value === null) return null;
    if (value > 1e12) return Math.max(0, value - now); // epoch ms
    if (value > 1e9) return Math.max(0, value * 1000 - now); // epoch seconds
    return toMs(value); // delta seconds
};

const retryInfoSeconds = (duration: unknown): number | null => {
    if (typeof duration === 'string') return parseSeconds(duration);
    if (!duration || typeof duration !== 'object' || Array.isArray(duration)) return null;
    const { seconds = 0, nanos = 0 } = duration as { seconds?: unknown; nanos?: unknown };
    const s = parseSeconds(seconds);
    const n = parseSeconds(nanos);
    return s !== null && n !== null && n < 1_000_000_000 ? s + n / 1_000_000_000 : null;
};

const bodyWaitMs = (body: unknown): number | null => {
    let wait: number | null = null;
    const include = (seconds: number) => { wait = Math.max(wait ?? 0, toMs(seconds)); };
    for (const entry of Array.isArray(body) ? body : [body]) {
        if (!entry || typeof entry !== 'object') continue;
        const record = entry as Record<string, any>;
        const retryAfter = parseSeconds(record.retry_after);
        if (retryAfter !== null) include(retryAfter);
        const details = record.error?.details;
        for (const detail of Array.isArray(details) ? details : []) {
            if (typeof detail?.['@type'] !== 'string' || !detail['@type'].endsWith('google.rpc.RetryInfo')) continue;
            const delay = retryInfoSeconds(detail.retryDelay);
            if (delay !== null) include(delay);
        }
    }
    return wait;
};

/**
 * The wait (ms) a response asks for, or null when it states none. Covers Retry-After (seconds or
 * date), X-RateLimit-Reset-After, RateLimit-Reset, X-RateLimit-Remaining: 0 + X-RateLimit-Reset,
 * and waits written in the body (Discord `retry_after`, Google `RetryInfo.retryDelay`).
 */
export const statedWaitMs = (headers: HeaderReader | undefined, body: unknown, now = Date.now(), status?: number): number | null => {
    const header = (name: string) => headers?.get(name) ?? null;
    const exhausted = status === 429 || header('x-ratelimit-remaining')?.trim() === '0' || header('ratelimit-remaining')?.trim() === '0';
    const candidates = [
        parseRetryAfter(header('retry-after'), now),
        parseSeconds(header('x-ratelimit-reset-after')) === null ? null : toMs(parseSeconds(header('x-ratelimit-reset-after'))!),
        parseSeconds(header('ratelimit-reset-after')) === null ? null : toMs(parseSeconds(header('ratelimit-reset-after'))!),
        parseSeconds(header('ratelimit-reset')) === null ? null : toMs(parseSeconds(header('ratelimit-reset'))!),
        exhausted ? parseReset(header('x-ratelimit-reset'), now) : null,
        bodyWaitMs(body)
    ].filter((ms): ms is number => ms !== null);
    return candidates.length > 0 ? Math.max(...candidates) : null;
};

/** Record the wait, returning true if its deadline is unrepresentable and held as unknown. */
export const recordRateLimit = (key: string, waitMs: number, now = Date.now()) => {
    const until = now + waitMs;
    // An unrepresentable deadline cannot safely expire or be sent as Retry-After.
    if (!Number.isSafeInteger(waitMs) || !Number.isSafeInteger(until)) {
        unknownByKey.add(key);
        return true;
    }
    if (until > (blockedUntilByKey.get(key) ?? 0)) blockedUntilByKey.set(key, until);
    return false;
};

export const rateLimitWaitRemainingMs = (key: string, now = Date.now()) => Math.max(0, (blockedUntilByKey.get(key) ?? 0) - now);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Wait out a recorded limit before calling `key`; throw (returning the wait) when it exceeds `maxWaitMs`.
 * A timer runs on the monotonic clock while the block is wall-clock ms (Date.now()), so it can fire a
 * millisecond or more before Date.now() reaches the stated time: re-check and keep waiting until it has.
 */
export const waitForRateLimit = async (key: string, maxWaitMs: number): Promise<void> => {
    assertKnownRateLimit(key);
    for (let remaining = rateLimitWaitRemainingMs(key); remaining > 0; remaining = rateLimitWaitRemainingMs(key)) {
        if (remaining > maxWaitMs) throw new RateLimitedError(key, remaining);
        await sleep(remaining);
        assertKnownRateLimit(key);
    }
};

/** Test seam: forget every recorded limit. */
export const resetRateLimits = () => { blockedUntilByKey.clear(); unknownByKey.clear(); pendingUnknownByKey.clear(); };
