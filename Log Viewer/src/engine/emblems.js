// ─── engine/emblems.js ────────────────────────────────────────────────────────
// Pure Emblems Comparison computation: candidate generation, blank-slate
// baseline (potCeil = 6), pinned base stats, and per-character personal & team
// gain tables. Single synchronous implementation (runs in Web Worker or Node;
// zero DOM, zero *Chunked duplicates).

import {
    GEM_SLOT_TO_ACTION,
    GEM_SKILL_SLOT_NAMES,
    discLangNames,
    gemAttrValueById,
    potentialNameById,
    attrName,
    resolveActorKey,
} from '../data/tables.js';

import { buildRecordEmblemEffects } from '../data/recordEffects.js';

import {
    WBA_SRC_ATTR,
    dcEventCharId,
    dcRebuildPotLevels,
    dcRebuildSkillLevels,
    dcRebuildNoteLevels,
    dcRebuildCharLevels,
    dcEnsureHitLevels,
    dcPotEffectiveLevel,
    dcSkillEffectiveLevel,
    dcWideBladeState,
    dcWideBladeCoupledOp,
} from './levelTables.js';

import {
    ATTR_FIX,
    ELEM_ATK_STAT,
    ELEM_PEN_STAT,
    dcHitBaseAttr,
    dmgTypeAtkStat,
    critRateExtraIdx,
    critDmgExtraIdx,
    dcApplyEffectOverrides,
} from './damage.js';

import {
    EC_POT_REF_CAP,
    EC_EMPTY_MAP,
    ecPotLcand,
    ecSkillLcand,
    ecPreanalyzeHit,
    ecBuildIntel,
    ecAnalyticDamage,
    ecAnalyticDamage1,
    ecLevelNetDamage,
    ecLevelMovesNetDamage,
} from './analytic.js';

export const EC_UNROLLABLE_IDS = new Set([
    104, 204, 304, 604, 704,
    2904, 3004, 3104, 3204, 3304, 3404,
    6004, 6104, 6204, 6504, 6604,
    8804, 8904, 9004, 9104, 9204, 9304,
    9404, 9504, 9604, 9904, 10004,
]);

export function ecGemTier(typeId) {
    if (typeId == null) return null;
    if (typeId <= 34) return 70;
    if (typeId <= 38) return 80;
    if (typeId <= 59) return 90;
    if (typeId <= 93) return 80;
    return 90;
}

export function ecFormatStatValue(v) {
    if (v == null) return '?';
    if (Math.abs(v) < 15) {
        const pct = Math.round(v * 10000) / 100;
        return (Number.isInteger(pct) ? pct.toLocaleString() : parseFloat(pct.toFixed(2)).toLocaleString()) + '%';
    }
    return (Math.round(v * 1000) / 1000).toLocaleString();
}

export function ecBaseKeyOf(row) {
    if (row.kind === 'skill') return `lv:skill:${row.charId}:${row.actionSlot}`;
    if (row.kind === 'pot') return `lv:pot:${row.charId}:${row.potId}`;
    return `${row.attrType}:${row.subType}:${row.value}`;
}

export function ecBaseCountOf(baseSel, charId, row) {
    const m = baseSel?.[String(charId)];
    const e = m ? m[ecBaseKeyOf(row)] : null;
    return (e && e.n > 0) ? e.n : 0;
}

export function ecAnyBasePinned(baseSel) {
    if (!baseSel) return false;
    for (const id in baseSel) {
        const m = baseSel[id];
        if (!m) continue;
        for (const k in m) if (m[k] && m[k].n > 0) return true;
    }
    return false;
}

function ecBaseEntriesOf(baseSel, charId, row, delta) {
    const m = baseSel?.[String(charId)];
    const out = [];
    if (!m) return out;
    const selfKey = row ? ecBaseKeyOf(row) : null;
    for (const k in m) {
        const e = m[k];
        if (!e || !(e.n > 0) || e.k) continue;
        let n = e.n;
        if (selfKey && k === selfKey) n += (delta || 0);
        if (n <= 0) continue;
        const kind = e.s === 1 ? 0 : e.s === 2 ? 2 : 3;
        out.push([0, e.a, kind, e.v * n]);
    }
    return out;
}

