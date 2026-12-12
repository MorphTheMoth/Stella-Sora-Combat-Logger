// ─── engine/simulations.js ────────────────────────────────────────────────────
// Pure totals/damage-share/WBA pass, Analytics hit calculation, source/talent/
// disc matchers, and sidebar what-if simulations (per-char, quick toggles,
// field toggles, pots toggles). Single synchronous implementation (runs in
// Web Worker or Node; zero DOM, zero *Chunked duplicates).

import { effectTable, resolveActorKey, skillRoleOwner } from '../data/tables.js';
import { isPlayerHit } from '../core/utils.js';

import {
    WBA_EFFECT_ID,
    WBA_SRC_ATTR,
    dcPotEffectiveLevel,
    dcWideBladeRow,
    dcWideBladeState,
    dcWideBladeAA,
    dcWideBladeConv,
} from './levelTables.js';

import {
    dcHitCharName,
    dcPotOwnerName,
    calcHitFields,
    calcDamage,
} from './damage.js';

import {
    EC_EMPTY_SET,
    dcHitCandidateKeys,
    dcLevelCouplingKeys,
    ecWhatIfSrcAffects,
    ecWhatIfHitDamage,
    ecWhatIfLevelChanges,
} from './analytic.js';

export const POT_LEVEL = 6;

// ─── Source / Disc / Talent pure matchers ─────────────────────────────────────
export function dcCharOwnsSource(charName, source) {
    if (!charName || !source) return false;
    return source === charName || source.startsWith(charName + ' ');
}

export function dcDiscNameOf(name) {
    if (typeof name !== 'string') return null;
    const c = name.indexOf(':');
    return c > 0 ? name.slice(0, c).trim() : null;
}

export function dcTalentOfEffect(ef) {
    const cid = ef?.configId;
    const ei = cid != null ? effectTable.get(Number(cid)) : null;
    if (ei && ei.talentIndex != null) {
        return { index: Number(ei.talentIndex), title: ei.talentTitle || null };
    }
    const m = /Talent (\d+): /.exec(String(ef?.name || ''));
    return m ? { index: Number(m[1]), title: null } : null;
}

export function dcTalentUnitOfSource(src) {
    const suffix = ' Talents';
    return (typeof src === 'string' && src.endsWith(suffix)) ? src.slice(0, -suffix.length) : null;
}

export function dcTalentGroupKey(unit, index) {
    return `talent:${unit}|${index}`;
}

export function dcTalentGroupsOf(collectedEffects, unit) {
    const out = new Map();
    if (!unit || !collectedEffects) return [];
    for (let i = 0; i < collectedEffects.length; i++) {
        const ef = collectedEffects[i];
        if (dcTalentUnitOfSource(ef.source) !== unit) continue;
        const ti = dcTalentOfEffect(ef);
        if (!ti) continue;
        let g = out.get(ti.index);
        if (!g) { g = { index: ti.index, title: ti.title || null, effects: [] }; out.set(ti.index, g); }
        if (!g.title && ti.title) g.title = ti.title;
        g.effects.push(ef);
    }
    return [...out.values()].sort((a, b) => a.index - b.index);
}

export function dcGroupSourceMatcher(groupKey) {
    if (groupKey.startsWith('disc:')) {
        const disc = groupKey.slice(5);
        return (src, name) => src === 'Discs' && dcDiscNameOf(name) === disc;
    }
    if (groupKey.startsWith('talent:')) {
        const rest = groupKey.slice('talent:'.length);
        const bar = rest.lastIndexOf('|');
        if (bar < 0) return () => false;
        const unit = rest.slice(0, bar);
        const idx = rest.slice(bar + 1);
        if (!/^\d+$/.test(idx)) return () => false;
        const re = new RegExp(`Talent ${idx}: `);
        return (src, name) => src === `${unit} Talents` && re.test(String(name || ''));
    }
    if (groupKey === 'emblems') {
        return (src) => typeof src === 'string' && src.endsWith(' Emblems');
    }
    return groupKey === 'bossblitz'
        ? (src) => src === 'Boss Blitz'
        : (src) => typeof src === 'string' && src.includes('Talents');
}

