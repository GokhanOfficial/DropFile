'use strict';

/**
 * Watches an upload body and calls `onStall(reason)` once when the client is
 * idle for `idleMs` ("idle") or averages less than `minBytesPerSec` over
 * `windowMs` ("slow"). A long overall request timeout is only safe with this:
 * otherwise a trickling client could hold an upload slot for all of it.
 *
 * Time during which *we* are not reading (`isBackpressured()`, i.e. the
 * storage service is slow) is never charged to the client.
 *
 * Returns a function that stops the watch.
 */
function watchUpload(req, { idleMs, minBytesPerSec, windowMs, isBackpressured, onStall }) {
    const tickMs = Math.min(1000, Math.max(10, Math.floor(Math.min(idleMs, windowMs) / 10)));
    let lastTick = performance.now();
    let receivedSinceTick = 0;
    let idleFor = 0;
    let windowElapsed = 0;
    let windowBytes = 0;

    const onData = (chunk) => { receivedSinceTick += chunk.length; };
    const stop = () => {
        clearInterval(timer);
        req.removeListener('data', onData);
        req.removeListener('end', stop);
    };
    const stall = (reason) => {
        stop();
        onStall(reason);
    };

    const timer = setInterval(() => {
        const now = performance.now();
        const elapsed = now - lastTick;
        lastTick = now;
        const received = receivedSinceTick;
        receivedSinceTick = 0;
        windowBytes += received;

        if (isBackpressured()) {
            idleFor = 0;
            return;
        }
        idleFor = received > 0 ? 0 : idleFor + elapsed;
        if (idleFor >= idleMs) return stall('idle');

        windowElapsed += elapsed;
        if (windowElapsed >= windowMs) {
            if (windowBytes < minBytesPerSec * (windowElapsed / 1000)) return stall('slow');
            windowElapsed = 0;
            windowBytes = 0;
        }
    }, tickMs);
    timer.unref();

    req.on('data', onData);
    req.on('end', stop);
    return stop;
}

module.exports = { watchUpload };