function ecBaseLevelChangesOf(ctx, baseSel, extDisabled, charId, selfKey, selfDelta) {
    const out = new Map();
    if (!baseSel) return out;
    const maps = charId == null
        ? Object.keys(baseSel).map(id => baseSel[id])
        : [baseSel[String(charId)]];
    for (const m of maps) {
        if (!m) continue;
        for (const k in m) {
            const e = m[k];
            if (!e || !(e.n > 0) || !e.k) continue;
            let n = e.n;
            if (selfKey && k === selfKey) n += (selfDelta || 0);
            if (n <= 0) continue;
            if (e.k === 'skill') {
                const key = `${e.c}:${e.id}`;
                const st = ctx.skillLevels.get(key);
                if (!st) continue;
                out.set('skill:' + key, ecSkillLcand(st, extDisabled, n));
            } else {
                const st = ctx.potLevels.get(e.id);
                if (!st) continue;
                out.set('pot:' + e.id, ecPotLcand(st, n));
            }
        }
    }
    return out;
}

function ecBaseDamageOf(b, statOps, changes) {
    if (!b.intel) return 0;
    const hasOps = !!(statOps && statOps.length);
    const hasLv = !!(changes && changes.size);
    if (!hasOps && !hasLv) return b.dmg;
    const d = ecLevelMovesNetDamage(b.intel, changes || EC_EMPTY_MAP, statOps || []);
    return d !== null ? d : b.dmg;
}

function ecBaseOpsForHit(ctx, b, ops, extDisabled) {
    if (!ops || !ops.length) return ops || [];
    let aaAmt = 0, aaKind = 0;
    for (const op of ops) if (op[0] === 0 && op[1] === WBA_SRC_ATTR) { aaAmt += op[3]; aaKind = op[2]; }
    if (!aaAmt || !b.statIntel) return ops;
    const st = dcWideBladeState(ctx, b.ev, extDisabled, false);
    if (st && !extDisabled.has(st.key)) {
        const cop = dcWideBladeCoupledOp(b.statIntel.aStats, st, aaKind, aaAmt);
        if (cop) return ops.concat([cop]);
    }
    return ops;
}

function ecAttrHitAffected(attrType, b, evEV, wbaCpl) {
    if (b.dead) return false;
    const ev = b.ev;
    const hc = ev.HitConfig || {};
    const el = hc.elementType, dt = hc.damageType;
    if (attrType === 1) return dcHitBaseAttr(hc) === 1;
    if (attrType === 2 || attrType === 3) return dcHitBaseAttr(hc) === attrType;
    if (attrType >= 17 && attrType <= 22) return ELEM_ATK_STAT[el] === attrType;
    if (attrType >= 23 && attrType <= 28) return ELEM_PEN_STAT[el] === attrType;
    if ((attrType >= 56 && attrType <= 59) || attrType === 64 || attrType === 66) {
        if (dmgTypeAtkStat(dt) === attrType) return true;
        if (attrType === 56 && dt === 5 && wbaCpl) return true;
        return false;
    }
    if (attrType === 6) return evEV;
    if (attrType >= 70 && attrType <= 76) return evEV && critRateExtraIdx(dt) === attrType;
    if (attrType === 8) return evEV ? true : !!ev.DamageParams?.isCrit;
    if (attrType >= 77 && attrType <= 83) {
        if (critDmgExtraIdx(dt) !== attrType) return false;
        return evEV ? true : !!ev.DamageParams?.isCrit;
    }
    return true;
}

