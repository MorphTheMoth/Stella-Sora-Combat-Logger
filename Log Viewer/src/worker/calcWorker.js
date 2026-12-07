// ─── worker/calcWorker.js ─────────────────────────────────────────────────────
// Module Web Worker executing all full-log damage, simulation, Effect Impact,
// Emblems Comparison, Analytics, and Monte Carlo calculations off the main
// thread. Uses the exact same pure src/engine/* modules as main-thread row
// rendering (zero duplicated math, zero chunked-yield boilerplate).

import { parseTimeToMs, isPlayerHit } from '../core/utils.js';
import { levelMap, hydrateTablesFromWorker, replaceLevelMap } from '../data/tables.js';
import {
    getOriginRecord,
    setOriginRecord,
    getRecordStampVersion,
    invalidateRecordEmblemRows,
    recomputeRecordEmblemDelta,
    restampRecordEffects,
} from '../data/recordEffects.js';
import { enrichEvent, resetRecordIdSeq } from '../data/eventEnricher.js';
import {
    createCalcState,
    resetCalcState,
    applyCalcStateSnapshot,
    invalidateRecordSig,
} from '../engine/state.js';
import { dcEnsureHitLevels } from '../engine/levelTables.js';
import { dcCollectAttrFixEffects, dcHitCharName } from '../engine/damage.js';
import { createSharedBaselineCache } from '../engine/analytic.js';
import {
    createHitCalcCache,
    computeTotalsPass,
    computeAnalyticsHits,
    computeCharDeltas,
} from '../engine/simulations.js';
import { createEiComputeSession } from '../engine/effectImpact.js';
import { ecComputeBase, ecRefreshPinnedBase, ecComputeAllTables } from '../engine/emblems.js';
import { computeCritDist } from '../engine/critDist.js';
import { createBuffPresenceSession } from '../engine/analyticsBuffs.js';

const ctx = createCalcState();
const hitCache = createHitCalcCache();
const sharedBase = createSharedBaselineCache();
const eiSession = createEiComputeSession();
const buffSession = createBuffPresenceSession();

const recordsById = new Map(); // recordId -> rec
const hitsByOrig = new Map();  // _origIndex -> ev
let allEvents = [];            // full enriched events (owned exclusively by worker!)
let allHits = [];
let filteredHits = [];
let filteredVersion = 0;

let collectedCache = { key: null, rows: null };
let ecBase = null;
let ecBaseSig = null;

function summarizeEvent(ev) {
    if (ev.Type === 'Hit') {
        const hc = ev.HitConfig;
        const dp = ev.DamageParams;
        return {
            _origIndex: ev._origIndex,
            _recordId: ev._recordId,
            _isSummary: true,
            Type: 'Hit',
            Time: ev.Time,
            SnapshotAt: ev.SnapshotAt,
            Attacker: ev.Attacker,
            AttackerDisplay: ev.AttackerDisplay,
            Defender: ev.Defender,
            DefenderDisplay: ev.DefenderDisplay,
            source: ev.source,
            HitConfig: hc ? {
                hitDamageId: hc.hitDamageId,
                skillId: hc.skillId,
                skillTitle: hc.skillTitle,
                hitNum: hc.hitNum,
                charName: hc.charName,
                damageType: hc.damageType,
                elementType: hc.elementType,
                sourceType: hc.sourceType,
                energyCharge: hc.energyCharge,
                levelTypeData: hc.levelTypeData,
                levelData: hc.levelData,
                mainOrSupport: hc.mainOrSupport,
                damageBonusType: hc.damageBonusType,
            } : null,
            DamageParams: dp ? {
                finalDamage: dp.finalDamage,
                skillPercentAmend: dp.skillPercentAmend,
                skillLevel: dp.skillLevel,
                isCrit: dp.isCrit,
                envAmendRatio: dp.envAmendRatio,
            } : null,
        };
    }
    if (ev.Type === 'Record' || ev.Type === 'Origin') {
        const copy = { ...ev };
        delete copy._emblemRowsCache;
        return copy;
    }
    return ev;
}

