// ─── engine/damage.js ─────────────────────────────────────────────────────────
// Pure damage formula, stat accessors, effect override application, hit field
// extraction, and effect collection. Runs identically in Worker, Node, or main.

import {
    EFFECT_TYPE_NAMES,
    effectValueTable,
    onceAttrValueTable,
    hitLadderFallback,
    resolveLevelMap,
    resolveHitLevelMap,
} from '../data/tables.js';
import { packStatsToFloat64, STAT_SLOTS } from '../data/eventEnricher.js';

import { levelRecordMismatch } from './state.js';
import {
    WBA_EFFECT_ID,
    WBA_DST_ATTR,
    dcIsTalentRow,
    dcEventCharId,
    dcSkillSlotFor,
    dcEnsurePotLevel,
    dcEnsureSkillLevel,
    dcEnsureLevelTables,
    dcPotHitOff,
    dcCharEffectiveIdx,
    dcCharEffectiveAtk,
    dcCharEffectiveHp,
    dcRefreshDiscOverrides,
    dcResolveLegacyEffectRow,
    dcHitScalingLevel,
    dcGetLevelOverride,
    dcWideBladeAA,
    dcWideBladeAAFromMap,
    dcWideBladeConv,
    dcWideBladeState,
} from './levelTables.js';

// ─── Formula field definitions ────────────────────────────────────────────────
export const DC_FIELDS = [
    { key: 'multiplier', label: 'MV' },
    { key: 'baseAtk', label: 'BaseAtk' },
    { key: 'atkPct', label: 'Atk%' },
    { key: 'elemPct', label: 'Elem%' },
    { key: 'elemTakenPct', label: 'ElemR%' },
    { key: 'dmgTypePct', label: 'Type%' },
    { key: 'dmgTypeTakenPct', label: 'TypeR%' },
    { key: 'critRate', label: 'CritRate', display_only: true },
    { key: 'critDmg', label: 'CritDmg' },
    { key: 'pen', label: 'Pen' },
    { key: 'res', label: 'Res' },
    { key: 'penRes', label: 'Pen' },
    { key: 'effectiveDef', label: 'EffDEF', display_only: true },
    { key: 'defAmend', label: 'DEF' },
    { key: 'envAmend', label: 'EnvAmd' },
];

export const DC_FORMULA_KEYS = [
    'multiplier', 'atkMulti', 'elemPct', 'elemTakenPct',
    'dmgTypePct', 'dmgTypeTakenPct', 'critDmg', 'penRes', 'defAmend',
    'envAmend', 'genDmg', 'intensity', 'finalDmg', 'genDmgRcd', 'toughnessBroken',
    'skillIntensity',
];

// ─── effectType constants ─────────────────────────────────────────────────────
const EFFECT_ID_BY_NAME = {};
for (const [id, name] of Object.entries(EFFECT_TYPE_NAMES)) EFFECT_ID_BY_NAME[name] = Number(id);

export const ATTR_FIX = EFFECT_ID_BY_NAME.ATTR_FIX;
export const PLAYER_ATTR_FIX = EFFECT_ID_BY_NAME.PLAYER_ATTR_FIX;
export const HITTED_ADDITIONAL_ATTR_FIX = EFFECT_ID_BY_NAME.HITTED_ADDITIONAL_ATTR_FIX;
export const ELEMENTTYPE_ATTR_FIX = EFFECT_ID_BY_NAME.ELEMENTTYPE_ATTR_FIX;
export const ELEMENTTYPE_ATTR_PERCENT_FIX = EFFECT_ID_BY_NAME.ELEMENTTYPE_ATTR_PERCENT_FIX;

export const ATTR_FAMILY_TYPES = new Set([ATTR_FIX, HITTED_ADDITIONAL_ATTR_FIX, PLAYER_ATTR_FIX]);
export const allowedEffectTypes = [
    ATTR_FIX, PLAYER_ATTR_FIX, HITTED_ADDITIONAL_ATTR_FIX,
    ELEMENTTYPE_ATTR_FIX, ELEMENTTYPE_ATTR_PERCENT_FIX,
];

export function isAllowedEffectType(et) {
    return et === ATTR_FIX || et === PLAYER_ATTR_FIX || et === HITTED_ADDITIONAL_ATTR_FIX
        || et === ELEMENTTYPE_ATTR_FIX || et === ELEMENTTYPE_ATTR_PERCENT_FIX;
}

export function isAttrFamilyType(et) {
    return et === ATTR_FIX || et === HITTED_ADDITIONAL_ATTR_FIX || et === PLAYER_ATTR_FIX;
}

// ─── Stat lookup tables ───────────────────────────────────────────────────────
export const ELEM_ATK_STAT = { 1: 17, 2: 18, 3: 19, 4: 20, 5: 21, 6: 22 };
export const ELEM_DEF_STAT = { 1: 35, 2: 36, 3: 37, 4: 38, 5: 39, 6: 40 };
export const ELEM_PEN_STAT = { 1: 23, 2: 24, 3: 25, 4: 26, 5: 27, 6: 28 };
export const ELEM_RES_STAT = { 1: 11, 2: 12, 3: 13, 4: 14, 5: 15, 6: 16 };
export const ELEM_IGN_STAT = { 1: 29, 2: 30, 3: 31, 4: 32, 5: 33, 6: 34 };
const DC_BONUS_ATTR = { 1: 1, 2: 2, 3: 3 };

// ─── Ownership & character-disable predicates ─────────────────────────────────
export function dcIsPotentialsSource(src) {
    return typeof src === 'string' && src.includes('Potentials');
}

export function dcPotOwnerName(ev) {
    const evSrc = ev.source ?? ev.HitConfig?.source ?? '';
    if (!dcIsPotentialsSource(evSrc)) return null;
    const suf = ' Potentials';
    if (evSrc.length > suf.length && evSrc.endsWith(suf)) {
        const owner = evSrc.slice(0, -suf.length);
        if (owner && owner !== '?' && owner !== 'Potentials') return owner;
    }
    const cn = ev.HitConfig?.charName;
    if (cn && cn !== '?') return cn;
    return null;
}

