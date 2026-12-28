// ─── worker/calcClient.js ─────────────────────────────────────────────────────
// Clean async RPC client for calcWorker.js with channel-based latest-wins
// superseding: if a newer request on the same channel (e.g. 'totals', 'ei',
// 'emblems', 'deltas', 'analytics', 'critDist') is issued before an older one
// resolves, the older promise resolves to null so callers can cleanly bail out.

import { exportTablesForWorker } from '../data/tables.js';
import { auditCompactLog } from '../data/logAudit.js';

let worker = null;
let nextId = 1;
const pending = new Map();      // id -> { resolve, reject, channel, seq }
const channelSeq = new Map();   // channel -> latest seq

function ensureWorker() {
    if (worker) return worker;
    worker = new Worker(new URL('./calcWorker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
        const { id, ok, result, error } = e.data;
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        if (entry.channel && channelSeq.get(entry.channel) !== entry.seq) {
            entry.resolve(null);
            return;
        }
        if (ok) entry.resolve(result);
        else entry.reject(new Error(error || 'Worker computation failed'));
    };
    worker.onerror = (err) => {
        console.error('[calcWorker] error:', err.message || err);
        for (const [, entry] of pending) {
            entry.reject(new Error(err.message || 'Worker error'));
        }
        pending.clear();
        worker = null;
    };
    return worker;
}

function post(type, payload, channel = null, transfer = null) {
    const w = ensureWorker();
    const id = nextId++;
    let seq = 0;
    if (channel) {
        seq = (channelSeq.get(channel) || 0) + 1;
        channelSeq.set(channel, seq);
    }
    return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, channel, seq });
        if (transfer && transfer.length) w.postMessage({ id, type, payload, channel, seq }, transfer);
        else w.postMessage({ id, type, payload, channel, seq });
    });
}

// Strip non-cloneable or redundant parent references on Hit events so
// structured clone does not duplicate Record objects across thousands of hits.
function stripHitForWorker(ev) {
    if (!ev || ev._recordRef === undefined) return ev;
    const copy = { ...ev };
    delete copy._recordRef;
    return copy;
}

// Strip any cached arrays/objects we don't need duplicated on Records?
// Records are few (1–2 per run) and plain JSON objects + _recordId, so cloning
// them directly is tiny (~5 KB) and preserves _origGems / _emblemDelta.
function stripRecordForWorker(rec) {
    if (!rec) return null;
    const copy = { ...rec };
    delete copy._emblemRowsCache;
    return copy;
}

