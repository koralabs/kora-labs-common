import { assertKnownRateLimit, beginUnknownRateLimit, finishUnknownRateLimit, HeaderReader, RateLimitedError, UnknownRateLimitError, rateLimitWaitRemainingMs, recordRateLimit, statedWaitMs, waitForRateLimit } from './rateLimit';

// Shared provider transport: rate-limited, retrying JSON fetch with provider-aware payload-error
// detection. Ported from the handle.me BFF (the mature implementation) into kora-labs-common so
// every repo shares one hardened chain-access path. Uses the runtime's global `fetch` (Node 18+).

export type ProviderName = 'Koios' | 'Demeter' | 'Blockfrost';

type ProviderErrorPayload = {
    code?: string | number;
    error?: string;
    message?: string;
    status?: number;
    status_code?: number;
};

export interface RateLimitResponse {
    status: number;
    headers?: HeaderReader;
}

type ProviderFetcher = (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; redirect?: 'manual'; signal?: AbortSignal }
) => Promise<RateLimitResponse & { ok: boolean; statusText: string; text: () => Promise<string> }>;

type ObservedBody =
    | { ok: true; text: string; parsed: unknown; parseError: Error | null }
    | { ok: false; error: unknown };

export interface RateLimitedResponse<R> {
    response: R;
    body: ObservedBody;
    /** This response supplied a hint (including zero), independent of another caller's hold. */
    statedWait: boolean;
}

/** A legacy call's own deadline expired before headers or body completed. */
export class RequestTimeoutError extends Error {
    readonly code = 'ETIMEDOUT';
    constructor(readonly rateLimitKey: string, readonly timeoutMs: number) {
        super(`Request for ${rateLimitKey} timed out after ${timeoutMs}ms`);
        this.name = 'RequestTimeoutError';
    }
}

export interface RateLimitedResponseOptions<R extends RateLimitResponse> {
    rateLimitKey: string;
    maxRateLimitWaitMs?: number;
    /** Hard deadline from dispatch through full body read. Enforced even when `dispatch` ignores `signal`. */
    requestTimeoutMs?: number;
    /** Omit to retain an unpaced caller's existing concurrency. */
    maxRps?: number;
    /** Block this key when a 429 supplies no usable wait, without inventing a deadline. */
    holdUnknown429?: boolean;
    /** Fence same-key dispatches until each opted-in attempt and its response body are observed. */
    fenceUnresolvedAttempts?: boolean;
    /** The actual producer must honor manual redirects; it must not follow inside this callback. Pass `signal` to cancel the socket. */
    dispatch: (options: { redirect: 'manual'; signal: AbortSignal }) => Promise<R>;
    /** Optional native-error context, without wrapping the fetch promise before header observation. */
    onDispatchError?: (error: unknown) => never;
    /**
     * Optional text reader. When omitted, or when the response body is a Node stream (node-fetch / cross-fetch),
     * the transport reads the ORIGINAL body once and returns an equivalent response whose body is that buffered
     * text, so the caller can still read it. Never read a clone here for node-fetch: its tee stalls once the
     * unread original exceeds ~16KB (the cause of the Minting >300s hang). Native fetch clones are fine.
     */
    readText?: (response: R) => Promise<string>;
}

interface ProviderRateLimitState {
    pending: QueuedProviderTask<any>[];
    processing: boolean;
    maxRps: number;
}

interface QueuedProviderTask<T> {
    task: () => Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
}

export interface ProviderRequestOptions {
    provider: ProviderName;
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
    maxRetries?: number;
    /** Whether a rate-limited response may be retried after its stated wait. Defaults to true. */
    retryRateLimited?: boolean;
    retryBaseDelayMs?: number;
    maxRps?: number;
    rateLimitKey?: string;
    /** Per-attempt deadline (dispatch through body read). Defaults to 30s. */
    requestTimeoutMs?: number;
    /** Fence unresolved attempts on this key; defaults to legacy behavior. */
    fenceUnresolvedAttempts?: boolean;
    /** Block this key when a 429 supplies no usable wait. */
    holdUnknown429?: boolean;
    /** Longest server-stated rate-limit wait to sit out in-process; longer waits throw RateLimitedError. */
    maxRateLimitWaitMs?: number;
    fetcher?: ProviderFetcher;
}

