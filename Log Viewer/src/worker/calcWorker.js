// ─── worker/calcWorker.js ─────────────────────────────────────────────────────
// Module Web Worker executing all full-log damage, simulation, Effect Impact,
// Emblems Comparison, Analytics, and Monte Carlo calculations off the main
// thread. Uses the exact same pure src/engine/* modules as main-thread row
// rendering (zero duplicated math, zero chunked-yield boilerplate).

import { parseTimeToMs, isPlayerHit } from '../core/utils.js';
import {
    hydrateTablesFromWorker,
    resolveRecordDiscName,
    applyLogValueSnapshot,
    clearLogValueSnapshot,
    discSimRawTables,
} from '../data/tables.js';
import {
    getOriginRecord,
    setOriginRecord,
    getRecordStampVersion,
    invalidateRecordEmblemRows,
    recomputeRecordEmblemDelta,
    restampRecordEffects,
} from '../data/recordEffects.js';
import { enrichEvent, resetRecordIdSeq, packStatsToFloat64 } from '../data/eventEnricher.js';
import {
    createCalcState,
    resetCalcState,
    applyCalcStateSnapshot,
    serializeCalcState,
    bumpStateVersion,
    bumpLevelState,
    invalidateRecordSig,
} from '../engine/state.js';
import { dcEnsureHitLevels, dcRebuildDiscLevels, dcDiscLevelInfo, dcRefreshDiscOverrides } from '../engine/levelTables.js';
import { dcCollectAttrFixEffects, dcHitCharName } from '../engine/damage.js';
import { createSharedBaselineCache } from '../engine/analytic.js';
import {
    createHitCalcCache,
    computeTotalsPass,
    computeAnalyticsHits,
    computeCharDeltas,
    simulateGroupToggle,
    dcPlayerCharNames,
} from '../engine/simulations.js';
import { createEiComputeSession } from '../engine/effectImpact.js';
import { ecComputeBase, ecRefreshPinnedBase, ecComputeAllTables } from '../engine/emblems.js';
import { computeCritDist } from '../engine/critDist.js';
import { computeHypotheticalDiscGain, computeAllDiscsComparison } from '../engine/discSimulator.js';
import { applySharedRecord } from '../engine/recordShare.js';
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
let discsSanityCache = { sig: null, warnings: null };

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
            Energy: ev.Energy ? { ...ev.Energy } : null,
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

