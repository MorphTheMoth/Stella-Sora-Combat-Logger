// ─── engine/analytic.js ───────────────────────────────────────────────────────
// Shared closed-form analytic damage & what-if engine extracted from
// emblemsComparison.js. Consumed by Dmg Calc simulations, Effect Impact, and
// Emblems Comparison. Zero DOM dependencies; runs cleanly in Worker or Node.

import {
    effectValueTable,
    onceAttrValueTable,
    resolveLevelMap,
    resolveHitLevelMap,
} from '../data/tables.js';

import {
    WBA_EFFECT_ID,
    WBA_SRC_ATTR,
    WBA_DST_ATTR,
    dcEventCharId,
    dcEffectOwnerCharId,
    dcSkillSlotFor,
    dcAttackerRoleSlot,
    dcEffectSkillSlot,
    dcEnsurePotLevel,
    dcEnsureSkillLevel,
    dcEnsureNoteLevel,
    dcPotEffectiveLevel,
    dcSkillEffectiveLevel,
    dcNoteEffectiveLevel,
    dcResolveLegacyEffectRow,
    dcGetLevelOverride,
    dcWideBladeParams,
    dcWideBladeConv,
    dcWideBladeAA,
    dcWideBladeState,
    dcWideBladeCoupledOp,
} from './levelTables.js';

import {
    ATTR_FAMILY_TYPES,
    ELEMENTTYPE_ATTR_FIX,
    ELEMENTTYPE_ATTR_PERCENT_FIX,
    ELEM_ATK_STAT,
    ELEM_DEF_STAT,
    ELEM_PEN_STAT,
    ELEM_RES_STAT,
    ELEM_IGN_STAT,
    isAllowedEffectType,
    isAttrFamilyType,
    dcIsPotentialsSource,
    dcIsCharDisabledHit,
    statValue,
    dcHitBaseAttr,
    dmgTypeAtkStat,
    dmgTypeDefStat,
    critRateExtraIdx,
    critDmgExtraIdx,
    calcPenRes,
    dcApplyEffectOverrides,
    calcHitFields,
    calcDamage,
} from './damage.js';
import { packStatsToFloat64 } from '../data/eventEnricher.js';

export const EC_POT_REF_CAP = 6;
export const EC_EMPTY_SET = new Set();
export const EC_EMPTY_MAP = new Map();

// Factor op codes
const EC_OP_BASE_ATK = 1, EC_OP_ATK_PCT = 2, EC_OP_ATK_ABS = 3,
    EC_OP_ELEM_PCT = 4, EC_OP_ELEM_TAKEN = 5, EC_OP_DT_PCT = 6, EC_OP_DT_TAKEN = 7,
    EC_OP_CRIT_RATE = 8, EC_OP_CRIT_DMG = 9,
    EC_OP_PEN = 10, EC_OP_RES = 11, EC_OP_IGN = 12, EC_OP_VUL = 13,
    EC_OP_DEF_RAW = 14, EC_OP_DEF_IGN = 15, EC_OP_DEF_PEN = 16,
    EC_OP_GEN_DMG = 17, EC_OP_INTENSITY = 18, EC_OP_FINAL_DMG = 19,
    EC_OP_GEN_DMG_RCD = 20, EC_OP_TOUGH = 21, EC_OP_SKILL_INT = 22;

// Disabled-field bitmask for zero-Set-lookup formula evaluation
const DIS_MULT = 1 << 0, DIS_ATK = 1 << 1, DIS_ELEM = 1 << 2, DIS_ELEM_T = 1 << 3,
    DIS_DT = 1 << 4, DIS_DT_T = 1 << 5, DIS_CRIT_DMG = 1 << 6, DIS_PEN = 1 << 7,
    DIS_DEF = 1 << 8, DIS_ENV = 1 << 9, DIS_GEN = 1 << 10, DIS_INT = 1 << 11,
    DIS_FINAL = 1 << 12, DIS_GEN_R = 1 << 13, DIS_TOUGH = 1 << 14, DIS_SKILL_INT = 1 << 15;

function ecComputeDisMask(dis) {
    if (!dis || !dis.size) return 0;
    let m = 0;
    if (dis.has('multiplier')) m |= DIS_MULT;
    if (dis.has('atkMulti')) m |= DIS_ATK;
    if (dis.has('elemPct')) m |= DIS_ELEM;
    if (dis.has('elemTakenPct')) m |= DIS_ELEM_T;
    if (dis.has('dmgTypePct')) m |= DIS_DT;
    if (dis.has('dmgTypeTakenPct')) m |= DIS_DT_T;
    if (dis.has('critDmg')) m |= DIS_CRIT_DMG;
    if (dis.has('penRes')) m |= DIS_PEN;
    if (dis.has('defAmend')) m |= DIS_DEF;
    if (dis.has('envAmend')) m |= DIS_ENV;
    if (dis.has('genDmg')) m |= DIS_GEN;
    if (dis.has('intensity')) m |= DIS_INT;
    if (dis.has('finalDmg')) m |= DIS_FINAL;
    if (dis.has('genDmgRcd')) m |= DIS_GEN_R;
    if (dis.has('toughnessBroken')) m |= DIS_TOUGH;
    if (dis.has('skillIntensity')) m |= DIS_SKILL_INT;
    return m;
}

// Reusable scratch buffers for zero-allocation multi-op ecAnalyticDamage
const _ecScratchVal = new Float64Array(256 * 4);
const _ecScratchStamp = new Int32Array(256);
const _ecTouchedKeys = new Int32Array(256);
let _ecGen = 0;

function ecReadQuad(stats, attr) {
    if (stats instanceof Float64Array) {
        const off = attr << 2;
        return [stats[off], stats[off + 1], stats[off + 2], stats[off + 3]];
    }
    const s = stats?.[attr];
    return [s?.origin || 0, s?.base || 0, s?.pct || 0, s?.abs || 0];
}

const _ecReaderCache = new Map();
export function ecReadersFor(el, dt, expected, baseAttr) {
    const ck = (el == null ? -1 : el) + '|' + (dt == null ? -1 : dt) + '|' + (expected ? 1 : 0) + '|' + (baseAttr || 1);
    let arr = _ecReaderCache.get(ck);
    if (arr) return arr;
    arr = new Array(256);
    const ba = baseAttr || 1;
    const add = (side, attr, op) => {
        if (attr == null) return;
        const k = (side << 7) | attr;
        let a = arr[k];
        if (!a) { a = []; arr[k] = a; }
        a.push(op);
    };
    add(0, ba, EC_OP_BASE_ATK);
    add(0, ba, EC_OP_ATK_PCT);
    add(0, ba, EC_OP_ATK_ABS);
    const ea = ELEM_ATK_STAT[el]; if (ea != null) add(0, ea, EC_OP_ELEM_PCT);
    const ed = ELEM_DEF_STAT[el]; if (ed != null) add(1, ed, EC_OP_ELEM_TAKEN);
    const da = dmgTypeAtkStat(dt); if (da != null) add(0, da, EC_OP_DT_PCT);
    const dd = dmgTypeDefStat(dt); if (dd != null) add(1, dd, EC_OP_DT_TAKEN);
    if (expected) {
        add(0, 6, EC_OP_CRIT_RATE);
        const cre = critRateExtraIdx(dt); if (cre != null) add(0, cre, EC_OP_CRIT_RATE);
    }
    add(0, 8, EC_OP_CRIT_DMG);
    const cde = critDmgExtraIdx(dt); if (cde != null) add(0, cde, EC_OP_CRIT_DMG);
    const pi = ELEM_PEN_STAT[el]; if (pi != null) add(0, pi, EC_OP_PEN);
    const ri = ELEM_RES_STAT[el]; if (ri != null) add(1, ri, EC_OP_RES);
    const ii = ELEM_IGN_STAT[el]; if (ii != null) add(0, ii, EC_OP_IGN);
    add(0, 55, EC_OP_VUL);
    add(1, 2, EC_OP_DEF_RAW);
    add(0, 10, EC_OP_DEF_IGN);
    add(0, 9, EC_OP_DEF_PEN);
    add(0, 49, EC_OP_GEN_DMG);
    add(0, 48, EC_OP_INTENSITY);
    add(0, 51, EC_OP_FINAL_DMG);
    add(1, 53, EC_OP_GEN_DMG_RCD);
    add(1, 86, EC_OP_TOUGH);
    add(0, 85, EC_OP_SKILL_INT);
    _ecReaderCache.set(ck, arr);
    return arr;
}

function ecPenFactorOf(effectiveRes, vul) {
    if (effectiveRes <= 0) {
        return (1 + vul * 0.1) + (vul * effectiveRes * -0.01 * 0.9);
    }
    let valueLower, valueUpper, amendLower, amendUpper;
    if (effectiveRes <= 250) {
        valueLower = 0; valueUpper = 250; amendLower = 0; amendUpper = 0.25;
    } else if (effectiveRes <= 750) {
        valueLower = 251; valueUpper = 750; amendLower = 0.35; amendUpper = 0.6;
    } else {
        valueLower = 751; valueUpper = 2000; amendLower = 0.9; amendUpper = 0.99;
    }
    const ratio = (effectiveRes - valueLower) / (valueUpper - valueLower);
    return 1 - (amendLower + (amendUpper - amendLower) * (ratio * ratio));
}

function ecSvQuad(o, b, p, x) { return ((o || 0) + (b || 0)) * (1 + (p || 0)) + (x || 0); }
function ecSbQuad(o, b) { return (o || 0) + (b || 0); }
export function sideStr(side) { return side === 0 ? 'attacker' : 'defender'; }

// Zero-allocation slot-kind resolver (returns 0=origin, 1=base, 2=pct, 3=abs, -1=none)
export function ecOpKind(effectType, subType, isRecord, bySubType, elem) {
    if (bySubType) {
        if (subType === 1) return 1;
        if (subType === 2) return 2;
        if (subType === 3) return 3;
        return -1;
    }
    if (effectType === ELEMENTTYPE_ATTR_FIX) return (subType === elem) ? 1 : -1;
    if (effectType === ELEMENTTYPE_ATTR_PERCENT_FIX) return (subType === elem) ? 2 : -1;
    if (isAttrFamilyType(effectType)) {
        if (subType === 1) return isRecord ? 0 : 1;
        if (subType === 2) return 2;
        if (subType === 3) return 3;
        return -1;
    }
    return -1;
}

