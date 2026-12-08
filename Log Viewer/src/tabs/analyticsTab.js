// ─── tabs/analyticsTab.js ─────────────────────────────────────────────────────
// Analytics tab: Character color resolution (shared with sidebar Damage Share
// ring), Damage Share pie chart, Metrics Table, Buff Presence bar chart, and
// Monte Carlo Crit Distribution (computed off the main thread in calcWorker.js).
//
// Bug fixes / cleanup over legacy analytics.js:
//   - Guards empty pixel array in getDominantColors() (prevents k-means TypeError).
//   - Guards expectedTotal === 0 in Crit Distribution rendering (prevents NaN%).
//   - Removed dead buildStackingSet, buildMaxStacksMap, _normalCdf/_normalQuantile,
//     and the refilterAndRender monkey-patch.

import { esc, dtName, parseTimeToMs, fillSelectOptions } from '../core/utils.js';
import { uiPrefGet, uiPrefSet } from '../core/prefs.js';
import { getActiveTab } from '../core/tabs.js';
import { DATA_ROOT, actorNameMap } from '../data/tables.js';
import { getEventByOrigIndex } from '../data/logLoader.js';
import { getFilteredHits } from '../state/calcStore.js';
import { calcClient } from '../worker/calcClient.js';
import { BP_SRC_PFX } from '../engine/analyticsBuffs.js';

// ─── Character color system (exported for sidebar Damage Share ring) ──────────
const charColorCache = {};
const charDomCache = {};
const charResolveCache = {};
const charColorAttempts = {};
let _honorPathsPromise = null;
let _onColorsResolved = null;

export function setOnColorsResolved(fn) { _onColorsResolved = fn; }

function loadImg(url) {
    return new Promise((resolve, reject) => {
        const i = new Image();
        i.crossOrigin = 'anonymous';
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = url;
    });
}

function honorPathsByChar() {
    if (_honorPathsPromise) return _honorPathsPromise;
    _honorPathsPromise = fetch(`${DATA_ROOT}EN/bin/HonorCharacter.json`, { cache: 'no-cache' })
        .then(r => (r && r.ok) ? r.json() : {})
        .then(j => {
            const map = new Map();
            for (const v of Object.values(j || {})) {
                const path = v && v.BigBgPath;
                const cid = v && v.CharId;
                if (!path || cid == null) continue;
                const key = String(cid);
                const arr = map.get(key) || [];
                arr.push([Number(v.Level) || 0, String(path).split('/').pop()]);
                map.set(key, arr);
            }
            for (const [key, arr] of map) {
                arr.sort((a, b) => b[0] - a[0]);
                map.set(key, [...new Set(arr.map(x => x[1]))]);
            }
            return map;
        })
        .catch(() => new Map());
    return _honorPathsPromise;
}

async function honorTitleUrls(charId) {
    const base = 'https://raw.githubusercontent.com/AutumnVN/ssassets/main/export/assets/assetbundles/icon/honortitle/';
    const map = await honorPathsByChar();
    const names = [
        `HonorTitle_Affinity_${charId}_L`,
        `HonorTitle_Affinity_${charId}_L_lang`,
        ...(map.get(String(charId)) || []),
        `HonorTitle_Affinity_${charId}_S`,
    ];
    const urls = [];
    for (const n of names) {
        if (n.includes('_lang')) { urls.push(base + n + '.webp'); continue; }
        urls.push(base + n + '.webp', base + n + '_lang.webp');
    }
    return [...new Set(urls)];
}

async function getDominantColors(charId) {
    const CROP_W = 256, CROP_H = 58;
    const urls = await honorTitleUrls(charId);

    let img = null;
    for (const url of urls) {
        try { img = await loadImg(url); break; } catch {}
    }
    if (!img) throw new Error('not found');

    const sx = Math.max(0, Math.floor((img.naturalWidth - CROP_W) / 2));
    const sy = Math.max(0, Math.floor((img.naturalHeight - CROP_H) / 2));
    const sw = Math.min(CROP_W, img.naturalWidth);
    const sh = Math.min(CROP_H, img.naturalHeight);
    if (sw <= 0 || sh <= 0) return [];

    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = sw;
    cropCanvas.height = sh;
    const ctx2d = cropCanvas.getContext('2d');
    ctx2d.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);

    const { data } = ctx2d.getImageData(0, 0, sw, sh);
    const total = sw * sh;
    const step = Math.max(1, Math.floor(total / 4000));
    const pixels = [];
    for (let i = 0; i < total; i += step) {
        const idx = i * 4;
        const r = data[idx], g = data[idx + 1], b = data[idx + 2], a = data[idx + 3];
        if (a < 128) continue;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        const l = (max + min) / 2 / 255 * 100;
        const s = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255)) * 100;
        if (l < 5 || l > 95 || s < 5) continue;
        pixels.push([r, g, b]);
    }
    // Fixed bug: guard against monochrome/transparent image yielding 0 pixels
    if (!pixels.length) return [];

    const k = Math.min(10, pixels.length);
    const pstep = Math.max(1, Math.floor(pixels.length / k));
    let centroids = Array.from({ length: k }, (_, i) => [...pixels[Math.min(i * pstep, pixels.length - 1)]]);
    const assignments = new Array(pixels.length).fill(0);

    for (let iter = 0; iter < 25; iter++) {
        let changed = false;
        for (let i = 0; i < pixels.length; i++) {
            let best = 0, bestD = Infinity;
            for (let j = 0; j < k; j++) {
                const dr = pixels[i][0] - centroids[j][0];
                const dg = pixels[i][1] - centroids[j][1];
                const db = pixels[i][2] - centroids[j][2];
                const d = dr * dr + dg * dg + db * db;
                if (d < bestD) { bestD = d; best = j; }
            }
            if (assignments[i] !== best) { assignments[i] = best; changed = true; }
        }
        const sums = Array.from({ length: k }, () => [0, 0, 0, 0]);
        for (let i = 0; i < pixels.length; i++) {
            const c = assignments[i];
            sums[c][0] += pixels[i][0];
            sums[c][1] += pixels[i][1];
            sums[c][2] += pixels[i][2];
            sums[c][3]++;
        }
        for (let j = 0; j < k; j++) {
            if (sums[j][3] > 0) centroids[j] = [0, 1, 2].map(ch => Math.round(sums[j][ch] / sums[j][3]));
        }
        if (!changed) break;
    }

    const counts = new Array(k).fill(0);
    for (const a of assignments) counts[a]++;
    return centroids
        .map((c, i) => ({ hex: '#' + c.map(v => v.toString(16).padStart(2, '0')).join(''), count: counts[i] }))
        .filter(c => c.count > 0)
        .sort((a, b) => b.count - a.count)
        .slice(0, 4);
}

