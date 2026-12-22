// Pure helpers for automatic upload retries. Loaded as a plain script in the
// browser (window.DropFileRetry) and with require() by the tests.
(function (root) {
    'use strict';

    const MAX_AUTO_RETRIES = 5;
    const DEFAULT_WAIT_SECONDS = 10;
    const MAX_WAIT_SECONDS = 3600;

    // Only "come back later" answers are retried automatically.
    function shouldAutoRetry(status, retriesSoFar) {
        return (status === 429 || status === 503) && retriesSoFar < MAX_AUTO_RETRIES;
    }

    // Retry-After is either delta-seconds or an HTTP date.
    function parseRetryAfter(value, now = Date.now()) {
        const text = typeof value === 'string' ? value.trim() : '';
        let seconds = NaN;
        if (/^\d+$/.test(text)) seconds = Number(text);
        else if (text) seconds = Math.ceil((Date.parse(text) - now) / 1000);
        if (!Number.isFinite(seconds)) return DEFAULT_WAIT_SECONDS;
        return Math.min(MAX_WAIT_SECONDS, Math.max(1, seconds));
    }

    function formatWait(seconds) {
        const total = Math.max(0, Math.ceil(seconds));
        const minutes = Math.floor(total / 60);
        return minutes > 0 ? `${minutes} dk ${total % 60} sn` : `${total} sn`;
    }

    const api = { MAX_AUTO_RETRIES, shouldAutoRetry, parseRetryAfter, formatWait };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.DropFileRetry = api;
})(typeof window !== 'undefined' ? window : globalThis);