export function ecOpSlot(meta, elem) {
    if (meta.bySubType || meta.allowUnknown) {
        if (meta.subType === 1) return [meta.attrType, 1];
        if (meta.subType === 2) return [meta.attrType, 2];
        if (meta.subType === 3) return [meta.attrType, 3];
        return null;
    }
    const et = meta.effectType;
    if (et === ELEMENTTYPE_ATTR_FIX) return (meta.subType === elem) ? [meta.attrType, 1] : null;
    if (et === ELEMENTTYPE_ATTR_PERCENT_FIX) return (meta.subType === elem) ? [meta.attrType, 2] : null;
    if (isAttrFamilyType(et)) {
        if (meta.subType === 1) return [meta.attrType, (meta.isRecord ?? meta.isRecordEffect) ? 0 : 1];
        if (meta.subType === 2) return [meta.attrType, 2];
        if (meta.subType === 3) return [meta.attrType, 3];
        return null;
    }
    return null;
}

export function ecEntryOps(entry, ovV) {
    if (ovV == null) return null;
    const c = entry._opsCache;
    if (c && c.v === ovV) return c.ops;
    const ops = [];
    const rSlot = ecOpSlot(entry.rMeta, entry.elem);
    if (rSlot) ops.push([entry.side, rSlot[0], rSlot[1], -(entry.remVal * entry.n)]);
    const aSlot = ecOpSlot(entry.aMeta, entry.elem);
    if (aSlot) ops.push([entry.side, aSlot[0], aSlot[1], ovV * entry.n]);
    const out = ops.length ? ops : null;
    entry._opsCache = { v: ovV, ops: out };
    return out;
}

export function ecEntryOvValue(entry, L) {
    if (L == null || L === entry.curL) return null;
    if (entry.kind === 'entry') return entry.baseOvV;
    if (entry.kind === 'note' || entry.kind === 'skill') {
        if (L <= 0) return null;
        const newVcId = entry.configId + L * 10;
        const sv = entry.isAttr ? ecReadValSlot(newVcId, entry) : effectValueTable.get(newVcId);
        return (sv && sv.value != null) ? sv.value : null;
    }
    if (entry.kind === 'pot') {
        if (L <= 0) return 0;
        const newVcId = entry.lo + entry.P * 100 + L * 10 + entry.V;
        const sv = entry.isAttr ? ecReadValSlot(newVcId, entry) : effectValueTable.get(newVcId);
        return (sv && sv.value != null) ? sv.value : null;
    }
    return null;
}

export function ecPotLcand(st, levels) {
    const n = levels == null ? 3 : levels;
    const ref = Math.min(Math.max(st.recordLv + (st.change || 0), 0), EC_POT_REF_CAP);
    return Math.min(Math.max(ref + n, 0), 9);
}

export function ecSkillLcand(st, extDisabled, levels) {
    const n = levels == null ? 3 : levels;
    let rowBonus = 0;
    for (const [rowKey, lv] of (st.bonusByRow || [])) {
        if (rowKey != null && extDisabled && extDisabled.has(rowKey)) continue;
        rowBonus += lv;
    }
    const bonus = rowBonus + n;
    const cap = Math.max((st.maxLv > 0 ? st.maxLv : 99) + bonus, 13);
    return Math.min(Math.max(st.recordLv + bonus + (st.change || 0), 0), cap);
}

function ecReadValSlot(vcId, entry) {
    const slots = onceAttrValueTable.get(vcId) || [];
    return slots.find(s => (s.slotNum ?? 1) === (entry.slotNum ?? 0)) ?? slots[0] ?? null;
}

function ecFinishEntry(entry, e, er, isAttr) {
    if (isAttr) {
        entry.baseAttr = e.attrType;
        entry.baseKind = (e.subType === 2) ? 2 : (e.subType === 3) ? 3 : 1;
        const stCur = ecReadValSlot(entry.valueConfigId, entry);
        entry.slotAttr = stCur ? (stCur.attrType != null ? stCur.attrType : e.attrType) : e.attrType;
        entry.slotSub = stCur ? (stCur.subType != null ? stCur.subType : e.subType) : e.subType;
        entry.aMeta = { attrType: entry.slotAttr, subType: entry.slotSub, effectType: e.effectType, bySubType: true };
    } else {
        entry.baseAttr = er.attrType;
        entry.baseKind = null;
        const stCur = effectValueTable.get(er.valueConfigId);
        const addAttr = (stCur && stCur.attrType != null) ? stCur.attrType : er.attrType;
        const addSub = (stCur && stCur.subType != null) ? stCur.subType : er.subType;
        entry.aMeta = { attrType: addAttr, subType: addSub, effectType: er.effectType, isRecord: er.isRecordEffect };
    }
    return entry;
}

function ecMakeEntry(ctx, e, er, side, isAttr, n, attackerCharId, elem) {
    const rawSlot = (e.levelTypeData === 3) ? e.levelData : ctx.skillScaled.get(e.configId);
    const entry = {
        side, isAttr, n, elem,
        rMeta: isAttr ? Object.assign({}, e, { bySubType: true }) : er,
        remVal: isAttr ? e.value : er.value,
        configId: er.configId,
        valueConfigId: er.valueConfigId,
        slotNum: e.slotNum ?? 0,
    };
    if (rawSlot != null) {
        const cid = isAttr ? (attackerCharId ?? e._charId)
            : (dcEffectOwnerCharId(er.configId) ?? attackerCharId ?? e._charId);
        if (cid == null || er.valueConfigId == null || er.valueConfigId <= er.configId) return null;
        const skillSlot = dcEffectSkillSlot(ctx, er.configId, rawSlot, cid);
        const curL = Math.round((er.valueConfigId - er.configId) / 10);
        const st = dcEnsureSkillLevel(ctx, cid, skillSlot, curL);
        if (!st) return null;
        entry.kind = 'skill';
        entry.cand = cid + ':' + skillSlot;
        entry.groupKey = cid + ':' + skillSlot;
        entry.st = st;
        entry.curL = curL;
    } else {
        const lm = resolveLevelMap(e.configId);
        if (lm.levelTypeData === 5 && lm.levelData != null) {
            const curL = (e.valueConfigId != null && e.valueConfigId > e.configId)
                ? Math.round((e.valueConfigId - e.configId) / 10) : 0;
            const st = dcEnsureNoteLevel(ctx, lm.levelData, curL);
            if (!st) return null;
            entry.kind = 'note';
            entry.cand = lm.levelData;
            entry.noteId = lm.levelData;
            entry.curL = curL;
            entry.configId = e.configId;
            if (!isAttr) { entry.remVal = er.value; entry.rMeta = er; }
            return ecFinishEntry(entry, e, er, isAttr);
        }
        const potId = e.levelSource != null ? e.levelSource : ctx.effectPot.get(e.configId);
        if (potId == null) {
            const ov = ctx.effectLevelOverrides.get(`${sideStr(side)}:${er.configId}:${er.valueConfigId ?? ''}`);
            if (!ov) return null;
            entry.kind = 'entry';
            entry.cand = null;
            entry.groupKey = null;
            ecFinishEntry(entry, e, er, isAttr);
            if (ov.newAttrType != null) entry.aMeta.attrType = ov.newAttrType;
            if (ov.newSubType != null) entry.aMeta.subType = ov.newSubType;
            return entry;
        }
        const lo = e.configId - (e.configId % 1000);
        if (e.valueConfigId == null || e.valueConfigId <= lo) return null;
        const rel = e.valueConfigId - lo;
        const st = dcEnsurePotLevel(ctx, potId, Math.floor((rel % 100) / 10), e._charId);
        if (!st) return null;
        entry.kind = 'pot';
        entry.cand = potId;
        entry.potId = potId;
        entry.st = st;
        entry.curL = Math.floor((rel % 100) / 10);
        entry.lo = lo;
        entry.P = Math.floor(rel / 100);
        entry.V = rel % 10;
    }
    return ecFinishEntry(entry, e, er, isAttr);
}

// Per-hit concatenated effect list (attacker effects + record + defender effects)
const _effectFamilyCache = new WeakMap();
export function eiEffectFamily(ev, recordStampVersion) {
    const c = _effectFamilyCache.get(ev);
    if (c && c.v === recordStampVersion) return c.list;
    const list = [
        ...(ev.AttackerEffects?.effects || []),
        ...(ev.AttackerRecord?.effects || []),
        ...(ev.DefenderEffects?.effects || []),
    ];
    _effectFamilyCache.set(ev, { v: recordStampVersion, list });
    return list;
}

// Per-hit candidate disable-key set (for incremental baseline rebuild)
const _hitKeyCache = new WeakMap();
export function dcHitCandidateKeys(ctx, ev) {
    const c = _hitKeyCache.get(ev);
    if (c && c.v === ctx.recordStampVersion) return c.set;
    const set = new Set();
    const charId = dcEventCharId(ev);
    const sides = [
        ['attacker', ev.AttackerEffects?.effects, ev.AttackerAttrDict],
        ['attacker', ev.AttackerRecord?.effects, null],
        ['defender', ev.DefenderEffects?.effects, ev.DefenderAttrDict],
    ];
    for (const [side, list, dict] of sides) {
        if (list?.length) {
            for (const e of list) {
                if (!isAllowedEffectType(e.effectType) && !e.isRecordEffect) continue;
                const er = !e.isRecordEffect ? (dcResolveLegacyEffectRow(ctx, e, charId, false) || e) : e;
                set.add(`${side}:${e.configId}:${er.valueConfigId ?? ''}`);
            }
        }
        if (Array.isArray(dict)) {
            for (const e of dict) {
                const cid = e.configId ?? e.attrId;
                if (cid == null) continue;
                set.add(`${side}:dict:${cid}:${e.valueConfigId ?? ''}:${e.slotNum ?? 0}`);
            }
        }
    }
    const evSrc = ev.source ?? ev.HitConfig?.source ?? '';
    if (dcIsPotentialsSource(evSrc)) {
        set.add(`potentials:${ev.HitConfig?.skillTitle ?? 'Unknown'}`);
    }
    _hitKeyCache.set(ev, { v: ctx.recordStampVersion, set });
    return set;
}

export function dcLevelCouplingKeys(ctx) {
    const set = new Set();
    for (const st of ctx.potLevels.values()) if (st.potKey) set.add(st.potKey);
    for (const st of ctx.skillLevels.values()) {
        for (const [rk] of (st.bonusByRow || [])) if (rk) set.add(rk);
    }
    for (const st of ctx.noteLevels.values()) {
        for (const [rk] of (st.bonusByRow || [])) if (rk) set.add(rk);
    }
    return set;
}

// Per-disabledSet unit memos (scoped per build / disabled Set)
const _ecEntryUnits = new WeakMap();
const _ecDeltaUnits = new WeakMap();
const _ecEntryBuckets = new WeakMap();