export function dcCharSlotOrder(rec, { hubTeamOrder = null, events = null } = {}) {
    const order = new Map();
    let i = 0;
    const add = (rawId) => {
        if (rawId == null) return;
        const s = String(rawId);
        const key = s.includes(':') ? s : 'p:' + s;
        const nm = resolveActorKey(key);
        if (nm && nm !== '?' && !order.has(String(nm))) order.set(String(nm), i++);
    };
    if (rec && Array.isArray(rec.team) && rec.team.length) {
        for (const id of rec.team) add(Number(id));
        return order;
    }
    if (Array.isArray(hubTeamOrder) && hubTeamOrder.length) {
        for (const id of hubTeamOrder) add(id);
        return order;
    }
    if (Array.isArray(events) && events.length) {
        const mainScore = new Map();
        const suppScore = new Map();
        for (let k = 0; k < events.length; k++) {
            const ev = events[k];
            if (!ev) continue;
            let cid = null, sid = null;
            if (ev.Type === 'Skill Cast') {
                sid = ev.SkillId;
            } else if (ev.Type === 'Hit' && ev.HitConfig?.skillId) {
                const m = String(ev.Attacker || '').match(/^p:(\d+)/);
                if (m) { cid = Number(m[1]); sid = ev.HitConfig.skillId; }
            }
            if (sid == null) continue;
            const info = skillRoleOwner.get(Number(sid));
            if (info && (cid == null || info.charId === cid)) {
                if (info.role === 2) mainScore.set(info.charId, (mainScore.get(info.charId) || 0) + 10);
                else if (info.role === 3) suppScore.set(info.charId, (suppScore.get(info.charId) || 0) + 10);
                continue;
            }
            const nSid = Number(sid);
            if (nSid > 0) {
                const uCid = Math.floor(nSid / 100000);
                const rem = nSid % 100000;
                if (uCid > 0 && (cid == null || uCid === cid)) {
                    if ((rem >= 31000 && rem <= 31999) || rem === 20000 || rem === 70000) {
                        mainScore.set(uCid, (mainScore.get(uCid) || 0) + 5);
                    } else if (rem >= 32000 && rem <= 33999) {
                        suppScore.set(uCid, (suppScore.get(uCid) || 0) + 5);
                    }
                }
            }
        }
        let bestMain = null, bestScore = 0;
        for (const [c, m] of mainScore) {
            const net = m - (suppScore.get(c) || 0);
            if (net > bestScore) { bestScore = net; bestMain = c; }
        }
        if (bestMain != null) add(bestMain);
    }
    if (rec && Array.isArray(rec.chars)) {
        for (const c of rec.chars) add(Number(c.charId));
    }
    return order;
}

export function dcPlayerCharNames(hits) {
    const seen = new Set();
    for (let i = 0; i < hits.length; i++) {
        const ev = hits[i];
        if (!isPlayerHit(ev)) continue;
        const name = dcHitCharName(ev);
        if (name) seen.add(name);
    }
    return [...seen].sort((a, b) => a.localeCompare(b));
}

export function dcPotSkillTitlesOf(hits, name) {
    const titles = new Set();
    for (let i = 0; i < hits.length; i++) {
        const ev = hits[i];
        if (dcPotOwnerName(ev) !== name) continue;
        titles.add(`potentials:${ev.HitConfig?.skillTitle ?? 'Unknown'}`);
    }
    return titles;
}

export function dcCharOwnedEffectKeys(hits, collectedEffects, charEffectKeysMap, name) {
    if (charEffectKeysMap && charEffectKeysMap.has(name)) return charEffectKeysMap.get(name);
    const keys = new Set();
    for (let i = 0; i < collectedEffects.length; i++) {
        const ef = collectedEffects[i];
        if (dcCharOwnsSource(name, ef.source)) keys.add(ef.key);
    }
    for (const k of dcPotSkillTitlesOf(hits, name)) keys.add(k);
    return keys;
}