function getCharName(ev) {
    return (ev.HitConfig && ev.HitConfig.charName)
        ? ev.HitConfig.charName
        : (ev.AttackerDisplay || ev.Attacker || '?');
}

function getCharId(charName) {
    const hits = getCurrentPlayerHits();
    if (actorNameMap && actorNameMap.size) {
        const used = new Set();
        for (const ev of hits) {
            const m = /^p:(\d+)$/.exec(ev.Attacker || '');
            if (m) used.add(m[1]);
            const owner = /^p:(\d+)$/.exec(ev.Owner || ev.Source || '');
            if (owner) used.add(owner[1]);
        }
        let fallback = null;
        for (const [id, nm] of actorNameMap) {
            if (nm !== charName) continue;
            const sid = String(id);
            if (used.has(sid)) return sid;
            if (fallback === null || sid.length < fallback.length) fallback = sid;
        }
        if (fallback !== null) return fallback;
    }
    const tally = {};
    for (const ev of hits) {
        if (getCharName(ev) !== charName) continue;
        const hid = (ev.HitConfig || {}).hitDamageId;
        if (!hid) continue;
        const prefix = String(hid).slice(0, 3);
        tally[prefix] = (tally[prefix] || 0) + 1;
    }
    const best = Object.entries(tally).sort((a, b) => b[1] - a[1])[0];
    return best ? best[0] : null;
}

export async function resolveCharColors(charNames) {
    const names = [...new Set((charNames || []).filter(Boolean))];
    const toResolve = names.filter(n => !charColorCache[n] && !charResolveCache[n] && (charColorAttempts[n] || 0) < 3);
    for (const n of toResolve) charColorAttempts[n] = (charColorAttempts[n] || 0) + 1;
    for (const name of toResolve) {
        charResolveCache[name] = (async () => {
            const id = getCharId(name);
            if (!id) return;
            if (!charDomCache[id]) {
                charDomCache[id] = getDominantColors(id)
                    .then(list => { if (!list || !list.length) delete charDomCache[id]; return list || []; })
                    .catch(() => { delete charDomCache[id]; return []; });
            }
            const list = await charDomCache[id];
            if (list && list.length) charColorCache[name] = list[0].hex;
        })().finally(() => { if (!charColorCache[name]) delete charResolveCache[name]; });
    }
    await Promise.all(names.map(n => charResolveCache[n]).filter(Boolean));
    if (_onColorsResolved) _onColorsResolved();
}

export function charColor(name) {
    return charColorCache[name] || '#888888';
}

const dmgTypePalette = {
    'Auto Attack': '#5ba9e8',
    'Skill': '#8b7cf6',
    'Ultimate': '#f5a524',
    'Mark': '#e05fa0',
    'Projectile': '#2fc4b2',
    'Minion': '#a3c94a',
    'Other': '#7d8590',
    'None': '#555c66',
};

function hslToHex(h, s, l) {
    const a = s * Math.min(l, 1 - l);
    const f = n => {
        const k = (n + h / 30) % 12;
        const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
        return Math.round(c * 255).toString(16).padStart(2, '0');
    };
    return '#' + f(0) + f(8) + f(4);
}

function dmgTypeColor(name) {
    if (dmgTypePalette[name]) return dmgTypePalette[name];
    let hash = 0;
    for (let i = 0; i < String(name).length; i++) hash = (hash * 31 + String(name).charCodeAt(i)) >>> 0;
    return hslToHex(hash % 360, 0.62, 0.62);
}

function charFallbackColor(name) {
    const s = String(name || '');
    let hash = 0;
    for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
    return hslToHex(hash % 360, 0.55, 0.62);
}

export function charFillColor(name) {
    const c = charColor(name);
    return (c && c !== '#888888') ? c : charFallbackColor(name);
}

function groupColor(groupBy, groupName) {
    return groupBy === 'dmgtype' ? dmgTypeColor(groupName) : charFillColor(groupName);
}

function tintCharColor(hex, idx, total, depth) {
    const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
    const rn = r / 255, gn = g / 255, bn = b / 255;
    const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
    let h, s, l = (max + min) / 2;
    if (max === min) { h = s = 0; } else {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
        else if (max === gn) h = ((bn - rn) / d + 2) / 6;
        else h = ((rn - gn) / d + 4) / 6;
    }
    const n = Math.max(total, 1);
    const [lMax, lMin] = depth === 1 ? [0.65, 0.35] : [0.62, 0.30];
    const newL = lMax - (idx / n) * (lMax - lMin);
    return `hsl(${Math.round(h * 360)}, ${Math.round(Math.max(s, 0.4) * 100)}%, ${Math.round(newL * 100)}%)`;
}