export function ecApplyOps(state, ops) {
    const origA = (state.aStats instanceof Float64Array) ? state.aStats : packStatsToFloat64(state.aStats);
    const origD = (state.dStats instanceof Float64Array) ? state.dStats : packStatsToFloat64(state.dStats);
    let aBuf = origA, dBuf = origD;
    let aOwned = false, dOwned = false;
    for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        const side = op[0], attr = op[1], kind = op[2], amt = op[3];
        if (attr == null || attr < 0 || attr >= 98) continue;
        if (side === 0) {
            if (!aOwned) { aBuf = new Float64Array(origA); aOwned = true; }
            aBuf[(attr << 2) + kind] += amt;
        } else {
            if (!dOwned) { dBuf = new Float64Array(origD); dOwned = true; }
            dBuf[(attr << 2) + kind] += amt;
        }
    }
    return {
        aStats: aBuf,
        dStats: dBuf,
        _potentialsDisabled: state._potentialsDisabled,
    };
}

export function ecWbaAACouplingOp(aaQuad, aaRef, target) {
    if (!aaQuad || !target) return null;
    const aaAfter = (aaQuad[0] + aaQuad[1]) * (1 + aaQuad[2]) + aaQuad[3];
    const d = dcWideBladeConv(aaAfter, target.ratio, target.step, target.cap, target.threshold)
        - dcWideBladeConv(aaRef, target.ratio, target.step, target.cap, target.threshold);
    return d !== 0 ? [0, WBA_DST_ATTR, 1, d] : null;
}

export function ecWbaLevelMove(an, entry, Lc) {
    const aaRef = dcWideBladeAA(an.aStats);
    const lpB = dcWideBladeParams(entry.valueConfigId);
    const capBase = entry.baseOvVc ? (dcWideBladeParams(entry.baseOvVc).cap ?? lpB.cap) : lpB.cap;
    const baseC = dcWideBladeConv(aaRef, lpB.ratio, lpB.step, capBase, lpB.threshold);
    const oldC = dcWideBladeConv(aaRef, lpB.ratio, lpB.step, lpB.cap, lpB.threshold);
    let newC = baseC, cap = capBase, threshold = lpB.threshold;
    if (Lc !== undefined) {
        if (Lc === entry.curL) {
            newC = oldC; cap = lpB.cap;
        } else if (Lc <= 0) {
            newC = 0; cap = null;
        } else {
            const vcC = entry.lo + entry.P * 100 + Lc * 10 + entry.V;
            const svC = effectValueTable.get(vcC);
            if (svC && svC.cap != null) {
                cap = svC.cap;
                threshold = (svC.threshold != null ? svC.threshold : lpB.threshold);
                newC = dcWideBladeConv(aaRef, lpB.ratio, lpB.step, cap, threshold);
            } else {
                newC = oldC; cap = lpB.cap;
            }
        }
    }
    return {
        delta: newC - oldC,
        changed: (Lc !== undefined && newC !== baseC),
        target: (cap == null) ? null : { ratio: lpB.ratio, step: lpB.step, threshold, cap },
    };
}

// Per-hit static topology cache (invariant across level edits & effect toggles
// for the same ev + recordStampVersion + inferredRoles size).
const _hitStaticCache = new WeakMap();
function getHitStaticTopology(ctx, ev, charId) {
    const ver = ctx.recordStampVersion * 1024 + (ctx.skillScaled.size & 1023);
    const cached = _hitStaticCache.get(ev);
    if (cached && cached.ver === ver && cached.charId === charId) return cached;

    const hc = ev.HitConfig || {};
    const dp = ev.DamageParams || {};
    const evSrc = ev.source ?? hc.source ?? '';
    const potGroup = dcIsPotentialsSource(evSrc) ? (hc.skillTitle ?? 'Unknown') : null;
    const loggedL = dp.skillLevel != null ? dp.skillLevel : null;
    const logRaw = dp.skillPercentAmend != null ? dp.skillPercentAmend / 10000 / 100 : 0;
    const potPerk = hc.levelTypeData === 1 && hc.levelData != null ? Number(hc.levelData) : null;
    const skillPerk = (hc.levelTypeData === 3 && charId != null)
        ? charId + ':' + dcSkillSlotFor(hc.levelData, hc.mainOrSupport) : null;

    const potAff = new Set();
    const potAffFam = new Set();
    const noteAffFam = new Set();
    const skillAff = new Set();
    if (potPerk != null) { potAff.add(potPerk); potAffFam.add(potPerk); }
    if (skillPerk != null) skillAff.add(skillPerk);

    const aLists = [ev.AttackerEffects?.effects, ev.AttackerRecord?.effects];
    const dLists = [ev.DefenderEffects?.effects];

    // Deduplicated per-side effect groups (for deltaIdx) + per-list allowed groups (for lv & rowIdx)
    const sideGroups = []; // { sideStr, sideNum, items: [{ cid, count, first, hasVal }] }
    const snapRaw = [];    // { sideNum, attrId, B, P, occs: [{ key, st, v }] }
    const lvEffRaw = [];   // { side, e, n } (deduped across all lists by configId, matching seenEff)
    const seenEff = new Set();
    const rowIdx = new Map();
    const pushRow = (k, rec) => {
        let arr = rowIdx.get(k);
        if (!arr) { arr = []; rowIdx.set(k, arr); }
        arr.push(rec);
    };

    const sideSpecs = [
        { sideStr: 'attacker', sideNum: 0, lists: aLists },
        { sideStr: 'defender', sideNum: 1, lists: dLists },
    ];

    for (let si = 0; si < sideSpecs.length; si++) {
        const blk = sideSpecs[si];
        const counts = new Map();
        const firsts = new Map();
        for (let li = 0; li < blk.lists.length; li++) {
            const list = blk.lists[li];
            if (!list || !list.length) continue;
            const listAllowedCounts = new Map();
            const listSeenRow = new Set();
            let listSnapGroups = null;

            for (let i = 0; i < list.length; i++) {
                const e = list[i];
                const cid = e.configId;
                const allowed = isAllowedEffectType(e.effectType);
                if (cid != null) {
                    counts.set(cid, (counts.get(cid) || 0) + 1);
                    if (!firsts.has(cid)) firsts.set(cid, e);
                    const pid = ctx.effectPot.get(cid);
                    if (pid != null) { potAff.add(pid); potAffFam.add(pid); }
                    const nlm = resolveLevelMap(cid);
                    if (nlm.levelTypeData === 5 && nlm.levelData != null) noteAffFam.add(nlm.levelData);
                    if (allowed) {
                        const rawSlot = (e.levelTypeData === 3) ? e.levelData : ctx.skillScaled.get(cid);
                        if (rawSlot != null) {
                            const owner = dcEffectOwnerCharId(cid) ?? charId;
                            if (owner != null) skillAff.add(owner + ':' + dcSkillSlotFor(rawSlot, null, dcAttackerRoleSlot(ctx, owner)));
                        }
                    }
                }
                if (!allowed) continue;
                if (e.fromOwnerSnapshot) {
                    if (e.baseStatOnSnapshot != null && e.attrType != null && e.value != null) {
                        const key = blk.sideStr + ':' + e.configId + ':' + (e.valueConfigId ?? '');
                        const B = e.baseStatOnSnapshot, P = e.pctStatOnSnapshot || 0;
                        const groupKey = e.attrType + ':' + B + ':' + (e.pctStatOnSnapshot ?? 0);
                        if (!listSnapGroups) listSnapGroups = new Map();
                        let g = listSnapGroups.get(groupKey);
                        if (!g) { g = { side: blk.sideNum, attrId: e.attrType, B, P, occs: [] }; listSnapGroups.set(groupKey, g); }
                        g.occs.push({ key, st: e.subType, v: e.value });
                    }
                    continue;
                }
                listAllowedCounts.set(cid, (listAllowedCounts.get(cid) || 0) + 1);
            }
            if (listSnapGroups) {
                for (const g of listSnapGroups.values()) snapRaw.push(g);
            }

            // Collect allowed non-snapshot rows for lvEffRaw and rowIdx
            for (let i = 0; i < list.length; i++) {
                const e = list[i];
                if (!isAllowedEffectType(e.effectType) || e.fromOwnerSnapshot) continue;
                const cid = e.configId;
                if (cid != null && !listSeenRow.has(cid)) {
                    listSeenRow.add(cid);
                    const er = dcResolveLegacyEffectRow(ctx, e, charId, false) || e;
                    const key = blk.sideStr + ':' + cid + ':' + (er.valueConfigId ?? '');
                    pushRow(key, {
                        sideNum: blk.sideNum,
                        isDict: false,
                        isWba: blk.sideNum === 0 && cid === WBA_EFFECT_ID,
                        wbaVcId: er.valueConfigId,
                        deltaKey: blk.sideStr + ':' + cid,
                    });
                }
                if (!seenEff.has(cid)) {
                    seenEff.add(cid);
                    lvEffRaw.push({ side: blk.sideNum, e, n: listAllowedCounts.get(cid) || 1 });
                }
            }
        }
        const items = [];
        for (const [cid, count] of counts) {
            const first = firsts.get(cid);
            items.push({ cid, count, first, hasVal: first.attrType != null && first.value != null });
        }
        sideGroups.push({ sideStr: blk.sideStr, sideNum: blk.sideNum, items });
    }

    const dictEntries = []; // { sideStr, sideNum, key, cid, e, stacks, hasVal }
    const seenDictAll = new Set();
    const dictSpecs = [
        { sideStr: 'attacker', sideNum: 0, dict: ev.AttackerAttrDict },
        { sideStr: 'defender', sideNum: 1, dict: ev.DefenderAttrDict },
    ];
    for (let di = 0; di < dictSpecs.length; di++) {
        const blk = dictSpecs[di];
        if (!Array.isArray(blk.dict) || !blk.dict.length) continue;
        const seenLocal = new Set();
        for (let i = 0; i < blk.dict.length; i++) {
            const e = blk.dict[i];
            const cid = e.configId ?? e.attrId;
            if (cid == null) continue;
            const pid = ctx.effectPot.get(cid);
            if (pid != null) potAff.add(pid);
            const rawSlot = (e.levelTypeData === 3) ? e.levelData : ctx.skillScaled.get(cid);
            if (rawSlot != null && charId != null) {
                skillAff.add(charId + ':' + dcSkillSlotFor(rawSlot, null, dcAttackerRoleSlot(ctx, charId)));
            }
            const key = blk.sideStr + ':dict:' + cid + ':' + (e.valueConfigId ?? '') + ':' + (e.slotNum ?? 0);
            if (seenLocal.has(key)) continue;
            seenLocal.add(key);
            const hasVal = e.attrType != null && e.subType != null && e.value != null;
            const stacks = e.stacks != null ? e.stacks : 1;
            const firstDict = !seenDictAll.has(key);
            if (hasVal && firstDict) seenDictAll.add(key);
            dictEntries.push({ sideStr: blk.sideStr, sideNum: blk.sideNum, key, cid, e, stacks, hasVal, firstDict });
            if (hasVal) {
                pushRow(key, {
                    sideNum: blk.sideNum,
                    isDict: true,
                    deltaKey: key,
                    attrType: e.attrType,
                    subType: e.subType,
                    value: e.value,
                    stacks,
                });
            }
        }
    }

    const topo = {
        ver, charId, potGroup, loggedL, logRaw, potPerk, skillPerk,
        potAff, potAffFam, noteAffFam, skillAff,
        sideGroups, snapRaw, lvEffRaw, dictEntries, rowIdx,
    };
    _hitStaticCache.set(ev, topo);
    return topo;
}