export function dcHitCharName(ev) {
    const owner = dcPotOwnerName(ev);
    if (owner) return owner;
    const cn = ev && ev.HitConfig && ev.HitConfig.charName;
    if (cn && cn !== '?') return cn;
    return (ev && (ev.AttackerDisplay || ev.Attacker)) || '';
}

export function dcIsCharDisabledHit(ctx, ev) {
    if (!ctx.charsDisabled || !ctx.charsDisabled.size) return false;
    const att = dcHitCharName(ev);
    if (att && ctx.charsDisabled.has(att)) return true;
    const owner = dcPotOwnerName(ev);
    if (owner && ctx.charsDisabled.has(owner)) return true;
    return false;
}

// ─── Stat helpers (Float64Array fast path + legacy object-array fallback) ─────
export function ensurePackedStats(ev) {
    if (!ev._aPacked) ev._aPacked = packStatsToFloat64(ev.AttackerStats?.attrs);
    if (!ev._dPacked) ev._dPacked = packStatsToFloat64(ev.DefenderStats?.attrs);
}

export function f64Val(buf, id) {
    const off = id << 2;
    return (buf[off] + buf[off + 1]) * (1 + buf[off + 2]) + buf[off + 3];
}

export function statValue(attrs, id) {
    if (!attrs || id == null || id < 0) return 0;
    if (attrs instanceof Float64Array) {
        const off = id << 2;
        if (off + 3 >= attrs.length) return 0;
        return (attrs[off] + attrs[off + 1]) * (1 + attrs[off + 2]) + attrs[off + 3];
    }
    const s = attrs[id];
    if (!s) return 0;
    return ((s.origin || 0) + (s.base || 0)) * (1 + (s.pct || 0)) + (s.abs || 0);
}

export function statBase(attrs, id) {
    if (!attrs || id == null || id < 0) return 0;
    if (attrs instanceof Float64Array) {
        const off = id << 2;
        if (off + 1 >= attrs.length) return 0;
        return attrs[off] + attrs[off + 1];
    }
    const s = attrs[id];
    if (!s) return 0;
    return (s.origin || 0) + (s.base || 0);
}

export function statPct(attrs, id) {
    if (!attrs || id == null || id < 0) return 0;
    if (attrs instanceof Float64Array) {
        const off = id << 2;
        return off + 2 < attrs.length ? attrs[off + 2] : 0;
    }
    const s = attrs[id];
    return s ? (s.pct || 0) : 0;
}

export function statAbs(attrs, id) {
    if (!attrs || id == null || id < 0) return 0;
    if (attrs instanceof Float64Array) {
        const off = id << 2;
        return off + 3 < attrs.length ? attrs[off + 3] : 0;
    }
    const s = attrs[id];
    if (!s) return 0;
    return s.abs || 0;
}

export function dcHitBonusType(hc) {
    if (!hc) return 1;
    const own = Number(hc.damageBonusType);
    if (Number.isFinite(own) && own > 0) return own;
    const id = Number(hc.hitDamageId);
    if (Number.isFinite(id)) {
        const fb = hitLadderFallback.get(id);
        const n = fb ? Number(fb.db) : NaN;
        if (Number.isFinite(n) && n > 0) return n;
    }
    const hm = hc.hitDamageId != null ? resolveHitLevelMap(hc.hitDamageId) : null;
    const n = hm ? Number(hm.db) : NaN;
    return (Number.isFinite(n) && n > 0) ? n : 1;
}

export function dcHitBaseAttr(hc) {
    return DC_BONUS_ATTR[dcHitBonusType(hc)] || 1;
}

export function dmgTypeAtkStat(dt) {
    if (dt >= 1 && dt <= 4) return 55 + dt;
    if (dt === 5) return 64;
    if (dt === 6) return 68;
    if (dt === 7) return 66;
    return null;
}

export function dmgTypeDefStat(dt) {
    if (dt >= 1 && dt <= 4) return 59 + dt;
    if (dt === 5) return 65;
    if (dt === 6) return 69;
    if (dt === 7) return 67;
    return null;
}

export function critRateExtraIdx(dt) {
    if (dt >= 1 && dt <= 3) return [70, 71, 72][dt - 1];
    if (dt === 5) return 73;
    if (dt === 6) return 75;
    if (dt === 7) return 74;
    if (dt === 4) return 76;
    return null;
}

export function critDmgExtraIdx(dt) {
    if (dt >= 1 && dt <= 3) return [77, 78, 79][dt - 1];
    if (dt === 5) return 80;
    if (dt === 6) return 82;
    if (dt === 7) return 81;
    if (dt === 4) return 83;
    return null;
}

// ─── Pen/Res formula ──────────────────────────────────────────────────────────
export function calcPenRes(aStats, dStats, el, penBonus, resBonus) {
    const penIdx = ELEM_PEN_STAT[el];
    const resIdx = ELEM_RES_STAT[el];
    const ignIdx = ELEM_IGN_STAT[el];
    const pen = (penIdx != null ? statValue(aStats, penIdx) : 0) + (penBonus || 0);
    const res = (resIdx != null ? statValue(dStats, resIdx) : 0) + (resBonus || 0);
    const ign = ignIdx != null ? statValue(aStats, ignIdx) : 0;
    const vul = statValue(aStats, 55);
    const effectiveRes = res * (1 - ign) - pen;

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
    const erAmendQuad = amendLower + (amendUpper - amendLower) * (ratio * ratio);
    return 1 - erAmendQuad;
}