export const calcClient = {
    initTables() {
        return post('INIT_TABLES', exportTablesForWorker());
    },

    reset() {
        // Bump all compute channels so any in-flight work before reset is ignored,
        // and tell the worker to cooperatively cancel any in-flight job.
        for (const ch of channelSeq.keys()) {
            const seq = (channelSeq.get(ch) || 0) + 1;
            channelSeq.set(ch, seq);
            if (worker) worker.postMessage({ type: 'CANCEL_CHANNEL', payload: { channel: ch, seq } });
        }
        return post('RESET', {});
    },

    ingestRawBatch(text) {
        return post('INGEST_RAW_BATCH', { text });
    },

    ingestCompactLog(text) {
        return post('INGEST_COMPACT_LOG', { text });
    },

    getEventDetail(origIndex) {
        return post('GET_EVENT_DETAIL', { origIndex });
    },

    computeRowFields(origIndices) {
        const arr = new Int32Array(origIndices.length);
        for (let i = 0; i < origIndices.length; i++) arr[i] = origIndices[i];
        return post('COMPUTE_ROW_FIELDS', { origIndices: arr }, 'rowFields', [arr.buffer]);
    },

    computeBuffPick(opts) {
        return post('COMPUTE_BUFF_PICK', opts, 'buffPick');
    },

    computeBuffChart(opts) {
        return post('COMPUTE_BUFF_CHART', opts, 'buffChart');
    },

    setRecord(record, isOrigin = false) {
        return post('SET_RECORD', { record: stripRecordForWorker(record), isOrigin });
    },

    updateRecord(record, isOrigin = false) {
        return post('UPDATE_RECORD', { record: stripRecordForWorker(record), isOrigin });
    },

    appendHits(hits) {
        if (!hits || !hits.length) return Promise.resolve({ ok: true, count: 0 });
        const stripped = new Array(hits.length);
        for (let i = 0; i < hits.length; i++) stripped[i] = stripHitForWorker(hits[i]);
        return post('APPEND_HITS', { hits: stripped });
    },

    setFiltered(filteredHits) {
        const origIndices = new Int32Array(filteredHits.length);
        for (let i = 0; i < filteredHits.length; i++) {
            origIndices[i] = filteredHits[i]._origIndex;
        }
        return post('SET_FILTERED', { origIndices }, null, [origIndices.buffer]);
    },

    syncState(stateSnapshot, changeKeys = null) {
        const keys = changeKeys ? [...changeKeys] : null;
        return post('SYNC_STATE', { state: stateSnapshot, changeKeys: keys });
    },

    computeTotals() {
        return post('COMPUTE_TOTALS', {}, 'totals');
    },

    computePotStepValues(pots, directions) {
        return post('COMPUTE_POT_STEP_VALUES', { pots, directions }, 'potStepValues');
    },

    computeCharDeltas(opts) {
        return post('COMPUTE_CHAR_DELTAS', opts, 'deltas');
    },

    computeEmblemGain() {
        return post('COMPUTE_EMBLEM_GAIN', {}, 'emblemGain');
    },

    computeCharGainsAll() {
        return post('COMPUTE_CHAR_GAINS_ALL', {}, 'charGainsAll');
    },

    computeEffectImpact(groupEffectKeys) {
        return post('COMPUTE_EFFECT_IMPACT', { groupEffectKeys }, 'ei');
    },

    computeHypotheticalDisc(spec) {
        return post('COMPUTE_HYPOTHETICAL_DISC', spec, 'hypoDisc');
    },

    computeDiscsTab(opts) {
        return post('COMPUTE_DISCS_TAB', opts, 'discs');
    },

    computeEmblems(baseSel) {
        return post('COMPUTE_EMBLEMS', { baseSel }, 'emblems');
    },

    refreshEmblemsBase(baseSel) {
        return post('REFRESH_EMBLEMS_BASE', { baseSel }, 'emblems');
    },

    computeAnalyticsHits() {
        return post('COMPUTE_ANALYTICS_HITS', {}, 'analytics');
    },

    computeCritDist(charFilter) {
        return post('COMPUTE_CRIT_DIST', { charFilter }, 'critDist');
    },

    cancelChannel(channel) {
        const seq = (channelSeq.get(channel) || 0) + 1;
        channelSeq.set(channel, seq);
        // Notify the worker so cooperative computations (Discs tab) can abort.
        if (worker) worker.postMessage({ type: 'CANCEL_CHANNEL', payload: { channel, seq } });
    },
};

export function createCharGainsSession() {
    const w = new Worker(new URL('./calcWorker.js', import.meta.url), { type: 'module' });
    let seq = 1;
    const inflight = new Map();
    w.onmessage = (e) => {
        const { id, ok, result, error } = e.data;
        const p = inflight.get(id);
        if (!p) return;
        inflight.delete(id);
        if (ok) p.resolve(result);
        else p.reject(new Error(error || 'Worker computation failed'));
    };
    w.onerror = (err) => {
        for (const [, p] of inflight) p.reject(new Error(err.message || 'Worker error'));
        inflight.clear();
    };
    const call = (type, payload) => new Promise((resolve, reject) => {
        const id = seq++;
        inflight.set(id, { resolve, reject });
        w.postMessage({ id, type, payload });
    });

    let initDone = false;
    return {
        async computeFromText(text, recordEdits = null) {
            if (!initDone) {
                await call('INIT_TABLES', exportTablesForWorker());
                initDone = true;
            }
            const audit = auditCompactLog(JSON.parse(text));
            await call('RESET', {});
            await call('INGEST_COMPACT_LOG', { text });
            const gains = await call('COMPUTE_CHAR_GAINS_ALL', { recordEdits });
            return { ...(gains || {}), audit };
        },
        async computeFromBlob(blob, recordEdits = null) {
            if (typeof DecompressionStream !== 'function')
                throw new Error('This browser cannot decompress logs for contribution calculation.');
            const text = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();
            return this.computeFromText(text, recordEdits);
        },
        close() {
            w.terminate();
            inflight.clear();
        },
    };
}