// ─── Per-hit preanalysis ──────────────────────────────────────────────────────
export function ecPreanalyzeHit(ctx, b, extDisabled) {
    const ev = b.ev;
    const hc = ev.HitConfig || {};
    const topo = getHitStaticTopology(ctx, ev, b.charId);

    const pre = {
        potGroup: topo.potGroup,
        zeroed: topo.potGroup ? ctx.effectsDisabled.has('potentials:' + topo.potGroup) : false,
        loggedL: topo.loggedL,
        logRaw: topo.logRaw,
        potPerk: topo.potPerk,
        skillPerk: topo.skillPerk,
        potAff: topo.potAff,
        potAffFam: topo.potAffFam,
        noteAffFam: topo.noteAffFam,
        skillAff: topo.skillAff,
        lv: null,
        baseOps: [],
        rowIdx: topo.rowIdx,
    };

    let eUnits = _ecEntryUnits.get(extDisabled);
    if (!eUnits) { eUnits = new Map(); _ecEntryUnits.set(extDisabled, eUnits); }
    let eBuckets = _ecEntryBuckets.get(extDisabled);
    if (!eBuckets) { eBuckets = new Map(); _ecEntryBuckets.set(extDisabled, eBuckets); }

    // Build snapByKey from static snapRaw (only binds live extDisabled.has(occ.key))
    const snapByKey = new Map();
    if (topo.snapRaw.length) {
        const hasDis = extDisabled.size > 0;
        for (let gi = 0; gi < topo.snapRaw.length; gi++) {
            const rawG = topo.snapRaw[gi];
            const occs = new Array(rawG.occs.length);
            const g = { side: rawG.side, attrId: rawG.attrId, B: rawG.B, P: rawG.P, occs };
            for (let oi = 0; oi < rawG.occs.length; oi++) {
                const ro = rawG.occs[oi];
                occs[oi] = { key: ro.key, st: ro.st, v: ro.v, dis: hasDis && extDisabled.has(ro.key) };
                const arr = snapByKey.get(ro.key);
                if (arr) { if (arr[arr.length - 1] !== g) arr.push(g); }
                else snapByKey.set(ro.key, [g]);
            }
        }
    }

    // Build deltaIdx directly from deduplicated sideGroups + dictEntries (zero raw effect rescans!)
    const deltaIdx = new Map();
    const attackerCharId = b.charId;
    for (let si = 0; si < topo.sideGroups.length; si++) {
        const blk = topo.sideGroups[si];
        const items = blk.items;
        const prefix = blk.sideStr + ':';
        for (let ii = 0; ii < items.length; ii++) {
            const it = items[ii];
            const dKey = prefix + it.cid;
            if (!it.hasVal) { deltaIdx.set(dKey, null); continue; }
            const first = it.first;
            const erL = dcResolveLegacyEffectRow(ctx, first, attackerCharId, false) || first;
            const override = dcGetLevelOverride(ctx, erL, blk.sideStr, extDisabled, attackerCharId);
            const attrType = override?.newAttrType ?? erL.attrType;
            let subType = override?.newSubType ?? erL.subType;
            let amount;
            if (first.fromOwnerSnapshot && first.baseStatOnSnapshot != null) {
                const P = first.pctStatOnSnapshot || 0;
                amount = first.subType === 1
                    ? first.value * (1 + P) * it.count
                    : first.baseStatOnSnapshot * first.value * it.count;
                subType = 1;
            } else {
                amount = (override ? override.newValue : erL.value) * it.count;
            }
            if (blk.sideNum === 0 && it.cid === WBA_EFFECT_ID) {
                const lp = dcWideBladeParams(first.valueConfigId);
                amount = dcWideBladeConv(dcWideBladeAA(ev._aPacked || ev.AttackerStats?.attrs), lp.ratio, lp.step, lp.cap, lp.threshold);
            }
            deltaIdx.set(dKey, {
                attrType, subType, amount, stacks: it.count,
                effType: first.effectType,
                isRec: !!(erL.isRecordEffect ?? first.isRecordEffect),
            });
        }
    }

    for (let di = 0; di < topo.dictEntries.length; di++) {
        const d = topo.dictEntries[di];
        if (!d.hasVal) { deltaIdx.set(d.key, null); continue; }
        const e = d.e;
        const stacks = d.stacks;
        const override = dcGetLevelOverride(ctx, e, d.sideStr, extDisabled, attackerCharId, true);
        const amount = (override ? override.newValue : e.value) * stacks;
        deltaIdx.set(d.key, {
            attrType: override?.newAttrType ?? e.attrType,
            subType: override?.newSubType ?? e.subType,
            amount, stacks, isDict: true,
        });
    }
    pre.snapByKey = snapByKey;
    pre.deltaIdx = deltaIdx;

    const elem = hc.elementType;
    const lv = [];
    const hasDis = extDisabled.size > 0;

    for (let i = 0; i < topo.lvEffRaw.length; i++) {
        const { side, e, n } = topo.lvEffRaw[i];
        if (side === 0 && e.configId === WBA_EFFECT_ID) {
            const erW = dcResolveLegacyEffectRow(ctx, e, attackerCharId, false) || e;
            const entryW = ecMakeEntry(ctx, e, erW, side, false, n, attackerCharId, elem);
            if (entryW) {
                const baseOvW = dcGetLevelOverride(ctx, erW, 'attacker', extDisabled, attackerCharId, false);
                entryW.baseOvV = baseOvW ? baseOvW.newValue : null;
                entryW.baseOvVc = (baseOvW && baseOvW.newValueConfigId) ? baseOvW.newValueConfigId : null;
                entryW.disKey = 'attacker:' + e.configId + ':' + (erW.valueConfigId ?? '');
                entryW.rowDis = hasDis && extDisabled.has(entryW.disKey);
                lv.push(entryW);
                if (!entryW.rowDis && entryW.baseOvVc && entryW.baseOvVc !== erW.valueConfigId) {
                    const aaNow = dcWideBladeAA(b.disOnly.aStats);
                    const lpW = dcWideBladeParams(erW.valueConfigId);
                    const epW = dcWideBladeParams(entryW.baseOvVc);
                    const d = dcWideBladeConv(aaNow, epW.ratio, epW.step, epW.cap, epW.threshold)
                        - dcWideBladeConv(aaNow, lpW.ratio, lpW.step, lpW.cap, lpW.threshold);
                    if (d !== 0) pre.baseOps.push([0, WBA_DST_ATTR, 1, d]);
                }
            }
            continue;
        }
        const er = dcResolveLegacyEffectRow(ctx, e, attackerCharId, false) || e;
        const vcid = er.valueConfigId ?? null;
        const slotNum = e.slotNum ?? 0;
        const ltd = e.levelTypeData ?? null;
        const ld = e.levelData ?? null;
        let bucket = eBuckets.get(e.configId);
        if (!bucket) { bucket = []; eBuckets.set(e.configId, bucket); }
        let key = null, rowDis = false, u;
        for (let bi = 0; bi < bucket.length; bi++) {
            const c = bucket[bi];
            if (c.lvVer === ctx.levelStateVersion && c.side === side && c.charId === attackerCharId
                && c.n === n && c.elem === elem && c.vcid === vcid && c.slotNum === slotNum
                && c.ltd === ltd && c.ld === ld && c.value === e.value
                && c.attrType === e.attrType && c.subType === e.subType && c.effectType === e.effectType) {
                key = c.key;
                rowDis = hasDis && extDisabled.has(key);
                u = c.u;
                break;
            }
        }
        if (u === undefined) {
            key = sideStr(side) + ':' + e.configId + ':' + (er.valueConfigId ?? '');
            rowDis = hasDis && extDisabled.has(key);
            const uKey = ctx.levelStateVersion + '|' + attackerCharId + ':' + side + ':' + e.configId + ':'
                + (er.valueConfigId ?? '') + ':' + slotNum + ':' + (e.levelTypeData ?? '')
                + ':' + (e.levelData ?? '') + ':' + (e.value ?? '') + ':' + (e.effectType ?? '')
                + ':' + (e.attrType ?? '') + ':' + (e.subType ?? '') + ':' + n + ':' + elem;
            u = eUnits.get(uKey);
            if (u === undefined) {
                const entry = ecMakeEntry(ctx, e, er, side, false, n, attackerCharId, elem);
                if (!entry) u = null;
                else {
                    const baseOv = dcGetLevelOverride(ctx, er, sideStr(side), extDisabled, attackerCharId, false);
                    entry.baseOvV = baseOv ? baseOv.newValue : null;
                    entry.rowDis = rowDis;
                    entry.disKey = key;
                    u = { entry, bops: (!rowDis && ecEntryOps(entry, entry.baseOvV)) || null };
                }
                eUnits.set(uKey, u);
            }
            bucket.push({
                lvVer: ctx.levelStateVersion, side, charId: attackerCharId, n, elem, vcid, slotNum, ltd, ld,
                value: e.value, attrType: e.attrType, subType: e.subType, effectType: e.effectType, key, u,
            });
        }
        if (!u) continue;
        if (!rowDis && u.bops) pre.baseOps.push(...u.bops);
        lv.push(u.entry);
    }

    for (let di = 0; di < topo.dictEntries.length; di++) {
        const d = topo.dictEntries[di];
        if (!d.hasVal || !d.firstDict) continue;
        const e = d.e;
        const side = d.sideNum;
        const key = d.key;
        const rowDis = hasDis && extDisabled.has(key);
        const n = d.stacks;
        const uKey = ctx.levelStateVersion + '|' + attackerCharId + ':d' + side + ':' + d.cid + ':'
            + (e.valueConfigId ?? '') + ':' + (e.slotNum ?? 0) + ':' + (e.levelTypeData ?? '')
            + ':' + (e.levelData ?? '') + ':' + (e.value ?? '') + ':' + (e.attrType ?? '')
            + ':' + (e.subType ?? '') + ':' + n + ':' + elem;
        let u = eUnits.get(uKey);
        if (u === undefined) {
            const entry = ecMakeEntry(ctx, e, e, side, true, n, attackerCharId, elem);
            if (!entry) u = null;
            else {
                const baseOv = dcGetLevelOverride(ctx, e, d.sideStr, extDisabled, attackerCharId, true);
                entry.baseOvV = baseOv ? baseOv.newValue : null;
                entry.rowDis = rowDis;
                entry.disKey = key;
                u = { entry, bops: (!rowDis && ecEntryOps(entry, entry.baseOvV)) || null };
            }
            eUnits.set(uKey, u);
        }
        if (!u) continue;
        if (!rowDis && u.bops) pre.baseOps.push(...u.bops);
        lv.push(u.entry);
    }

    // Wide Blade Arc: fold AA DMG baseline moves into Mark
    if (pre.baseOps.length) {
        const wba = lv.find(e => e.configId === WBA_EFFECT_ID && e.side === 0);
        if (wba && !wba.rowDis) {
            let q = null;
            for (const op of pre.baseOps) {
                if (op[0] !== 0 || op[1] !== WBA_SRC_ATTR) continue;
                if (!q) q = ecReadQuad(b.disOnly?.aStats, WBA_SRC_ATTR);
                q[op[2]] += op[3];
            }
            if (q) {
                const lpW = dcWideBladeParams(wba.valueConfigId);
                const capB = wba.baseOvVc ? (dcWideBladeParams(wba.baseOvVc).cap ?? lpW.cap) : lpW.cap;
                const cop = ecWbaAACouplingOp(q, dcWideBladeAA(b.disOnly.aStats),
                    { ratio: lpW.ratio, step: lpW.step, threshold: lpW.threshold, cap: capB });
                if (cop) pre.baseOps.push(cop);
            }
        }
    }

    pre.lv = lv;
    return pre;
}