// ─── Per-hit calc cache (scoped to one calc pass / worker generation) ─────────
export function createHitCalcCache() {
    let ver = -1;
    let map = new WeakMap();
    function ensureVer(ctx) {
        if (ver !== ctx.stateVersion) {
            ver = ctx.stateVersion;
            map = new WeakMap();
        }
    }
    return {
        peek(ctx, ev) {
            if (ver !== ctx.stateVersion) return null;
            return map.get(ev) || null;
        },
        seed(ctx, ev, f, d) {
            ensureVer(ctx);
            if (!map.has(ev)) map.set(ev, { f, d });
        },
        get(ctx, ev) {
            ensureVer(ctx);
            let c = map.get(ev);
            if (!c) {
                const f = calcHitFields(ctx, ev, null, ctx.effectsDisabled, ctx.effectLevelOverrides);
                const d = calcDamage(f, ctx.bonus, ctx.disabled);
                c = { f, d };
                map.set(ev, c);
            }
            return c;
        },
        reset() {
            ver = -1;
            map = new WeakMap();
        },
    };
}

// ─── Unified Totals + Damage Share + Wide Blade Arc pass ──────────────────────
export function computeTotalsPass(ctx, hits, hitCache, parseTimeToMs) {
    let totalCalc = 0;
    let totalInGame = 0;
    let minMs = Infinity, maxMs = -Infinity;
    const byChar = new Map();

    let wbaHits = 0, wbaBestRaw = -1, wbaBestFi = -1, wbaBest = null;

    for (let i = 0; i < hits.length; i++) {
        const ev = hits[i];
        const c = hitCache.get(ctx, ev);
        totalCalc += c.d;
        totalInGame += (ev.DamageParams?.finalDamage || 0);

        const ms = parseTimeToMs(ev.Time);
        if (ms > 0) {
            if (ms < minMs) minMs = ms;
            if (ms > maxMs) maxMs = ms;
        }

        const cn = dcHitCharName(ev);
        if (cn) byChar.set(cn, (byChar.get(cn) || 0) + c.d);

        if (dcWideBladeRow(ev)) {
            const st = dcWideBladeState(ctx, ev, ctx.effectsDisabled, false);
            if (st) {
                wbaHits++;
                const disabled = ctx.effectsDisabled.has(st.key);
                const aa = dcWideBladeAA(c.f._aStats);
                const t = st.threshold != null ? st.threshold : 1;
                const rawConv = (disabled || !(aa > t)) ? 0 : (aa - t) / st.step * st.ratio;
                const applied = disabled ? 0 : dcWideBladeConv(aa, st.ratio, st.step, st.capEff, st.threshold);
                if (rawConv > wbaBestRaw) {
                    wbaBestRaw = rawConv;
                    wbaBestFi = i;
                    wbaBest = { aa, rawConv, applied, cap: st.capEff, disabled };
                }
            }
        }
    }

    const durationSec = (maxMs > minMs) ? (maxMs - minMs) / 1000 : 0;
    const wba = wbaBest ? {
        ...wbaBest,
        capped: wbaBest.rawConv > wbaBest.cap,
        hits: wbaHits,
        bestFi: wbaBestFi,
        bestOrigIndex: hits[wbaBestFi]?._origIndex ?? -1,
    } : null;

    return {
        totalCalc,
        totalInGame,
        durationSec,
        hitCount: hits.length,
        byChar: [...byChar.entries()],
        wba,
    };
}

// ─── Analytics processed hits (lightweight projection for Worker transfer) ────
export function computeAnalyticsHits(ctx, hits, hitCache) {
    const out = [];
    for (let i = 0; i < hits.length; i++) {
        const ev = hits[i];
        if (!isPlayerHit(ev)) continue;
        const c = hitCache.get(ctx, ev);
        out.push({
            origIndex: ev._origIndex,
            finalDamage: c.d,
            dmgTypePct: c.f.dmgTypePct,
            dmgTypeTakenPct: c.f.dmgTypeTakenPct,
            critRate: c.f.critRate,
            critDmg: c.f.critDmg,
            isCrit: c.f.isCrit,
        });
    }
    return out;
}

// ─── What-if simulations ──────────────────────────────────────────────────────
export function simulateFieldToggle(ctx, hits, hitCache, key) {
    const simDis = new Set(ctx.disabled);
    if (simDis.has(key)) simDis.delete(key); else simDis.add(key);
    let t = 0;
    for (let i = 0; i < hits.length; i++) {
        const c = hitCache.get(ctx, hits[i]);
        t += calcDamage(c.f, ctx.bonus, simDis);
    }
    return t;
}

