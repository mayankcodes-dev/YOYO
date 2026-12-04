/**
 * flightShield.js — Request coalescing and stampede-safe read caching via `flight-shield`
 *
 * Uses `StampedeShield` + `SingleFlight` + `MemoryCacheAdapter` to:
 *   1. Collapse concurrent identical reads into a single upstream DB / Gemini call
 *   2. Prevent thundering-herd spikes against MongoDB Atlas & Gemini quotas
 *   3. Serve cloned payloads (`clone: true`) so callers cannot mutate cached objects
 *
 * AWS Lambda safety:
 *   Standard Lambda (`serverless-http`) freezes execution immediately after sending
 *   an HTTP response and has no `waitUntil()` hook, so `staleTtlMs: 0, beta: 0` is used
 *   (foreground single-flight + bounded TTL, zero dangling background promises).
 *
 * Invariant: Only idempotent READ paths are shielded — mutations (bookings, payments,
 * auth, user profile updates, AI chat) are NEVER coalesced.
 */

import {
    SingleFlight,
    StampedeShield,
    MemoryCacheAdapter,
    serializeKey,
} from 'flight-shield';

export const singleFlight = new SingleFlight();

export const roomsShield         = new StampedeShield(new MemoryCacheAdapter(200), singleFlight);
export const reviewsShield       = new StampedeShield(new MemoryCacheAdapter(500), singleFlight);
export const reviewSummaryShield = new StampedeShield(new MemoryCacheAdapter(500), singleFlight);
export const nlpSearchShield     = new StampedeShield(new MemoryCacheAdapter(500), singleFlight);
export const adminStatsShield    = new StampedeShield(new MemoryCacheAdapter(20),  singleFlight);

const toPlainJson = (val) => (val === undefined ? undefined : JSON.parse(JSON.stringify(val)));
const withPlainJson = (loader) => async (signal) => toPlainJson(await loader(signal));

const roomCacheKeys = new Set();

/**
 * Coalesces & caches room listing reads (paginated or full catalog) for 30s.
 */
export const getRoomsCached = async (keyParams, loader) => {
    const key = `rooms:${serializeKey(keyParams)}`;
    if (roomCacheKeys.size >= 200) roomCacheKeys.clear();
    roomCacheKeys.add(key);

    return roomsShield.getOrSet(key, withPlainJson(loader), {
        ttlMs:       30_000,
        staleTtlMs:  0,
        beta:        0,
        timeoutMs:   8_000,
        clone:       true,
        shouldCache: (val) => Array.isArray(val?.rooms),
    });
};

/**
 * Invalidates all cached room listing pages immediately after an owner room mutation.
 */
export const invalidateRoomsCache = async () => {
    if (roomCacheKeys.size === 0) return;
    const keys = [...roomCacheKeys];
    roomCacheKeys.clear();
    await Promise.all(keys.map((key) => roomsShield.cache.delete(key)));
};

/**
 * Coalesces & caches public hotel reviews for 60s.
 */
export const getReviewsCached = async (hotelId, loader) =>
    reviewsShield.getOrSet(`reviews:${hotelId}`, withPlainJson(loader), {
        ttlMs:       60_000,
        staleTtlMs:  0,
        beta:        0,
        timeoutMs:   8_000,
        clone:       true,
        shouldCache: (val) => Array.isArray(val?.reviews),
    });

/**
 * Invalidates cached reviews and AI review summary when reviews change for a hotel.
 */
export const invalidateHotelReviews = async (hotelId) => {
    if (!hotelId) return;
    const id = hotelId.toString();
    await Promise.all([
        reviewsShield.cache.delete(`reviews:${id}`),
        reviewSummaryShield.cache.delete(`summary:${id}`),
    ]);
};

/**
 * Coalesces & caches AI review summaries for 12 hours.
 */
export const getReviewSummaryCached = async (hotelId, loader) =>
    reviewSummaryShield.getOrSet(`summary:${hotelId}`, loader, {
        ttlMs:       12 * 60 * 60 * 1000,
        staleTtlMs:  0,
        beta:        0,
        timeoutMs:   15_000,
        clone:       true,
        shouldCache: (val) => Boolean(val?.summary),
    });

/**
 * Coalesces & caches NLP search parses for 5 minutes by normalized query string.
 */
export const getNlpSearchCached = async (query, loader) => {
    const normalized = String(query || '').trim().toLowerCase().replace(/\s+/g, ' ');
    return nlpSearchShield.getOrSet(`nlp:${serializeKey(normalized)}`, loader, {
        ttlMs:       5 * 60 * 1000,
        staleTtlMs:  0,
        beta:        0,
        timeoutMs:   15_000,
        clone:       true,
        shouldCache: (filters) => Boolean(filters && Object.keys(filters).length > 0),
    });
};

/**
 * Coalesces & briefly caches admin dashboard KPI aggregations for 20s.
 */
export const getAdminStatsCached = async (loader) =>
    adminStatsShield.getOrSet('admin:stats', withPlainJson(loader), {
        ttlMs:      20_000,
        staleTtlMs: 0,
        beta:       0,
        timeoutMs:  8_000,
        clone:      true,
    });

/**
 * Resets all shield caches — intended for test isolation.
 */
export const clearAllShields = () => {
    roomCacheKeys.clear();
    roomsShield.cache.clear();
    reviewsShield.cache.clear();
    reviewSummaryShield.cache.clear();
    nlpSearchShield.cache.clear();
    adminStatsShield.cache.clear();
};

export { serializeKey };