// ─── Effect collection ────────────────────────────────────────────────────────
function deriveLevelCandidates(configId, valueConfigId, fromAttrDict) {
    if (configId == null || configId <= 0 || valueConfigId == null) return null;
    const table = fromAttrDict ? onceAttrValueTable : effectValueTable;
    const vc = [];
    let anyFound = false;
    for (let lvl = 0; lvl <= 50; lvl++) {
        const vid = configId + lvl * 10;
        if (table.has(vid)) { anyFound = true; vc.push({ level: lvl, valueConfigId: vid }); }
        else if (anyFound) break;
    }
    if (vc.length < 2) return null;
    const curIdx = vc.findIndex(v => v.valueConfigId === valueConfigId);
    if (curIdx < 0) return null;
    return { vc, curIdx };
}

function collectHitInto(ctx, ev, seen) {
    const evCharId = dcEventCharId(ev);
    const sides = [
        { side: 'attacker', list: ev.AttackerEffects?.effects, attrDict: ev.AttackerAttrDict },
        { side: 'attacker', list: ev.AttackerRecord?.effects, attrDict: null },
        { side: 'defender', list: ev.DefenderEffects?.effects, attrDict: ev.DefenderAttrDict },
    ];
    for (const { side, list, attrDict } of sides) {
        if (list?.length) {
            const countMap = new Map();
            for (let i = 0; i < list.length; i++) {
                const e = list[i];
                if (!isAllowedEffectType(e.effectType) && !e.isRecordEffect) continue;
                countMap.set(e.configId, (countMap.get(e.configId) || 0) + 1);
            }
            const seenInHit = new Set();
            for (let i = 0; i < list.length; i++) {
                const e = list[i];
                if (!isAllowedEffectType(e.effectType) && !e.isRecordEffect) continue;
                if (seenInHit.has(e.configId)) continue;
                seenInHit.add(e.configId);
                const er = (!e.isRecordEffect) ? (dcResolveLegacyEffectRow(ctx, e, evCharId, false) || e) : e;
                const key = `${side}:${e.configId}:${er.valueConfigId ?? ''}`;
                if (!seen.has(key)) {
                    const lm = resolveLevelMap(e.configId);
                    const isTalent = dcIsTalentRow(e);
                    if (!isTalent && lm.levelTypeData === 3) ctx.skillScaled.set(e.configId, lm.levelData);
                    let allVcIds = (er.allValueConfigIds && er.allValueConfigIds.length)
                        ? er.allValueConfigIds : lm.allValueConfigIds;
                    let curIdx = allVcIds.findIndex(v => v.valueConfigId === er.valueConfigId);
                    if (!isTalent && curIdx < 0 && !(er.allValueConfigIds && er.allValueConfigIds.length)) {
                        const derived = deriveLevelCandidates(e.configId, er.valueConfigId, false);
                        if (derived) { allVcIds = derived.vc; curIdx = derived.curIdx; }
                    }
                    const levelSource = isTalent ? null : (e.isPotRow
                        ? (e.linkPotential?.potId ?? null)
                        : (ctx.effectPot.get(e.configId) ?? null));
                    if (e.isPotRow && levelSource != null) {
                        const stL = ctx.potLevels.get(levelSource);
                        if (stL) stL.potKey = key;
                    }
                    if (isTalent) { allVcIds = []; curIdx = -1; }
                    seen.set(key, {
                        key, side,
                        configId: e.configId,
                        valueConfigId: er.valueConfigId,
                        name: e.name || String(e.configId),
                        attrType: er.attrType,
                        subType: er.subType,
                        value: er.value,
                        count: countMap.get(e.configId) || 1,
                        source: e.source ?? 'Unknown',
                        fromAttrDict: false,
                        effectType: e.effectType,
                        fromOwnerSnapshot: !!e.fromOwnerSnapshot,
                        baseStatOnSnapshot: e.baseStatOnSnapshot,
                        pctStatOnSnapshot: e.pctStatOnSnapshot,
                        allValueConfigIds: allVcIds,
                        levelTypeData: isTalent ? 0 : lm.levelTypeData,
                        levelData: lm.levelData,
                        currentLevelIdx: curIdx >= 0 ? curIdx : -1,
                        isRecordEffect: !!e.isRecordEffect,
                        isPotRow: !!e.isPotRow,
                        linkPotential: e.linkPotential,
                        levelSource,
                        _gemLevel: e._gemLevel ?? null,
                        _skillAddLv: e._skillAddLv ?? null,
                        _noteAdd: e._noteAdd ?? null,
                        _noteId: e._noteId ?? null,
                        _noteAttrType: e._noteAttrType ?? null,
                        _noteSubType: e._noteSubType ?? 1,
                        _notePerVal: e._notePerVal ?? null,
                        _charId: e._charId ?? (side === 'attacker' ? evCharId : null),
                        displayOnly: !!e.displayOnly,
                    });
                }
            }
        }
        if (Array.isArray(attrDict)) {
            const seenInHit = new Set();
            for (const e of attrDict) {
                if (e.attrType == null || e.subType == null || e.value == null) continue;
                const cid = e.configId ?? e.attrId;
                if (cid == null) continue;
                const vcid = e.valueConfigId ?? '';
                const key = `${side}:dict:${cid}:${vcid}:${e.slotNum ?? 0}`;
                if (seenInHit.has(key)) continue;
                seenInHit.add(key);
                const stacks = e.stacks != null ? e.stacks : 1;
                if (!seen.has(key)) {
                    const lm = resolveLevelMap(cid);
                    const isTalentDict = dcIsTalentRow(e);
                    if (!isTalentDict && lm.levelTypeData === 3) ctx.skillScaled.set(cid, lm.levelData);
                    let allVcIds = isTalentDict ? [] : lm.allValueConfigIds;
                    let curIdx = isTalentDict ? -1 : allVcIds.findIndex(v => v.valueConfigId === e.valueConfigId);
                    if (!isTalentDict && curIdx < 0) {
                        const derived = deriveLevelCandidates(cid, e.valueConfigId, true);
                        if (derived) { allVcIds = derived.vc; curIdx = derived.curIdx; }
                    }
                    if (!isTalentDict && e.attrType != null && allVcIds.length) {
                        allVcIds = allVcIds.filter(v => {
                            const slots = onceAttrValueTable.get(v.valueConfigId);
                            if (!slots || !slots.length) return true;
                            const slot = slots.find(s => (s.slotNum ?? 1) === (e.slotNum ?? 0)) ?? slots[0];
                            return slot.attrType === e.attrType;
                        });
                        curIdx = allVcIds.findIndex(v => v.valueConfigId === e.valueConfigId);
                    }
                    seen.set(key, {
                        key, side,
                        configId: cid,
                        valueConfigId: vcid || null,
                        slotNum: e.slotNum ?? 0,
                        name: e.name || String(cid),
                        attrType: e.attrType,
                        subType: e.subType,
                        value: e.value,
                        count: stacks,
                        source: e.source ?? 'Unknown',
                        fromAttrDict: true,
                        effectType: e.effectType,
                        allValueConfigIds: allVcIds,
                        levelTypeData: isTalentDict ? 0 : lm.levelTypeData,
                        levelData: lm.levelData,
                        currentLevelIdx: curIdx >= 0 ? curIdx : -1,
                        levelSource: isTalentDict ? null : (ctx.effectPot.get(cid) ?? null),
                        _charId: e._charId ?? (side === 'attacker' ? evCharId : null),
                    });
                } else if (stacks > seen.get(key).count) {
                    seen.get(key).count = stacks;
                }
            }
        }
    }
}