export function simulatePotsApply(ctx, hits, hitCache, collectedEffects, onlyAboveMax, wi, baseTotal) {
    const activePots = new Set();
    for (let i = 0; i < collectedEffects.length; i++) {
        if (collectedEffects[i].levelSource != null) activePots.add(collectedEffects[i].levelSource);
    }
    const changedPots = new Set();
    const lvlLc = new Map();
    for (const potId of activePots) {
        const s = ctx.potLevels.get(potId);
        if (!s) continue;
        const cur = dcPotEffectiveLevel(ctx, s);
        if (cur === POT_LEVEL) continue;
        if (onlyAboveMax && cur <= POT_LEVEL) continue;
        changedPots.add(potId);
        const simChange = POT_LEVEL - s.recordLv - s.bonus;
        lvlLc.set('pot:' + potId, dcPotEffectiveLevel(ctx, { ...s, change: simChange }));
    }
    if (!changedPots.size) return baseTotal;
    let t = 0;
    for (let i = 0; i < wi.length; i++) {
        const b = wi[i];
        if (b.dead) { t += hitCache.get(ctx, b.ev).d; continue; }
        let aff = false;
        for (const potId of changedPots) { if (b.intel.potAff.has(potId)) { aff = true; break; } }
        if (!aff) { t += hitCache.get(ctx, b.ev).d; continue; }
        const dmg = ecWhatIfHitDamage(ctx, b, EC_EMPTY_SET, EC_EMPTY_SET, lvlLc);
        t += dmg !== null ? dmg : hitCache.get(ctx, b.ev).d;
    }
    return t;
}

export function simulatePotsRevert(ctx, hitCache, prevMap, wi, baseTotal) {
    const changedPots = new Set();
    const lvlLc = new Map();
    for (const [potId, prev] of prevMap) {
        const s = ctx.potLevels.get(potId);
        if (s && (s.change || 0) !== prev) {
            changedPots.add(potId);
            lvlLc.set('pot:' + potId, dcPotEffectiveLevel(ctx, { ...s, change: prev }));
        }
    }
    if (!changedPots.size) return baseTotal;
    let t = 0;
    for (let i = 0; i < wi.length; i++) {
        const b = wi[i];
        if (b.dead) { t += hitCache.get(ctx, b.ev).d; continue; }
        let aff = false;
        for (const potId of changedPots) { if (b.intel.potAff.has(potId)) { aff = true; break; } }
        if (!aff) { t += hitCache.get(ctx, b.ev).d; continue; }
        const dmg = ecWhatIfHitDamage(ctx, b, EC_EMPTY_SET, EC_EMPTY_SET, lvlLc);
        t += dmg !== null ? dmg : hitCache.get(ctx, b.ev).d;
    }
    return t;
}

export function simulateGroupToggle(ctx, hits, hitCache, collectedEffects, groupEffectKeysMap, groupKey, active, baseTotal, wi) {
    const matcher = dcGroupSourceMatcher(groupKey);
    let keys;
    if (active) {
        keys = (groupEffectKeysMap && groupEffectKeysMap.get(groupKey)) || new Set();
    } else {
        keys = new Set();
        for (let i = 0; i < collectedEffects.length; i++) {
            const ef = collectedEffects[i];
            if (matcher(ef.source, ef.name)) keys.add(ef.key);
        }
    }
    const merged = new Set(ctx.effectsDisabled);
    const dis = new Set();
    const en = new Set();
    for (const k of keys) {
        if (active) {
            if (merged.delete(k)) en.add(k);
        } else {
            if (!merged.has(k)) { merged.add(k); dis.add(k); }
        }
    }
    if (!dis.size && !en.size) return baseTotal;

    const lvlLc = ecWhatIfLevelChanges(ctx, merged);
    let t = 0;
    for (let i = 0; i < wi.length; i++) {
        const b = wi[i];
        if (b.dead) { t += hitCache.get(ctx, b.ev).d; continue; }
        const cand = dcHitCandidateKeys(ctx, b.ev);
        let aff = false;
        for (const k of dis) { if (cand.has(k)) { aff = true; break; } }
        if (!aff) for (const k of en) { if (cand.has(k)) { aff = true; break; } }
        if (!aff && lvlLc.size) {
            for (const src of lvlLc.keys()) { if (ecWhatIfSrcAffects(b, src)) { aff = true; break; } }
        }
        if (!aff) { t += hitCache.get(ctx, b.ev).d; continue; }
        const dmg = ecWhatIfHitDamage(ctx, b, dis, en, lvlLc);
        t += dmg !== null ? dmg : hitCache.get(ctx, b.ev).d;
    }
    return t;
}