// ─── Module state ─────────────────────────────────────────────────────────────
let chartDmgShare = null;
let chartBuff = null;
let dmgShareVersion = 0;
let buffChartVersion = 0;
let _anRefreshSeq = 0;
// Array of { ev, finalDamage, dmgTypePct, dmgTypeTakenPct, critRate, critDmg, isCrit }
let _calcRows = [];

function getCurrentPlayerHits() {
    if (_calcRows.length) return _calcRows.map(r => r.ev);
    return getFilteredHits();
}

function getDmgTypeName(ev) { return dtName((ev.HitConfig || {}).damageType); }
function getDefenderName(ev) { return ev.DefenderDisplay || ev.Defender || '?'; }
function getSkillLabel(ev) {
    const hc = ev.HitConfig || {};
    return `${getCharName(ev)} / ${hc.skillTitle || '?'} #${hc.hitNum ?? '?'}`;
}

// ─── Shared hit grouping ──────────────────────────────────────────────────────
function collectHitGroups({ groupBy, granularity, filterChar, filterType, filterDef }) {
    const map = new Map();
    for (const row of _calcRows) {
        const ev = row.ev;
        const hc = ev.HitConfig || {};
        const char = getCharName(ev);
        const dmgtype = getDmgTypeName(ev);
        const def = getDefenderName(ev);

        if (filterChar && char !== filterChar) continue;
        if (filterType && dmgtype !== filterType) continue;
        if (filterDef && def !== filterDef) continue;

        const groupName = groupBy === 'char' ? char : dmgtype;
        let key;
        if (granularity === 'none') {
            key = groupName;
        } else if (granularity === 'skill') {
            key = groupBy === 'dmgtype' ? `${groupName}|${char}` : `${groupName}|${hc.skillTitle || '?'}`;
        } else {
            key = groupBy === 'dmgtype'
                ? `${groupName}|${char}|${hc.skillTitle || '?'} #${hc.hitNum ?? '?'}`
                : `${groupName}|${hc.skillTitle || '?'}|#${hc.hitNum ?? '?'}`;
        }

        if (!map.has(key)) map.set(key, { key, groupName, char, dmgtype, skillTitle: hc.skillTitle || '?', hitList: [] });
        map.get(key).hitList.push(row);
    }
    return [...map.values()];
}

function fillDefenderSelect(sel, defMap) {
    if (!sel) return;
    const curDef = sel.value;
    fillSelectOptions(sel, Object.keys(defMap), { keepVal: curDef });
    if (!curDef && Object.keys(defMap).length > 0) {
        sel.value = Object.entries(defMap).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    }
}

function updateHitFilterDropdowns(prefix) {
    const chars = new Set(), types = new Set();
    const defDmg = {};
    for (const r of _calcRows) {
        const ev = r.ev;
        chars.add(getCharName(ev));
        types.add(getDmgTypeName(ev));
        const d = getDefenderName(ev);
        defDmg[d] = (defDmg[d] || 0) + (Number(r.finalDamage) || 0);
    }
    const charEl = document.getElementById(prefix + 'FilterChar');
    const typeEl = document.getElementById(prefix + 'FilterType');
    if (charEl) fillSelectOptions(charEl, chars, { keepVal: charEl.value });
    if (typeEl) fillSelectOptions(typeEl, types, { keepVal: typeEl.value });
    fillDefenderSelect(document.getElementById(prefix + 'FilterDefender'), defDmg);
}

// ─── Chart 1: Damage Share ────────────────────────────────────────────────────
function hitEnergyValue(ev) {
    if (ev && ev.Energy && ev.Energy.gained != null) return Number(ev.Energy.gained) || 0;
    return Number((ev && ev.HitConfig || {}).energyCharge) || 0;
}

function buildSlices() {
    const groupBy = document.getElementById('dsGroupBy').value;
    const granularity = document.getElementById('dsGranularity').value;
    const metric = document.getElementById('dsMetric').value;
    const filterChar = document.getElementById('dsFilterChar').value;
    const filterType = document.getElementById('dsFilterType').value;
    const filterDef = document.getElementById('dsFilterDefender').value;
    const sortBy = document.getElementById('dsSort').value;

    const perHit = metric === 'dmg' ? (r) => Number(r.finalDamage) || 0
        : (metric === 'multiplier' || metric === 'singlemv')
            ? (r) => ((r.ev.DamageParams || {}).skillPercentAmend != null ? r.ev.DamageParams.skillPercentAmend / 10000 : 0)
            : (metric === 'energyCharge' || metric === 'singleec')
                ? (r) => hitEnergyValue(r.ev)
                : () => 1;
    const averaged = metric === 'singlemv' || metric === 'singleec';

    const slices = collectHitGroups({ groupBy, granularity, filterChar, filterType, filterDef }).map(g => {
        const total = g.hitList.reduce((sum, r) => sum + perHit(r), 0);
        return {
            groupBy, groupName: g.groupName, char: g.char, dmgtype: g.dmgtype, skillTitle: g.skillTitle,
            label: g.key.split('|').join(' › '),
            value: averaged && g.hitList.length > 0 ? total / g.hitList.length : total,
        };
    });

    if (sortBy === 'value') slices.sort((a, b) => b.value - a.value);
    else if (sortBy === 'char') slices.sort((a, b) => a.char.localeCompare(b.char) || b.value - a.value);
    else if (sortBy === 'dmgtype') slices.sort((a, b) => a.dmgtype.localeCompare(b.dmgtype) || b.value - a.value);
    else if (sortBy === 'skill') slices.sort((a, b) => a.skillTitle.localeCompare(b.skillTitle) || b.value - a.value);
    return slices;
}