// ─── Factor bases & intel ─────────────────────────────────────────────────────
export function ecBuildIntel(ctx, b, pre, ecDis, extDisabled, precomputedZero = null) {
    const ev = b.ev;
    const hc = ev.HitConfig || {};
    const dp = ev.DamageParams || {};
    const bonuses = ctx.bonus;
    const bon = (k) => bonuses[k] || 0;
    const aStats = b.disOnly.aStats, dStats = b.disOnly.dStats;

    const factorSet = (fields, sa) => ({
        f: {
            multiplier: fields.multiplier,
            baseAtk: fields.baseAtk, atkPct: fields.atkPct, atkAbs: fields.atkAbs,
            elemPct: fields.elemPct, elemTakenPct: fields.elemTakenPct,
            dmgTypePct: fields.dmgTypePct, dmgTypeTakenPct: fields.dmgTypeTakenPct,
            critRate: fields.critRate, critDmg: fields.critDmg,
            penF: calcPenRes(fields._aStats, fields._dStats, fields._el, bon('pen'), bon('res')),
            defF: (() => {
                const effDefBonus = bon('effectiveDef');
                const x = fields.effectiveDef + effDefBonus;
                const live = effDefBonus !== 0 ? 1 - (x * 40) / (x * 32 + 24000) : fields.defAmend;
                return live + bon('defAmend');
            })(),
            envAmend: fields.envAmend,
            genDmg: fields.genDmg, intensity: fields.intensity, finalDmg: fields.finalDmg,
            genDmgRcd: fields.genDmgRcd, tough: fields.toughnessBroken,
            skillInt: fields.skillIntensity,
        },
        comp: {
            pen0: fields.pen + bon('pen'), res0: fields.res + bon('res'),
            ign0: statValue(sa, ELEM_IGN_STAT[fields._el]),
            vul0: statValue(sa, 55),
            defRaw0: fields._defRaw, defIg0: fields._defIgnore, defPen0: fields._defPenetrate,
            cr6_0: statValue(sa, 6),
            crX_0: critRateExtraIdx(hc.damageType) != null ? statValue(sa, critRateExtraIdx(hc.damageType)) : 0,
            cd8_0: statValue(sa, 8),
            cdX_0: critDmgExtraIdx(hc.damageType) != null ? statValue(sa, critDmgExtraIdx(hc.damageType)) : 0,
        },
    });

    const fieldsZero = precomputedZero ? precomputedZero.f : calcHitFields(ctx, ev, b.disOnly, extDisabled, ctx.effectLevelOverrides);
    const zeroDmg = precomputedZero ? precomputedZero.d : calcDamage(fieldsZero, bonuses, ecDis);
    const zeroSet = factorSet(fieldsZero, aStats);

    const intel = {
        aStats, dStats,
        dis: ecDis,
        disMask: ecComputeDisMask(ecDis),
        el: fieldsZero._el, dt: hc.damageType,
        expected: ecDis.has('critRate'),
        isCrit: !!dp.isCrit,
        disBA: ecDis.has('baseAtk'), disAP: ecDis.has('atkPct'),
        f: zeroSet.f,
        fb: {
            baseAtk: bon('baseAtk'), atkPct: bon('atkPct'), atkMulti: bon('atkMulti'),
            elemPct: bon('elemPct'), elemTakenPct: bon('elemTakenPct'),
            dmgTypePct: bon('dmgTypePct'), dmgTypeTakenPct: bon('dmgTypeTakenPct'),
            critRate: bon('critRate'), critDmg: bon('critDmg'),
            pen: bon('pen'), res: bon('res'), effDef: bon('effectiveDef'), defAmend: bon('defAmend'),
            multiplier: bon('multiplier'), envAmend: bon('envAmend'),
            genDmg: bon('genDmg'), intensity: bon('intensity'), finalDmg: bon('finalDmg'),
            genDmgRcd: bon('genDmgRcd'), tough: bon('toughnessBroken'), skillInt: bon('skillIntensity'),
        },
        ...zeroSet.comp,
        baseAttr: dcHitBaseAttr(hc),
        readers: ecReadersFor(fieldsZero._el, hc.damageType, ecDis.has('critRate'), dcHitBaseAttr(hc)),
        zeroDmg,
        baseDmg: zeroDmg,
        refDmg: zeroDmg,
        hasBaseOps: pre.baseOps.length > 0,
        loggedL: pre.loggedL,
        logRaw: pre.logRaw,
        potPerk: pre.potPerk,
        skillPerk: pre.skillPerk,
        hm: (dp.skillLevel != null) ? resolveHitLevelMap(hc.hitDamageId) : null,
        potAff: pre.potAff,
        potAffFam: pre.potAffFam,
        noteAffFam: pre.noteAffFam,
        potGroup: pre.potGroup,
        zeroed: pre.zeroed,
        skillAff: pre.skillAff,
        lv: pre.lv,
        snapByKey: pre.snapByKey,
        deltaIdx: pre.deltaIdx,
        _rowIdx: pre.rowIdx || null,
    };

    if (pre.baseOps.length) {
        const baseState = ecApplyOps(b.disOnly, pre.baseOps);
        const fieldsBase = calcHitFields(ctx, ev, baseState, extDisabled, ctx.effectLevelOverrides);
        const baseDmg = calcDamage(fieldsBase, bonuses, ecDis);
        const baseSet = factorSet(fieldsBase, baseState.aStats);
        b.fields = fieldsBase;
        b.dmg = baseDmg;
        intel.baseDmg = baseDmg;
        b.statIntel = Object.assign({}, intel, {
            aStats: baseState.aStats, dStats: baseState.dStats,
            f: baseSet.f, ...baseSet.comp,
            refDmg: baseDmg,
        });
    } else {
        b.fields = fieldsZero;
        b.dmg = zeroDmg;
        b.statIntel = intel;
    }
    return intel;
}