const DEFAULT_MAX_RPS = 5;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_MAX_RATE_LIMIT_WAIT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_RATE_LIMIT_WAITS = 3;

// 429 is deliberately absent: a rate limit is retried only after the wait the server states (see
// fetchProviderJson), never on a blind backoff.
const RETRIABLE_STATUS_CODES = new Set([403, 408, 425, 500, 502, 503, 504]);
const RETRIABLE_MESSAGE_SNIPPETS = [
    'terminated',
    'socket',
    'econnreset',
    'fetch failed',
    'gateway timeout',
    'payload too large',
    'timed out acquiring connection from connection pool',
    'service unavailable',
    'temporarily unavailable'
];

const rateLimitStates = new Map<string, ProviderRateLimitState>();
const unresolvedAttempts = new Map<string, Promise<void>>();
interface LegacyAttempt {
    changed: Promise<void>;
    wake: () => void;
    ambiguous: boolean;
}
const legacyAttempts = new Map<string, Set<LegacyAttempt>>();
const legacyFenceKeys = new Set<string>();
const legacyBare429 = new Set<string>();

// The deadline timer is bound at load so a test or caller shim that replaces setTimeout for sleeps
// (to skip waiting) cannot make every request time out instantly.
type BufferableResponse = { body?: { pipe?: unknown }; arrayBuffer?: () => Promise<ArrayBuffer>; text?: () => Promise<string>; constructor: unknown; statusText?: string };

const hasNodeStreamBody = (response: unknown): boolean =>
    typeof (response as BufferableResponse)?.body?.pipe === 'function';

/** Read the original body exactly once; keep the bytes so the caller's response can be rebuilt. */
const readOriginalBody = async (response: BufferableResponse): Promise<{ text: string; bytes: ArrayBuffer | undefined }> => {
    if (typeof response.arrayBuffer === 'function') {
        const bytes = await response.arrayBuffer();
        return { text: new TextDecoder().decode(bytes), bytes };
    }
    return { text: typeof response.text === 'function' ? await response.text() : '', bytes: undefined };
};

/** An equivalent, unread response of the SAME class (native Response or node-fetch) carrying the buffered bytes. */
const rebuildResponse = <R>(original: R, bytes: ArrayBuffer | undefined): R => {
    if (bytes === undefined) return original;
    const source = original as unknown as RateLimitResponse & BufferableResponse;
    const Ctor = source.constructor as new (body: unknown, init: unknown) => R;
    try {
        return new Ctor(Buffer.from(bytes), { status: source.status, statusText: source.statusText, headers: source.headers });
    } catch {
        return original;
    }
};

const deadlineTimer = setTimeout;
const clearDeadline = clearTimeout;

const delay = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

const getRateLimitState = (key: string): ProviderRateLimitState => {
    const existing = rateLimitStates.get(key);
    if (existing) return existing;
    const state: ProviderRateLimitState = { pending: [], processing: false, maxRps: DEFAULT_MAX_RPS };
    rateLimitStates.set(key, state);
    return state;
};

const processRateLimitedQueue = async (key: string): Promise<void> => {
    const state = getRateLimitState(key);
    if (state.processing) return;

    state.processing = true;
    try {
        while (state.pending.length > 0) {
            const pending = state.pending.splice(0, state.pending.length);
            const delayInMilliseconds = Math.ceil(1000 / Math.max(1, state.maxRps));

            // Same-key dispatch waits for the entire response's rate signals, not headers alone.
            for (const queuedTask of pending) {
                try {
                    const value = await queuedTask.task();
                    queuedTask.resolve(value);
                } catch (error) {
                    queuedTask.reject(error);
                }
                await delay(delayInMilliseconds);
            }
        }
    } finally {
        state.processing = false;
        if (state.pending.length > 0) {
            void processRateLimitedQueue(key);
        }
    }
};

const runRateLimitedTask = <T>(key: string, maxRps: number, task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
        const state = getRateLimitState(key);
        state.maxRps = maxRps;
        state.pending.push({ task, resolve, reject });
        void processRateLimitedQueue(key);
    });

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const parseJson = (text: string): { value: unknown; parseError: Error | null } => {
    if (!text) return { value: null, parseError: null };
    try {
        return { value: JSON.parse(text), parseError: null };
    } catch (error) {
        return { value: null, parseError: error as Error };
    }
};