// ─── Full sidebar char + quick-toggle deltas ──────────────────────────────────
export function computeCharDeltas(ctx, hits, hitCache, sharedBase, collectedEffects, opts) {
    const {
        charList,
        charEffectKeysMap,
        groupEffectKeysMap,
        potsMaxState,
        potsAllState,
        quickToggleSpecs,
    } = opts;

    const deltas = {};
    const quick = {};
    let baseTotal = 0;
    for (const n of charList) deltas[n] = 0;
    if (!hits.length || !charList.length) return { baseTotal, deltas, quick };

    const wi = sharedBase.get(ctx, hits, hitCache);
    const sums = new Map();
    const potSums = new Map();
    for (let i = 0; i < hits.length; i++) {
        const ev = hits[i];
        const c = hitCache.get(ctx, ev);
        baseTotal += c.d;
        const att = dcHitCharName(ev) || ev.AttackerDisplay || ev.Attacker || '';
        sums.set(att, (sums.get(att) || 0) + c.d);
        const potOwner = dcPotOwnerName(ev);
        if (potOwner && potOwner !== att) {
            potSums.set(potOwner, (potSums.get(potOwner) || 0) + c.d);
        }
    }

    for (const name of charList) {
        let totalIf = baseTotal - (sums.get(name) || 0) - (potSums.get(name) || 0);
        const owned = dcCharOwnedEffectKeys(hits, collectedEffects, charEffectKeysMap, name);
        if (owned.size) {
            const merged = new Set(ctx.effectsDisabled);
            const dis = new Set();
            for (const k of owned) {
                if (!merged.has(k)) { merged.add(k); dis.add(k); }
            }
            if (dis.size) {
                const lvlLc = ecWhatIfLevelChanges(ctx, merged);
                let t2 = 0;
                for (let i = 0; i < hits.length; i++) {
                    const ev = hits[i];
                    const att = dcHitCharName(ev) || ev.AttackerDisplay || ev.Attacker || '';
                    if (att === name || dcPotOwnerName(ev) === name) continue;
                    const b = wi[i];
                    const cand = dcHitCandidateKeys(ctx, ev);
                    let aff = false;
                    for (const k of dis) { if (cand.has(k)) { aff = true; break; } }
                    if (!aff && lvlLc.size) {
                        for (const src of lvlLc.keys()) { if (ecWhatIfSrcAffects(b, src)) { aff = true; break; } }
                    }
                    if (!aff) { t2 += hitCache.get(ctx, ev).d; continue; }
                    const dmg = b.dead ? 0 : ecWhatIfHitDamage(ctx, b, dis, EC_EMPTY_SET, lvlLc);
                    t2 += dmg !== null ? dmg : hitCache.get(ctx, ev).d;
                }
                totalIf = t2;
            }
        }
        deltas[name] = baseTotal - totalIf;
    }

    for (const tg of quickToggleSpecs) {
        let totalIf = baseTotal;
        if (tg.kind === 'potsMax') {
            totalIf = potsMaxState.active
                ? simulatePotsRevert(ctx, hitCache, potsMaxState.prev, wi, baseTotal)
                : simulatePotsApply(ctx, hits, hitCache, collectedEffects, true, wi, baseTotal);
        } else if (tg.kind === 'potsAll') {
            totalIf = potsAllState.active
                ? simulatePotsRevert(ctx, hitCache, potsAllState.prev, wi, baseTotal)
                : simulatePotsApply(ctx, hits, hitCache, collectedEffects, false, wi, baseTotal);
        } else if (tg.kind === 'field') {
            totalIf = simulateFieldToggle(ctx, hits, hitCache, tg.fieldKey);
        } else if (tg.kind === 'group') {
            const active = !!(groupEffectKeysMap && groupEffectKeysMap.has(tg.groupKey));
            totalIf = simulateGroupToggle(ctx, hits, hitCache, collectedEffects, groupEffectKeysMap, tg.groupKey, active, baseTotal, wi);
        }
        quick[tg.label] = baseTotal - totalIf;
    }

    return { baseTotal, deltas, quick };
}