export async function refreshDmgShareChart() {
    const version = ++dmgShareVersion;
    if (chartDmgShare) { chartDmgShare.destroy(); chartDmgShare = null; }

    const slices = buildSlices();
    const metric = document.getElementById('dsMetric').value;
    const granularity = document.getElementById('dsGranularity').value;
    const depth = granularity === 'none' ? 0 : granularity === 'skill' ? 1 : 2;
    const canvas = document.getElementById('chartDmgShare');
    const legend = document.getElementById('legendDmgShare');

    if (!slices.length) {
        if (canvas) canvas.style.display = 'none';
        if (legend) legend.innerHTML = '<tr><td style="color:#555;font-style:italic;padding:8px">No player hit data</td></tr>';
        return;
    }

    const groupBy = slices[0].groupBy;
    const uniqueGroups = [...new Set(slices.map(s => s.groupName))];
    if (groupBy !== 'dmgtype') {
        await resolveCharColors(uniqueGroups);
        if (version !== dmgShareVersion) return;
    }

    if (chartDmgShare) { chartDmgShare.destroy(); chartDmgShare = null; }

    const groupCounts = {}, groupIdx = {};
    if (depth > 0) slices.forEach(s => { groupCounts[s.groupName] = (groupCounts[s.groupName] || 0) + 1; });

    const labels = [], values = [], colors = [];
    for (const s of slices) {
        labels.push(s.label);
        values.push(s.value);
        const base = groupColor(groupBy, s.groupName);
        if (depth === 0) colors.push(base);
        else {
            if (groupIdx[s.groupName] === undefined) groupIdx[s.groupName] = 0;
            colors.push(tintCharColor(base, groupIdx[s.groupName]++, groupCounts[s.groupName], depth));
        }
    }

    const isFloat = metric === 'multiplier' || metric === 'singlemv';
    canvas.style.display = '';
    chartDmgShare = new window.Chart(canvas, {
        type: 'pie',
        data: {
            labels,
            datasets: [{ data: values, backgroundColor: colors, borderColor: '#1a1a1a', borderWidth: 2 }],
        },
        options: {
            animation: false, responsive: true, maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label(c) {
                            const total = c.dataset.data.reduce((a, b) => a + b, 0);
                            const pct = total > 0 ? (c.raw / total * 100).toFixed(1) : 0;
                            const val = isFloat ? c.raw.toFixed(2) + '%' : Number(c.raw).toLocaleString();
                            return ` ${val} (${pct}%)`;
                        },
                    },
                },
            },
        },
    });

    const total = values.reduce((s, v) => s + v, 0);
    legend.innerHTML = labels.map((name, i) => {
        const pct = total > 0 ? (values[i] / total * 100).toFixed(1) : 0;
        const val = isFloat ? values[i].toFixed(2) + '%' : Number(values[i]).toLocaleString();
        return `<tr>
            <td><span class="leg-color" style="background:${colors[i]}"></span></td>
            <td class="leg-name" title="${esc(name)}">${esc(name)}</td>
            <td class="leg-val">${val}</td>
            <td class="leg-pct">${pct}%</td>
        </tr>`;
    }).join('');
}

// ─── Chart 4: Metrics Table ───────────────────────────────────────────────────
const METRIC_LABELS = {
    dmg: 'Damage',
    multiplier: 'Total MV',
    singlemv: 'Base MV',
    hits: 'Hit Count',
    energyCharge: 'Total Energy',
    singleec: 'Hit Energy',
    mvTypePerSec: 'MV * type / s',
};

let mtSortState = { key: 'dmg', dir: 'desc' };

function getSelectedMetrics() {
    return [...document.querySelectorAll('.mt-cb:checked')].map(cb => cb.value);
}

function formatMetricValue(m, v) {
    if (m === 'hits') return Number(v).toLocaleString();
    if (m === 'multiplier' || m === 'singlemv') return v.toFixed(2) + '%';
    if (m === 'mvTypePerSec') return v.toFixed(2) + '%/s';
    return Number(v).toLocaleString();
}

function buildTableRows() {
    const groupBy = document.getElementById('mtGroupBy').value;
    const granularity = document.getElementById('mtGranularity').value;
    const filterChar = document.getElementById('mtFilterChar').value;
    const filterType = document.getElementById('mtFilterType').value;
    const filterDef = document.getElementById('mtFilterDefender').value;

    const groups = collectHitGroups({ groupBy, granularity, filterChar, filterType, filterDef });
    let durationSec = 1;
    const flatRows = groups.flatMap(g => g.hitList);
    if (flatRows.length) {
        let minMs = Infinity, maxMs = -Infinity;
        for (const r of flatRows) {
            const ms = parseTimeToMs(r.ev.Time);
            if (ms < minMs) minMs = ms;
            if (ms > maxMs) maxMs = ms;
        }
        if (Number.isFinite(minMs) && Number.isFinite(maxMs) && maxMs > minMs) {
            durationSec = Math.max(0.001, (maxMs - minMs) / 1000);
        }
    }

    return groups.map(g => {
        const values = { dmg: 0, multiplier: 0, singlemv: 0, hits: 0, energyCharge: 0, singleec: 0, mvTypePerSec: 0 };
        for (const r of g.hitList) {
            const hc = r.ev.HitConfig || {};
            const dp = r.ev.DamageParams || {};
            const dmg = Number(r.finalDamage) || 0;
            const mult = dp.skillPercentAmend != null ? dp.skillPercentAmend / 10000 : 0;
            const energy = hitEnergyValue(r.ev);
            const tPct = r.dmgTypePct != null ? r.dmgTypePct : 1;
            const tR = r.dmgTypeTakenPct != null ? r.dmgTypeTakenPct : 1;
            values.dmg += dmg;
            values.multiplier += mult;
            values.singlemv += mult;
            values.hits += 1;
            values.energyCharge += energy;
            values.singleec += energy;
            values.mvTypePerSec += mult * tPct * tR;
        }
        const n = g.hitList.length;
        if (n > 0) {
            values.singlemv /= n;
            values.singleec /= n;
        }
        values.mvTypePerSec = durationSec > 0 ? values.mvTypePerSec / durationSec : 0;
        return { key: g.key, groupBy, groupName: g.groupName, char: g.char, dmgtype: g.dmgtype, skillTitle: g.skillTitle, values };
    });
}

