// ─── engine/effectImpact.js ───────────────────────────────────────────────────
// Pure Effect Impact computation: per-effect marginal impact, whole-disc and
// row-group (talent / multi-row potential / disc-part) fold percentages.
// Single synchronous implementation (runs in Web Worker or Node; zero DOM).

import {
    GEM_SLOT_TO_ACTION,
    potentialNameById,
    resolveActorKey,
    dcDiscPartForEffect,
} from '../data/tables.js';

import {
    WBA_EFFECT_ID,
    WBA_SRC_ATTR,
    WBA_DST_ATTR,
    dcWideBladeRow,
    dcWideBladeAA,
    dcWideBladeConv,
    dcWideBladeState,
    dcWideBladeCoupledOp,
} from './levelTables.js';

import {
    ecOpSlot,
    ecOpKind,
    ecAnalyticDamage,
    ecAnalyticDamage1,
    ecLevelNetDamage,
} from './analytic.js';

import {
    dcDiscNameOf,
    dcTalentOfEffect,
    simulateGroupToggle,
} from './simulations.js';

const TEAM_SRC_RE = /^(Affinity|Discs|Notes|Record Stats|Boss Blitz|Unknown)$/;

export function eiUnitOf(r) {
    const src = String(r.ef.source || 'Unknown');
    return TEAM_SRC_RE.test(src) ? src : src.replace(/\s+(Emblems|Talents|Potentials|Skills)$/, '');
}

export function eiSubOf(r) {
    const m = String(r.ef.source || '').match(/\s+(Potentials|Skills|Talents|Emblems)$/);
    return m ? m[1] : 'Other';
}

export function eiTalentRowName(ef) {
    const nm = String(ef?.name || '');
    const m = /^(?:.*? \/ )?Talent \d+: /.exec(nm);
    return m ? nm.slice(m[0].length) : nm;
}

// Build EI baseline view array + inverted hit indices over the shared analytic baseline.
export function buildEiBaseline(ctx, hits, sharedBase, hitCache = null) {
    const shared = sharedBase.get(ctx, hits, hitCache);
    const out = new Array(shared.length);
    let baseTotalWith = 0;
    const byDeltaKey = new Map();
    const byPotFam = new Map();
    const bySkill = new Map();
    const byNoteFam = new Map();
    const bySnapKey = new Map();
    const byPotGroup = new Map();
    const wbaHits = [];

    const pushMap = (map, k, v) => {
        let arr = map.get(k);
        if (!arr) { arr = []; map.set(k, arr); }
        arr.push(v);
    };

    for (let i = 0; i < shared.length; i++) {
        const b = shared[i];
        const withDmg = b.dead ? 0 : b.dmg;
        baseTotalWith += withDmg;
        const entry = {
            ev: b.ev,
            withDmg,
            zeroed: b.dead,
            potGroup: b.intel.potGroup || null,
            intel: b.intel,
            view: b.statIntel,
            deltaIdx: b.intel.deltaIdx,
        };
        out[i] = entry;

        if (entry.potGroup) pushMap(byPotGroup, entry.potGroup, entry);
        for (const pid of b.intel.potAffFam) pushMap(byPotFam, pid, entry);
        for (const sk of b.intel.skillAff) pushMap(bySkill, sk, entry);
        for (const nid of b.intel.noteAffFam) pushMap(byNoteFam, nid, entry);
        if (!b.dead) {
            for (const [dk, delta] of b.intel.deltaIdx) {
                if (delta) pushMap(byDeltaKey, dk, { b: entry, delta });
            }
            if (b.intel.snapByKey && b.intel.snapByKey.size) {
                for (const [sk, groups] of b.intel.snapByKey) {
                    pushMap(bySnapKey, sk, { b: entry, groups });
                }
            }
            if (dcWideBladeRow(b.ev)) wbaHits.push(entry);
        }
    }
    const inv = { baseTotalWith, byDeltaKey, byPotFam, bySkill, byNoteFam, bySnapKey, byPotGroup, wbaHits };
    return { shared, baseline: out, inv };
}

