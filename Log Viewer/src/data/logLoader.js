// ─── data/logLoader.js ────────────────────────────────────────────────────────
// Owns allEvents, SSE live streaming (with working reconnect!), one-shot fetch
// fallback, and saved-log management. Decoupled from tabs via explicit
// lifecycle callbacks.

import { setOriginRecord, snapshotRecordGems } from './recordEffects.js';
import { calcClient } from '../worker/calcClient.js';
import { openSaveLogModal } from '../core/shareModal.js';

export const POLL_MS = 50;
const SSE_FALLBACK_MS = 4000;
const DETAIL_CACHE_MAX = 64;

let allEvents = [];
let currentSavedLog = null;
let currentHubLog = null;
let currentLogName = 'Live';
let lastFetchCount = 0;
let pendingAutoClear = false;
let serverTotal = Infinity;
let backlogDone = false;
let autoClearOnRestart = (() => {
    try { return localStorage.getItem('autoClearOnRestart') === 'true'; } catch { return false; }
})();

let _fetching = false;
let _savedFetchAbort = null;
let _es = null;
let _esFallbackTimer = null;
let _esReconnectTimer = null;
let _sessionGen = 0;
let _inFlightBatches = 0;

// Small LRU cache for on-demand expanded Hit details fetched from worker
const _detailCache = new Map(); // origIndex -> fullEv
const _detailInFlight = new Map(); // origIndex -> Promise<fullEv>

// Load timing stats
let _loadT0 = 0, _parseMs = 0, _enrichMs = 0, _loadCount = 0;
let _loadFrames = 0, _loadBytes = 0, _loadLogged = false;

// Reset storm guard
let _metaResetCount = 0;
let _metaResetAt = 0;
let _metaResetBlockedAt = -1;

// Lifecycle hooks wired by main.js
const hooks = {
    onReset: null,
    onInitialBatch: null,
    onIncrementalBatch: null,
    onBacklogDone: null,
    onStatsChange: null,
    onHubLogChange: null,
};

export function setLoaderHooks(h) {
    Object.assign(hooks, h);
}

export function getAllEvents() { return allEvents; }
export function getEventByOrigIndex(oi) { return allEvents[oi]; }
export function isBacklogDone() { return backlogDone; }
export function getCurrentLogName() { return currentLogName; }
export function getCurrentSavedLog() { return currentSavedLog; }
export function getCurrentHubLog() { return currentHubLog; }
export function isAutoClearOn() { return autoClearOnRestart; }

export function clearEventDetailCache() {
    _detailCache.clear();
    _detailInFlight.clear();
}

export function getCachedEventDetail(oi) {
    const ev = _detailCache.get(oi);
    if (!ev) return null;
    // Refresh LRU position
    _detailCache.delete(oi);
    _detailCache.set(oi, ev);
    return ev;
}

export function fetchEventDetail(oi) {
    const cached = getCachedEventDetail(oi);
    if (cached) return Promise.resolve(cached);
    const existing = _detailInFlight.get(oi);
    if (existing) return existing;
    const gen = _sessionGen;
    const p = calcClient.getEventDetail(oi).then(fullEv => {
        _detailInFlight.delete(oi);
        if (gen !== _sessionGen || !fullEv) return null;
        if (_detailCache.size >= DETAIL_CACHE_MAX) {
            const oldestKey = _detailCache.keys().next().value;
            _detailCache.delete(oldestKey);
        }
        _detailCache.set(oi, fullEv);
        return fullEv;
    }).catch(err => {
        _detailInFlight.delete(oi);
        console.error('[logLoader] getEventDetail error:', err);
        return null;
    });
    _detailInFlight.set(oi, p);
    return p;
}

export function toggleAutoClear() {
    autoClearOnRestart = !autoClearOnRestart;
    try { localStorage.setItem('autoClearOnRestart', String(autoClearOnRestart)); } catch {}
    document.getElementById('autoClearBtn')?.classList.toggle('active', autoClearOnRestart);
    return autoClearOnRestart;
}

function resetLoadTiming() {
    _loadT0 = 0; _parseMs = 0; _enrichMs = 0; _loadCount = 0;
    _loadFrames = 0; _loadBytes = 0; _loadLogged = false;
}