export async function refreshMetricsTable() {
    const granularity = document.getElementById('mtGranularity').value;
    const metrics = getSelectedMetrics();
    const container = document.getElementById('metricsTable');
    if (!container) return;

    if (!metrics.length) {
        container.innerHTML = '<tr><td style="color:#555;font-style:italic;padding:8px">No metrics selected</td></tr>';
        return;
    }

    const rows = buildTableRows();
    if (!rows.length) {
        container.innerHTML = '<tr><td style="color:#555;font-style:italic;padding:8px">No player hit data</td></tr>';
        return;
    }

    const sign = mtSortState.dir === 'asc' ? 1 : -1;
    if (mtSortState.key === 'name') {
        const mode = document.getElementById('mtSort').value;
        const getter = mode === 'dmgtype' ? 'dmgtype' : mode === 'skill' ? 'skillTitle' : 'char';
        rows.sort((a, b) => sign * a[getter].localeCompare(b[getter]));
    } else if (metrics.includes(mtSortState.key)) {
        const k = mtSortState.key;
        rows.sort((a, b) => sign * ((a.values[k] || 0) - (b.values[k] || 0)));
    }

    const uniqueGroups = [...new Set(rows.map(r => r.groupName))];
    if (rows[0].groupBy !== 'dmgtype') await resolveCharColors(uniqueGroups);

    const depth = granularity === 'none' ? 0 : granularity === 'skill' ? 1 : 2;
    const groupCounts = {}, groupIdx = {};
    if (depth > 0) rows.forEach(r => { groupCounts[r.groupName] = (groupCounts[r.groupName] || 0) + 1; });

    const arrow = mtSortState.dir === 'asc' ? ' ▲' : ' ▼';
    let html = `<thead><tr><th class="mt-th-label mt-th-sortable" data-sort="name">Name${mtSortState.key === 'name' ? arrow : ''}</th>`;
    for (const m of metrics) {
        html += `<th class="mt-th-sortable" data-sort="${esc(m)}">${esc(METRIC_LABELS[m])}${mtSortState.key === m ? arrow : ''}</th>`;
    }
    html += '</tr></thead><tbody>';

    for (const r of rows) {
        const base = groupColor(r.groupBy, r.groupName);
        const color = depth === 0 ? base : (() => {
            if (groupIdx[r.groupName] === undefined) groupIdx[r.groupName] = 0;
            return tintCharColor(base, groupIdx[r.groupName]++, groupCounts[r.groupName], depth);
        })();
        const label = r.key.split('|').join(' › ');
        html += `<tr><td class="mt-td-label"><span class="leg-color" style="background:${color}"></span><span title="${esc(label)}">${esc(label)}</span></td>`;
        for (const m of metrics) {
            html += `<td class="mt-td-val">${formatMetricValue(m, r.values[m] || 0)}</td>`;
        }
        html += '</tr>';
    }
    html += '</tbody>';
    container.innerHTML = html;
}

// ─── Chart 2: Buff Presence (aggregated off-main-thread in calcWorker.js) ─────
const BP_SRC_DEFAULTS = { attackerEffects: true, defenderEffects: true, attackerAttrDict: true, defenderAttrDict: true };
const _bpSrcSaved = uiPrefGet('an.bpSrc', {}) || {};

let bpPickValue = '';
let bpPickItems = [];

function buffKey(src, id) { return `${BP_SRC_PFX[src]}|${id}`; }

function bpSrcOn(src) {
    return typeof _bpSrcSaved[src] === 'boolean' ? _bpSrcSaved[src] : !!BP_SRC_DEFAULTS[src];
}

function getActiveSrcs() {
    const srcs = [];
    document.querySelectorAll('.bp-src-btn').forEach(btn => {
        if (btn.dataset.active === '1') srcs.push(btn.dataset.src);
    });
    return srcs;
}

function bpPickItemFor(value) { return bpPickItems.find(it => it.value === value) || null; }

function updateBpPickButton() {
    const lbl = document.getElementById('bpPickLabel');
    if (!lbl) return;
    const it = bpPickItemFor(bpPickValue);
    if (it) {
        const tag = it.tag ? `[${it.tag}] ` : '';
        lbl.textContent = `${it.name} ${tag}(${it.count})`;
        lbl.title = `${it.sourceLabel ? it.sourceLabel + ' · ' : ''}${it.name}${it.tag ? ' [' + it.tag + ']' : ''} (${it.count} hits)`;
        lbl.classList.remove('bp-pick-placeholder');
    } else {
        lbl.textContent = '— pick one —';
        lbl.title = '';
        lbl.classList.add('bp-pick-placeholder');
    }
}