export function dcCollectAttrFixEffectsRows(ctx, hits) {
    const seen = new Map();
    for (let i = 0; i < hits.length; i++) collectHitInto(ctx, hits[i], seen);
    const potentialsHitsGroups = new Map();
    for (let i = 0; i < hits.length; i++) {
        const ev = hits[i];
        const src = ev.source ?? ev.HitConfig?.source ?? '';
        if (!dcIsPotentialsSource(src)) continue;
        const skillTitle = ev.HitConfig?.skillTitle ?? 'Unknown';
        if (!potentialsHitsGroups.has(skillTitle)) {
            potentialsHitsGroups.set(skillTitle, { count: 0, multipliers: [], source: src });
        }
        const g = potentialsHitsGroups.get(skillTitle);
        g.count++;
        const mv = ev.DamageParams.skillPercentAmend / 10000;
        if (!g.multipliers.includes(mv)) g.multipliers.push(mv);
    }
    for (const [skillTitle, { count, multipliers, source }] of potentialsHitsGroups) {
        const key = `potentials:${skillTitle}`;
        seen.set(key, {
            key, side: 'potentials', configId: null, valueConfigId: null,
            name: skillTitle, attrType: null, subType: null, value: multipliers,
            count, source, fromAttrDict: false, effectType: null,
            isPotentialsGroup: true, skillTitle,
        });
    }
    return [...seen.values()];
}

export function dcRewirePotKeys(ctx, rows) {
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (r.isPotRow && r.levelSource != null) {
            const stL = ctx.potLevels.get(r.levelSource);
            if (stL) stL.potKey = r.key;
        }
    }
}

export function dcCollectAttrFixEffects(ctx, hits) {
    dcEnsureLevelTables(ctx, hits);
    return dcCollectAttrFixEffectsRows(ctx, hits);
}

// ─── Effect value application ─────────────────────────────────────────────────
export function applyEffectToBuf(getBuf, attrType, subType, effectType, isRecord, bySubType, allowUnknown, value, sign, hitElementType) {
    if (attrType == null || attrType < 0 || attrType >= STAT_SLOTS || value == null) return;
    let slot = -1;
    if (!bySubType && !allowUnknown && isAttrFamilyType(effectType)) {
        if (subType === 1) slot = isRecord ? 0 : 1;
        else if (subType === 2) slot = 2;
        else if (subType === 3) slot = 3;
    } else if (!bySubType && (effectType === ELEMENTTYPE_ATTR_FIX || effectType === 54)) {
        if (Number(hitElementType) === Number(subType)) slot = 1;
    } else if (!bySubType && (effectType === ELEMENTTYPE_ATTR_PERCENT_FIX || effectType === 58)) {
        if (Number(hitElementType) === Number(subType)) slot = 2;
    } else if (bySubType || allowUnknown) {
        if (subType === 1) slot = 1;
        else if (subType === 2) slot = 2;
        else if (subType === 3) slot = 3;
    }
    if (slot >= 0) {
        const buf = getBuf();
        buf[(attrType << 2) + slot] += sign * value;
    }
}

export function dcApplyEffectValue(statMap, eff, value, sign, hitElementType, overrideValue) {
    const attrType = eff.attrType;
    if (attrType == null || value == null) return;
    let stat = statMap.get(attrType);
    if (!stat) { stat = { origin: 0, base: 0, pct: 0, abs: 0 }; statMap.set(attrType, stat); }
    const et = eff.effectType;
    const isRecord = eff.isRecord ?? eff.isRecordEffect;
    if (!eff.bySubType && !eff.allowUnknown && isAttrFamilyType(et)) {
        const v = overrideValue != null ? overrideValue : value;
        if (eff.subType === 1) {
            if (isRecord) stat.origin = (stat.origin || 0) + sign * v;
            else stat.base = (stat.base || 0) + sign * v;
        } else if (eff.subType === 2) stat.pct = (stat.pct || 0) + sign * v;
        else if (eff.subType === 3) stat.abs = (stat.abs || 0) + sign * v;
    } else if (!eff.bySubType && (et === ELEMENTTYPE_ATTR_FIX || et === 54)) {
        if (Number(hitElementType) === Number(eff.subType)) stat.base = (stat.base || 0) + sign * value;
    } else if (!eff.bySubType && (et === ELEMENTTYPE_ATTR_PERCENT_FIX || et === 58)) {
        if (Number(hitElementType) === Number(eff.subType)) stat.pct = (stat.pct || 0) + sign * value;
    } else if (eff.bySubType || eff.allowUnknown) {
        if (eff.subType === 1) stat.base = (stat.base || 0) + sign * value;
        else if (eff.subType === 2) stat.pct = (stat.pct || 0) + sign * value;
        else if (eff.subType === 3) stat.abs = (stat.abs || 0) + sign * value;
    }
}

