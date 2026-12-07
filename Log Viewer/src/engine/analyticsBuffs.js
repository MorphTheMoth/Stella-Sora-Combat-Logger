// ─── engine/analyticsBuffs.js ─────────────────────────────────────────────────
// Pure worker-side Buff Presence aggregation for Analytics tab.
// Operates directly on worker-owned full Hit events (zero DOM, zero main-thread
// iteration over AttackerBuffs/Effects/AttrDict).

import { dtName, isPlayerHit } from '../core/utils.js';
import { attrName, buffAttrTypeTable } from '../data/tables.js';

export const ALL_BP_SRCS = [
    'attackerBuffs', 'attackerEffects', 'defenderBuffs',
    'defenderEffects', 'attackerAttrDict', 'defenderAttrDict',
];
export const BP_SRC_PFX = {
    attackerBuffs: '[AB]', attackerEffects: '[AE]', defenderBuffs: '[DB]',
    defenderEffects: '[DE]', attackerAttrDict: '[AA]', defenderAttrDict: '[DA]',
};
export const BP_SRC_LABEL = {
    attackerBuffs: 'Attacker Buffs', attackerEffects: 'Attacker Effects', defenderBuffs: 'Defender Buffs',
    defenderEffects: 'Defender Effects', attackerAttrDict: 'Attacker Attrs', defenderAttrDict: 'Defender Attrs',
};
export const BP_SRC_COLOR = {
    attackerBuffs: '#6a9fd8', attackerEffects: '#d4a84b', defenderBuffs: '#c0605a',
    defenderEffects: '#8c4ba0', attackerAttrDict: '#5abf8a', defenderAttrDict: '#bf855a',
};

function buffKey(src, id) { return `${BP_SRC_PFX[src]}|${id}`; }

function getCharName(ev) {
    return (ev.HitConfig && ev.HitConfig.charName)
        ? ev.HitConfig.charName
        : (ev.AttackerDisplay || ev.Attacker || '?');
}
function getDmgTypeName(ev) { return dtName((ev.HitConfig || {}).damageType); }
function getDefenderName(ev) { return ev.DefenderDisplay || ev.Defender || '?'; }
function getSkillLabel(ev) {
    const hc = ev.HitConfig || {};
    return `${getCharName(ev)} / ${hc.skillTitle || '?'} #${hc.hitNum ?? '?'}`;
}

function bpStatTag(attrType) {
    if (attrType == null) return '';
    const n = attrName(attrType);
    return (n && n !== '?') ? n : '';
}

function getBuffItems(ev, src) {
    const field = src.charAt(0).toUpperCase() + src.slice(1);
    const container = ev[field];
    if (!container) return [];
    if (src.endsWith('Buffs')) {
        return (container.buffs || []).map(b => {
            const cfgId = Number(b.configId ?? b.id);
            return {
                id: String(b.id ?? b.configId ?? b.name),
                name: b.name,
                stacks: Number(b.stack ?? b.stacks ?? b.count ?? 1),
                attrType: Number.isFinite(cfgId) ? buffAttrTypeTable.get(cfgId) : undefined,
            };
        });
    }
    const m = new Map();
    if (src.endsWith('Effects')) {
        const list = container.effects || [];
        for (let i = 0; i < list.length; i++) {
            const e = list[i];
            const id = String(e.configId ?? e.id ?? e.name);
            let it = m.get(id);
            if (!it) { it = { name: e.name, stacks: 0, attrType: e.attrType ?? null }; m.set(id, it); }
            it.stacks++;
            if (it.attrType == null && e.attrType != null) it.attrType = e.attrType;
        }
    } else if (src.endsWith('AttrDict')) {
        for (let i = 0; i < container.length; i++) {
            const a = container[i];
            const id = `${a.attrId}:${a.slotNum ?? 0}`;
            let it = m.get(id);
            if (!it) { it = { name: a.name || id, stacks: 0, attrType: a.attrType ?? null }; m.set(id, it); }
            it.stacks += a.stacks ?? 1;
            if (it.attrType == null && a.attrType != null) it.attrType = a.attrType;
        }
    }
    const out = [];
    for (const [id, v] of m) out.push({ id, name: v.name, stacks: v.stacks, attrType: v.attrType });
    return out;
}