function renderBpPickList() {
    const listEl = document.getElementById('bpPickList');
    if (!listEl) return;
    const q = (document.getElementById('bpPickSearch')?.value || '').trim().toLowerCase();
    const items = q
        ? bpPickItems.filter(it => `${it.name} ${it.tag || ''} ${it.sourceLabel || ''}`.toLowerCase().includes(q))
        : bpPickItems;
    if (!items.length) {
        listEl.innerHTML = '<div class="bp-pick-empty">No matches</div>';
        return;
    }
    listEl.innerHTML = items.map(it => {
        const selCls = it.value === bpPickValue ? ' bp-pick-item-sel' : '';
        const tag = it.tag ? `<span class="bp-pick-tag">[${esc(it.tag)}]</span>` : '';
        const title = `${it.sourceLabel ? it.sourceLabel + ' · ' : ''}${it.name}${it.tag ? ' [' + it.tag + ']' : ''} (${it.count} hits)`;
        return `<div class="bp-pick-item${selCls}" data-bp-pick="${esc(it.value)}" title="${esc(title)}">`
            + `<span class="bp-pick-name">${esc(it.name)}</span>${tag}`
            + `<span class="bp-pick-count">(${it.count})</span></div>`;
    }).join('');
}

function bpPickIsOpen() {
    const panel = document.getElementById('bpPickPanel');
    return !!panel && panel.style.display === 'block';
}
function openBpPick() {
    const panel = document.getElementById('bpPickPanel');
    const btn = document.getElementById('bpPickBtn');
    if (!panel) return;
    panel.style.display = 'block';
    if (btn) btn.classList.add('open');
    const search = document.getElementById('bpPickSearch');
    if (search) search.value = '';
    renderBpPickList();
    if (search) search.focus();
}
function closeBpPick() {
    const panel = document.getElementById('bpPickPanel');
    const btn = document.getElementById('bpPickBtn');
    if (panel) panel.style.display = 'none';
    if (btn) btn.classList.remove('open');
}
function selectBpPick(value) {
    bpPickValue = value || '';
    updateBpPickButton();
    closeBpPick();
    refreshBuffChart();
}

async function updateBuffPickDropdown() {
    const viewBy = document.getElementById('bpViewBy').value;
    const activeSrcs = getActiveSrcs();
    const charSel = document.getElementById('bpFilterChar');
    const defSel = document.getElementById('bpFilterDefender');

    const res = await calcClient.computeBuffPick({
        viewBy,
        activeSrcs,
        charFilter: charSel?.value || '',
        defFilter: defSel?.value || '',
    });
    if (!res) return;

    if (charSel) fillSelectOptions(charSel, new Set(res.chars || []), { keepVal: charSel.value });
    if (defSel) fillDefenderSelect(defSel, res.defHits || {});
    bpPickItems = res.items || [];

    if (bpPickValue && !bpPickItemFor(bpPickValue)) bpPickValue = '';
    updateBpPickButton();
    renderBpPickList();
}

export async function refreshBuffChart() {
    const version = ++buffChartVersion;
    if (chartBuff) { chartBuff.destroy(); chartBuff = null; }

    const viewBy = document.getElementById('bpViewBy').value;
    const pick = bpPickValue;
    const charFilterVal = document.getElementById('bpFilterChar').value;
    const defFilterVal = document.getElementById('bpFilterDefender').value;
    const activeSrcs = getActiveSrcs();
    if (!pick) return;

    const pickItem = bpPickItemFor(pick);
    const res = await calcClient.computeBuffChart({
        viewBy,
        pick,
        pickName: pickItem ? pickItem.name : pick,
        activeSrcs,
        charFilter: charFilterVal,
        defFilter: defFilterVal,
    });
    if (!res || res.empty || version !== buffChartVersion) return;

    const { chartMode, labels, datasets, charsToResolve, barChars } = res;
    if (!labels || !labels.length) return;

    if (charsToResolve && charsToResolve.length) {
        await resolveCharColors(charsToResolve);
        if (version !== buffChartVersion) return;
    }
    if (barChars && datasets.length === 1) {
        datasets[0].backgroundColor = barChars.map(c => charColor(c));
    }
    for (const ds of datasets) {
        if (ds._stackingArr) ds._stackingSet = new Set(ds._stackingArr);
    }

    const canvas = document.getElementById('chartBuff');
    if (canvas && canvas.parentElement) canvas.parentElement.style.height = Math.max(260, labels.length * 28 + 60) + 'px';
    if (chartBuff) { chartBuff.destroy(); chartBuff = null; }

    const xMax = chartMode === 'percent' ? 100 : chartMode === 'stacks' ? 1 : undefined;
    const xStacked = chartMode === 'count';
    chartBuff = new window.Chart(canvas, {
        type: 'bar',
        data: { labels, datasets },
        options: {
            animation: false, indexAxis: 'y', responsive: true, maintainAspectRatio: false,
            scales: {
                x: {
                    stacked: xStacked, grid: { color: '#2a2a2a' },
                    ticks: {
                        color: '#888', font: { size: 11 },
                        callback: chartMode === 'percent' ? v => v + '%'
                            : chartMode === 'stacks' ? v => (v * (datasets[0]?._maxStacks ?? 1)).toFixed(1)
                                : undefined,
                    },
                    max: xMax,
                },
                y: { stacked: xStacked, grid: { color: '#2a2a2a' }, ticks: { color: '#ccc', font: { size: 11 } } },
            },
            plugins: {
                legend: { display: datasets.length > 1, labels: { color: '#aaa', font: { size: 11 }, boxWidth: 12 } },
                tooltip: {
                    callbacks: {
                        label(c) {
                            const i = c.dataIndex;
                            if (chartMode === 'stacks') {
                                const avg = c.dataset._avgStacks?.[i];
                                if (avg !== undefined) return ` ${c.dataset.label}: ${avg.toFixed(2)} / ${c.dataset._maxStacks ?? '?'} stacks`;
                                return ` ${c.dataset.label}: ${c.raw}`;
                            }
                            if (chartMode === 'percent') {
                                return ` ${c.dataset.label}: ${c.raw}% (${c.dataset._rawCounts?.[i] ?? '?'}/${c.dataset._totalCounts?.[i] ?? '?'} hits)`;
                            }
                            const entries = c.dataset._entries;
                            const totalHits = c.dataset._totalHits ?? '?';
                            if (entries && c.dataset._stackingSet && c.raw > 0) {
                                const e = entries[i];
                                const k = buffKey(e.src, e.id);
                                if (c.dataset._stackingSet.has(k)) {
                                    const th = typeof totalHits === 'number' ? totalHits : 1;
                                    return ` ${c.dataset.label}: ${c.raw} / ${totalHits} hits  |  ~${(e.stackSum / th).toFixed(2)} / ${c.dataset._maxStacksMap?.[k] ?? '?'} stacks`;
                                }
                            }
                            return ` ${c.dataset.label}: ${c.raw} / ${totalHits} hits`;
                        },
                    },
                },
            },
        },
    });
}