const getProviderPayloadError = (provider: ProviderName, value: unknown): ProviderErrorPayload | null => {
    if (!isRecord(value)) return null;

    if (provider === 'Koios') {
        if (typeof value.code === 'string' && typeof value.message === 'string') {
            return value as ProviderErrorPayload;
        }
        return null;
    }

    if (typeof value.error === 'string' && (typeof value.status_code === 'number' || typeof value.message === 'string')) {
        return value as ProviderErrorPayload;
    }

    return null;
};

// Only errors constructed from an observed provider response carry this provenance.
const observedResponseStatuses = new WeakMap<object, number>();

/** Actual response status, independent of public error fields; undefined for unobserved errors. */
export const observedProviderHttpStatus = (error: unknown): number | undefined =>
    typeof error === 'object' && error !== null ? observedResponseStatuses.get(error) : undefined;

const createProviderError = ({
    provider,
    status,
    statusText,
    httpStatus,
    payload,
    responseText,
    cause
}: {
    provider: ProviderName;
    status: number;
    statusText: string;
    httpStatus?: number;
    payload?: unknown;
    responseText?: string;
    cause?: Error;
}): Error => {
    const error: any = new Error(`${provider} request failed: ${status} ${statusText}`.trim());
    if (cause) error.cause = cause;
    error.status = status;
    if (httpStatus !== undefined) {
        error.httpStatus = httpStatus;
        observedResponseStatuses.set(error, httpStatus);
    }
    error.statusText = statusText;
    if (payload !== undefined) {
        error[`${provider.toLowerCase()}Response`] = payload;
    }
    if (responseText) {
        error.responseText = responseText.slice(0, 512);
    }
    return error;
};

/** A provider's "that does not exist" answer, shaped like a transport 404 (`status: 404`). */
export const providerNotFoundError = (provider: ProviderName, what: string): Error =>
    createProviderError({ provider, status: 404, statusText: `${what} not found` });

const messageLooksRetriable = (value: string): boolean =>
    RETRIABLE_MESSAGE_SNIPPETS.some((snippet) => value.includes(snippet));