export function createBuffPresenceSession() {
    let stacksCache = null; // { hitsRef, stamp, stackingSet, maxStacksMap }

    function getBuffStacksInfo(playerHits, stamp) {
        if (stacksCache && stacksCache.hitsRef === playerHits && stacksCache.stamp === stamp) {
            return stacksCache;
        }
        const stackingSet = new Set();
        const maxStacksMap = {};
        for (let si = 0; si < ALL_BP_SRCS.length; si++) {
            const src = ALL_BP_SRCS[si];
            for (let hi = 0; hi < playerHits.length; hi++) {
                const items = getBuffItems(playerHits[hi], src);
                for (let ii = 0; ii < items.length; ii++) {
                    const item = items[ii];
                    const k = buffKey(src, item.id);
                    if (item.stacks > 1) stackingSet.add(k);
                    if (!maxStacksMap[k] || item.stacks > maxStacksMap[k]) maxStacksMap[k] = item.stacks;
                }
            }
        }
        stacksCache = { hitsRef: playerHits, stamp, stackingSet, maxStacksMap };
        return stacksCache;
    }

    function computePick(filteredHits, opts) {
        const { viewBy, activeSrcs, charFilter, defFilter } = opts;
        const playerHits = [];
        const chars = new Set();
        const defHits = {};
        for (let i = 0; i < filteredHits.length; i++) {
            const ev = filteredHits[i];
            if (!isPlayerHit(ev)) continue;
            playerHits.push(ev);
            chars.add(getCharName(ev));
            const d = getDefenderName(ev);
            defHits[d] = (defHits[d] || 0) + 1;
        }

        // Resolve effective defFilter (mirrors fillDefenderSelect auto-top when empty)
        let effDef = defFilter || '';
        if (!effDef && Object.keys(defHits).length > 0) {
            effDef = Object.entries(defHits).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
        }

        const map = new Map();
        const bump = (key, name, tag, sourceLabel) => {
            let it = map.get(key);
            if (!it) { it = { value: key, name, tag: '', sourceLabel, count: 0, _tags: new Map() }; map.set(key, it); }
            it.count++;
            if (tag) it._tags.set(tag, (it._tags.get(tag) || 0) + 1);
        };

        for (let i = 0; i < playerHits.length; i++) {
            const ev = playerHits[i];
            if (charFilter && getCharName(ev) !== charFilter) continue;
            if (effDef && getDefenderName(ev) !== effDef) continue;
            if (viewBy === 'skill') {
                const sl = getSkillLabel(ev);
                bump(sl, sl, getDmgTypeName(ev), '');
            } else {
                for (let si = 0; si < activeSrcs.length; si++) {
                    const src = activeSrcs[si];
                    const seen = new Map();
                    for (const item of getBuffItems(ev, src)) seen.set(item.id, item);
                    seen.forEach((item, id) => bump(buffKey(src, id), item.name, bpStatTag(item.attrType), BP_SRC_LABEL[src]));
                }
            }
        }

        const items = [...map.values()].map(it => {
            let best = '', bestN = 0;
            it._tags.forEach((n, t) => { if (n > bestN) { best = t; bestN = n; } });
            return { value: it.value, name: it.name, tag: best, sourceLabel: it.sourceLabel, count: it.count };
        }).sort((a, b) => (a.name || a.value).localeCompare(b.name || b.value) || b.count - a.count);

        return { chars: [...chars], defHits, effDef, items };
    }

    function computeChart(filteredHits, stamp, opts) {
        const { viewBy, pick, pickName, activeSrcs, charFilter, defFilter } = opts;
        if (!pick) return { empty: true };
        const playerHits = [];
        for (let i = 0; i < filteredHits.length; i++) {
            if (isPlayerHit(filteredHits[i])) playerHits.push(filteredHits[i]);
        }
        const hits = [];
        for (let i = 0; i < playerHits.length; i++) {
            const ev = playerHits[i];
            if (charFilter && getCharName(ev) !== charFilter) continue;
            if (defFilter && getDefenderName(ev) !== defFilter) continue;
            hits.push(ev);
        }

        const { stackingSet, maxStacksMap } = getBuffStacksInfo(playerHits, stamp);
        let labels = [], datasets = [], chartMode = 'count';

        if (viewBy === 'skill') {
            const relevant = hits.filter(ev => getSkillLabel(ev) === pick);
            const totalHits = relevant.length || 1;
            const perSrc = {};
            activeSrcs.forEach(src => { perSrc[src] = {}; });
            for (let i = 0; i < relevant.length; i++) {
                const ev = relevant[i];
                for (let si = 0; si < activeSrcs.length; si++) {
                    const src = activeSrcs[si];
                    const seen = new Map();
                    for (const item of getBuffItems(ev, src)) seen.set(item.id, item);
                    seen.forEach((item, id) => {
                        if (!perSrc[src][id]) perSrc[src][id] = { name: item.name, count: 0, stackSum: 0 };
                        perSrc[src][id].count++;
                        perSrc[src][id].stackSum += item.stacks;
                    });
                }
            }
            const nonStackEntries = [], stackEntries = [];
            for (const src of activeSrcs) {
                for (const [id, d] of Object.entries(perSrc[src])) {
                    const e = { src, id, ...d };
                    if (stackingSet.has(buffKey(src, id))) stackEntries.push(e);
                    else nonStackEntries.push(e);
                }
            }
            nonStackEntries.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
            stackEntries.sort((a, b) => b.stackSum - a.stackSum || a.name.localeCompare(b.name));

            if (stackEntries.length > 0 && nonStackEntries.length === 0) {
                chartMode = 'stacks';
                const globalMax = Math.max(...stackEntries.map(e => maxStacksMap[buffKey(e.src, e.id)] ?? 1));
                const avgValues = stackEntries.map(e => e.stackSum / totalHits);
                labels = stackEntries.map((e, i) => `${BP_SRC_PFX[e.src]} ${e.name}  ~${avgValues[i].toFixed(2)}`);
                datasets = [{
                    label: 'Avg Stacks',
                    data: avgValues.map(v => v / globalMax),
                    _avgStacks: avgValues, _maxStacks: globalMax, _entries: stackEntries,
                    _maxStacksMap: maxStacksMap, _totalHits: totalHits,
                    backgroundColor: stackEntries.map(e => BP_SRC_COLOR[e.src]),
                    borderColor: '#1a1a1a', borderWidth: 1,
                }];
            } else {
                const allEntries = nonStackEntries.length > 0 && stackEntries.length === 0
                    ? nonStackEntries
                    : [...nonStackEntries, ...stackEntries].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
                labels = allEntries.map(e => {
                    const suffix = stackingSet.has(buffKey(e.src, e.id)) ? `  ~${(e.stackSum / totalHits).toFixed(2)}` : '';
                    return `${BP_SRC_PFX[e.src]} ${e.name}${suffix}`;
                });
                const stackingArr = [...stackingSet];
                datasets = activeSrcs.map(src => ({
                    label: BP_SRC_LABEL[src],
                    data: allEntries.map(e => e.src === src ? e.count : 0),
                    _totalHits: totalHits, _entries: allEntries, _stackingArr: stackingArr, _maxStacksMap: maxStacksMap,
                    backgroundColor: BP_SRC_COLOR[src], borderColor: '#1a1a1a', borderWidth: 1,
                }));
            }
            return { chartMode, labels, datasets, charsToResolve: null, barChars: null };
        }

        // viewBy === 'buff'
        const [pfxPart, ...idParts] = pick.split('|');
        const buffId = idParts.join('|');
        const detectedSrc = Object.entries(BP_SRC_PFX).find(([, p]) => p === pfxPart)?.[0] || null;
        const isStacking = stackingSet.has(pick);
        const maxStk = maxStacksMap[pick] ?? 1;

        const skillData = {}, skillTotals = {};
        const srcsToCheck = detectedSrc ? [detectedSrc] : activeSrcs;
        for (let i = 0; i < hits.length; i++) {
            const ev = hits[i];
            const sl = getSkillLabel(ev);
            skillTotals[sl] = (skillTotals[sl] || 0) + 1;
            if (!skillData[sl]) skillData[sl] = { count: 0, stackSum: 0, char: getCharName(ev) };
            for (let si = 0; si < srcsToCheck.length; si++) {
                for (const item of getBuffItems(ev, srcsToCheck[si])) {
                    if (String(item.id) === buffId) {
                        skillData[sl].count++;
                        skillData[sl].stackSum += item.stacks;
                    }
                }
            }
        }
        const sorted = Object.entries(skillData)
            .filter(([, d]) => d.count > 0)
            .sort((a, b) => (a[1].char || '?').localeCompare(b[1].char || '?') || a[0].localeCompare(b[0]));

        const barChars = sorted.map(([, d]) => d.char || '?');
        const charsToResolve = [...new Set(sorted.map(([, d]) => d.char).filter(Boolean))];
        const lbl = pickName || pick;
        if (isStacking) {
            chartMode = 'stacks';
            const avgValues = sorted.map(([sl]) => skillData[sl].stackSum / (skillTotals[sl] || 1));
            labels = sorted.map(([sl], i) => `${sl}  ~${avgValues[i].toFixed(2)}`);
            datasets = [{
                label: lbl, data: avgValues.map(v => v / maxStk),
                _avgStacks: avgValues, _maxStacks: maxStk,
                _totalCounts: sorted.map(([sl]) => skillTotals[sl] || 0),
                _rawCounts: sorted.map(([sl]) => skillData[sl].count),
                borderColor: '#1a1a1a', borderWidth: 1,
            }];
        } else {
            chartMode = 'percent';
            const pctValues = sorted.map(([sl]) => Math.round(skillData[sl].count / (skillTotals[sl] || 1) * 1000) / 10);
            labels = sorted.map(([sl], i) => `${sl}  ${pctValues[i]}%`);
            datasets = [{
                label: lbl, data: pctValues,
                _rawCounts: sorted.map(([sl]) => skillData[sl].count),
                _totalCounts: sorted.map(([sl]) => skillTotals[sl] || 0),
                borderColor: '#1a1a1a', borderWidth: 1,
            }];
        }
        return { chartMode, labels, datasets, charsToResolve, barChars };
    }

    function reset() { stacksCache = null; }

    return { computePick, computeChart, reset };
}