// ─── Effect overrides (copy-on-write Float64Array fast path) ──────────────────
export function dcApplyEffectOverrides(ctx, ev, disabledEffects, levelOverrides, skipLevelOverrides) {
    dcRefreshDiscOverrides(ctx);
    const effDis = disabledEffects ?? ctx.effectsDisabled;
    const lvOv = levelOverrides ?? ctx.effectLevelOverrides;

    ensurePackedStats(ev);
    const origA = ev._aPacked;
    const origD = ev._dPacked;

    if (dcIsCharDisabledHit(ctx, ev)) {
        return { aStats: origA, dStats: origD, _potentialsDisabled: true };
    }
    if (effDis.size === 0 && !(lvOv?.size) && ctx.potLevels.size === 0 &&
        ctx.skillLevels.size === 0 && ctx.noteLevels.size === 0 && ctx.charLevels.size === 0) {
        if (!ctx.originRecord?._emblemStatDelta) return { aStats: origA, dStats: origD, _hasLevelOverride: false };
    }

    const attackerCharId = dcEventCharId(ev);
    const evSrc = ev.source ?? ev.HitConfig?.source ?? '';
    if (dcIsPotentialsSource(evSrc)) {
        const skillTitle = ev.HitConfig?.skillTitle ?? 'Unknown';
        if (effDis.has(`potentials:${skillTitle}`) || dcPotHitOff(ctx, skillTitle)) {
            return { aStats: origA, dStats: origD, _potentialsDisabled: true };
        }
    }

    let aBuf = origA;
    let dBuf = origD;
    let aOwned = false;
    let dOwned = false;
    const ensureA = () => { if (!aOwned) { aBuf = new Float64Array(origA); aOwned = true; } return aBuf; };
    const ensureD = () => { if (!dOwned) { dBuf = new Float64Array(origD); dOwned = true; } return dBuf; };
    const elemType = ev.HitConfig ? ev.HitConfig.elementType : null;

    const aList1 = ev.AttackerEffects?.effects;
    const aList2 = ev.AttackerRecord?.effects;
    const dList = ev.DefenderEffects?.effects;
    const aDict = ev.AttackerAttrDict;
    const dDict = ev.DefenderAttrDict;

    // 1. Disabled effects pass (completely skipped when effDis.size === 0!)
    if (effDis.size > 0) {
        const processDisabledList = (side, list, getBuf) => {
            if (!list || !list.length) return;
            let inheritedGroups = null;
            let seenDis = null;
            for (let i = 0; i < list.length; i++) {
                const e = list[i];
                if (!isAllowedEffectType(e.effectType)) continue;
                if (e.fromOwnerSnapshot && e.baseStatOnSnapshot != null) {
                    const key = side + ':' + e.configId + ':' + (e.valueConfigId ?? '');
                    if (!effDis.has(key)) continue;
                    const attrId = e.attrType;
                    if (attrId == null || e.value == null) continue;
                    const gk = attrId + ':' + e.baseStatOnSnapshot + ':' + (e.pctStatOnSnapshot ?? 0);
                    if (!inheritedGroups) inheritedGroups = new Map();
                    let group = inheritedGroups.get(gk);
                    if (!group) {
                        group = { attrId, B: e.baseStatOnSnapshot, P: e.pctStatOnSnapshot || 0, e_base: 0, e_pct: 0 };
                        inheritedGroups.set(gk, group);
                    }
                    if (e.subType === 1) group.e_base += e.value;
                    else if (e.subType === 2) group.e_pct += e.value;
                    continue;
                }
                if (e.fromOwnerSnapshot || e.configId === WBA_EFFECT_ID || e.isEmblemDelta) continue;
                if (seenDis && seenDis.has(e.configId)) continue;
                if (!seenDis) seenDis = new Set();
                seenDis.add(e.configId);
                const er = dcResolveLegacyEffectRow(ctx, e, attackerCharId, false) || e;
                const key = side + ':' + e.configId + ':' + (er.valueConfigId ?? '');
                if (!effDis.has(key)) continue;
                if (er.attrType == null || er.value == null) continue;
                // Count matching disabled occurrences in list lazily
                let count = 0;
                const cid = e.configId;
                for (let j = 0; j < list.length; j++) {
                    const ej = list[j];
                    if (ej.configId !== cid || !isAllowedEffectType(ej.effectType)) continue;
                    if (ej.fromOwnerSnapshot || ej.isEmblemDelta || ej.configId === WBA_EFFECT_ID) continue;
                    if (effDis.has(side + ':' + cid + ':' + (ej.valueConfigId ?? ''))) count++;
                }
                if (count === 0) count = 1;
                applyEffectToBuf(getBuf, er.attrType, er.subType, er.effectType, !!(er.isRecord ?? er.isRecordEffect), false, false, er.value * count, -1, elemType);
            }
            if (inheritedGroups) {
                for (const group of inheritedGroups.values()) {
                    const { attrId, B, P, e_base, e_pct } = group;
                    if (attrId >= 0 && attrId < STAT_SLOTS) {
                        const delta = -(B * e_pct + e_base * (1 + P - e_pct));
                        getBuf()[(attrId << 2) + 1] += delta;
                    }
                }
            }
        };

        const processDisabledDict = (side, dict, getBuf) => {
            if (!Array.isArray(dict) || !dict.length) return;
            let seen = null;
            for (let i = 0; i < dict.length; i++) {
                const e = dict[i];
                if (e.attrType == null || e.subType == null || e.value == null) continue;
                const cid = e.configId ?? e.attrId;
                if (cid == null) continue;
                const key = side + ':dict:' + cid + ':' + (e.valueConfigId ?? '') + ':' + (e.slotNum ?? 0);
                if (seen && seen.has(key)) continue;
                if (!seen) seen = new Set();
                seen.add(key);
                if (!effDis.has(key)) continue;
                const stacks = e.stacks != null ? e.stacks : 1;
                applyEffectToBuf(getBuf, e.attrType, e.subType, e.effectType, false, false, true, e.value * stacks, -1, elemType);
            }
        };

        processDisabledList('attacker', aList1, ensureA);
        processDisabledList('attacker', aList2, ensureA);
        processDisabledList('defender', dList, ensureD);
        processDisabledDict('attacker', aDict, ensureA);
        processDisabledDict('defender', dDict, ensureD);
    }

    // 2. Level overrides pass
    const recMismatch = levelRecordMismatch(ctx, ev);
    let hasLevelOverride = recMismatch;
    if (!skipLevelOverrides && !recMismatch &&
        ((lvOv && lvOv.size > 0) || ctx.potLevels.size > 0 || ctx.skillLevels.size > 0 || ctx.noteLevels.size > 0)) {
        const hasDis = effDis.size > 0;
        const processLevelList = (side, list, getBuf) => {
            if (!list || !list.length) return;
            let seen = null;
            for (let i = 0; i < list.length; i++) {
                const e = list[i];
                if (!isAllowedEffectType(e.effectType) || e.fromOwnerSnapshot || e.configId === WBA_EFFECT_ID) continue;
                const cid = e.configId;
                if (seen && seen.has(cid)) continue;
                if (!seen) seen = new Set();
                seen.add(cid);
                const er = dcResolveLegacyEffectRow(ctx, e, attackerCharId, false) || e;
                if (hasDis && effDis.has(side + ':' + cid + ':' + (er.valueConfigId ?? ''))) continue;
                const override = dcGetLevelOverride(ctx, er, side, effDis, attackerCharId);
                if (!override || er.attrType == null || er.value == null) continue;
                hasLevelOverride = true;
                let count = 0;
                for (let j = 0; j < list.length; j++) {
                    const ej = list[j];
                    if (ej.configId === cid && isAllowedEffectType(ej.effectType) && ej.configId !== WBA_EFFECT_ID) count++;
                }
                if (count === 0) count = 1;
                const isRec = !!(er.isRecord ?? er.isRecordEffect);
                applyEffectToBuf(getBuf, er.attrType, er.subType, er.effectType, isRec, false, false, er.value * count, -1, elemType);
                applyEffectToBuf(
                    getBuf,
                    override.newAttrType != null ? override.newAttrType : er.attrType,
                    override.newSubType != null ? override.newSubType : er.subType,
                    er.effectType, isRec, false, false, override.newValue * count, 1, elemType
                );
            }
        };

        const processLevelDict = (side, dict, getBuf) => {
            if (!Array.isArray(dict) || !dict.length) return;
            let seen = null;
            for (let i = 0; i < dict.length; i++) {
                const e = dict[i];
                if (e.attrType == null || e.subType == null || e.value == null) continue;
                const cid = e.configId ?? e.attrId;
                if (cid == null) continue;
                const key = side + ':dict:' + cid + ':' + (e.valueConfigId ?? '') + ':' + (e.slotNum ?? 0);
                if (seen && seen.has(key)) continue;
                if (!seen) seen = new Set();
                seen.add(key);
                if (hasDis && effDis.has(key)) continue;
                const override = dcGetLevelOverride(ctx, e, side, effDis, attackerCharId, true);
                if (!override) continue;
                hasLevelOverride = true;
                const stacks = e.stacks != null ? e.stacks : 1;
                applyEffectToBuf(getBuf, e.attrType, e.subType, e.effectType, false, true, false, e.value * stacks, -1, elemType);
                applyEffectToBuf(
                    getBuf,
                    override.newAttrType != null ? override.newAttrType : e.attrType,
                    override.newSubType != null ? override.newSubType : e.subType,
                    e.effectType, false, true, false, override.newValue * stacks, 1, elemType
                );
            }
        };

        processLevelList('attacker', aList1, ensureA);
        processLevelList('attacker', aList2, ensureA);
        processLevelList('defender', dList, ensureD);
        processLevelDict('attacker', aDict, ensureA);
        processLevelDict('defender', dDict, ensureD);
    }

    // 3. Character base-Atk / base-MaxHp level delta
    if (!recMismatch && ctx.charLevels.size > 0 && attackerCharId != null) {
        const st = ctx.charLevels.get(attackerCharId);
        if (st) {
            const effIdx = dcCharEffectiveIdx(st);
            if (effIdx !== st.recordIdx) {
                const atkDelta = dcCharEffectiveAtk(st) - st.recordAtk;
                if (Number.isFinite(atkDelta) && atkDelta !== 0) ensureA()[1 << 2] += atkDelta;
                const effHp = dcCharEffectiveHp(st);
                if (effHp != null) {
                    const hpDelta = effHp - st.recordHp;
                    if (Number.isFinite(hpDelta) && hpDelta !== 0) ensureA()[3 << 2] += hpDelta;
                }
            }
        }
    }

    // 4. Record tab emblem stat edits delta
    if (!recMismatch && attackerCharId != null) {
        const emRec = ev._recordRef || ctx.originRecord;
        const emDelta = emRec?._emblemStatDelta?.get(String(attackerCharId));
        if (emDelta) {
            for (const d of emDelta.values()) {
                if (!d || d.attrType == null || !d.value || d.attrType < 0 || d.attrType >= STAT_SLOTS) continue;
                if (d.rowKey && effDis.has(d.rowKey)) continue;
                const slot = d.subType === 2 ? 2 : d.subType === 3 ? 3 : 0;
                ensureA()[(d.attrType << 2) + slot] += d.value;
            }
        }
    }

    // 5. Wide Blade Arc conversion fixup
    {
        const st = dcWideBladeState(ctx, ev, effDis, skipLevelOverrides || recMismatch);
        if (st) {
            const aaBefore = dcWideBladeAA(origA);
            const aaAfter = dcWideBladeAA(aBuf);
            const baked = dcWideBladeConv(aaBefore, st.ratio, st.step, st.capLogged, st.threshold);
            const current = effDis.has(st.key)
                ? 0
                : dcWideBladeConv(aaAfter, st.ratio, st.step, st.capEff, st.threshold);
            const delta = current - baked;
            if (delta !== 0) {
                if (!skipLevelOverrides && st.capEff !== st.capLogged) hasLevelOverride = true;
                ensureA()[(WBA_DST_ATTR << 2) + 1] += delta;
            }
        }
    }

    return { aStats: aBuf, dStats: dBuf, _hasLevelOverride: hasLevelOverride };
}