export const isRetriableError = (provider: ProviderName, error: any): boolean => {
    const payload = error?.[`${provider.toLowerCase()}Response`];
    const status = Number(error?.status ?? error?.statusCode ?? error?.status_code ?? payload?.status ?? payload?.status_code);
    if (RETRIABLE_STATUS_CODES.has(status)) return true;

    const message = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`.toLowerCase();
    if (messageLooksRetriable(message)) return true;

    const code = `${error?.code ?? ''}`.toLowerCase();
    const causeCode = `${error?.cause?.code ?? ''}`.toLowerCase();
    if (['und_err_socket', 'econnreset', 'etimedout', 'eai_again'].includes(code)) return true;
    if (['und_err_socket', 'econnreset', 'etimedout', 'eai_again'].includes(causeCode)) return true;

    const payloadMessage = `${payload?.message ?? payload?.error ?? ''}`.toLowerCase();
    if (messageLooksRetriable(payloadMessage)) return true;

    if (provider === 'Koios' && `${payload?.code ?? ''}`.toLowerCase() === 'pgrst003') return true;

    return false;
};

/** One admission/observation lifecycle for both JSON and raw-Response callers. No retries here. */
export const fetchRateLimitedResponse = <R extends RateLimitResponse>({
    rateLimitKey,
    maxRateLimitWaitMs = DEFAULT_MAX_RATE_LIMIT_WAIT_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    maxRps,
    holdUnknown429 = false,
    fenceUnresolvedAttempts = false,
    dispatch,
    onDispatchError,
    readText
}: RateLimitedResponseOptions<R>): Promise<RateLimitedResponse<R>> => {
    const start = async (): Promise<RateLimitedResponse<R>> => {
        for (;;) {
            if (holdUnknown429 && legacyBare429.has(rateLimitKey)) {
                beginUnknownRateLimit(rateLimitKey);
                finishUnknownRateLimit(rateLimitKey, true);
                throw new UnknownRateLimitError(rateLimitKey);
            }
            const existingAttempt = unresolvedAttempts.get(rateLimitKey);
            if (existingAttempt) {
                await existingAttempt;
                if (unresolvedAttempts.get(rateLimitKey) === existingAttempt) throw new UnknownRateLimitError(rateLimitKey);
                continue;
            }
            const prior = legacyAttempts.get(rateLimitKey);
            if (fenceUnresolvedAttempts && prior?.size) legacyFenceKeys.add(rateLimitKey);
            if (fenceUnresolvedAttempts || legacyFenceKeys.has(rateLimitKey)) {
                if (prior?.size) {
                    if ([...prior].some(attempt => attempt.ambiguous)) throw new UnknownRateLimitError(rateLimitKey);
                    await Promise.race([...prior].map(attempt => attempt.changed));
                    continue;
                }
                legacyFenceKeys.delete(rateLimitKey);
            }
            await waitForRateLimit(rateLimitKey, maxRateLimitWaitMs);
            // Another caller may have acquired this key during the await continuation gap.
            if (unresolvedAttempts.has(rateLimitKey) || (holdUnknown429 && legacyBare429.has(rateLimitKey)) ||
                ((fenceUnresolvedAttempts || legacyFenceKeys.has(rateLimitKey)) && legacyAttempts.has(rateLimitKey))) continue;
            // A response can extend the floor in the await continuation gap.
            // No await may separate this final check from actual dispatch.
            assertKnownRateLimit(rateLimitKey);
            if (rateLimitWaitRemainingMs(rateLimitKey) > 0) continue;
            // One deadline covers dispatch AND the body read. It is a race, not only an abort signal, so a
            // producer that ignores the signal still cannot hold the same-key queue (or a caller's lock) forever.
            const controller = new AbortController();
            let wakeAttempt!: () => void;
            const unresolved = new Promise<void>(resolve => { wakeAttempt = resolve; });
            if (fenceUnresolvedAttempts) unresolvedAttempts.set(rateLimitKey, unresolved);
            let legacy: LegacyAttempt | undefined;
            if (!fenceUnresolvedAttempts) {
                let wake!: () => void;
                const changed = new Promise<void>(resolve => { wake = resolve; });
                legacy = { changed, wake, ambiguous: false };
                const attempts = legacyAttempts.get(rateLimitKey) ?? new Set<LegacyAttempt>();
                attempts.add(legacy);
                legacyAttempts.set(rateLimitKey, attempts);
            }
            let timedOut = false;
            let timer: NodeJS.Timeout | undefined;
            const deadline = new Promise<never>((_, reject) => {
                timer = deadlineTimer(() => {
                    timedOut = true;
                    const error = fenceUnresolvedAttempts ? new UnknownRateLimitError(rateLimitKey) : new RequestTimeoutError(rateLimitKey, requestTimeoutMs);
                    if (legacy) { legacy.ambiguous = true; legacy.wake(); }
                    wakeAttempt();
                    reject(error);
                    controller.abort(error);
                }, requestTimeoutMs);
            });
            deadline.catch(() => undefined);
            // Fence this key before physical dispatch; a caller deadline cannot resolve the attempt.
            if (fenceUnresolvedAttempts) beginUnknownRateLimit(rateLimitKey);
            let finished = false;
            const finishAttempt = (unknown: boolean) => {
                if (finished) return;
                if (legacy) {
                    if (unknown) {
                        legacy.ambiguous = true;
                    } else {
                        finished = true;
                        const attempts = legacyAttempts.get(rateLimitKey);
                        attempts?.delete(legacy);
                        if (attempts?.size === 0) legacyAttempts.delete(rateLimitKey);
                    }
                    legacy.wake();
                    return;
                }
                finished = true;
                finishUnknownRateLimit(rateLimitKey, unknown);
                if (unresolvedAttempts.get(rateLimitKey) === unresolved) unresolvedAttempts.delete(rateLimitKey);
                wakeAttempt();
            };
            const unknownAttempt = (cause: unknown) => Object.assign(new UnknownRateLimitError(rateLimitKey), { cause });
            let pending: Promise<R>;
            try {
                pending = dispatch({ redirect: 'manual', signal: controller.signal });
            } catch (error) {
                clearDeadline(timer);
                finishAttempt(true);
                if (fenceUnresolvedAttempts) throw unknownAttempt(error);
                if (onDispatchError) onDispatchError(error);
                throw error;
            }
            // A dispatcher may ignore abort and yield headers after the caller has timed out. The caller
            // has gone, but those observed rate signals still govern later same-key dispatches.
            void pending.then(async (response) => {
                if (!timedOut) return;
                const headerAt = Date.now();
                const headerWait = statedWaitMs(response.headers, undefined, headerAt, response.status);
                if (headerWait !== null) recordRateLimit(rateLimitKey, headerWait, headerAt);
                const legacyPending = !fenceUnresolvedAttempts && holdUnknown429 && response.status === 429;
                if (legacyPending) beginUnknownRateLimit(rateLimitKey);
                let bodyWait: number | null = null;
                let failed = true;
                try {
                    const text = readText && !hasNodeStreamBody(response)
                        ? await readText(response)
                        : (await readOriginalBody(response as unknown as BufferableResponse)).text;
                    const bodyAt = Date.now();
                    bodyWait = statedWaitMs(undefined, parseJson(text).value, bodyAt, response.status);
                    if (bodyWait !== null) recordRateLimit(rateLimitKey, bodyWait, bodyAt);
                    failed = false;
                } finally {
                    const bare429 = response.status === 429 && headerWait === null && bodyWait === null;
                    if (!failed && !holdUnknown429 && bare429) legacyBare429.add(rateLimitKey);
                    const unknown = failed || (holdUnknown429 && bare429);
                    finishAttempt(unknown);
                    if (legacyPending) finishUnknownRateLimit(rateLimitKey, headerWait === null && bodyWait === null);
                }
            }).catch(() => finishAttempt(true));
            return Promise.race([pending, deadline]).then(async (response) => {
                const headerAt = Date.now();
                const headerWait = statedWaitMs(response.headers, undefined, headerAt, response.status);
                const unknownHeader = headerWait !== null && recordRateLimit(rateLimitKey, headerWait, headerAt);
                const unknownPending = !fenceUnresolvedAttempts && holdUnknown429 && response.status === 429 && headerWait === null;
                if (unknownPending) beginUnknownRateLimit(rateLimitKey);
                if (fenceUnresolvedAttempts && holdUnknown429 && response.status === 429 && headerWait === null) wakeAttempt();
                let text: string;
                let delivered: R = response;
                try {
                    const body = readText && !hasNodeStreamBody(response)
                        ? readText(response).then(text => ({ text, bytes: undefined }))
                        : readOriginalBody(response as unknown as BufferableResponse);
                    // If the body outlives the caller, preserve any wait it later states too.
                    void body.then(({ text: lateText }) => {
                        if (!timedOut) return;
                        const bodyAt = Date.now();
                        const bodyWait = statedWaitMs(undefined, parseJson(lateText).value, bodyAt, response.status);
                        if (bodyWait !== null) recordRateLimit(rateLimitKey, bodyWait, bodyAt);
                        const bare429 = response.status === 429 && headerWait === null && bodyWait === null;
                        if (!holdUnknown429 && bare429) legacyBare429.add(rateLimitKey);
                        finishAttempt(holdUnknown429 && bare429);
                    }).catch(() => finishAttempt(true));
                    const buffered = await Promise.race([body, deadline]);
                    text = buffered.text;
                    delivered = rebuildResponse(response, buffered.bytes);
                } catch (error) {
                    if (!timedOut) finishAttempt(true);
                    if (unknownPending) {
                        finishUnknownRateLimit(rateLimitKey, true);
                        throw new UnknownRateLimitError(rateLimitKey);
                    }
                    if (fenceUnresolvedAttempts) throw unknownAttempt(error);
                    if (unknownHeader) throw new UnknownRateLimitError(rateLimitKey);
                    // Body failure does not erase the response we already observed.
                    if (typeof error === 'object' && error !== null) observedResponseStatuses.set(error, response.status);
                    // Keep the original response/error for each caller's existing body contract.
                    return { response, body: { ok: false, error }, statedWait: headerWait !== null } as RateLimitedResponse<R>;
                }
                const bodyAt = Date.now();
                const { value: parsed, parseError } = parseJson(text);
                const bodyWait = statedWaitMs(undefined, parsed, bodyAt, response.status);
                const unknownBody = bodyWait !== null && recordRateLimit(rateLimitKey, bodyWait, bodyAt);
                const bare429 = response.status === 429 && headerWait === null && bodyWait === null;
                if (!holdUnknown429 && bare429) legacyBare429.add(rateLimitKey);
                const unknown429 = holdUnknown429 && bare429;
                finishAttempt(unknown429);
                if (unknownPending) finishUnknownRateLimit(rateLimitKey, bodyWait === null);
                if (unknownHeader || unknownBody || unknown429) throw new UnknownRateLimitError(rateLimitKey);
                return { response: delivered, body: { ok: true, text, parsed, parseError }, statedWait: headerWait !== null || bodyWait !== null } as RateLimitedResponse<R>;
            }, (error) => {
                if (error instanceof RequestTimeoutError || error instanceof UnknownRateLimitError) throw error;
                if (fenceUnresolvedAttempts) throw unknownAttempt(error);
                if (!onDispatchError) throw error;
                return onDispatchError(error);
            }).finally(() => clearDeadline(timer));
        }
    };
    return maxRps === undefined ? start() : runRateLimitedTask(rateLimitKey, maxRps, start);
};

const defaultFetch: ProviderFetcher = (url, init) => (globalThis as any).fetch(url, init);

export const fetchProviderJson = async <T>({
    provider,
    url,
    method = 'GET',
    headers,
    body,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryRateLimited = true,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    maxRps = DEFAULT_MAX_RPS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    fenceUnresolvedAttempts = false,
    holdUnknown429 = false,
    rateLimitKey = provider,
    maxRateLimitWaitMs = DEFAULT_MAX_RATE_LIMIT_WAIT_MS,
    fetcher = defaultFetch
}: ProviderRequestOptions): Promise<T> => {
    let attempt = 0;
    let rateLimitWaits = 0;

    // Retry loop: exits only via return (success) or throw (non-retriable / retries exhausted).
    // eslint-disable-next-line no-constant-condition
    while (true) {
        // Preserve the outer wait, while allowing the shared raw transport to serialize an in-flight attempt.
        if (!unresolvedAttempts.has(rateLimitKey)) await waitForRateLimit(rateLimitKey, maxRateLimitWaitMs);
        let rateLimited: { waitMs: number | null; error: Error } | undefined;
        try {
            const observed = await fetchRateLimitedResponse({
                rateLimitKey, maxRateLimitWaitMs, maxRps, requestTimeoutMs, fenceUnresolvedAttempts, holdUnknown429,
                dispatch: ({ redirect, signal }) => fetcher(url, { method, headers, body, redirect, signal }),
                readText: (response) => response.text()
            });
            if (!observed.body.ok) throw observed.body.error;
            const { response, statedWait } = observed;
            const { text: responseText, parsed, parseError } = observed.body;

            if (parseError && responseText) {
                throw createProviderError({
                    provider,
                    status: response.status,
                    httpStatus: response.status,
                    statusText: response.statusText,
                    responseText,
                    cause: parseError
                });
            }

            const payloadError = getProviderPayloadError(provider, parsed);
            if (!response.ok || payloadError) {
                const status = Number(payloadError?.status_code ?? payloadError?.status ?? response.status);
                const statusText =
                    response.statusText || `${payloadError?.error ?? payloadError?.message ?? 'Request failed'}`;
                const error = createProviderError({ provider, status, httpStatus: response.status, statusText, payload: payloadError ?? parsed, responseText });
                const waitMs = statedWait ? rateLimitWaitRemainingMs(rateLimitKey) : null;
                if (status === 429 || waitMs !== null) {
                    rateLimited = { waitMs, error };
                } else {
                    throw error;
                }
            } else {
                return parsed as T;
            }
        } catch (error: any) {
            // A timed-out non-GET may have been applied upstream; never replay it blindly.
            if (error instanceof RequestTimeoutError && method.toUpperCase() !== 'GET') throw error;
            if (error instanceof UnknownRateLimitError || error instanceof RateLimitedError || attempt >= maxRetries || !isRetriableError(provider, error)) {
                throw error;
            }
            attempt++;
            await delay(retryBaseDelayMs * attempt);
            continue;
        }

        // Rate limited: never call again before the stated time; with no stated time, stop.
        const { waitMs, error } = rateLimited;
        if (!retryRateLimited || waitMs === null) throw error;
        // Sitting out a stated wait is not a blind retry, so it does not spend `maxRetries` — but it is bounded.
        if (++rateLimitWaits > MAX_RATE_LIMIT_WAITS || waitMs > maxRateLimitWaitMs) {
            throw new RateLimitedError(rateLimitKey, waitMs, error.message);
        }
    }
};