export function createEiComputeSession() {
    function computeEffect(ctx, ef, baseline, inv = null) {
        const hitCount = baseline.length;
        const isAdded = ctx.effectsDisabled.has(ef.key);
        const totalWith = inv ? inv.baseTotalWith : baseline.reduce((s, b) => s + b.withDmg, 0);
        let totalWithout = totalWith;
        let affectedHits = 0;
        let maxStacks = 1;

        if (ef.isPotentialsGroup) {
            const list = inv ? (inv.byPotGroup.get(ef.skillTitle) || null) : baseline;
            if (list) {
                for (let i = 0; i < list.length; i++) {
                    const b = list[i];
                    if (!inv && b.potGroup !== ef.skillTitle) continue;
                    affectedHits++;
                    totalWithout += (isAdded ? b.intel.baseDmg : 0) - b.withDmg;
                }
            }
            return { totalWith, totalWithout, hitCount, affectedHits, maxStacks: 1, isAdded };
        }

        if (ef.fromOwnerSnapshot) {
            if (inv) {
                const list = inv.bySnapKey.get(ef.key);
                if (list) {
                    for (let i = 0; i < list.length; i++) {
                        const { b, groups } = list[i];
                        affectedHits++;
                        const dlist = [];
                        for (let gi = 0; gi < groups.length; gi++) {
                            const g = groups[gi];
                            let oldB = 0, oldP = 0, newB = 0, newP = 0;
                            let anyOld = false, anyNew = false;
                            for (let oi = 0; oi < g.occs.length; oi++) {
                                const occ = g.occs[oi];
                                const hit = occ.key === ef.key;
                                if (occ.dis) {
                                    anyOld = true;
                                    if (occ.st === 1) oldB += occ.v; else if (occ.st === 2) oldP += occ.v;
                                }
                                if (hit ? !occ.dis : occ.dis) {
                                    anyNew = true;
                                    if (occ.st === 1) newB += occ.v; else if (occ.st === 2) newP += occ.v;
                                }
                            }
                            const dOld = anyOld ? -(g.B * oldP + oldB * (1 + g.P - oldP)) : 0;
                            const dNew = anyNew ? -(g.B * newP + newB * (1 + g.P - newP)) : 0;
                            const amt = dNew - dOld;
                            if (amt !== 0) dlist.push([g.side, g.attrId, 1, amt]);
                        }
                        if (dlist.length) totalWithout += ecAnalyticDamage(b.view, dlist, null) - b.withDmg;
                    }
                }
            } else {
                for (let i = 0; i < baseline.length; i++) {
                    const b = baseline[i];
                    if (b.zeroed) continue;
                    const groups = b.intel.snapByKey && b.intel.snapByKey.get(ef.key);
                    if (!groups) continue;
                    affectedHits++;
                    const dlist = [];
                    for (let gi = 0; gi < groups.length; gi++) {
                        const g = groups[gi];
                        let oldB = 0, oldP = 0, newB = 0, newP = 0;
                        let anyOld = false, anyNew = false;
                        for (let oi = 0; oi < g.occs.length; oi++) {
                            const occ = g.occs[oi];
                            const hit = occ.key === ef.key;
                            if (occ.dis) {
                                anyOld = true;
                                if (occ.st === 1) oldB += occ.v; else if (occ.st === 2) oldP += occ.v;
                            }
                            if (hit ? !occ.dis : occ.dis) {
                                anyNew = true;
                                if (occ.st === 1) newB += occ.v; else if (occ.st === 2) newP += occ.v;
                            }
                        }
                        const dOld = anyOld ? -(g.B * oldP + oldB * (1 + g.P - oldP)) : 0;
                        const dNew = anyNew ? -(g.B * newP + newB * (1 + g.P - newP)) : 0;
                        const amt = dNew - dOld;
                        if (amt !== 0) dlist.push([g.side, g.attrId, 1, amt]);
                    }
                    if (dlist.length) totalWithout += ecAnalyticDamage(b.view, dlist, null) - b.withDmg;
                }
            }
            return { totalWith, totalWithout, hitCount, affectedHits, maxStacks: 1, isAdded };
        }

        if (ef.isPotRow && ef.linkPotential) {
            const potId = ef.linkPotential.potId;
            const st = ctx.potLevels.get(potId);
            const rec = st ? st.recordLv : 0;
            const bonus = st ? st.bonus : 0;
            const change = st ? (st.change || 0) : 0;
            const Lother = isAdded
                ? Math.min(Math.max(rec + bonus + change, 0), 9)
                : Math.min(Math.max(rec + change, 0), 9);
            const list = inv ? inv.byPotFam.get(potId) : baseline;
            if (list) {
                for (let i = 0; i < list.length; i++) {
                    const b = list[i];
                    if (!inv && !b.intel.potAffFam.has(potId)) continue;
                    affectedHits++;
                    if (b.zeroed) continue;
                    totalWithout += ecLevelNetDamage(b.intel, 'pot', potId, Lother) - b.withDmg;
                }
            }
            return { totalWith, totalWithout, hitCount, affectedHits, maxStacks: 1, isAdded };
        }

        if (ef.displayOnly && ef.configId >= 950000000 && ef.configId < 960000000) {
            const charId = ef._charId != null ? Number(ef._charId) : null;
            const gemSlot = (ef.configId - 950000000) % 100;
            const slot = GEM_SLOT_TO_ACTION[gemSlot] ?? gemSlot;
            const groupKey = charId + ':' + slot;
            const st = ctx.skillLevels.get(groupKey);
            let rowLv = 0, rowBonusRef = 0;
            if (st) {
                for (const [rk, lv] of (st.bonusByRow || [])) {
                    if (rk === ef.key) { rowLv = lv; continue; }
                    if (rk != null && ctx.effectsDisabled.has(rk)) continue;
                    rowBonusRef += lv;
                }
            }
            const maxLv = st && st.maxLv > 0 ? st.maxLv : 99;
            const rec = st ? st.recordLv : 0;
            const change = st ? (st.change || 0) : 0;
            const Lother = isAdded
                ? Math.min(Math.max(rec + rowBonusRef + rowLv + change, 0), Math.max(maxLv + rowBonusRef + rowLv, 13))
                : Math.min(Math.max(rec + rowBonusRef + change, 0), Math.max(maxLv + rowBonusRef, 13));
            const list = inv ? inv.bySkill.get(groupKey) : baseline;
            if (list) {
                for (let i = 0; i < list.length; i++) {
                    const b = list[i];
                    if (!inv && !b.intel.skillAff.has(groupKey)) continue;
                    affectedHits++;
                    if (b.zeroed) continue;
                    totalWithout += ecLevelNetDamage(b.intel, 'skill', groupKey, Lother) - b.withDmg;
                }
            }
            return { totalWith, totalWithout, hitCount, affectedHits, maxStacks: 1, isAdded };
        }

        if (ef.displayOnly && ef.configId >= 960000000 && ef.configId < 961000000 && ef._noteId != null) {
            const noteId = Number(ef._noteId);
            const st = ctx.noteLevels.get(noteId);
            let grant = 0, rowBonusRef = 0;
            if (st) {
                for (const [rk, lv] of (st.bonusByRow || [])) {
                    if (rk === ef.key) { grant = lv; continue; }
                    if (rk != null && ctx.effectsDisabled.has(rk)) continue;
                    rowBonusRef += lv;
                }
            }
            const rec = st ? st.recordLv : 0;
            const change = st ? (st.change || 0) : 0;
            const Lother = isAdded
                ? Math.max(rec + rowBonusRef + grant + change, 0)
                : Math.max(rec + rowBonusRef + change, 0);
            const list = inv ? inv.byNoteFam.get(noteId) : baseline;
            if (list) {
                for (let i = 0; i < list.length; i++) {
                    const b = list[i];
                    if (!inv && !b.intel.noteAffFam.has(noteId)) continue;
                    affectedHits++;
                    if (b.zeroed) continue;
                    totalWithout += ecLevelNetDamage(b.intel, 'note', noteId, Lother) - b.withDmg;
                }
            }
            return { totalWith, totalWithout, hitCount, affectedHits, maxStacks: 1, isAdded };
        }

        const sideNum = ef.side === 'attacker' ? 0 : 1;
        const isWbaRow = sideNum === 0 && !ef.fromAttrDict && ef.configId === WBA_EFFECT_ID;
        const deltaKey = ef.fromAttrDict
            ? ef.side + ':dict:' + ef.configId + ':' + (ef.valueConfigId ?? '') + ':' + (ef.slotNum ?? 0)
            : ef.side + ':' + ef.configId;
        const coeff = isAdded ? 1 : -1;

        if (isWbaRow) {
            const list = inv ? inv.wbaHits : baseline;
            for (let i = 0; i < list.length; i++) {
                const b = list[i];
                if (b.zeroed) continue;
                const delta = b.deltaIdx.get(deltaKey);
                if (delta && delta.stacks > maxStacks) maxStacks = delta.stacks;
                const st = dcWideBladeState(ctx, b.ev, ctx.effectsDisabled, false);
                if (!st) continue;
                affectedHits++;
                const aaView = dcWideBladeAA(b.view.aStats);
                const amt = dcWideBladeConv(aaView, st.ratio, st.step, st.capEff, st.threshold);
                if (amt === 0) continue;
                totalWithout += ecAnalyticDamage1(b.view, 0, WBA_DST_ATTR, 1, coeff * amt) - b.withDmg;
            }
            return { totalWith, totalWithout, hitCount, affectedHits, maxStacks, isAdded };
        }

        const effType = ef.effectType;
        const isRec = !!ef.isRecordEffect;
        const bySub = !!ef.fromAttrDict;

        if (inv) {
            const list = inv.byDeltaKey.get(deltaKey);
            if (list) {
                for (let i = 0; i < list.length; i++) {
                    const item = list[i];
                    const b = item.b;
                    const delta = item.delta;
                    if (delta.stacks > maxStacks) maxStacks = delta.stacks;
                    affectedHits++;
                    const kind = ecOpKind(effType, delta.subType, isRec, bySub, b.view.el);
                    if (kind < 0) continue;
                    const attr = delta.attrType;
                    const amt = coeff * delta.amount;
                    let dmg;
                    if (sideNum === 0 && attr === WBA_SRC_ATTR) {
                        const st = dcWideBladeState(ctx, b.ev, ctx.effectsDisabled, false);
                        if (st && !ctx.effectsDisabled.has(st.key)) {
                            const cop = dcWideBladeCoupledOp(b.view.aStats, st, kind, amt);
                            dmg = cop
                                ? ecAnalyticDamage(b.view, [[0, attr, kind, amt], cop], null)
                                : ecAnalyticDamage1(b.view, 0, attr, kind, amt);
                        } else {
                            dmg = ecAnalyticDamage1(b.view, 0, attr, kind, amt);
                        }
                    } else {
                        dmg = ecAnalyticDamage1(b.view, sideNum, attr, kind, amt);
                    }
                    totalWithout += dmg - b.withDmg;
                }
            }
        } else {
            for (let i = 0; i < baseline.length; i++) {
                const b = baseline[i];
                if (b.zeroed) continue;
                const delta = b.deltaIdx.get(deltaKey);
                if (!delta) continue;
                if (delta.stacks > maxStacks) maxStacks = delta.stacks;
                affectedHits++;
                const kind = ecOpKind(effType, delta.subType, isRec, bySub, b.view.el);
                if (kind < 0) continue;
                const attr = delta.attrType;
                const amt = coeff * delta.amount;
                let dmg;
                if (sideNum === 0 && attr === WBA_SRC_ATTR) {
                    const st = dcWideBladeState(ctx, b.ev, ctx.effectsDisabled, false);
                    if (st && !ctx.effectsDisabled.has(st.key)) {
                        const cop = dcWideBladeCoupledOp(b.view.aStats, st, kind, amt);
                        dmg = cop
                            ? ecAnalyticDamage(b.view, [[0, attr, kind, amt], cop], null)
                            : ecAnalyticDamage1(b.view, 0, attr, kind, amt);
                    } else {
                        dmg = ecAnalyticDamage1(b.view, 0, attr, kind, amt);
                    }
                } else {
                    dmg = ecAnalyticDamage1(b.view, sideNum, attr, kind, amt);
                }
                totalWithout += dmg - b.withDmg;
            }
        }

        return { totalWith, totalWithout, hitCount, affectedHits, maxStacks, isAdded };
    }

    function rowGroupPct(ctx, baseline, rows, inv = null) {
        // Precompute per-row metadata once outside the hit loop
        const specs = [];
        let wbaOffInGroup = false;
        for (let ri = 0; ri < rows.length; ri++) {
            const r = rows[ri];
            const ef = r.ef;
            if (r.isAdded) continue;
            if (ef.isPotentialsGroup || ef.fromOwnerSnapshot || ef.isPotRow || ef.displayOnly) return null;
            const sideNum = ef.side === 'attacker' ? 0 : 1;
            if (sideNum === 0 && !ef.fromAttrDict && ef.configId === WBA_EFFECT_ID) {
                wbaOffInGroup = true;
                continue;
            }
            const deltaKey = ef.fromAttrDict
                ? ef.side + ':dict:' + ef.configId + ':' + (ef.valueConfigId ?? '') + ':' + (ef.slotNum ?? 0)
                : ef.side + ':' + ef.configId;
            specs.push({
                sideNum,
                deltaKey,
                effectType: ef.effectType,
                isRecord: !!ef.isRecordEffect,
                bySubType: !!ef.fromAttrDict,
            });
        }

        const totalWith = inv ? inv.baseTotalWith : baseline.reduce((s, b) => s + b.withDmg, 0);
        let totalWithout = totalWith;

        // When inverted index is available, only visit hits touched by at least one spec or WBA
        let targetHits = baseline;
        if (inv) {
            const seen = new Set();
            const subset = [];
            for (let si = 0; si < specs.length; si++) {
                const list = inv.byDeltaKey.get(specs[si].deltaKey);
                if (!list) continue;
                for (let j = 0; j < list.length; j++) {
                    const b = list[j].b;
                    if (!seen.has(b)) { seen.add(b); subset.push(b); }
                }
            }
            if (wbaOffInGroup) {
                for (let j = 0; j < inv.wbaHits.length; j++) {
                    const b = inv.wbaHits[j];
                    if (!seen.has(b)) { seen.add(b); subset.push(b); }
                }
            }
            targetHits = subset;
        }

        for (let i = 0; i < targetHits.length; i++) {
            const b = targetHits[i];
            if (b.zeroed) continue;
            const dlist = [];
            let aaBaseDelta = 0, aaPctDelta = 0, aaAbsDelta = 0;
            for (let si = 0; si < specs.length; si++) {
                const sp = specs[si];
                const delta = b.deltaIdx.get(sp.deltaKey);
                if (!delta) continue;
                const kind = ecOpKind(sp.effectType, delta.subType, sp.isRecord, sp.bySubType, b.view.el);
                if (kind < 0) continue;
                const attr = delta.attrType;
                const amt = -delta.amount;
                dlist.push([sp.sideNum, attr, kind, amt]);
                if (sp.sideNum === 0 && attr === WBA_SRC_ATTR) {
                    if (kind === 0 || kind === 1) aaBaseDelta += amt;
                    else if (kind === 2) aaPctDelta += amt;
                    else if (kind === 3) aaAbsDelta += amt;
                }
            }
            // Stage B fix: couple Wide Blade Arc (Allie P8) into multi-row group pct
            if (wbaOffInGroup || aaBaseDelta || aaPctDelta || aaAbsDelta) {
                const st = dcWideBladeState(ctx, b.ev, ctx.effectsDisabled, false);
                if (st && !ctx.effectsDisabled.has(st.key)) {
                    const aaView = dcWideBladeAA(b.view.aStats);
                    const oldConv = dcWideBladeConv(aaView, st.ratio, st.step, st.capEff, st.threshold);
                    if (wbaOffInGroup) {
                        if (oldConv !== 0) dlist.push([0, WBA_DST_ATTR, 1, -oldConv]);
                    } else {
                        const stats = b.view.aStats;
                        let o, bs, p, ab;
                        if (stats instanceof Float64Array) {
                            const off = WBA_SRC_ATTR << 2;
                            o = stats[off]; bs = stats[off + 1]; p = stats[off + 2]; ab = stats[off + 3];
                        } else {
                            const a = stats[WBA_SRC_ATTR] || { origin: 0, base: 0, pct: 0, abs: 0 };
                            o = a.origin || 0; bs = a.base || 0; p = a.pct || 0; ab = a.abs || 0;
                        }
                        const newAA = (o + bs + aaBaseDelta) * (1 + p + aaPctDelta) + (ab + aaAbsDelta);
                        const newConv = dcWideBladeConv(newAA, st.ratio, st.step, st.capEff, st.threshold);
                        const dConv = newConv - oldConv;
                        if (dConv !== 0) dlist.push([0, WBA_DST_ATTR, 1, dConv]);
                    }
                }
            }
            if (!dlist.length) continue;
            totalWithout += ecAnalyticDamage(b.view, dlist, null) - b.withDmg;
        }
        return totalWithout > 0 ? ((totalWith / totalWithout) - 1) * 100 : null;
    }

    // Compute ALL Effect Impact rows + ALL fold/disc group totals in one worker call!
    function computeAll(ctx, hits, hitCache, sharedBase, collectedEffects, groupEffectKeysMap) {
        const { shared, baseline, inv } = buildEiBaseline(ctx, hits, sharedBase, hitCache);

        const rows = collectedEffects.map(ef => {
            const { totalWith, totalWithout, hitCount, affectedHits, maxStacks, isAdded } = computeEffect(ctx, ef, baseline, inv);
            const baseVal = isAdded ? totalWith : totalWithout;
            const addedVal = isAdded ? totalWithout : totalWith;
            const dmgDelta = addedVal - baseVal;
            const pctImpact = baseVal > 0
                ? ((addedVal / baseVal) - 1) * 100
                : (dmgDelta > 0 ? Infinity : 0);
            const hitCoverage = hitCount > 0 ? (affectedHits / hitCount) * 100 : 0;
            return { ef, totalWith, totalWithout, dmgDelta, pctImpact, hitCoverage, affectedHits, hitCount, maxStacks, isAdded };
        });

        // Precompute disc whole-impact %, talent group %, multi-row potential %, and disc-part %
        // so the UI renderer does ZERO math on the main thread!
        let baseTotal = 0;
        for (let i = 0; i < hits.length; i++) baseTotal += hitCache.get(ctx, hits[i]).d;

        const discWholePcts = {};
        const groupPcts = {};

        const discNames = new Set();
        const talentAll = new Map();
        const potGroups = new Map();
        const discPartGroups = new Map();

        const rec = ctx.originRecord;
        const potIdByName = new Map();
        if (rec && Array.isArray(rec.chars)) {
            for (const c of rec.chars) {
                const unit = resolveActorKey('p:' + c.charId);
                if (!unit) continue;
                for (const p of (c.pots || [])) {
                    const potId = Number(p && p[0]);
                    const nm = potentialNameById.get(potId);
                    if (potId && nm) potIdByName.set(`${unit}|${String(nm).toLowerCase()}`, potId);
                }
            }
        }

        for (const r of rows) {
            const ef = r.ef;
            const unit = eiUnitOf(r);
            const sub = eiSubOf(r);
            if (ef.source === 'Discs') {
                const dn = dcDiscNameOf(ef.name);
                if (dn) {
                    discNames.add(dn);
                    const info = ef.configId != null ? dcDiscPartForEffect(ef.configId) : null;
                    let partKey = null;
                    if (info && info.part === 'copies') partKey = 'melody';
                    else if (info && info.part === 'harmony') partKey = `h${info.slot || 1}`;
                    else {
                        const tail = String(ef.name || '').replace(/^[^:]+:\s*/, '');
                        if (/^Melody\b(?! of )/i.test(tail)) partKey = 'melody';
                        else {
                            const hm = /^Harmony\s*(\d+)/i.exec(tail);
                            if (hm) partKey = `h${hm[1]}`;
                        }
                    }
                    if (partKey) {
                        const dpKey = `discpart:${dn}|${partKey}`;
                        if (!discPartGroups.has(dpKey)) discPartGroups.set(dpKey, []);
                        discPartGroups.get(dpKey).push(r);
                    }
                }
            } else if (sub === 'Talents') {
                const ti = dcTalentOfEffect(ef);
                if (ti) {
                    const tk = `${unit}|${ti.index}`;
                    if (!talentAll.has(tk)) talentAll.set(tk, []);
                    talentAll.get(tk).push(r);
                }
            } else if (sub === 'Potentials') {
                const stripped = String(ef.name || '').replace(/^[^/]+ \/ /, '');
                let potId = ef.linkPotential?.potId ?? ef.levelSource ?? null;
                if (potId == null) potId = potIdByName.get(`${unit}|${stripped.toLowerCase()}`) ?? null;
                const pk = potId != null ? `pot:${potId}` : `potname:${unit}|${stripped.toLowerCase()}`;
                if (!potGroups.has(pk)) potGroups.set(pk, []);
                potGroups.get(pk).push(r);
            }
        }

        if (baseTotal > 0) {
            for (const dn of discNames) {
                const gk = 'disc:' + dn;
                const active = !!(groupEffectKeysMap && groupEffectKeysMap.has(gk));
                const totalIf = simulateGroupToggle(ctx, hits, hitCache, collectedEffects, groupEffectKeysMap, gk, active, baseTotal, shared);
                // Match Quick Toggles direction: when active (disabled), totalIf is enabled total.
                discWholePcts[dn] = active
                    ? (baseTotal > 0 ? ((totalIf / baseTotal) - 1) * 100 : null)
                    : (totalIf > 0 ? ((baseTotal / totalIf) - 1) * 100 : null);
            }
        }
        for (const [k, grpRows] of talentAll) groupPcts[k] = rowGroupPct(ctx, baseline, grpRows, inv);
        for (const [k, grpRows] of potGroups) if (grpRows.length >= 2) groupPcts[k] = rowGroupPct(ctx, baseline, grpRows, inv);
        for (const [k, grpRows] of discPartGroups) if (grpRows.length >= 2) groupPcts[k] = rowGroupPct(ctx, baseline, grpRows, inv);

        return { rows, discWholePcts, groupPcts };
    }

    return { computeAll, computeEffect, rowGroupPct };
}