// ─── Main hit field extraction ────────────────────────────────────────────────
export function calcHitFields(ctx, ev, statOverrides, disabledEffects, levelOverrides) {
    const hc = ev.HitConfig || {};
    const dp = ev.DamageParams || {};
    const effDis = disabledEffects ?? ctx.effectsDisabled;
    const resolved = statOverrides || dcApplyEffectOverrides(ctx, ev, effDis, levelOverrides);

    if (resolved._potentialsDisabled) {
        return {
            multiplier: 0, baseAtk: 0, atkPct: 1, atkAbs: 0, baseAttr: dcHitBaseAttr(hc),
            elemPct: 1, elemTakenPct: 1, dmgTypePct: 1, dmgTypeTakenPct: 1,
            critRate: 0, critDmg: 1, pen: 0, res: 0, penRes: 1,
            effectiveDef: 0, defAmend: 1,
            _defIgnore: 0, _defPenetrate: 0, _defRaw: 0,
            envAmend: 1, genDmg: 1, intensity: 1, finalDmg: 1,
            genDmgRcd: 1, toughnessBroken: 1, skillIntensity: 1,
            isCrit: false, finalDamage: dp.finalDamage || 0,
            _aStats: resolved.aStats, _dStats: resolved.dStats, _el: hc.elementType,
            _potentialsDisabled: true,
        };
    }

    const { aStats, dStats } = resolved;
    const dt = hc.damageType;
    const el = hc.elementType;

    let multiplier = dp.skillPercentAmend != null ? dp.skillPercentAmend / 10000 / 100 : 0;
    {
        const charId = dcEventCharId(ev);
        const loggedL = dp.skillLevel;
        if (loggedL > 0 && hc.levelTypeData === 3 && charId != null) {
            dcEnsureSkillLevel(ctx, charId, dcSkillSlotFor(hc.levelData, hc.mainOrSupport), loggedL);
        } else if (loggedL > 0 && hc.levelTypeData === 1 && hc.levelData != null) {
            dcEnsurePotLevel(ctx, hc.levelData, loggedL, charId);
        }
        const L = levelRecordMismatch(ctx, ev) ? null : dcHitScalingLevel(ctx, hc, charId, effDis);
        if (L != null && loggedL != null && L !== loggedL) {
            if (L <= 0) {
                multiplier = 0;
            } else {
                const hm = resolveHitLevelMap(hc.hitDamageId);
                if (hm && hm.sp && hm.sp.length) {
                    const idx = Math.min(Math.max(L - 1, 0), hm.sp.length - 1);
                    const nv = hm.sp[idx];
                    if (nv != null) multiplier = nv / 10000 / 100;
                }
            }
        }
    }

    const baseAttr = dcHitBaseAttr(hc);
    const baseAtk = statBase(aStats, baseAttr);
    const atkPct = 1 + statPct(aStats, baseAttr);
    const atkAbs = statAbs(aStats, baseAttr);

    const elemIdx = ELEM_ATK_STAT[el];
    const elemPct = elemIdx != null ? statValue(aStats, elemIdx) : 1;
    const elemDefIdx = ELEM_DEF_STAT[el];
    const elemTakenPct = elemDefIdx != null ? statValue(dStats, elemDefIdx) : 1;

    const dtAtkIdx = dmgTypeAtkStat(dt);
    const dmgTypePct = dtAtkIdx != null ? statValue(aStats, dtAtkIdx) : 1;
    const dtDefIdx = dmgTypeDefStat(dt);
    const dmgTypeTakenPct = dtDefIdx != null ? statValue(dStats, dtDefIdx) : 1;

    const baseCritRate = statValue(aStats, 6);
    const extraCrIdx = critRateExtraIdx(dt);
    const critRate = baseCritRate + (extraCrIdx != null ? statValue(aStats, extraCrIdx) : 0);

    const baseCritDmg = statValue(aStats, 8);
    const extraCdIdx = critDmgExtraIdx(dt);
    const critDmg = baseCritDmg + (extraCdIdx != null ? statValue(aStats, extraCdIdx) : 0);

    const penIdx = ELEM_PEN_STAT[el];
    const resIdx = ELEM_RES_STAT[el];
    const pen = penIdx != null ? statValue(aStats, penIdx) : 0;
    const res = resIdx != null ? statValue(dStats, resIdx) : 0;

    const defIgnore = statValue(aStats, 10);
    const defPenetrate = statValue(aStats, 9);
    const defRaw = statValue(dStats, 2);
    const effectiveDef = defRaw * (1 - defIgnore) - defPenetrate;
    const defAmend = 1 - (effectiveDef * 40) / (effectiveDef * 32 + 24000);

    const envAmend = dp.envAmendRatio != null ? dp.envAmendRatio : 1;
    const penRes = calcPenRes(aStats, dStats, el, 0, 0);

    const genDmg = statValue(aStats, 49);
    const intensity = statValue(aStats, 48);
    const finalDmg = statValue(aStats, 51);
    const genDmgRcd = statValue(dStats, 53);
    const toughnessBroken = statValue(dStats, 86);
    const skillIntensity = statValue(aStats, 85) + 1;

    return {
        multiplier, baseAtk, atkPct, atkAbs, baseAttr, elemPct, elemTakenPct,
        dmgTypePct, dmgTypeTakenPct,
        critRate, critDmg,
        pen, res, penRes,
        effectiveDef, defAmend,
        _defIgnore: defIgnore, _defPenetrate: defPenetrate, _defRaw: defRaw,
        envAmend, genDmg, intensity, finalDmg, genDmgRcd, toughnessBroken, skillIntensity,
        isCrit: !!dp.isCrit,
        finalDamage: dp.finalDamage || 0,
        _aStats: aStats, _dStats: dStats, _el: el,
        _hasLevelOverride: !!resolved._hasLevelOverride,
    };
}