// ─── Closed-form damage evaluation (zero-allocation fast path + scratch path) ─
export function ecAnalyticDamage1(an, side, attr, kind, amt) {
    if (attr == null || attr < 0 || attr >= 98) return an.refDmg;
    const rl = an.readers[(side << 7) | attr];
    if (!rl) return an.refDmg;
    const f = an.f, fb = an.fb, dm = an.disMask;
    if ((dm & DIS_MULT) === 0 && (f.multiplier + fb.multiplier) === 0) return 0;

    const stats = side === 0 ? an.aStats : an.dStats;
    let o, b, p, x;
    if (stats instanceof Float64Array) {
        const off = attr << 2;
        o = stats[off]; b = stats[off + 1]; p = stats[off + 2]; x = stats[off + 3];
    } else {
        const s = stats[attr];
        o = s ? (s.origin || 0) : 0; b = s ? (s.base || 0) : 0; p = s ? (s.pct || 0) : 0; x = s ? (s.abs || 0) : 0;
    }
    if (kind === 0) o += amt;
    else if (kind === 1) b += amt;
    else if (kind === 2) p += amt;
    else x += amt;

    const sv = (o + b) * (1 + p) + x;
    const sb = o + b;

    let baseAtk = f.baseAtk, atkPct = f.atkPct, atkAbs = f.atkAbs;
    let elemPct = f.elemPct, elemTakenPct = f.elemTakenPct;
    let dmgTypePct = f.dmgTypePct, dmgTypeTakenPct = f.dmgTypeTakenPct;
    let critRate = f.critRate, critDmg = f.critDmg;
    let pen = an.pen0, res = an.res0, ign = an.ign0, vul = an.vul0;
    let defRaw = an.defRaw0, defIg = an.defIg0, defPen = an.defPen0;
    let genDmg = f.genDmg, intensity = f.intensity, finalDmg = f.finalDmg;
    let genDmgRcd = f.genDmgRcd, tough = f.tough, skillInt = f.skillInt;
    let penTouched = false, defTouched = false;

    for (let i = 0; i < rl.length; i++) {
        switch (rl[i]) {
            case EC_OP_BASE_ATK: baseAtk = sb; break;
            case EC_OP_ATK_PCT: atkPct = 1 + p; break;
            case EC_OP_ATK_ABS: atkAbs = x; break;
            case EC_OP_ELEM_PCT: elemPct = sv; break;
            case EC_OP_ELEM_TAKEN: elemTakenPct = sv; break;
            case EC_OP_DT_PCT: dmgTypePct = sv; break;
            case EC_OP_DT_TAKEN: dmgTypeTakenPct = sv; break;
            case EC_OP_CRIT_RATE: critRate = (attr === 6) ? (sv + an.crX_0) : (an.cr6_0 + sv); break;
            case EC_OP_CRIT_DMG: critDmg = (attr === 8) ? (sv + an.cdX_0) : (an.cd8_0 + sv); break;
            case EC_OP_PEN: pen = sv + fb.pen; penTouched = true; break;
            case EC_OP_RES: res = sv + fb.res; penTouched = true; break;
            case EC_OP_IGN: ign = sv; penTouched = true; break;
            case EC_OP_VUL: vul = sv; penTouched = true; break;
            case EC_OP_DEF_RAW: defRaw = sv; defTouched = true; break;
            case EC_OP_DEF_IGN: defIg = sv; defTouched = true; break;
            case EC_OP_DEF_PEN: defPen = sv; defTouched = true; break;
            case EC_OP_GEN_DMG: genDmg = sv; break;
            case EC_OP_INTENSITY: intensity = sv; break;
            case EC_OP_FINAL_DMG: finalDmg = sv; break;
            case EC_OP_GEN_DMG_RCD: genDmgRcd = sv; break;
            case EC_OP_TOUGH: tough = sv; break;
            case EC_OP_SKILL_INT: skillInt = sv + 1; break;
        }
    }

    let v = 1;
    if ((dm & DIS_MULT) === 0) v *= f.multiplier + fb.multiplier;
    if ((dm & DIS_ATK) === 0) {
        if (an.disBA && an.disAP) v *= 1 + fb.atkMulti;
        else {
            const bv = an.disBA ? 1 : (baseAtk + fb.baseAtk);
            const pv = an.disAP ? 1 : (atkPct + fb.atkPct);
            v *= (bv * pv + atkAbs) + fb.atkMulti;
        }
    }
    if ((dm & DIS_ELEM) === 0) v *= elemPct + fb.elemPct;
    if ((dm & DIS_ELEM_T) === 0) v *= elemTakenPct + fb.elemTakenPct;
    if ((dm & DIS_DT) === 0) v *= dmgTypePct + fb.dmgTypePct;
    if ((dm & DIS_DT_T) === 0) v *= dmgTypeTakenPct + fb.dmgTypeTakenPct;
    if ((dm & DIS_CRIT_DMG) === 0) {
        if (an.expected) {
            const crRaw = critRate + fb.critRate;
            const crExp = crRaw <= 0 ? 0 : crRaw >= 1 ? 1 : crRaw;
            v *= 1 + crExp * ((critDmg + fb.critDmg) - 1);
        } else if (an.isCrit) {
            v *= (critDmg + fb.critDmg);
        }
    }
    if ((dm & DIS_PEN) === 0) {
        v *= penTouched ? ecPenFactorOf(res * (1 - ign) - pen, vul) : f.penF;
    }
    if ((dm & DIS_DEF) === 0) {
        if (defTouched) {
            const effDef = defRaw * (1 - defIg) - defPen;
            const dx = effDef + fb.effDef;
            v *= (1 - (dx * 40) / (dx * 32 + 24000)) + fb.defAmend;
        } else {
            v *= f.defF;
        }
    }
    if ((dm & DIS_ENV) === 0) v *= (f.envAmend + fb.envAmend);
    if ((dm & DIS_GEN) === 0) v *= genDmg + fb.genDmg;
    if ((dm & DIS_INT) === 0) v *= intensity + fb.intensity;
    if ((dm & DIS_FINAL) === 0) v *= finalDmg + fb.finalDmg;
    if ((dm & DIS_GEN_R) === 0) v *= genDmgRcd + fb.genDmgRcd;
    if ((dm & DIS_TOUGH) === 0) v *= tough + fb.tough;
    if ((dm & DIS_SKILL_INT) === 0) v *= skillInt + fb.skillInt;
    return Math.floor(v);
}

export function ecAnalyticDamage(an, dlist, multRaw) {
    const nOps = dlist ? dlist.length : 0;
    if (nOps === 1 && multRaw == null) {
        const op = dlist[0];
        return ecAnalyticDamage1(an, op[0], op[1], op[2], op[3]);
    }
    if (nOps === 0 && multRaw == null) return an.refDmg;

    const f = an.f, fb = an.fb, dm = an.disMask;
    if ((dm & DIS_MULT) === 0) {
        const multF = (multRaw != null ? multRaw : f.multiplier) + fb.multiplier;
        if (multF === 0) return 0;
    }

    const aStats = an.aStats;
    const dStats = an.dStats;
    const isF64 = aStats instanceof Float64Array;

    let gen = ++_ecGen;
    if (gen >= 0x7fffffff) {
        _ecScratchStamp.fill(0);
        gen = _ecGen = 1;
    }
    let touchedCount = 0;

    for (let i = 0; i < nOps; i++) {
        const op = dlist[i];
        const side = op[0], attr = op[1], kind = op[2], amt = op[3];
        if (attr == null || attr < 0 || attr >= 98) continue;
        const key = (side << 7) | attr;
        const off = key << 2;
        if (_ecScratchStamp[key] !== gen) {
            _ecScratchStamp[key] = gen;
            _ecTouchedKeys[touchedCount++] = key;
            const stats = side === 0 ? aStats : dStats;
            if (isF64) {
                const soff = attr << 2;
                _ecScratchVal[off] = stats[soff];
                _ecScratchVal[off + 1] = stats[soff + 1];
                _ecScratchVal[off + 2] = stats[soff + 2];
                _ecScratchVal[off + 3] = stats[soff + 3];
            } else {
                const s = stats[attr];
                _ecScratchVal[off] = s ? (s.origin || 0) : 0;
                _ecScratchVal[off + 1] = s ? (s.base || 0) : 0;
                _ecScratchVal[off + 2] = s ? (s.pct || 0) : 0;
                _ecScratchVal[off + 3] = s ? (s.abs || 0) : 0;
            }
        }
        _ecScratchVal[off + kind] += amt;
    }

    let baseAtk = f.baseAtk, atkPct = f.atkPct, atkAbs = f.atkAbs;
    let elemPct = f.elemPct, elemTakenPct = f.elemTakenPct;
    let dmgTypePct = f.dmgTypePct, dmgTypeTakenPct = f.dmgTypeTakenPct;
    let critRate = f.critRate, critDmg = f.critDmg;
    let pen = an.pen0, res = an.res0, ign = an.ign0, vul = an.vul0;
    let defRaw = an.defRaw0, defIg = an.defIg0, defPen = an.defPen0;
    let genDmg = f.genDmg, intensity = f.intensity, finalDmg = f.finalDmg;
    let genDmgRcd = f.genDmgRcd, tough = f.tough, skillInt = f.skillInt;
    let penTouched = false, defTouched = false;

    const svOf = (side, attr) => {
        if (attr == null) return 0;
        const k = (side << 7) | attr;
        if (_ecScratchStamp[k] === gen) {
            const off = k << 2;
            return (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3];
        }
        const stats = side === 0 ? aStats : dStats;
        if (isF64) {
            const soff = attr << 2;
            return (stats[soff] + stats[soff + 1]) * (1 + stats[soff + 2]) + stats[soff + 3];
        }
        const s = stats[attr];
        return ecSvQuad(s?.origin, s?.base, s?.pct, s?.abs);
    };

    const ba = an.baseAttr || 1;
    const readers = an.readers;
    for (let ti = 0; ti < touchedCount; ti++) {
        const key = _ecTouchedKeys[ti];
        const rl = readers[key];
        if (!rl) continue;
        const off = key << 2;
        for (let ri = 0; ri < rl.length; ri++) {
            switch (rl[ri]) {
                case EC_OP_BASE_ATK: baseAtk = _ecScratchVal[ba << 2] + _ecScratchVal[(ba << 2) + 1]; break;
                case EC_OP_ATK_PCT: atkPct = 1 + _ecScratchVal[(ba << 2) + 2]; break;
                case EC_OP_ATK_ABS: atkAbs = _ecScratchVal[(ba << 2) + 3]; break;
                case EC_OP_ELEM_PCT: elemPct = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; break;
                case EC_OP_ELEM_TAKEN: elemTakenPct = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; break;
                case EC_OP_DT_PCT: dmgTypePct = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; break;
                case EC_OP_DT_TAKEN: dmgTypeTakenPct = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; break;
                case EC_OP_CRIT_RATE: critRate = svOf(0, 6) + svOf(0, critRateExtraIdx(an.dt)); break;
                case EC_OP_CRIT_DMG: critDmg = svOf(0, 8) + svOf(0, critDmgExtraIdx(an.dt)); break;
                case EC_OP_PEN: pen = ((_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]) + fb.pen; penTouched = true; break;
                case EC_OP_RES: res = ((_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]) + fb.res; penTouched = true; break;
                case EC_OP_IGN: ign = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; penTouched = true; break;
                case EC_OP_VUL: vul = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; penTouched = true; break;
                case EC_OP_DEF_RAW: defRaw = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; defTouched = true; break;
                case EC_OP_DEF_IGN: defIg = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; defTouched = true; break;
                case EC_OP_DEF_PEN: defPen = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; defTouched = true; break;
                case EC_OP_GEN_DMG: genDmg = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; break;
                case EC_OP_INTENSITY: intensity = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; break;
                case EC_OP_FINAL_DMG: finalDmg = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; break;
                case EC_OP_GEN_DMG_RCD: genDmgRcd = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; break;
                case EC_OP_TOUGH: tough = (_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]; break;
                case EC_OP_SKILL_INT: skillInt = ((_ecScratchVal[off] + _ecScratchVal[off + 1]) * (1 + _ecScratchVal[off + 2]) + _ecScratchVal[off + 3]) + 1; break;
            }
        }
    }

    let v = 1;
    if ((dm & DIS_MULT) === 0) v *= (multRaw != null ? multRaw : f.multiplier) + fb.multiplier;
    if ((dm & DIS_ATK) === 0) {
        if (an.disBA && an.disAP) v *= 1 + fb.atkMulti;
        else {
            const bv = an.disBA ? 1 : (baseAtk + fb.baseAtk);
            const pv = an.disAP ? 1 : (atkPct + fb.atkPct);
            v *= (bv * pv + atkAbs) + fb.atkMulti;
        }
    }
    if ((dm & DIS_ELEM) === 0) v *= elemPct + fb.elemPct;
    if ((dm & DIS_ELEM_T) === 0) v *= elemTakenPct + fb.elemTakenPct;
    if ((dm & DIS_DT) === 0) v *= dmgTypePct + fb.dmgTypePct;
    if ((dm & DIS_DT_T) === 0) v *= dmgTypeTakenPct + fb.dmgTypeTakenPct;
    if ((dm & DIS_CRIT_DMG) === 0) {
        if (an.expected) {
            const crRaw = critRate + fb.critRate;
            const crExp = crRaw <= 0 ? 0 : crRaw >= 1 ? 1 : crRaw;
            v *= 1 + crExp * ((critDmg + fb.critDmg) - 1);
        } else if (an.isCrit) {
            v *= (critDmg + fb.critDmg);
        }
    }
    if ((dm & DIS_PEN) === 0) {
        v *= penTouched ? ecPenFactorOf(res * (1 - ign) - pen, vul) : f.penF;
    }
    if ((dm & DIS_DEF) === 0) {
        if (defTouched) {
            const effDef = defRaw * (1 - defIg) - defPen;
            const x = effDef + fb.effDef;
            v *= (1 - (x * 40) / (x * 32 + 24000)) + fb.defAmend;
        } else {
            v *= f.defF;
        }
    }
    if ((dm & DIS_ENV) === 0) v *= (f.envAmend + fb.envAmend);
    if ((dm & DIS_GEN) === 0) v *= genDmg + fb.genDmg;
    if ((dm & DIS_INT) === 0) v *= intensity + fb.intensity;
    if ((dm & DIS_FINAL) === 0) v *= finalDmg + fb.finalDmg;
    if ((dm & DIS_GEN_R) === 0) v *= genDmgRcd + fb.genDmgRcd;
    if ((dm & DIS_TOUGH) === 0) v *= tough + fb.tough;
    if ((dm & DIS_SKILL_INT) === 0) v *= skillInt + fb.skillInt;
    return Math.floor(v);
}