function logLoadDone() {
    if (_loadLogged || !_loadT0 || !_loadCount) return;
    _loadLogged = true;
    console.log(`[LOG] initial backlog done: ${_loadCount} events, ${_loadFrames} frames, ${Math.round(_loadBytes / 1024)} KB - fetch+stream ${Math.round(performance.now() - _loadT0)} ms wall, parse ${Math.round(_parseMs)} ms, enrich ${Math.round(_enrichMs)} ms`);
}

export async function loadSavedLogsList() {
    try {
        const res = await fetch('/savedlogslist');
        const data = await res.json();
        const logs = (data.logs || []).sort((a, b) =>
            String(a).localeCompare(String(b), undefined, { sensitivity: 'base' })
        );
        const sel = document.getElementById('savedLogFilter');
        if (sel) {
            const prev = sel.value;
            while (sel.options.length > 1) sel.remove(1);
            logs.forEach(name => {
                const o = document.createElement('option');
                o.value = name;
                o.textContent = name;
                sel.appendChild(o);
            });
            if (prev && logs.includes(prev)) sel.value = prev;
        }
        return data;
    } catch (e) {
        console.error('Failed to load saved logs list', e);
        return { logs: [], uncompressed: [], uncompressedTotalBytes: 0 };
    }
}

export function resetClientState() {
    _sessionGen++;
    _inFlightBatches = 0;
    clearEventDetailCache();
    setOriginRecord(null);
    resetLoadTiming();
    allEvents = [];
    lastFetchCount = 0;
    backlogDone = false;
    if (hooks.onReset) hooks.onReset();
}

export async function onSavedLogChange() {
    pendingAutoClear = false;
    const val = document.getElementById('savedLogFilter')?.value || '';
    currentSavedLog = val || null;
    currentHubLog = null;
    currentLogName = currentSavedLog || 'Live';
    if (hooks.onHubLogChange) hooks.onHubLogChange(null);
    stopLiveUpdates();

    resetClientState();
    startLiveUpdates();
}

export async function saveLogAs(rawName) {
    if (currentHubLog) throw new Error('Return to a local log before saving.');
    const trimmed = String(rawName || '').trim();
    if (!trimmed) return false;
    pendingAutoClear = false;
    const request = overwrite => fetch('/savelog', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed, overwrite }),
    });
    let res = await request(false);
    let data = await res.json().catch(() => ({}));
    if (res.status === 409) {
        if (!confirm(`A saved log named "${data.name || trimmed}" already exists. Replace it?`)) return false;
        res = await request(true);
        data = await res.json().catch(() => ({}));
    }
    if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Unknown error');
    }
    await loadSavedLogsList();
    const sel = document.getElementById('savedLogFilter');
    if (sel) sel.value = data.name || trimmed;
    await onSavedLogChange();
    return true;
}

export function saveLog({ onShare = null } = {}) {
    if (currentHubLog) return;
    pendingAutoClear = false;
    openSaveLogModal({
        onSave: (name) => saveLogAs(name),
        onShare,
    });
}