// ─── Pure damage calculation (unrolled, zero string-indexed lookups) ──────────
export function calcDamage(fields, bonuses, disabled) {
    let v = 1;
    const hasDis = disabled.size > 0;

    if (!hasDis || !disabled.has('multiplier')) {
        v *= (fields.multiplier ?? 1) + (bonuses.multiplier || 0);
    }
    if (!hasDis || !disabled.has('atkMulti')) {
        let atkMulti;
        const disBA = hasDis && disabled.has('baseAtk');
        const disAP = hasDis && disabled.has('atkPct');
        if (disBA && disAP) {
            atkMulti = 1;
        } else {
            const baseVal = disBA ? 1 : (fields.baseAtk + (bonuses.baseAtk || 0));
            const pctVal = disAP ? 1 : (fields.atkPct + (bonuses.atkPct || 0));
            atkMulti = baseVal * pctVal + (fields.atkAbs || 0);
        }
        v *= atkMulti + (bonuses.atkMulti || 0);
    }
    if (!hasDis || !disabled.has('elemPct')) v *= (fields.elemPct ?? 1) + (bonuses.elemPct || 0);
    if (!hasDis || !disabled.has('elemTakenPct')) v *= (fields.elemTakenPct ?? 1) + (bonuses.elemTakenPct || 0);
    if (!hasDis || !disabled.has('dmgTypePct')) v *= (fields.dmgTypePct ?? 1) + (bonuses.dmgTypePct || 0);
    if (!hasDis || !disabled.has('dmgTypeTakenPct')) v *= (fields.dmgTypeTakenPct ?? 1) + (bonuses.dmgTypeTakenPct || 0);

    if (!hasDis || !disabled.has('critDmg')) {
        if (hasDis && disabled.has('critRate')) {
            const cr = (fields.critRate || 0) + (bonuses.critRate || 0);
            const cd = (fields.critDmg ?? 1) + (bonuses.critDmg || 0);
            const crClamped = cr <= 0 ? 0 : cr >= 1 ? 1 : cr;
            v *= 1 + crClamped * (cd - 1);
        } else if (fields.isCrit) {
            v *= (fields.critDmg ?? 1) + (bonuses.critDmg || 0);
        }
    }

    if (!hasDis || !disabled.has('penRes')) {
        const penB = bonuses.pen || 0;
        const resB = bonuses.res || 0;
        v *= (penB === 0 && resB === 0 && fields.penRes != null)
            ? fields.penRes
            : calcPenRes(fields._aStats, fields._dStats, fields._el, penB, resB);
    }

    if (!hasDis || !disabled.has('defAmend')) {
        const effDefBonus = bonuses.effectiveDef || 0;
        let liveDefAmend = fields.defAmend ?? 1;
        if (effDefBonus !== 0) {
            const liveEffDef = fields.effectiveDef + effDefBonus;
            liveDefAmend = 1 - (liveEffDef * 40) / (liveEffDef * 32 + 24000);
        }
        v *= liveDefAmend + (bonuses.defAmend || 0);
    }

    if (!hasDis || !disabled.has('envAmend')) v *= (fields.envAmend ?? 1) + (bonuses.envAmend || 0);
    if (!hasDis || !disabled.has('genDmg')) v *= (fields.genDmg ?? 1) + (bonuses.genDmg || 0);
    if (!hasDis || !disabled.has('intensity')) v *= (fields.intensity ?? 1) + (bonuses.intensity || 0);
    if (!hasDis || !disabled.has('finalDmg')) v *= (fields.finalDmg ?? 1) + (bonuses.finalDmg || 0);
    if (!hasDis || !disabled.has('genDmgRcd')) v *= (fields.genDmgRcd ?? 1) + (bonuses.genDmgRcd || 0);
    if (!hasDis || !disabled.has('toughnessBroken')) v *= (fields.toughnessBroken ?? 1) + (bonuses.toughnessBroken || 0);
    if (!hasDis || !disabled.has('skillIntensity')) v *= (fields.skillIntensity ?? 1) + (bonuses.skillIntensity || 0);

    return Math.floor(v);
}

export function hitFieldValues(fields, bonuses) {
    bonuses = bonuses || {};
    const effDefBonus = bonuses['effectiveDef'] || 0;
    const liveEffDef = fields.effectiveDef + effDefBonus;
    const liveDefAmend = effDefBonus !== 0
        ? 1 - (liveEffDef * 40) / (liveEffDef * 32 + 24000)
        : fields.defAmend;
    return [
        { key: 'multiplier', val: fields.multiplier },
        { key: 'baseAtk', val: fields.baseAtk },
        { key: 'atkPct', val: fields.atkPct },
        { key: 'elemPct', val: fields.elemPct },
        { key: 'elemTakenPct', val: fields.elemTakenPct },
        { key: 'dmgTypePct', val: fields.dmgTypePct },
        { key: 'dmgTypeTakenPct', val: fields.dmgTypeTakenPct },
        { key: 'critRate', val: fields.critRate },
        { key: 'critDmg', val: fields.critDmg },
        { key: 'penRes', val: fields.penRes },
        { key: 'effectiveDef', val: liveEffDef },
        { key: 'defAmend', val: liveDefAmend },
        { key: 'envAmend', val: fields.envAmend },
        { key: 'skillIntensity', val: fields.skillIntensity },
    ];
}