// ─── Level-move & general what-if evaluation ──────────────────────────────────
export function ecMultiplierFor(an, Lcand) {
    if (Lcand == null) return null;
    let mult;
    const loggedL = an.loggedL;
    if (loggedL == null || Lcand === loggedL) mult = an.logRaw;
    else if (Lcand <= 0) mult = 0;
    else {
        const hm = an.hm;
        if (hm && hm.sp && hm.sp.length) {
            const idx = Math.min(Math.max(Lcand - 1, 0), hm.sp.length - 1);
            const nv = hm.sp[idx];
            mult = nv != null ? nv / 10000 / 100 : an.logRaw;
        } else {
            mult = an.logRaw;
        }
    }
    return (mult === an.f.multiplier) ? null : mult;
}

export function ecLevelNetDamage(an, kind, key, Lc) {
    const dmg = ecLevelMovesNetDamage(an, new Map([[kind + ':' + key, Lc]]));
    return dmg !== null ? dmg : an.baseDmg;
}

export function ecLevelMovesNetDamage(an, changes, extraOps) {
    const dlist = [];
    let changed = false;
    let wbaTarget = null;
    let aaQuad = null;
    for (const entry of an.lv) {
        if (entry.rowDis) continue;
        if (entry.configId === WBA_EFFECT_ID && entry.side === 0) {
            const Lc = changes.get(entry.kind + ':' + entry.cand);
            const r = ecWbaLevelMove(an, entry, Lc);
            if (r.changed) changed = true;
            if (r.delta !== 0) dlist.push([0, WBA_DST_ATTR, 1, r.delta]);
            wbaTarget = r.target;
            continue;
        }
        const Lc = changes.get(entry.kind + ':' + entry.cand);
        const relevant = Lc !== undefined;
        const ovV = relevant ? ecEntryOvValue(entry, Lc) : entry.baseOvV;
        if (relevant && ovV !== entry.baseOvV) changed = true;
        const ops = ecEntryOps(entry, ovV);
        if (ops) {
            for (const op of ops) {
                dlist.push(op);
                if (op[0] === 0 && op[1] === WBA_SRC_ATTR) {
                    if (!aaQuad) aaQuad = ecReadQuad(an.aStats, WBA_SRC_ATTR);
                    aaQuad[op[2]] += op[3];
                }
            }
        }
    }
    if (wbaTarget && aaQuad) {
        const cop = ecWbaAACouplingOp(aaQuad, dcWideBladeAA(an.aStats), wbaTarget);
        if (cop) dlist.push(cop);
    }
    if (extraOps && extraOps.length) {
        for (const op of extraOps) dlist.push(op);
        changed = true;
    }
    let multRaw = null;
    if (an.skillPerk != null && changes.has('skill:' + an.skillPerk)) {
        multRaw = ecMultiplierFor(an, changes.get('skill:' + an.skillPerk));
        if (multRaw != null) changed = true;
    } else if (an.potPerk != null && changes.has('pot:' + an.potPerk)) {
        multRaw = ecMultiplierFor(an, changes.get('pot:' + an.potPerk));
        if (multRaw != null) changed = true;
    }
    if (!changed) return null;
    if (!dlist.length && multRaw == null) return an.refDmg;
    return ecAnalyticDamage(an, dlist, multRaw);
}

export function ecWhatIfSrcAffects(b, src) {
    const c = src.indexOf(':');
    const kind = src.slice(0, c), id = src.slice(c + 1);
    if (kind === 'pot') return b.intel.potAff.has(Number(id));
    if (kind === 'skill') return b.intel.skillAff.has(id);
    return b.intel.noteAffFam.has(Number(id));
}

function buildHitRowIndex(ctx, b) {
    const intel = b.intel;
    if (intel._rowIdx) return intel._rowIdx;
    // Map disable-key -> array of pre-resolved row records for O(|dis| + |en|) ecWhatIfRowOps!
    // Each entry: { sideNum, isDict, isWba, wbaVcId, disKey, configId, deltaKey, attrType, subType, value, stacks }
    const byKey = new Map();
    const pushRow = (k, rec) => {
        let arr = byKey.get(k);
        if (!arr) { arr = []; byKey.set(k, arr); }
        arr.push(rec);
    };
    const blks = [
        [0, 'attacker', b.ev.AttackerEffects?.effects, b.ev.AttackerAttrDict],
        [0, 'attacker', b.ev.AttackerRecord?.effects, null],
        [1, 'defender', b.ev.DefenderEffects?.effects, b.ev.DefenderAttrDict],
    ];
    for (let bi = 0; bi < blks.length; bi++) {
        const [sideNum, sideName, list, dict] = blks[bi];
        if (list && list.length) {
            const seen = new Set();
            for (let i = 0; i < list.length; i++) {
                const e = list[i];
                if (!isAllowedEffectType(e.effectType) || e.fromOwnerSnapshot) continue;
                const cid = e.configId;
                if (cid == null || seen.has(cid)) continue;
                seen.add(cid);
                const er = dcResolveLegacyEffectRow(ctx, e, b.charId, false) || e;
                const key = sideName + ':' + cid + ':' + (er.valueConfigId ?? '');
                pushRow(key, {
                    sideNum,
                    isDict: false,
                    isWba: sideNum === 0 && cid === WBA_EFFECT_ID,
                    wbaVcId: er.valueConfigId,
                    deltaKey: sideName + ':' + cid,
                });
            }
        }
        if (Array.isArray(dict) && dict.length) {
            const seen = new Set();
            for (let i = 0; i < dict.length; i++) {
                const e = dict[i];
                if (e.attrType == null || e.subType == null || e.value == null) continue;
                const cid = e.configId ?? e.attrId;
                if (cid == null) continue;
                const key = sideName + ':dict:' + cid + ':' + (e.valueConfigId ?? '') + ':' + (e.slotNum ?? 0);
                if (seen.has(key)) continue;
                seen.add(key);
                pushRow(key, {
                    sideNum,
                    isDict: true,
                    deltaKey: key,
                    attrType: e.attrType,
                    subType: e.subType,
                    value: e.value,
                    stacks: e.stacks != null ? e.stacks : 1,
                });
            }
        }
    }
    intel._rowIdx = byKey;
    return byKey;
}

export function ecWhatIfRowOps(ctx, b, dis, en) {
    if (!dis.size && !en.size) return null;
    const intel = b.intel;
    const dlist = [];

    let lvByKey = intel._lvByKey;
    if (!lvByKey) {
        lvByKey = new Map();
        for (const entry of intel.lv) {
            if (!entry.isAttr) lvByKey.set(sideStr(entry.side) + ':' + entry.configId, entry);
        }
        intel._lvByKey = lvByKey;
    }

    const rowIdx = buildHitRowIndex(ctx, b);

    // Lazy WBA state (only resolved if a toggled row touches attacker WBA_SRC_ATTR)
    let wbaChecked = false, wbaStZero = null, wbaOff = false;
    const ensureWba = () => {
        if (wbaChecked) return;
        wbaChecked = true;
        const st = dcWideBladeState(ctx, b.ev, ctx.effectsDisabled, false);
        if (st) {
            wbaStZero = Object.assign({}, st, { capEff: st.capLogged });
            wbaOff = dis.has(st.key) || (ctx.effectsDisabled.has(st.key) && !en.has(st.key));
        }
    };
    const pushOp = (sideNum, attr, kind, amt) => {
        dlist.push([sideNum, attr, kind, amt]);
        if (sideNum === 0 && attr === WBA_SRC_ATTR) {
            ensureWba();
            if (wbaStZero && !wbaOff) {
                const cop = dcWideBladeCoupledOp(intel.aStats, wbaStZero, kind, amt);
                if (cop) dlist.push(cop);
            }
        }
    };

    // 1. Snapshot groups touched by dis or en (O(|dis| + |en|))
    if (intel.snapByKey && intel.snapByKey.size) {
        let seenG = null;
        const collectSnaps = (keySet) => {
            for (const key of keySet) {
                const gs = intel.snapByKey.get(key);
                if (!gs) continue;
                if (!seenG) seenG = new Set();
                for (let i = 0; i < gs.length; i++) seenG.add(gs[i]);
            }
        };
        if (dis.size) collectSnaps(dis);
        if (en.size) collectSnaps(en);
        if (seenG) {
            for (const g of seenG) {
                let oldB = 0, oldP = 0, newB = 0, newP = 0;
                let anyOld = false, anyNew = false;
                for (let oi = 0; oi < g.occs.length; oi++) {
                    const occ = g.occs[oi];
                    const eff = dis.has(occ.key) ? true : (en.has(occ.key) ? false : occ.dis);
                    if (occ.dis) {
                        anyOld = true;
                        if (occ.st === 1) oldB += occ.v; else if (occ.st === 2) oldP += occ.v;
                    }
                    if (eff) {
                        anyNew = true;
                        if (occ.st === 1) newB += occ.v; else if (occ.st === 2) newP += occ.v;
                    }
                }
                const dOld = anyOld ? -(g.B * oldP + oldB * (1 + g.P - oldP)) : 0;
                const dNew = anyNew ? -(g.B * newP + newB * (1 + g.P - newP)) : 0;
                const amt = dNew - dOld;
                if (amt !== 0) pushOp(g.side, g.attrId, 1, amt);
            }
        }
    }

    // 2. Non-snapshot rows + attrDict rows touched by dis or en (O(|dis| + |en|)!)
    const processToggleKey = (key, wantDis) => {
        const wasDis = ctx.effectsDisabled.has(key);
        if (wantDis ? wasDis : !wasDis) return;
        const rows = rowIdx.get(key);
        if (!rows) return;
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            if (r.isWba) {
                const lpW = dcWideBladeParams(r.wbaVcId);
                const amtW = dcWideBladeConv(dcWideBladeAA(intel.aStats), lpW.ratio, lpW.step, lpW.cap, lpW.threshold);
                if (amtW !== 0) dlist.push([r.sideNum, WBA_DST_ATTR, 1, wantDis ? -amtW : amtW]);
                continue;
            }
            if (!r.isDict) {
                if (wantDis) {
                    const entry = lvByKey.get(r.deltaKey);
                    if (entry) {
                        const slot = ecOpSlot(entry.rMeta, entry.elem);
                        if (slot) pushOp(r.sideNum, slot[0], slot[1], -(entry.remVal * entry.n));
                    } else {
                        const delta = intel.deltaIdx.get(r.deltaKey);
                        if (delta) {
                            const kind = ecOpKind(delta.effType, delta.subType, delta.isRec, false, intel.el);
                            if (kind >= 0) pushOp(r.sideNum, delta.attrType, kind, -delta.amount);
                        }
                    }
                } else {
                    const delta = intel.deltaIdx.get(r.deltaKey);
                    if (delta) {
                        const kind = ecOpKind(delta.effType, delta.subType, delta.isRec, false, intel.el);
                        if (kind >= 0) pushOp(r.sideNum, delta.attrType, kind, delta.amount);
                    }
                }
            } else {
                const delta = intel.deltaIdx.get(r.deltaKey);
                if (!delta) continue;
                if (wantDis) {
                    const kind = ecOpKind(0, r.subType, false, true, intel.el);
                    if (kind >= 0) pushOp(r.sideNum, r.attrType, kind, -(r.value * r.stacks));
                } else {
                    const kind = ecOpKind(0, delta.subType, false, true, intel.el);
                    if (kind >= 0) pushOp(r.sideNum, delta.attrType, kind, delta.amount);
                }
            }
        }
    };

    for (const key of dis) processToggleKey(key, true);
    for (const key of en) processToggleKey(key, false);

    return dlist.length ? dlist : null;
}