export function ecBuildCandidates(ctx) {
    const rec = ctx.originRecord;
    const attrRows = [];
    const skillRows = [];
    const potRows = [];
    if (!rec) return { attrRows, skillRows, potRows };

    const attrMap = new Map();
    for (const [idStr, gv] of gemAttrValueById) {
        if (gv.value == null) continue;
        if (gv.attrType !== 12 && gv.attrType !== 37) continue;
        const id = parseInt(idStr, 10);
        if (EC_UNROLLABLE_IDS.has(id)) continue;
        if (gv.attrType === 12 && gv.first == null) continue;
        const attrType = gv.attrType === 12 ? gv.first : null;
        const subType = gv.attrType === 12 ? (gv.second || 1) : null;
        const key = gv.attrType === 12 ? `${attrType}:${subType}:${gv.value}` : `charge:${gv.first ?? 0}:${gv.value}`;
        let row = attrMap.get(key);
        if (!row) {
            row = gv.attrType === 12
                ? {
                    kind: 'attr', name: attrName(attrType),
                    attrType, subType, value: gv.value,
                    valueStr: ecFormatStatValue(gv.value),
                    tiers: [], side: 'attacker', effectType: ATTR_FIX, isRecordEffect: true,
                }
                : {
                    kind: 'charge',
                    name: `Charge Eff (${gv.first === 1 ? 'Main' : 'Supp'})`,
                    attrType: null, subType: null, value: gv.value,
                    valueStr: ecFormatStatValue(gv.value),
                    tiers: [],
                };
            attrMap.set(key, row);
        }
        const t = ecGemTier(gv.typeId);
        if (t && !row.tiers.some(e => e.tier === t)) row.tiers.push({ tier: t, id, rarity: gv.rarity ?? 1 });
    }
    for (const row of attrMap.values()) row.tiers.sort((a, b) => a.tier - b.tier);
    attrRows.push(...attrMap.values());

    const statAgg = new Map();
    for (const row of attrRows) {
        const statKey = row.kind === 'charge'
            ? (row.name.includes('(Main)') ? 'ch:main' : 'ch:supp')
            : `a:${row.attrType}:${row.subType}`;
        row.statKey = statKey;
        let lvl = 0;
        for (const e of row.tiers) {
            const l = gemAttrValueById.get(e.id)?.level ?? 0;
            if (l > lvl) lvl = l;
        }
        row.gradeLevel = lvl;
        let info = statAgg.get(statKey);
        if (!info) { info = { anyRainbow: false, maxLevel: 0 }; statAgg.set(statKey, info); }
        if (row.tiers.some(e => (e.rarity ?? 1) >= 4)) info.anyRainbow = true;
        if (lvl > info.maxLevel) info.maxLevel = lvl;
    }
    for (const row of attrRows) {
        const info = statAgg.get(row.statKey);
        row.statNoRainbow = !info.anyRainbow;
        row.isStatMax = row.gradeLevel === info.maxLevel;
    }

    for (const ch of (rec.chars || [])) {
        const charId = Number(ch.charId);
        if (!charId) continue;
        const charName = resolveActorKey('p:' + charId);
        for (let gemSlot = 1; gemSlot <= 4; gemSlot++) {
            const actionSlot = GEM_SLOT_TO_ACTION[gemSlot] ?? gemSlot;
            if (!ctx.skillLevels.get(`${charId}:${actionSlot}`)) continue;
            skillRows.push({
                kind: 'skill', charId, charName, gemSlot, actionSlot,
                name: `${GEM_SKILL_SLOT_NAMES[gemSlot] || ('Skill ' + gemSlot)} Lv`,
                tiers: [{ tier: 80, rarity: 4 }],
            });
        }
        for (const p of (ch.pots || [])) {
            const potId = Number(Array.isArray(p) ? p[0] : p?.potId);
            if (!potId) continue;
            const potIdx = potId % 100;
            if (potIdx === 1 || potIdx === 2 || potIdx === 3 || potIdx === 4
                || potIdx === 21 || potIdx === 22 || potIdx === 23 || potIdx === 24) continue;
            const name = discLangNames.get(String(potId)) || potentialNameById.get(potId) || `Potential ${potIdx}`;
            potRows.push({
                kind: 'pot', charId, charName, potId, name,
                tiers: [{ tier: 90, rarity: 4 }],
            });
        }
    }

    return { attrRows, skillRows, potRows };
}