// ─── Chart 3: Crit Distribution (runs Monte Carlo in calcWorker.js) ───────────
function updateCritDistFilters() {
    const sel = document.getElementById('cdFilterChar');
    if (!sel) return;
    const cur = sel.value;
    const chars = new Set(_calcRows.map(r => getCharName(r.ev)));
    sel.innerHTML = '<option value="">All</option>';
    [...chars].sort().forEach(c => {
        const o = document.createElement('option');
        o.value = c;
        o.textContent = c;
        sel.appendChild(o);
    });
    if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
}

export async function refreshCritDist() {
    const container = document.getElementById('critDistTable');
    if (!container) return;
    const charFilter = document.getElementById('cdFilterChar')?.value || '';
    const res = await calcClient.computeCritDist(charFilter);
    if (!res) return; // superseded
    if (res.empty === 'no-hits') {
        container.innerHTML = '<div class="chart-empty">No player hit data</div>';
        return;
    }
    if (res.empty === 'no-crit-var') {
        container.innerHTML = '<div class="chart-empty">No crit-variable hits (crit rate is 0 or crit damage is 1)</div>';
        return;
    }

    const { actualTotal, expectedTotal, myPct, pracErrPct, pctLower, pctUpper, nEff, percentileTotals, pcts } = res;
    const myCls = myPct >= 50 ? 'ei-pos' : 'ei-neg';
    const actualVsExp = expectedTotal > 0 ? (actualTotal / expectedTotal) * 100 : 100;
    const rows = [];
    for (const p of (pcts || [])) {
        const totalAtP = percentileTotals[p];
        const vsExp = expectedTotal > 0 ? (totalAtP / expectedTotal) * 100 : 100;
        rows.push({
            sortKey: p,
            label: p + 'th',
            dmg: totalAtP,
            vs: p === 50 ? '—' : (vsExp >= 100 ? '+' : '') + (vsExp - 100).toFixed(1) + '%',
            cls: p === 50 ? '' : vsExp > 100 ? 'ei-pos' : 'ei-neg',
            isExpected: p === 50,
        });
    }
    rows.push({
        sortKey: myPct,
        label: 'You (' + myPct.toFixed(1) + 'th)',
        dmg: actualTotal,
        vs: (actualVsExp >= 100 ? '+' : '') + (actualVsExp - 100).toFixed(1) + '%',
        cls: myCls,
        isActual: true,
    });
    rows.sort((a, b) => b.sortKey - a.sortKey);
    const nEffInt = Math.round(nEff);
    const pctRange = pracErrPct > 0.1
        ? `<span style="color:#888"> (${pctLower.toFixed(1)}th – ${pctUpper >= 99.95 ? '99.9+' : pctUpper.toFixed(1)}th)</span>`
        : '';

    let html = `<div class="cd-summary">
        <span class="cd-summary-item">Your total: <strong class="${myCls}">${Math.round(actualTotal).toLocaleString()}</strong></span>
        <span class="cd-summary-item">Expected (50th): <strong>${Math.round(expectedTotal).toLocaleString()}</strong></span>
        <span class="cd-summary-item">Your percentile: <strong class="${myCls}">${myPct.toFixed(1)}th</strong>${pctRange}</span>
        <span class="cd-summary-item">Eff. crit rolls: <strong title="Effective number of independent crit events (n_eff). Lower = wider Berry-Esseen range.">${nEffInt.toLocaleString()}</strong></span>
    </div>`;

    html += `<table class="cd-table"><thead><tr>
        <th class="cd-th cd-th-pct">Percentile</th>
        <th class="cd-th cd-th-dmg">Total Damage</th>
        <th class="cd-th cd-th-vs">vs Expected</th>
    </tr></thead><tbody>`;

    for (const r of rows) {
        const extraCls = r.isExpected ? ' cd-row-expected' : r.isActual ? ' cd-row-actual' : '';
        const dmgCls = r.isExpected ? ' cd-td-expected' : '';
        const cls = r.isActual ? myCls : r.cls;
        html += `<tr class="cd-row${extraCls}">
            <td class="cd-td cd-td-pct">${r.isActual ? `<strong class="${myCls}">` : ''}${r.label}${r.isActual ? '</strong>' : ''}</td>
            <td class="cd-td cd-td-dmg${dmgCls}">${r.isActual ? `<strong class="${myCls}">` : ''}${Math.round(r.dmg).toLocaleString()}${r.isActual ? '</strong>' : ''}</td>
            <td class="cd-td cd-td-vs ${cls}">${r.vs}</td>
        </tr>`;
    }
    html += `</tbody></table>`;

    const barPct = Math.max(2, Math.min(98, myPct));
    const barColor = myPct >= 50 ? '#4a7a55' : '#7a3838';
    html += `<div class="cd-bar-wrap">
        <div class="cd-bar-label">0th</div>
        <div class="cd-bar-track">
            <div class="cd-bar-fill" style="width:${barPct}%;background:${barColor}"></div>
            <div class="cd-bar-marker" style="left:${barPct}%"></div>
            <div class="cd-bar-label cd-bar-label-marker" style="left:${barPct}%">${myPct.toFixed(1)}th</div>
            <div class="cd-bar-tick" style="left:25%"></div>
            <div class="cd-bar-tick" style="left:50%"></div>
            <div class="cd-bar-tick" style="left:75%"></div>
        </div>
        <div class="cd-bar-label">100th</div>
    </div>`;
    container.innerHTML = html;
}