export async function loadHubLog(meta, fileUrl) {
    pendingAutoClear = false;
    currentSavedLog = null;
    currentHubLog = meta;
    currentLogName = meta?.title || 'Hub Log';
    if (hooks.onHubLogChange) hooks.onHubLogChange(meta);
    stopLiveUpdates();
    resetClientState();

    const ac = new AbortController();
    _savedFetchAbort = ac;
    const gen = _sessionGen;
    resetLoadTiming();
    _loadT0 = performance.now();

    try {
        const res = await fetch(fileUrl, { cache: 'no-cache', signal: ac.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        if (gen !== _sessionGen) return false;
        if (!text) throw new Error('The shared log is empty.');
        await ingestCompactInWorker(text, true);
        return gen === _sessionGen;
    } catch (err) {
        if (err && err.name === 'AbortError') return false;
        console.error('Hub log fetch error', err);
        throw err;
    } finally {
        if (_savedFetchAbort === ac) _savedFetchAbort = null;
    }
}

export function clearFailedHubLog() {
    stopLiveUpdates();
    currentHubLog = null;
    currentLogName = 'Live';
    if (hooks.onHubLogChange) hooks.onHubLogChange(null);
    resetClientState();
}

export async function clearLog(skipConfirm = false) {
    if (currentHubLog) return;
    if (!skipConfirm && !confirm('Are you sure you want to clear the log?')) return;
    try {
        let url = '/clear';
        if (currentSavedLog) url += '?savedlog=' + encodeURIComponent(currentSavedLog);
        const res = await fetch(url, { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
            stopLiveUpdates();
            resetClientState();
            if (currentSavedLog) {
                loadSavedLogsList();
                currentSavedLog = null;
                currentLogName = 'Live';
            }
            startLiveUpdates();
        } else {
            alert('Clear failed');
        }
    } catch (e) {
        console.error(e);
        alert('Error clearing log');
    }
}

export async function lastRun() {
    if (currentHubLog) return;
    const resetIndices = [];
    for (let i = 0; i < allEvents.length; i++) {
        if (allEvents[i].Type === 'Reset') resetIndices.push(i);
    }
    if (resetIndices.length === 0) { alert('No reset event found'); return; }
    const lastReset = resetIndices[resetIndices.length - 1];
    let cutIdx;
    if (lastReset < allEvents.length - 1) {
        cutIdx = lastReset;
    } else {
        if (resetIndices.length < 2) { alert('No previous reset event to cut at'); return; }
        cutIdx = resetIndices[resetIndices.length - 2];
    }
    const origIndex = allEvents[cutIdx]._origIndex;
    try {
        const res = await fetch('/cutlog?offset=' + origIndex, { method: 'POST' });
        const data = await res.json();
        if (data.ok) {
            stopLiveUpdates();
            resetClientState();
            startLiveUpdates();
        } else {
            alert('Cut failed: ' + (data.error || 'Unknown error'));
        }
    } catch (e) {
        console.error(e);
        alert('Error cutting log');
    }
}

export function stopLiveUpdates() {
    if (_savedFetchAbort) { try { _savedFetchAbort.abort(); } catch {} _savedFetchAbort = null; }
    if (_es) { try { _es.close(); } catch {} _es = null; }
    if (_esFallbackTimer) { clearTimeout(_esFallbackTimer); _esFallbackTimer = null; }
    if (_esReconnectTimer) { clearTimeout(_esReconnectTimer); _esReconnectTimer = null; }
}

export function startLiveUpdates() {
    if (location.protocol === 'file:') return;
    stopLiveUpdates();

    if (currentSavedLog) {
        loadSavedLogOneShot(currentSavedLog);
        return;
    }

    backlogDone = lastFetchCount > 0;
    serverTotal = Infinity;
    if (lastFetchCount === 0 && !_loadT0) { resetLoadTiming(); _loadT0 = performance.now(); }

    const params = ['after=' + lastFetchCount];
    const newEs = new EventSource('/events?' + params.join('&'));
    _es = newEs;

    newEs.onopen = () => {
        if (newEs !== _es) return;
        if (_esFallbackTimer) { clearTimeout(_esFallbackTimer); _esFallbackTimer = null; }
    };
    newEs.addEventListener('log', e => {
        if (newEs !== _es || !e.data) return;
        ingestTextInWorker(e.data, false);
    });
    newEs.addEventListener('meta', e => {
        if (newEs !== _es || !e.data) return;
        try { handleMeta(JSON.parse(e.data)); }
        catch (err) { console.error('SSE meta parse error', err); }
    });
    newEs.onerror = () => {
        if (newEs !== _es) return;
        try { newEs.close(); } catch {}
        _es = null;
        // Fixed reconnect: previously checked `if (newEs === _es)` after setting `_es = null` (always false!).
        _esReconnectTimer = setTimeout(() => {
            _esReconnectTimer = null;
            if (_es === null) startLiveUpdates();
        }, 3000);
    };

    if (lastFetchCount === 0) {
        _esFallbackTimer = setTimeout(() => {
            if (allEvents.length === 0) fetchLog(false);
        }, SSE_FALLBACK_MS);
    }
}

function maybeFinishBacklog() {
    if (backlogDone || _inFlightBatches > 0) return;
    if (serverTotal !== Infinity && lastFetchCount >= serverTotal) {
        backlogDone = true;
        logLoadDone();
        if (hooks.onStatsChange) hooks.onStatsChange();
        if (hooks.onBacklogDone) hooks.onBacklogDone();
    }
}

async function loadSavedLogOneShot(savedName) {
    if (_savedFetchAbort) { try { _savedFetchAbort.abort(); } catch {} }
    const ac = new AbortController();
    _savedFetchAbort = ac;
    const gen = _sessionGen;
    if (lastFetchCount === 0 && !_loadT0) { resetLoadTiming(); _loadT0 = performance.now(); }
    try {
        const res = await fetch('/api/log?savedlog=' + encodeURIComponent(savedName), {
            cache: 'no-cache',
            signal: ac.signal,
        });
        if (!res.ok || gen !== _sessionGen) return;
        const ct = res.headers.get('Content-Type') || '';
        const text = await res.text();
        if (gen !== _sessionGen || !text) {
            backlogDone = true;
            if (hooks.onStatsChange) hooks.onStatsChange();
            if (hooks.onBacklogDone) hooks.onBacklogDone();
            return;
        }
        if (ct.includes('application/json')) {
            await ingestCompactInWorker(text);
        } else {
            // Legacy .txt NDJSON saved log: /api/log caps each response at
            // kMaxEventsPerSseBatch (10,000 lines), so paginate until EOF.
            let chunk = text;
            while (chunk && gen === _sessionGen) {
                const before = lastFetchCount;
                await ingestTextInWorker(chunk, false);
                if (gen !== _sessionGen || lastFetchCount === before) break;
                const nextRes = await fetch(
                    '/api/log?savedlog=' + encodeURIComponent(savedName) + '&after=' + lastFetchCount,
                    { cache: 'no-cache', signal: ac.signal }
                );
                if (!nextRes.ok || gen !== _sessionGen) break;
                chunk = await nextRes.text();
            }
            if (gen === _sessionGen && !backlogDone) {
                serverTotal = lastFetchCount;
                backlogDone = true;
                logLoadDone();
                if (hooks.onStatsChange) hooks.onStatsChange();
                if (hooks.onBacklogDone) hooks.onBacklogDone();
            }
        }
    } catch (err) {
        if (err && err.name === 'AbortError') return;
        console.error('Saved log fetch error', err);
    } finally {
        if (_savedFetchAbort === ac) _savedFetchAbort = null;
    }
}

async function ingestCompactInWorker(text, propagateError = false) {
    if (!text) return;
    const gen = _sessionGen;
    _inFlightBatches++;
    try {
        const res = await calcClient.ingestCompactLog(text);
        if (gen !== _sessionGen || !res) return;

        if (_loadT0) {
            _parseMs += res.parseMs || 0;
            _enrichMs += res.enrichMs || 0;
            _loadCount += res.count || 0;
            _loadFrames++;
            _loadBytes += text.length;
        }

        if (res.originRecord) {
            setOriginRecord(res.originRecord);
            snapshotRecordGems(res.originRecord);
        }

        const newEvents = res.summaries || [];
        lastFetchCount = res.count || 0;
        serverTotal = lastFetchCount;
        for (let i = 0; i < newEvents.length; i++) allEvents.push(newEvents[i]);
        if (newEvents.length > 0 && hooks.onInitialBatch) hooks.onInitialBatch(newEvents);

        backlogDone = true;
        logLoadDone();
        if (hooks.onStatsChange) hooks.onStatsChange();
        if (hooks.onBacklogDone) hooks.onBacklogDone();
    } catch (err) {
        console.error('Compact log ingest error', err);
        if (propagateError) throw err;
    } finally {
        if (gen === _sessionGen) _inFlightBatches = Math.max(0, _inFlightBatches - 1);
    }
}

async function ingestTextInWorker(text, forceBacklogDone) {
    if (!text) return;
    if (lastFetchCount === 0 && !_loadT0) { resetLoadTiming(); _loadT0 = performance.now(); }
    const gen = _sessionGen;
    _inFlightBatches++;
    try {
        const res = await calcClient.ingestRawBatch(text);
        if (gen !== _sessionGen || !res) return;

        if (_loadT0) {
            _parseMs += res.parseMs || 0;
            _enrichMs += res.enrichMs || 0;
            _loadCount += res.count || 0;
            _loadFrames++;
            _loadBytes += text.length;
            if (!backlogDone && res.count > 0) {
                console.log(`[LOG] frame ${_loadFrames}: ${res.count} events, ${Math.round(text.length / 1024)} KB (t=+${((performance.now() - _loadT0) / 1000).toFixed(2)} s)`);
            }
        }

        if (res.originRecord) {
            setOriginRecord(res.originRecord);
            snapshotRecordGems(res.originRecord);
        }

        const newEvents = res.summaries || [];
        const count = res.count || 0;
        const wasEmpty = lastFetchCount === 0;
        lastFetchCount += count;

        if (wasEmpty) {
            if (newEvents.length > 0) {
                for (let i = 0; i < newEvents.length; i++) allEvents.push(newEvents[i]);
                if (hooks.onInitialBatch) hooks.onInitialBatch(newEvents);
            }
        } else if (newEvents.length > 0) {
            for (let i = 0; i < newEvents.length; i++) allEvents.push(newEvents[i]);
            if (backlogDone) {
                if (autoClearOnRestart && !currentSavedLog && res.hasReset) {
                    pendingAutoClear = true;
                } else if (pendingAutoClear && newEvents.length > 0) {
                    pendingAutoClear = false;
                    clearLog(true);
                    return;
                }
            }
            if (hooks.onIncrementalBatch) hooks.onIncrementalBatch(newEvents);
        }

        if (forceBacklogDone && !backlogDone) {
            backlogDone = true;
            logLoadDone();
            if (hooks.onStatsChange) hooks.onStatsChange();
            if (hooks.onBacklogDone) hooks.onBacklogDone();
        }
    } catch (err) {
        console.error('Worker NDJSON ingest error', err);
    } finally {
        if (gen === _sessionGen) {
            _inFlightBatches = Math.max(0, _inFlightBatches - 1);
            maybeFinishBacklog();
        }
    }
}

function handleMeta(data) {
    const t = data && data.total;
    if (t == null) return;
    serverTotal = t;
    if (!backlogDone && _inFlightBatches === 0 && t === lastFetchCount) {
        backlogDone = true;
        if (hooks.onStatsChange) hooks.onStatsChange();
        if (hooks.onBacklogDone) hooks.onBacklogDone();
    }
    if (t < lastFetchCount) {
        const now = performance.now();
        if (_metaResetBlockedAt >= 0 && t !== _metaResetBlockedAt) {
            _metaResetBlockedAt = -1;
            _metaResetCount = 0;
        }
        if (now - _metaResetAt > 10000) _metaResetCount = 0;
        _metaResetAt = now;
        if (++_metaResetCount > 3) {
            if (_metaResetBlockedAt < 0) {
                _metaResetBlockedAt = t;
                console.warn('[LOG] server total', t, '< parsed', lastFetchCount,
                    '- resync suppressed after 3 attempts (stale server index?)');
            }
            return;
        }
        resetClientState();
        stopLiveUpdates();
        startLiveUpdates();
    }
}

export async function fetchLog(incremental = false) {
    if (_fetching) return;
    _fetching = true;
    try {
        let url = '/api/log';
        const params = [];
        if (currentSavedLog) params.push('savedlog=' + encodeURIComponent(currentSavedLog));
        if (incremental && lastFetchCount > 0) params.push('after=' + lastFetchCount);
        params.push('_=' + Date.now());
        url += '?' + params.join('&');

        if (!incremental && lastFetchCount === 0 && !_loadT0) { resetLoadTiming(); _loadT0 = performance.now(); }
        const t = allEvents.length;
        const res = await fetch(url, { cache: 'no-cache' });
        if (!res.ok) { console.error('fetch error', res.status, url); return; }
        const text = await res.text();
        if (allEvents.length !== t) return;

        await ingestTextInWorker(text, !incremental);
    } catch (err) {
        console.error('fetch error', err);
    } finally {
        _fetching = false;
    }
}