export function ecComputeBase(ctx, hits, baseSel) {
    const rec = ctx.originRecord;
    if (!rec || !Array.isArray(rec.chars) || !rec.chars.length) return null;

    dcRebuildPotLevels(ctx);
    dcRebuildSkillLevels(ctx);
    dcRebuildNoteLevels(ctx);
    dcRebuildCharLevels(ctx);
    dcEnsureHitLevels(ctx, hits);

    const emblemKeys = new Set();
    for (const ch of rec.chars) {
        const cid = String(ch.charId ?? '');
        if (!cid) continue;
        for (const r of buildRecordEmblemEffects(rec, cid)) {
            emblemKeys.add(`attacker:${r.configId}:0`);
            if (r.isPotRow && r.linkPotential) {
                const stL = ctx.potLevels.get(Number(r.linkPotential.potId));
                if (stL) stL.potKey = `attacker:${r.configId}:0`;
            }
        }
    }

    const extDisabled = new Set(ctx.effectsDisabled);
    for (const k of emblemKeys) extDisabled.add(k);
    extDisabled.potCeil = EC_POT_REF_CAP;

    // Fixed bug: honor ctx.disabled directly (user toggling Avg Crit Rate off on EC now works!)
    const ecDis = ctx.disabled;
    const candidates = ecBuildCandidates(ctx);

    const teamIds = (Array.isArray(rec.team) && rec.team.length)
        ? rec.team.map(Number)
        : rec.chars.map(c => Number(c.charId));
    const teamIdSet = new Set(teamIds);
    const teamBaseline = [];

    for (let i = 0; i < hits.length; i++) {
        const ev = hits[i];
        const charId = dcEventCharId(ev);
        if (!teamIdSet.has(charId)) continue;
        const disOnly = dcApplyEffectOverrides(ctx, ev, extDisabled, ctx.effectLevelOverrides, true);
        const dead = !!disOnly._potentialsDisabled;
        const b = { ev, disOnly, dead, charId, intel: null, dmg: 0, dmgBase: 0, fields: null, statIntel: null };
        if (!dead) {
            const pre = ecPreanalyzeHit(ctx, b, extDisabled);
            b.intel = ecBuildIntel(ctx, b, pre, ecDis, extDisabled);
        }
        teamBaseline.push(b);
    }

    const teamBaseTotal = teamBaseline.reduce((s, b) => s + b.dmg, 0);
    const base = { rec, teamIds, teamBaseline, teamBaseTotal, teamBaseTotal2: teamBaseTotal, candidates, extDisabled, ecDis };
    ecRefreshPinnedBase(ctx, base, baseSel);
    return base;
}

export function ecRefreshPinnedBase(ctx, base, baseSel) {
    let teamBaseTotal2 = 0;
    const lvMove = ecBaseLevelChangesOf(ctx, baseSel, base.extDisabled, null);
    for (const b of base.teamBaseline) {
        const ops = ecBaseEntriesOf(baseSel, b.charId);
        let d2 = b.dmg;
        if (ops.length || lvMove.size) {
            d2 = ecBaseDamageOf(b, ops.length ? ecBaseOpsForHit(ctx, b, ops, base.extDisabled) : [], lvMove);
        }
        b.dmgBase = d2;
        teamBaseTotal2 += d2;
    }
    base.teamBaseTotal2 = teamBaseTotal2;
}