// ─── Full refresh (worker-powered, zero blocking) ─────────────────────────────
export async function refreshAnalytics() {
    if (getActiveTab() !== 'analytics') return;
    const seq = ++_anRefreshSeq;

    const raw = await calcClient.computeAnalyticsHits();
    if (!raw || seq !== _anRefreshSeq || getActiveTab() !== 'analytics') return;

    _calcRows = [];
    for (let i = 0; i < raw.length; i++) {
        const r = raw[i];
        const ev = getEventByOrigIndex(r.origIndex);
        if (ev) _calcRows.push({ ...r, ev });
    }

    updateHitFilterDropdowns('ds');
    refreshDmgShareChart();
    updateHitFilterDropdowns('mt');
    refreshMetricsTable();
    await updateBuffPickDropdown();
    if (seq !== _anRefreshSeq || getActiveTab() !== 'analytics') return;
    refreshBuffChart();
    updateCritDistFilters();
    refreshCritDist();
}

export function initAnalyticsTab() {
    document.querySelectorAll('.bp-src-btn').forEach(btn => {
        const on = bpSrcOn(btn.dataset.src);
        btn.dataset.active = on ? '1' : '0';
        btn.style.opacity = on ? '1' : '0.45';
        btn.addEventListener('click', () => {
            const isOn = btn.dataset.active === '1';
            btn.dataset.active = isOn ? '0' : '1';
            btn.style.opacity = isOn ? '0.45' : '1';
            _bpSrcSaved[btn.dataset.src] = !isOn;
            uiPrefSet('an.bpSrc', _bpSrcSaved);
            updateBuffPickDropdown();
            refreshBuffChart();
        });
    });

    // Damage Share controls
    for (const id of ['dsGroupBy', 'dsGranularity', 'dsMetric', 'dsFilterChar', 'dsFilterType', 'dsFilterDefender', 'dsSort']) {
        document.getElementById(id)?.addEventListener('change', refreshDmgShareChart);
    }

    // Metrics Table controls
    for (const id of ['mtGroupBy', 'mtGranularity', 'mtFilterChar', 'mtFilterType', 'mtFilterDefender', 'mtSort']) {
        document.getElementById(id)?.addEventListener('change', refreshMetricsTable);
    }
    document.querySelectorAll('.mt-cb').forEach(cb => cb.addEventListener('change', refreshMetricsTable));
    document.getElementById('metricsTable')?.addEventListener('click', e => {
        const th = e.target.closest('th.mt-th-sortable');
        if (!th) return;
        const key = th.dataset.sort;
        if (mtSortState.key === key) mtSortState.dir = mtSortState.dir === 'asc' ? 'desc' : 'asc';
        else { mtSortState.key = key; mtSortState.dir = 'desc'; }
        refreshMetricsTable();
    });

    // Buff Presence controls
    document.getElementById('bpViewBy')?.addEventListener('change', () => {
        updateBuffPickDropdown();
        refreshBuffChart();
    });
    for (const id of ['bpFilterChar', 'bpFilterDefender']) {
        document.getElementById(id)?.addEventListener('change', () => {
            updateBuffPickDropdown();
            refreshBuffChart();
        });
    }
    document.getElementById('bpPickBtn')?.addEventListener('click', e => {
        e.stopPropagation();
        if (bpPickIsOpen()) closeBpPick(); else openBpPick();
    });
    document.getElementById('bpPickSearch')?.addEventListener('input', renderBpPickList);
    document.getElementById('bpPickSearch')?.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); closeBpPick(); }
        else if (e.key === 'Enter') {
            e.preventDefault();
            const first = document.querySelector('#bpPickList .bp-pick-item');
            if (first) selectBpPick(first.dataset.bpPick);
        }
    });
    document.getElementById('bpPickList')?.addEventListener('click', e => {
        const el = e.target.closest('[data-bp-pick]');
        if (el) selectBpPick(el.dataset.bpPick);
    });
    document.addEventListener('click', e => {
        if (!bpPickIsOpen()) return;
        const wrap = document.getElementById('bpPick');
        if (wrap && !wrap.contains(e.target)) closeBpPick();
    });

    // Crit Distribution filter
    document.getElementById('cdFilterChar')?.addEventListener('change', refreshCritDist);
}