export function ecWhatIfHitDamage(ctx, b, dis, en, lvlLc) {
    const intel = b.intel;
    const rowOps = ecWhatIfRowOps(ctx, b, dis, en);
    const hasLvl = !!(lvlLc && lvlLc.size > 0);
    // Fast path: when neither the baseline nor this what-if has any level overrides,
    // intel.lv produces zero ops and zero multiplier changes!
    if (!intel.hasBaseOps && !hasLvl) {
        if (!rowOps) return null;
        return ecAnalyticDamage(intel, rowOps, null);
    }
    const dlist = rowOps ? rowOps.slice() : [];
    let changed = rowOps != null;
    let wbaTarget = null;
    let aaQuad = null;
    for (const entry of intel.lv) {
        if (entry.rowDis) continue;
        if (dis.has(entry.disKey)) continue;
        if (entry.configId === WBA_EFFECT_ID && entry.side === 0) {
            const Lc = hasLvl ? lvlLc.get(entry._lk || (entry._lk = entry.kind + ':' + entry.cand)) : undefined;
            const r = ecWbaLevelMove(intel, entry, Lc);
            if (r.changed) changed = true;
            if (r.delta !== 0) dlist.push([0, WBA_DST_ATTR, 1, r.delta]);
            wbaTarget = r.target;
            continue;
        }
        const Lc = hasLvl ? lvlLc.get(entry._lk || (entry._lk = entry.kind + ':' + entry.cand)) : undefined;
        const ovV = Lc !== undefined ? ecEntryOvValue(entry, Lc) : entry.baseOvV;
        if (ovV !== entry.baseOvV) changed = true;
        const ops = ecEntryOps(entry, ovV);
        if (ops) {
            for (const op of ops) {
                dlist.push(op);
                if (op[0] === 0 && op[1] === WBA_SRC_ATTR) {
                    if (!aaQuad) aaQuad = ecReadQuad(intel.aStats, WBA_SRC_ATTR);
                    aaQuad[op[2]] += op[3];
                }
            }
        }
    }
    if (wbaTarget && aaQuad) {
        const cop = ecWbaAACouplingOp(aaQuad, dcWideBladeAA(intel.aStats), wbaTarget);
        if (cop) dlist.push(cop);
    }
    let multRaw = null;
    if (hasLvl) {
        if (intel.skillPerk != null) {
            const Lc = lvlLc.get('skill:' + intel.skillPerk);
            if (Lc !== undefined) { multRaw = ecMultiplierFor(intel, Lc); if (multRaw != null) changed = true; }
        } else if (intel.potPerk != null) {
            const Lc = lvlLc.get('pot:' + intel.potPerk);
            if (Lc !== undefined) { multRaw = ecMultiplierFor(intel, Lc); if (multRaw != null) changed = true; }
        }
    }
    if (!changed) return null;
    if (!dlist.length && multRaw == null) return intel.refDmg;
    return ecAnalyticDamage(intel, dlist, multRaw);
}

export function ecWhatIfLevelChanges(ctx, merged) {
    const m = new Map();
    for (const [potId, st] of ctx.potLevels) {
        const Lc = dcPotEffectiveLevel(ctx, st, merged);
        if (Lc !== dcPotEffectiveLevel(ctx, st, ctx.effectsDisabled)) m.set('pot:' + potId, Lc);
    }
    for (const [skey, st] of ctx.skillLevels) {
        const Lc = dcSkillEffectiveLevel(ctx, st, merged);
        if (Lc !== dcSkillEffectiveLevel(ctx, st, ctx.effectsDisabled)) m.set('skill:' + skey, Lc);
    }
    for (const [noteId, st] of ctx.noteLevels) {
        const Lc = dcNoteEffectiveLevel(ctx, st, merged);
        if (Lc !== dcNoteEffectiveLevel(ctx, st, ctx.effectsDisabled)) m.set('note:' + noteId, Lc);
    }
    return m;
}

// ─── Shared baseline cache (owned by Worker or engine session) ────────────────
let _ecIntelSeq = 0;

export function createSharedBaselineCache() {
    const cache = {
        sig: null,
        hitsRef: null,
        entries: null,
        pendingChange: null, // Set of keys changed since last build, or false = force full rebuild
    };

    function buildHit(ctx, ev, setMinusPot, hitCache) {
        const b = { ev, disOnly: null, dead: false, charId: dcEventCharId(ev), intel: null, dmg: 0, fields: null, statIntel: null };
        const cached = hitCache ? hitCache.peek(ctx, ev) : null;
        // Reuse hitCache's resolved stats/fields directly when no level overrides were applied
        // and the hit wasn't zeroed by a potentials:* disable (zero duplicate dcApplyEffectOverrides/calcHitFields!).
        if (cached && cached.f && !cached.f._potentialsDisabled && !cached.f._hasLevelOverride) {
            b.disOnly = { aStats: cached.f._aStats, dStats: cached.f._dStats };
            const pre = ecPreanalyzeHit(ctx, b, setMinusPot);
            const reuseZero = pre.baseOps.length === 0 ? cached : null;
            b.intel = ecBuildIntel(ctx, b, pre, ctx.disabled, setMinusPot, reuseZero);
        } else {
            b.disOnly = dcApplyEffectOverrides(ctx, ev, setMinusPot, ctx.effectLevelOverrides, true);
            const pre = ecPreanalyzeHit(ctx, b, setMinusPot);
            b.intel = ecBuildIntel(ctx, b, pre, ctx.disabled, setMinusPot);
        }
        b.intel._eid = ++_ecIntelSeq;
        b.dead = dcIsCharDisabledHit(ctx, ev) || !!b.disOnly._potentialsDisabled || !!b.intel.zeroed;
        if (hitCache && !cached && !b.dead && b.fields) {
            hitCache.seed(ctx, ev, b.fields, b.dmg);
        }
        return b;
    }

    function sigOf(ctx, hits) {
        return ctx.stateVersion + '|' + ctx.levelStateVersion + '|' + ctx.recordStampVersion + '|' + hits.length + '|'
            + [...ctx.disabled].sort().join(',') + '|'
            + [...ctx.charsDisabled].sort().join(',') + '|'
            + [...ctx.effectsDisabled].sort().join(',');
    }

    return {
        // Fixed bug: merge consecutive Set hints instead of overwriting, and
        // `null` permanently marks full rebuild until the next build completes.
        noteChange(keys) {
            if (keys instanceof Set && keys.size) {
                if (cache.pendingChange === false) return; // already requires full rebuild
                if (!cache.pendingChange) cache.pendingChange = new Set(keys);
                else for (const k of keys) cache.pendingChange.add(k);
            } else {
                cache.pendingChange = false;
            }
        },
        reset() {
            cache.sig = null;
            cache.hitsRef = null;
            cache.entries = null;
            cache.pendingChange = false;
        },
        get(ctx, hits, hitCache = null) {
            const sig = sigOf(ctx, hits);
            if (cache.sig === sig && cache.hitsRef === hits && cache.entries) {
                return cache.entries;
            }
            const setMinusPot = new Set();
            for (const k of ctx.effectsDisabled) if (!k.startsWith('potentials:')) setMinusPot.add(k);

            const change = cache.pendingChange;
            cache.pendingChange = null;
            const prev = cache.entries;

            // Incremental rebuild when only non-level-coupled effect keys toggled on same hits array
            if (change instanceof Set && change.size && prev && prev.length === hits.length && cache.hitsRef === hits) {
                const lk = dcLevelCouplingKeys(ctx);
                let globalMove = false;
                for (const k of change) if (lk.has(k)) { globalMove = true; break; }
                if (!globalMove) {
                    const out = new Array(hits.length);
                    for (let i = 0; i < hits.length; i++) {
                        const ev = hits[i];
                        const old = prev[i];
                        if (old && old.ev === ev) {
                            const cand = dcHitCandidateKeys(ctx, ev);
                            let aff = false;
                            for (const k of change) { if (cand.has(k)) { aff = true; break; } }
                            if (!aff) { out[i] = old; continue; }
                        }
                        out[i] = buildHit(ctx, ev, setMinusPot, hitCache);
                    }
                    cache.sig = sig;
                    cache.hitsRef = hits;
                    cache.entries = out;
                    return out;
                }
            }

            const out = new Array(hits.length);
            for (let i = 0; i < hits.length; i++) {
                out[i] = buildHit(ctx, hits[i], setMinusPot, hitCache);
            }
            cache.sig = sig;
            cache.hitsRef = hits;
            cache.entries = out;
            return out;
        },
    };
}