function cloneEventDetail(ev) {
    if (!ev) return null;
    const copy = { ...ev };
    delete copy._recordRef;
    delete copy._aPacked;
    delete copy._dPacked;
    delete copy._wbaRow;
    delete copy._levelSig;
    delete copy._emblemRowsCache;
    return copy;
}

function stripFieldsForRow(f) {
    return {
        multiplier: f.multiplier,
        baseAtk: f.baseAtk,
        atkPct: f.atkPct,
        atkAbs: f.atkAbs,
        baseAttr: f.baseAttr,
        elemPct: f.elemPct,
        elemTakenPct: f.elemTakenPct,
        dmgTypePct: f.dmgTypePct,
        dmgTypeTakenPct: f.dmgTypeTakenPct,
        critRate: f.critRate,
        critDmg: f.critDmg,
        pen: f.pen,
        res: f.res,
        penRes: f.penRes,
        effectiveDef: f.effectiveDef,
        defAmend: f.defAmend,
        envAmend: f.envAmend,
        skillIntensity: f.skillIntensity,
        isCrit: f.isCrit,
        finalDamage: f.finalDamage,
        _potentialsDisabled: !!f._potentialsDisabled,
    };
}

function getCollectedEffects() {
    const key = `${filteredVersion}|${ctx.levelStateVersion}|${ctx.recordStampVersion}`;
    if (collectedCache.key === key && collectedCache.rows) return collectedCache.rows;
    const rows = dcCollectAttrFixEffects(ctx, filteredHits);
    collectedCache = { key, rows };
    return rows;
}

function currentEcBaseSig() {
    return `${filteredVersion}|${ctx.stateVersion}|${ctx.levelStateVersion}|${ctx.recordStampVersion}|`
        + `${[...ctx.disabled].sort().join(',')}|${[...ctx.effectsDisabled].sort().join(',')}`;
}

function deserializeKeyMap(entries) {
    const m = new Map();
    if (!entries) return m;
    for (const [k, vals] of entries) {
        m.set(k, new Set(vals));
    }
    return m;
}

function deserializePrevMap(entries) {
    const m = new Map();
    if (!entries) return m;
    for (const [k, v] of entries) m.set(k, v);
    return m;
}