export function ecComputeCharTable(ctx, charId, base, baseSel) {
    const { teamBaseline, teamBaseTotal, teamBaseTotal2, candidates, extDisabled, ecDis } = base;
    const evEV = ecDis.has('critRate');

    const baseline = [];
    let baseTotal = 0;
    let baseTotal2 = 0;
    const charBaseOps = ecBaseEntriesOf(baseSel, charId);
    const charBaseLv = ecBaseLevelChangesOf(ctx, baseSel, extDisabled, null);
    const anyCharBase = ecAnyBasePinned(baseSel);

    const baseDmgWith = (b, lvMap) => {
        const ops = ecBaseEntriesOf(baseSel, b.charId);
        return ecBaseDamageOf(b, ops.length ? ecBaseOpsForHit(ctx, b, ops, extDisabled) : [], lvMap);
    };

    const charBaseAttrs = new Set();
    for (const b of teamBaseline) {
        if (b.charId === charId) {
            baseline.push(b);
            baseTotal += b.dmg;
            baseTotal2 += b.dmgBase;
            charBaseAttrs.add(dcHitBaseAttr(b.ev && b.ev.HitConfig));
        }
    }

    const rows = [];
    const statGroups = new Map();

    for (const row of candidates.attrRows) {
        const copies = row.tiers.length;
        if (row.kind === 'charge' || row.attrType == null) {
            rows.push({ ...row, copies, gains: row.tiers.map(() => null), bases: row.tiers.map(() => 0) });
            continue;
        }
        if ((row.attrType === 2 || row.attrType === 3) && !charBaseAttrs.has(row.attrType)) {
            rows.push({ ...row, copies, gains: row.tiers.map(() => 0), bases: row.tiers.map(() => 1) });
            continue;
        }
        const key = `${row.attrType}:${row.subType}`;
        let g = statGroups.get(key);
        if (!g) { g = { attrType: row.attrType, subType: row.subType, rows: [] }; statGroups.set(key, g); }
        g.rows.push(row);
    }

    for (const g of statGroups.values()) {
        g.affected = [];
        let affectedBase = 0;
        let affectedBase2 = 0;
        for (let j = 0; j < baseline.length; j++) {
            let wbaOn = null;
            if (g.attrType === WBA_SRC_ATTR) {
                const st = dcWideBladeState(ctx, baseline[j].ev, extDisabled, false);
                if (st && !extDisabled.has(st.key)) wbaOn = st;
            }
            if (ecAttrHitAffected(g.attrType, baseline[j], evEV, !!wbaOn)) {
                g.affected.push(j);
                affectedBase += baseline[j].dmg;
                affectedBase2 += baseline[j].dmgBase;
                if (wbaOn) (g.wbaByJ || (g.wbaByJ = new Map())).set(j, wbaOn);
            }
        }
        g.affectedBase = affectedBase;
        g.affectedBase2 = affectedBase2;
        for (const item of g.rows) {
            item._bases = new Array(item.tiers.length).fill(0);
            item._gains = new Array(item.tiers.length).fill(0);
            item._b2g = new Array(item.tiers.length).fill(0);
            item._b2b = new Array(item.tiers.length).fill(0);
        }
    }

    for (const g of statGroups.values()) {
        const kind = g.subType === 1 ? 0 : g.subType === 2 ? 2 : 3;
        for (const j of g.affected) {
            const b = baseline[j];
            const an = b.statIntel;
            const wbaSt = g.wbaByJ ? (g.wbaByJ.get(j) || null) : null;
            for (const item of g.rows) {
                let prevDmg = b.dmg;
                const val = item.value;
                const nTiers = item.tiers.length;
                if (wbaSt && g.attrType === WBA_SRC_ATTR) {
                    const dlist = [[0, g.attrType, kind, 0]];
                    for (let k = 1; k <= nTiers; k++) {
                        item._bases[k - 1] += prevDmg;
                        const amt = val * k;
                        dlist[0][3] = amt;
                        const cop = dcWideBladeCoupledOp(an.aStats, wbaSt, kind, amt);
                        const dmg = cop
                            ? ecAnalyticDamage(an, [dlist[0], cop], null)
                            : ecAnalyticDamage1(an, 0, g.attrType, kind, amt);
                        item._gains[k - 1] += dmg - prevDmg;
                        prevDmg = dmg;
                    }
                } else {
                    for (let k = 1; k <= nTiers; k++) {
                        item._bases[k - 1] += prevDmg;
                        const dmg = ecAnalyticDamage1(an, 0, g.attrType, kind, val * k);
                        item._gains[k - 1] += dmg - prevDmg;
                        prevDmg = dmg;
                    }
                }
                if (anyCharBase) {
                    const n0 = ecBaseCountOf(baseSel, charId, item);
                    const opsBase = n0 > 0 ? ecBaseEntriesOf(baseSel, charId, item, -n0) : charBaseOps;
                    let prev = (opsBase.length || charBaseLv.size)
                        ? ecBaseDamageOf(b, opsBase.length ? ecBaseOpsForHit(ctx, b, opsBase, extDisabled) : [], charBaseLv)
                        : b.dmg;
                    for (let k = 1; k <= item.tiers.length; k++) {
                        const opsK = opsBase.concat([[0, g.attrType, kind, item.value * k]]);
                        const dk = ecBaseDamageOf(b, ecBaseOpsForHit(ctx, b, opsK, extDisabled), charBaseLv);
                        item._b2g[k - 1] += dk - prev;
                        item._b2b[k - 1] += prev;
                        prev = dk;
                    }
                }
            }
        }
        const off = baseTotal - g.affectedBase;
        // Fixed bug: shift pinned-base denominators by unaffected hits (`baseTotal2 - affectedBase2`),
        // mirroring `off = baseTotal - g.affectedBase`!
        const off2 = baseTotal2 - g.affectedBase2;
        const teamOff = teamBaseTotal - baseTotal;
        const teamOff2 = teamBaseTotal2 - baseTotal2;
        for (const item of g.rows) {
            for (let k = 0; k < item._bases.length; k++) {
                item._bases[k] += off;
                item._b2b[k] += off2;
            }
            rows.push({
                ...item,
                copies: item.tiers.length,
                gains: item._gains,
                bases: item._bases,
                teamGains: item._gains,
                teamBases: item._bases.map(bv => bv + teamOff),
                bGains: anyCharBase ? item._b2g : null,
                bBases: anyCharBase ? item._b2b : null,
                teamBGains: anyCharBase ? item._b2g : null,
                teamBBases: anyCharBase ? item._b2b.map(v => v + teamOff2) : null,
            });
            delete item._gains;
            delete item._bases;
            delete item._b2g;
            delete item._b2b;
        }
    }

    // Skill-levelup rows (+3 lv)
    for (const row of candidates.skillRows) {
        if (row.charId !== charId) continue;
        const groupKey = `${row.charId}:${row.actionSlot}`;
        const st = ctx.skillLevels.get(groupKey);
        if (!st) continue;
        let gains = null, bases = null, teamGains = null, teamBases = null;
        const Lb = dcSkillEffectiveLevel(ctx, st, extDisabled);
        const Lc = ecSkillLcand(st, extDisabled);
        if (Lb !== Lc) {
            let affSum = 0, affectedBase = 0, any = false;
            for (const b of baseline) {
                if (!b.intel || !b.intel.skillAff.has(groupKey)) continue;
                any = true;
                affectedBase += b.dmg;
                affSum += ecLevelNetDamage(b.intel, 'skill', groupKey, Lc);
            }
            if (any) { bases = [baseTotal]; gains = [affSum - affectedBase]; }
            let affSumT = 0, affectedBaseT = 0, anyT = false;
            for (const b of teamBaseline) {
                if (!b.intel || !b.intel.skillAff.has(groupKey)) continue;
                anyT = true;
                affectedBaseT += b.dmg;
                affSumT += ecLevelNetDamage(b.intel, 'skill', groupKey, Lc);
            }
            if (anyT) { teamBases = [teamBaseTotal]; teamGains = [affSumT - affectedBaseT]; }
        } else {
            if (baseline.some(b => b.intel && b.intel.skillAff.has(groupKey))) { bases = [baseTotal]; gains = [0]; }
            if (teamBaseline.some(b => b.intel && b.intel.skillAff.has(groupKey))) { teamBases = [teamBaseTotal]; teamGains = [0]; }
        }
        let sBaseGains = null, sBase = null, sTeamBaseGains = null, sTeamBase = null;
        if (anyCharBase) {
            const bKey = ecBaseKeyOf(row);
            const n0 = ecBaseCountOf(baseSel, charId, row);
            const minus = ecBaseLevelChangesOf(ctx, baseSel, extDisabled, null, bKey, -n0);
            const plus = new Map(minus);
            plus.set('skill:' + groupKey, Lc);
            let sumP = 0, subP = 0, anyP = false;
            for (const b of baseline) {
                if (!b.intel || !b.intel.skillAff.has(groupKey)) continue;
                anyP = true;
                const dMinus = baseDmgWith(b, minus);
                const dPlus = baseDmgWith(b, plus);
                sumP += dPlus - dMinus;
                if (n0 > 0) subP += b.dmgBase - dMinus;
            }
            if (anyP) { sBaseGains = [sumP]; sBase = [baseTotal2 - subP]; }
            let sumT = 0, subT = 0, anyT2 = false;
            for (const b of teamBaseline) {
                if (!b.intel || !b.intel.skillAff.has(groupKey)) continue;
                anyT2 = true;
                const dMinus = baseDmgWith(b, minus);
                const dPlus = baseDmgWith(b, plus);
                sumT += dPlus - dMinus;
                if (n0 > 0) subT += b.dmgBase - dMinus;
            }
            if (anyT2) { sTeamBaseGains = [sumT]; sTeamBase = [teamBaseTotal2 - subT]; }
        }
        rows.push({
            ...row, copies: 1, gains, bases, teamGains, teamBases,
            bGains: sBaseGains, bBases: sBase,
            teamBGains: sTeamBaseGains, teamBBases: sTeamBase,
            valueStr: '+3 lv',
        });
    }

    // Potential-levelup rows (+3 lv)
    for (const row of candidates.potRows) {
        if (row.charId !== charId) continue;
        const st = ctx.potLevels.get(row.potId);
        if (!st || dcPotEffectiveLevel(ctx, st) <= 0) continue;
        let gains = null, bases = null, teamGains = null, teamBases = null;
        const Lb = dcPotEffectiveLevel(ctx, st, extDisabled);
        const Lc = ecPotLcand(st);
        if (Lb !== Lc) {
            let affSum = 0, affectedBase = 0, any = false;
            for (const b of baseline) {
                if (!b.intel || !b.intel.potAff.has(row.potId)) continue;
                any = true;
                affectedBase += b.dmg;
                affSum += ecLevelNetDamage(b.intel, 'pot', row.potId, Lc);
            }
            if (any) { bases = [baseTotal]; gains = [affSum - affectedBase]; }
            let affSumT = 0, affectedBaseT = 0, anyT = false;
            for (const b of teamBaseline) {
                if (!b.intel || !b.intel.potAff.has(row.potId)) continue;
                anyT = true;
                affectedBaseT += b.dmg;
                affSumT += ecLevelNetDamage(b.intel, 'pot', row.potId, Lc);
            }
            if (anyT) { teamBases = [teamBaseTotal]; teamGains = [affSumT - affectedBaseT]; }
        } else {
            if (baseline.some(b => b.intel && b.intel.potAff.has(row.potId))) { bases = [baseTotal]; gains = [0]; }
            if (teamBaseline.some(b => b.intel && b.intel.potAff.has(row.potId))) { teamBases = [teamBaseTotal]; teamGains = [0]; }
        }
        let pBaseGains = null, pBase = null, pTeamBaseGains = null, pTeamBase = null;
        if (anyCharBase) {
            const bKey = ecBaseKeyOf(row);
            const n0 = ecBaseCountOf(baseSel, charId, row);
            // Fixed bugs:
            // 1. Personal loop previously always did `b.dmgBase - dMinus` even when `n0 === 0` (always 0%!).
            // 2. Partial pins (`n0 = 1 or 2`) now properly compute `(base - n0 + 3) - (base - n0)`.
            const minus = ecBaseLevelChangesOf(ctx, baseSel, extDisabled, null, bKey, -n0);
            const plus = new Map(minus);
            plus.set('pot:' + row.potId, Lc);
            let sumP = 0, subP = 0, anyP = false;
            for (const b of baseline) {
                if (!b.intel || !b.intel.potAff.has(row.potId)) continue;
                anyP = true;
                const dMinus = baseDmgWith(b, minus);
                const dPlus = baseDmgWith(b, plus);
                sumP += dPlus - dMinus;
                if (n0 > 0) subP += b.dmgBase - dMinus;
            }
            if (anyP) { pBaseGains = [sumP]; pBase = [baseTotal2 - subP]; }
            let sumT = 0, subT = 0, anyT2 = false;
            for (const b of teamBaseline) {
                if (!b.intel || !b.intel.potAff.has(row.potId)) continue;
                anyT2 = true;
                const dMinus = baseDmgWith(b, minus);
                const dPlus = baseDmgWith(b, plus);
                sumT += dPlus - dMinus;
                if (n0 > 0) subT += b.dmgBase - dMinus;
            }
            if (anyT2) { pTeamBaseGains = [sumT]; pTeamBase = [teamBaseTotal2 - subT]; }
        }
        rows.push({
            ...row, copies: 1, gains, bases, teamGains, teamBases,
            bGains: pBaseGains, bBases: pBase,
            teamBGains: pTeamBaseGains, teamBBases: pTeamBase,
            valueStr: '+3 lv',
        });
    }

    return {
        charId,
        charName: resolveActorKey('p:' + charId),
        hitCount: baseline.length,
        baseTotal,
        rows,
    };
}

export function ecComputeAllTables(ctx, base, baseSel) {
    if (!base) return null;
    const tables = base.teamIds.map(cid => ecComputeCharTable(ctx, cid, base, baseSel));
    return {
        tables,
        teamBaseTotal: base.teamBaseTotal,
        teamBaseTotal2: base.teamBaseTotal2,
    };
}