async function handleMessage(type, payload, job = null) {
    switch (type) {
        case 'INIT_TABLES': {
            hydrateTablesFromWorker(payload);
            hitCache.reset();
            sharedBase.reset();
            collectedCache.key = null;
            ecBase = null;
            discsSanityCache = { sig: null, warnings: null };
            return { ok: true };
        }

        case 'RESET': {
            clearLogValueSnapshot();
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
            discsSanityCache = { sig: null, warnings: null };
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
                parseMs: t1 - t0,
                enrichMs: t2 - t1,
            };
        }

        case 'INGEST_COMPACT_LOG': {
            const text = payload.text || '';
            const t0 = performance.now();
            const doc = JSON.parse(text);
            const t1 = performance.now();

            applyLogValueSnapshot(doc.valueSnapshot || null);

            const pools = doc.pools || {};
            const hcPool = pools.hc || [];

            // Decode sparse stats once per unique pool entry + pre-pack Float64Array
            const stRaw = pools.st || [];
            const stObjs = new Array(stRaw.length);
            const stPacked = new Array(stRaw.length);
            for (let i = 0; i < stRaw.length; i++) {
                const rows = stRaw[i];
                const attrs = new Array(rows.length);
                for (let j = 0; j < rows.length; j++) {
                    const r = rows[j];
                    if (Array.isArray(r)) {
                        const o = { id: r[0] };
                        if (r[1]) o.origin = r[1];
                        if (r[2]) o.base = r[2];
                        if (r[3]) o.pct = r[3];
                        if (r[4]) o.abs = r[4];
                        attrs[j] = o;
                    } else {
                        attrs[j] = r;
                    }
                }
                stObjs[i] = { attrs };
                stPacked[i] = packStatsToFloat64(attrs);
            }

            const spRaw = pools.sp || [];
            const spObjs = new Array(spRaw.length);
            for (let i = 0; i < spRaw.length; i++) {
                spObjs[i] = { specialAttrs: spRaw[i] };
            }

            const efItems = pools.ef || [];
            const efLRaw = pools.efL || [];
            const efLObjs = new Array(efLRaw.length);
            for (let i = 0; i < efLRaw.length; i++) {
                const entry = efLRaw[i];
                const ids = entry[1] || [];
                const effects = new Array(ids.length);
                for (let j = 0; j < ids.length; j++) effects[j] = efItems[ids[j]];
                const obj = { liveCount: entry[0] || 0, effects };
                if (entry[2]) obj.timeTriggerEffects = entry[2];
                efLObjs[i] = obj;
            }

            const adItems = pools.ad || [];
            const adLRaw = pools.adL || [];
            const adLObjs = new Array(adLRaw.length);
            for (let i = 0; i < adLRaw.length; i++) {
                const ids = adLRaw[i];
                const list = new Array(ids.length);
                // Shallow-clone items per unique list so multi-slot expansion in
                // enrichAttrDictList runs cleanly for every unique attrDict list.
                for (let j = 0; j < ids.length; j++) list[j] = { ...adItems[ids[j]] };
                adLObjs[i] = list;
            }

            const bfRaw = pools.bf || [];
            const bfObjs = new Array(bfRaw.length);
            for (let i = 0; i < bfRaw.length; i++) {
                const rows = bfRaw[i];
                const buffs = new Array(rows.length);
                for (let j = 0; j < rows.length; j++) {
                    const r = rows[j];
                    buffs[j] = { configId: r[0], stacks: r[1], totalTime: r[2], leftTime: r[3] };
                }
                bfObjs[i] = { buffCount: buffs.length, buffs };
            }

            const rawEvents = doc.events || [];
            const prevOrigin = getOriginRecord();
            const startIdx = allEvents.length;
            const summaries = new Array(rawEvents.length);
            let hasReset = false;

            for (let i = 0; i < rawEvents.length; i++) {
                const ev = rawEvents[i];
                if (ev.Type === 'Hit') {
                    if (ev._hc != null)  { ev.HitConfig = hcPool[ev._hc]; delete ev._hc; }
                    if (ev._as != null)  { ev.AttackerStats = stObjs[ev._as]; ev._aPacked = stPacked[ev._as]; delete ev._as; }
                    if (ev._ds != null)  { ev.DefenderStats = stObjs[ev._ds]; ev._dPacked = stPacked[ev._ds]; delete ev._ds; }
                    if (ev._asp != null) { ev.AttackerSpecial = spObjs[ev._asp]; delete ev._asp; }
                    if (ev._dsp != null) { ev.DefenderSpecial = spObjs[ev._dsp]; delete ev._dsp; }
                    if (ev._ae != null)  { ev.AttackerEffects = efLObjs[ev._ae]; delete ev._ae; }
                    if (ev._de != null)  { ev.DefenderEffects = efLObjs[ev._de]; delete ev._de; }
                    if (ev._aad != null) { ev.AttackerAttrDict = adLObjs[ev._aad]; delete ev._aad; }
                    if (ev._dad != null) { ev.DefenderAttrDict = adLObjs[ev._dad]; delete ev._dad; }
                    if (ev._ab != null)  { ev.AttackerBuffs = bfObjs[ev._ab]; delete ev._ab; }
                    if (ev._db != null)  { ev.DefenderBuffs = bfObjs[ev._db]; delete ev._db; }
                    if (ev._dp != null) {
                        const d = ev._dp;
                        ev.DamageParams = {
                            skillLevel: d[0],
                            isCrit: !!d[1],
                            isDot: !!d[2],
                            hudColor: d[3],
                            skillPercentAmend: d[4],
                            talentGroupPercentAmend: d[5],
                            skillAbsAmend: d[6],
                            talentGroupAbsAmend: d[7],
                            perkIntensityRatio: d[8],
                            slotDmgRatio: d[9],
                            fromEE: d[10],
                            erAmend: d[11],
                            defAmend: d[12],
                            rcdSlotDmgRatio: d[13],
                            toEERCD: d[14],
                            skillIntensityRatio: d[15],
                            toughnessBrokenDmgRatio: d[16],
                            critRatio: d[17],
                            envAmendRatio: d[18],
                            finalDamage: d[19],
                        };
                        delete ev._dp;
                    }
                }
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

            const curOrigin = getOriginRecord();
            const originChanged = curOrigin && curOrigin !== prevOrigin;
            let originRecord = null;
            if (originChanged) {
                originRecord = { ...curOrigin };
                delete originRecord._emblemRowsCache;
            }
            return {
                summaries,
                count: rawEvents.length,
                hasReset,
                originRecord,
                valueSnapshot: doc.valueSnapshot || null,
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
            discsSanityCache = { sig: null, warnings: null };
            return { ok: true };
        }

        case 'COMPUTE_TOTALS': {
            return computeTotalsPass(ctx, filteredHits, hitCache, parseTimeToMs);
        }

        case 'COMPUTE_POT_STEP_VALUES': {
            const sim = createCalcState();
            sim.originRecord = ctx.originRecord;
            sim.effectPot = new Map(ctx.effectPot);
            sim.skillScaled = new Map(ctx.skillScaled);
            applyCalcStateSnapshot(sim, serializeCalcState(ctx));
            if (ctx.effectsDisabled.potCeil) sim.effectsDisabled.potCeil = ctx.effectsDisabled.potCeil;
            const cache = createHitCalcCache();
            const before = computeTotalsPass(sim, filteredHits, cache, parseTimeToMs).totalCalc;
            const values = {};
            let potIdx = 0;
            for (const { id, level, max } of payload.pots || []) {
                if (job?.isCancelled?.()) return null;
                if (++potIdx % 2 === 0) await new Promise(resolve => setTimeout(resolve, 0));
                values[id] = {};
                for (const dir of payload.directions || []) {
                    if (level + dir < 0 || level + dir > max) continue;
                    const st = sim.potLevels.get(Number(id));
                    if (!st) continue;
                    const original = st.change || 0;
                    st.change = original + dir;
                    bumpStateVersion(sim);
                    bumpLevelState(sim);
                    const after = computeTotalsPass(sim, filteredHits, cache, parseTimeToMs).totalCalc;
                    values[id][dir] = before > 0 ? (after / before - 1) * 100 : null;
                    const restored = sim.potLevels.get(Number(id));
                    if (restored) restored.change = original;
                    bumpStateVersion(sim);
                    bumpLevelState(sim);
                }
            }
            return values;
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

function buildUploadCtx(hits, recordEdits, extraDisabledKeys = null) {
    // Hub upload gains always use Env Amend disabled + Average Crit Rate enabled,
    // isolated from the user's current UI toggles and caches.
    const uploadCtx = createCalcState();
    uploadCtx.originRecord = ctx.originRecord;
    uploadCtx.disabled.add('critRate');
    uploadCtx.disabled.add('envAmend');
    if (recordEdits) {
        applySharedRecord(uploadCtx, uploadCtx.originRecord, recordEdits, hits);
        dcRefreshDiscOverrides(uploadCtx);
        restampRecordEffects(allHits, uploadCtx.originRecord);
        for (const key of recordEdits.talentKeys || []) uploadCtx.effectsDisabled.add(key);
    } else {
        dcEnsureHitLevels(uploadCtx, hits);
        dcRebuildDiscLevels(uploadCtx, hits);
    }
    if (extraDisabledKeys) {
        for (const key of extraDisabledKeys) uploadCtx.effectsDisabled.add(key);
    }
    return uploadCtx;
}

function computeGainsForCtx(uploadCtx, hits) {
    const uploadHitCache = createHitCalcCache();
    const uploadSharedBase = createSharedBaselineCache();
    const totals = computeTotalsPass(uploadCtx, hits, uploadHitCache, parseTimeToMs);
    const totalDamage = totals.totalCalc;
    const charDamages = totals.byChar.map(([name, damage]) => ({ name, damage }));
    const collectedEffects = dcCollectAttrFixEffects(uploadCtx, hits);
    const charList = dcPlayerCharNames(hits);
    const hasEmblems = collectedEffects.some(ef => typeof ef.source === 'string' && ef.source.endsWith(' Emblems'));
    const mainDiscs = (uploadCtx.originRecord?.discStats || []).slice(0, 3)
        .map(d => ({ id: Number(d.id), name: resolveRecordDiscName(d.id) }))
        .filter(d => Number.isSafeInteger(d.id) && d.id > 0);
    const discSpecs = mainDiscs.map(d => ({
        kind: 'group', groupKey: `disc:${d.name}`, label: `disc:${d.id}`,
    }));
    const res = computeCharDeltas(uploadCtx, hits, uploadHitCache, uploadSharedBase, collectedEffects, {
        charList,
        charEffectKeysMap: new Map(),
        groupEffectKeysMap: new Map(),
        potsMaxState: { active: false, prev: new Map() },
        potsAllState: { active: false, prev: new Map() },
        quickToggleSpecs: [...discSpecs, ...(hasEmblems ? [{ kind: 'group', groupKey: 'emblems', label: 'emblems' }] : [])],
    });
    if (!res || !res.deltas) return null;
    const out = [];
    for (const [name, delta] of Object.entries(res.deltas)) {
        const denom = res.baseTotal - delta;
        if (denom > 0) {
            const gain_pct = ((res.baseTotal / denom) - 1) * 100;
            if (Number.isFinite(gain_pct)) {
                out.push({ name, gain_pct: Math.round(gain_pct * 10) / 10 });
            }
        }
    }
    let emblemGainPct = null;
    if (hasEmblems && res.quick && Number.isFinite(res.quick.emblems)) {
        const embDenom = res.baseTotal - res.quick.emblems;
        if (embDenom > 0) {
            const g = ((res.baseTotal / embDenom) - 1) * 100;
            if (Number.isFinite(g)) emblemGainPct = Math.round(g * 10) / 10;
        }
    }
    const discGains = mainDiscs.flatMap((d, index) => {
        const delta = res.quick?.[`disc:${d.id}`];
        const denom = res.baseTotal - delta;
        const gain_pct = ((res.baseTotal / denom) - 1) * 100;
        const info = dcDiscLevelInfo(uploadCtx, index);
        return Number.isFinite(delta) && denom > 0 && Number.isFinite(gain_pct)
            ? [{ id: d.id, gain_pct: Math.round(gain_pct * 10) / 10,
                copies: info?.copiesRec ?? null,
                harmony1: info?.harmony?.[0]?.rec ?? null,
                harmony2: info?.harmony?.[1]?.rec ?? null }] : [];
    });
    return {
        gains: { charGains: out.length ? out : null, emblemGainPct, discGains, totalDamage, charDamages },
        collectedEffects,
    };
}

        case 'COMPUTE_CHAR_GAINS_ALL': {
            let hits = allHits;
            if (allEvents.length) {
                let lastResetIdx = -1;
                for (let i = allEvents.length - 1; i >= 0; i--) {
                    if (allEvents[i]?.Type === 'Reset') { lastResetIdx = allEvents[i]._origIndex; break; }
                }
                if (lastResetIdx >= 0) {
                    hits = allHits.filter(h => h._origIndex > lastResetIdx);
                }
            }
            if (!hits.length) return null;
            const primaryCtx = buildUploadCtx(hits, payload.recordEdits);
            const primary = computeGainsForCtx(primaryCtx, hits);
            if (!primary) return null;
            const toughnessKeys = primary.collectedEffects
                .filter(ef => Number(ef.configId) === 990050012)
                .map(ef => ef.key);
            let noToughness = null;
            if (toughnessKeys.length) {
                const noToughCtx = buildUploadCtx(hits, payload.recordEdits, toughnessKeys);
                const secondary = computeGainsForCtx(noToughCtx, hits);
                if (secondary) noToughness = secondary.gains;
            }
            return { ...primary.gains, noToughness };
        }

        case 'COMPUTE_EMBLEM_GAIN': {
            if (!filteredHits.length) return null;
            const collectedEffects = getCollectedEffects();
            const hasEmblems = collectedEffects.some(ef => typeof ef.source === 'string' && ef.source.endsWith(' Emblems'));
            if (!hasEmblems) return null;
            const wi = sharedBase.get(ctx, filteredHits, hitCache);
            let baseTotal = 0;
            for (let i = 0; i < filteredHits.length; i++) baseTotal += hitCache.get(ctx, filteredHits[i]).d;
            if (baseTotal <= 0) return null;
            const totalIf = simulateGroupToggle(ctx, filteredHits, hitCache, collectedEffects, new Map(), 'emblems', false, baseTotal, wi);
            if (totalIf <= 0) return null;
            const g = ((baseTotal / totalIf) - 1) * 100;
            return Number.isFinite(g) ? Math.round(g * 10) / 10 : null;
        }

        case 'COMPUTE_EFFECT_IMPACT': {
            const collectedEffects = getCollectedEffects();
            const groupEffectKeysMap = deserializeKeyMap(payload.groupEffectKeys);
            return eiSession.computeAll(ctx, filteredHits, hitCache, sharedBase, collectedEffects, groupEffectKeysMap);
        }

        case 'COMPUTE_HYPOTHETICAL_DISC': {
            if (!filteredHits.length) return null;
            const tables = {
                characterDes: discSimRawTables.get('characterDes') || {},
                scriptParameter: discSimRawTables.get('scriptParameter') || {},
                scriptParameterValue: discSimRawTables.get('scriptParameterValue') || {},
                disc: discSimRawTables.get('disc') || {},
                mainSkill: discSimRawTables.get('mainSkill') || {},
                secondarySkill: discSimRawTables.get('secondarySkill') || {},
                effect: discSimRawTables.get('effect') || {},
                effectValue: discSimRawTables.get('effectValue') || {},
                buff: discSimRawTables.get('buff') || {},
                buffValue: discSimRawTables.get('buffValue') || {},
                onceAttr: discSimRawTables.get('onceAttr') || {},
                onceAttrValue: discSimRawTables.get('onceAttrValue') || {},
            };
            return computeHypotheticalDiscGain(filteredHits, allEvents, getOriginRecord(), payload || {}, ctx, tables);
        }

        case 'COMPUTE_DISCS_TAB': {
            if (!filteredHits.length) return null;
            const tables = {
                characterDes: discSimRawTables.get('characterDes') || {},
                scriptParameter: discSimRawTables.get('scriptParameter') || {},
                scriptParameterValue: discSimRawTables.get('scriptParameterValue') || {},
                disc: discSimRawTables.get('disc') || {},
                mainSkill: discSimRawTables.get('mainSkill') || {},
                secondarySkill: discSimRawTables.get('secondarySkill') || {},
                effect: discSimRawTables.get('effect') || {},
                effectValue: discSimRawTables.get('effectValue') || {},
                buff: discSimRawTables.get('buff') || {},
                buffValue: discSimRawTables.get('buffValue') || {},
                onceAttr: discSimRawTables.get('onceAttr') || {},
                onceAttrValue: discSimRawTables.get('onceAttrValue') || {},
            };
            const originRecord = getOriginRecord();
            const sanitySig = `${currentEcBaseSig()}|${originRecord?._recordId ?? ''}`;
            const cachedSanity = discsSanityCache.sig === sanitySig ? discsSanityCache.warnings : null;
            return computeAllDiscsComparison(
                filteredHits,
                allEvents,
                originRecord,
                payload || {},
                ctx,
                tables,
                getCollectedEffects(),
                job,
                cachedSanity,
                (warnings) => { discsSanityCache = { sig: sanitySig, warnings }; }
            );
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

const latestChannelSeq = new Map();

self.onmessage = async (e) => {
    const { id, type, payload, channel, seq } = e.data || {};
    if (type === 'CANCEL_CHANNEL') {
        const ch = payload?.channel;
        if (ch) {
            const prev = latestChannelSeq.get(ch) || 0;
            latestChannelSeq.set(ch, Math.max(prev, Number(payload?.seq) || prev + 1));
        }
        return;
    }
    if (channel) latestChannelSeq.set(channel, seq);
    try {
        const job = channel ? {
            isCancelled: () => latestChannelSeq.get(channel) !== seq,
        } : null;
        const result = await handleMessage(type, payload, job);
        if (channel && latestChannelSeq.get(channel) !== seq) {
            self.postMessage({ id, ok: true, result: null });
            return;
        }
        self.postMessage({ id, ok: true, result });
    } catch (err) {
        self.postMessage({
            id,
            ok: false,
            error: err && err.stack ? err.stack : String(err),
        });
    }
};