function handleMessage(type, payload) {
    switch (type) {
        case 'INIT_TABLES': {
            hydrateTablesFromWorker(payload);
            hitCache.reset();
            sharedBase.reset();
            collectedCache.key = null;
            ecBase = null;
            return { ok: true };
        }

        case 'SET_LEVEL_MAP': {
            replaceLevelMap(payload.levelMap || []);
            hitCache.reset();
            sharedBase.reset();
            collectedCache.key = null;
            ecBase = null;
            return { ok: true };
        }

        case 'RESET': {
            resetCalcState(ctx);
            setOriginRecord(null);
            resetRecordIdSeq();
            recordsById.clear();
            hitsByOrig.clear();
            allEvents = [];
            allHits = [];
            filteredHits = [];
            filteredVersion++;
            hitCache.reset();
            sharedBase.reset();
            buffSession.reset();
            collectedCache = { key: null, rows: null };
            ecBase = null;
            ecBaseSig = null;
            return { ok: true };
        }

        case 'INGEST_RAW_BATCH': {
            const text = payload.text || '';
            const t0 = performance.now();
            const parsed = [];
            let count = 0;
            if (text) {
                const lines = text.split('\n');
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    if (!line || line[0] === '=') continue;
                    count++;
                    try { parsed.push(JSON.parse(line)); } catch {}
                }
            }
            const t1 = performance.now();

            const prevLmSize = levelMap.size;
            const prevOrigin = getOriginRecord();
            const startIdx = allEvents.length;
            const summaries = new Array(parsed.length);
            let hasReset = false;

            for (let i = 0; i < parsed.length; i++) {
                const ev = parsed[i];
                ev._origIndex = startIdx + i;
                enrichEvent(ev);
                allEvents.push(ev);
                if (ev.Type === 'Record' || ev.Type === 'Origin') {
                    if (ev._recordId != null) recordsById.set(ev._recordId, ev);
                    ctx.originRecord = getOriginRecord();
                    ecBase = null;
                    collectedCache.key = null;
                } else if (ev.Type === 'Hit') {
                    hitsByOrig.set(ev._origIndex, ev);
                    allHits.push(ev);
                } else if (ev.Type === 'Reset') {
                    hasReset = true;
                }
                summaries[i] = summarizeEvent(ev);
            }
            const t2 = performance.now();

            let seededLevelMap = null;
            if (levelMap.size > prevLmSize) {
                // Only send newly seeded entries back (rare: legacy logs only)
                seededLevelMap = [...levelMap.entries()].slice(prevLmSize);
            }
            const curOrigin = getOriginRecord();
            const originChanged = curOrigin && curOrigin !== prevOrigin;
            let originRecord = null;
            if (originChanged) {
                originRecord = { ...curOrigin };
                delete originRecord._emblemRowsCache;
            }
            return {
                summaries,
                count,
                hasReset,
                originRecord,
                seededLevelMap,
                parseMs: t1 - t0,
                enrichMs: t2 - t1,
            };
        }

        case 'GET_EVENT_DETAIL': {
            const ev = allEvents[payload.origIndex];
            return cloneEventDetail(ev);
        }

        case 'COMPUTE_ROW_FIELDS': {
            const indices = payload.origIndices || [];
            const rows = [];
            for (let i = 0; i < indices.length; i++) {
                const oi = indices[i];
                const ev = hitsByOrig.get(oi);
                if (!ev) continue;
                const c = hitCache.get(ctx, ev);
                rows.push({ origIndex: oi, f: stripFieldsForRow(c.f), d: c.d });
            }
            return { stateVersion: ctx.stateVersion, recordStampVersion: ctx.recordStampVersion, rows };
        }

        case 'COMPUTE_BUFF_PICK': {
            return buffSession.computePick(filteredHits, payload);
        }

        case 'COMPUTE_BUFF_CHART': {
            return buffSession.computeChart(filteredHits, filteredVersion * 1024 + (ctx.recordStampVersion & 1023), payload);
        }

        case 'SET_RECORD': {
            const { record, isOrigin } = payload;
            if (record && record._recordId != null) {
                recordsById.set(record._recordId, record);
            }
            if (isOrigin) {
                setOriginRecord(record || null);
                ctx.originRecord = record || null;
                ecBase = null;
                collectedCache.key = null;
            }
            return { ok: true };
        }

        case 'UPDATE_RECORD': {
            const { record, isOrigin } = payload;
            if (!record) return { ok: true };
            if (record._recordId != null) recordsById.set(record._recordId, record);
            if (isOrigin || (ctx.originRecord && ctx.originRecord._recordId === record._recordId)) {
                setOriginRecord(record);
                ctx.originRecord = record;
            }
            invalidateRecordEmblemRows(record);
            recomputeRecordEmblemDelta(record);
            invalidateRecordSig(ctx, record);
            // Re-link worker hits to the updated record object and restamp in place
            for (let i = 0; i < allHits.length; i++) {
                const ev = allHits[i];
                if (ev._recordId === record._recordId) ev._recordRef = record;
            }
            restampRecordEffects(allHits, record);
            ctx.recordStampVersion = Math.max(ctx.recordStampVersion, getRecordStampVersion());
            hitCache.reset();
            sharedBase.reset();
            collectedCache.key = null;
            ecBase = null;
            return { ok: true, stampVersion: ctx.recordStampVersion, collectedEffects: getCollectedEffects() };
        }

        case 'APPEND_HITS': {
            const { hits } = payload;
            if (hits && hits.length) {
                for (let i = 0; i < hits.length; i++) {
                    const ev = hits[i];
                    if (ev._recordId != null) {
                        ev._recordRef = recordsById.get(ev._recordId) || null;
                    }
                    hitsByOrig.set(ev._origIndex, ev);
                    allHits.push(ev);
                }
            }
            return { ok: true, count: allHits.length };
        }

        case 'SET_FILTERED': {
            const { origIndices } = payload;
            const next = new Array(origIndices.length);
            let n = 0;
            for (let i = 0; i < origIndices.length; i++) {
                const ev = hitsByOrig.get(origIndices[i]);
                if (ev) next[n++] = ev;
            }
            next.length = n;
            filteredHits = next;
            filteredVersion++;
            collectedCache.key = null;
            ecBase = null;
            sharedBase.noteChange(null);
            if (filteredHits.length) dcEnsureHitLevels(ctx, filteredHits);
            return { ok: true, count: filteredHits.length, collectedEffects: getCollectedEffects() };
        }

        case 'SYNC_STATE': {
            const { state, changeKeys } = payload;
            applyCalcStateSnapshot(ctx, state);
            ctx.recordStampVersion = Math.max(ctx.recordStampVersion, getRecordStampVersion());
            sharedBase.noteChange(changeKeys && changeKeys.length ? new Set(changeKeys) : null);
            collectedCache.key = null;
            ecBase = null;
            return { ok: true };
        }

        case 'COMPUTE_TOTALS': {
            return computeTotalsPass(ctx, filteredHits, hitCache, parseTimeToMs);
        }

        case 'COMPUTE_CHAR_DELTAS': {
            const collectedEffects = getCollectedEffects();
            const opts = {
                charList: payload.charList || [],
                charEffectKeysMap: deserializeKeyMap(payload.charEffectKeys),
                groupEffectKeysMap: deserializeKeyMap(payload.groupEffectKeys),
                potsMaxState: {
                    active: !!payload.potsMaxActive,
                    prev: deserializePrevMap(payload.potsMaxPrev),
                },
                potsAllState: {
                    active: !!payload.potsAllActive,
                    prev: deserializePrevMap(payload.potsAllPrev),
                },
                quickToggleSpecs: payload.quickToggleSpecs || [],
            };
            return computeCharDeltas(ctx, filteredHits, hitCache, sharedBase, collectedEffects, opts);
        }

        case 'COMPUTE_EFFECT_IMPACT': {
            const collectedEffects = getCollectedEffects();
            const groupEffectKeysMap = deserializeKeyMap(payload.groupEffectKeys);
            return eiSession.computeAll(ctx, filteredHits, hitCache, sharedBase, collectedEffects, groupEffectKeysMap);
        }

        case 'COMPUTE_EMBLEMS': {
            const baseSel = payload.baseSel || {};
            const sig = currentEcBaseSig();
            if (!ecBase || ecBaseSig !== sig) {
                ecBase = ecComputeBase(ctx, filteredHits, baseSel);
                ecBaseSig = sig;
            } else {
                ecRefreshPinnedBase(ctx, ecBase, baseSel);
            }
            return ecComputeAllTables(ctx, ecBase, baseSel);
        }

        case 'REFRESH_EMBLEMS_BASE': {
            const baseSel = payload.baseSel || {};
            const sig = currentEcBaseSig();
            if (!ecBase || ecBaseSig !== sig) {
                ecBase = ecComputeBase(ctx, filteredHits, baseSel);
                ecBaseSig = sig;
            } else {
                ecRefreshPinnedBase(ctx, ecBase, baseSel);
            }
            return ecComputeAllTables(ctx, ecBase, baseSel);
        }

        case 'COMPUTE_ANALYTICS_HITS': {
            return computeAnalyticsHits(ctx, filteredHits, hitCache);
        }

        case 'COMPUTE_CRIT_DIST': {
            const charFilter = payload.charFilter || '';
            const samples = [];
            for (let i = 0; i < filteredHits.length; i++) {
                const ev = filteredHits[i];
                if (!isPlayerHit(ev)) continue;
                if (charFilter) {
                    const cn = dcHitCharName(ev) || ev.AttackerDisplay || ev.Attacker || '?';
                    if (cn !== charFilter) continue;
                }
                const c = hitCache.get(ctx, ev);
                samples.push({
                    finalDamage: c.d,
                    critRate: c.f.critRate,
                    critDmg: c.f.critDmg,
                    isCrit: c.f.isCrit,
                });
            }
            return computeCritDist(samples);
        }

        default:
            throw new Error(`Unknown worker message type: ${type}`);
    }
}

self.onmessage = (e) => {
    const { id, type, payload } = e.data;
    try {
        const result = handleMessage(type, payload);
        self.postMessage({ id, ok: true, result });
    } catch (err) {
        self.postMessage({
            id,
            ok: false,
            error: err && err.stack ? err.stack : String(err),
        });
    }
};
