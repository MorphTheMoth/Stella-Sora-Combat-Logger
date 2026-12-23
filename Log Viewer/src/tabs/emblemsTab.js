// ─── tabs/emblemsTab.js ───────────────────────────────────────────────────────
// Emblems Comparison tab: side-by-side per-character tables comparing every
// rollable emblem line against a blank-emblem (or pinned-base) baseline.
//
// All baseline analysis and per-character table math run off the main thread
// in calcWorker.js. Pin changes use REFRESH_EMBLEMS_BASE to recalculate the
// displayed gains and reorder the existing character tables.
//
// Bug fixes over legacy emblemsComparison.js:
//   - Clears ecBaseSel and ecScopeByChar cleanly on log swap (resetEmblemsTab).
//   - Removed dead ecHitDamage, ecBaseAny, ecClearBase, ecExpectedCrit.
//   - Zero inline onclick=/onchange= attributes (100% delegated events).

import { esc } from '../core/utils.js';
import { uiPrefGet, uiPrefSet, uiPrefBool, uiPrefNum } from '../core/prefs.js';
import { REC_ELEM_TINT, recHeadUrl, recInitials } from '../core/art.js';
import { charMeta } from '../data/tables.js';
import { getOriginRecord } from '../data/recordEffects.js';
import { ecBaseKeyOf, ecBaseCountOf, ecAnyBasePinned } from '../engine/emblems.js';
import { filterState } from '../state/filters.js';
import { getFilteredHits } from '../state/calcStore.js';
import { calcClient } from '../worker/calcClient.js';

// ─── State ────────────────────────────────────────────────────────────────────
let ecLastData = null;
let _ecRenderSeq = 0;
let _ecSoftTimer = null;
let _ecLoading = false;

let ecTierSel = 0;
let ecColsSel = (() => {
    const saved = uiPrefGet('ec.cols', {}) || {};
    return { 1: saved[1] !== false, 2: saved[2] !== false, 3: saved[3] === true };
})();
let ecColsOpen = false;
let ecShowZero = uiPrefBool('ec.showZero', false);
let ecShowColors = uiPrefBool('ec.showColors', false);
let ecShowVsBase = false;
let ecRarityMin = (() => {
    const v = uiPrefNum('ec.rarityMin', 4);
    return (v >= 1 && v <= 4) ? v : 4;
})();

let ecScopeByChar = {};
let ecBaseSel = {};

function ecSetLoading(on) {
    _ecLoading = !!on;
    const el = document.getElementById('ecLoading');
    if (el) el.classList.toggle('is-on', _ecLoading);
}

function ecFindRowById(charId, key) {
    const t = ecLastData?.tables?.find(x => String(x.charId) === String(charId));
    if (!t || !t.rows) return null;
    return t.rows.find(r => ecBaseKeyOf(r) === key) || null;
}

function ecSortRows(rows, team, anyPinned) {
    const pctOf = r => {
        const onBase = anyPinned && r.bGains;
        const g = onBase ? (team ? (r.teamBGains ?? r.bGains) : r.bGains)
            : (team ? (r.teamGains ?? r.gains) : r.gains);
        const b = onBase ? (team ? (r.teamBBases ?? r.bBases) : r.bBases)
            : (team ? (r.teamBases ?? r.bases) : r.bases);
        return (g && g[0] != null && b && b[0] > 0) ? (g[0] / b[0]) * 100 : -Infinity;
    };
    rows.sort((a, b) => {
        const va = pctOf(a), vb = pctOf(b);
        if (!Number.isFinite(va) && !Number.isFinite(vb)) return (a.name || '').localeCompare(b.name || '');
        if (!Number.isFinite(va)) return 1;
        if (!Number.isFinite(vb)) return -1;
        return vb - va;
    });
}

function ecFmtGain(g, base) {
    if (base == null) return '-';
    const p = base > 0 ? (g / base) * 100 : (g > 0 ? Infinity : 0);
    if (!Number.isFinite(p)) return g > 0 ? '∞%' : '0';
    return Math.abs(p) < 0.05 ? '0' : p.toFixed(1) + '%';
}

function ecBaseCellHtml(charId, row) {
    const canPin = row.kind !== 'charge' && (row.attrType != null || row.kind === 'skill' || row.kind === 'pot');
    if (!canPin) return `<td class="ei-td ei-td-num ec-base-td"></td>`;
    const bKey = ecBaseKeyOf(row);
    const bN = ecBaseCountOf(ecBaseSel, charId, row);
    if (bN === 0) return `<td class="ei-td ei-td-num ec-base-td"></td>`;
    const lvl = row.kind === 'skill' || row.kind === 'pot';
    const opts = (lvl ? [3, 2, 1] : [1, 2, 3])
        .map(n => `<option value="${n}"${bN === n ? ' selected' : ''}>×${n}</option>`).join('');
    return `<td class="ei-td ei-td-num ec-base-td">`
        + `<select class="ec-base-sel" data-ec-pin-char="${charId}" data-ec-pin-key="${esc(bKey)}" `
        + `title="${lvl ? 'Levels of this affix in the base' : 'Copies of this line in the base'} - the whole table is then measured against no emblems plus these">`
        + `<option value="0">-</option>${opts}</select></td>`;
}

function ecCopyCellHtml(row, k, useTeam, anyPinned) {
    const onBase = !!(anyPinned && row.bGains);
    const gArr = onBase ? (useTeam ? (row.teamBGains ?? row.bGains) : row.bGains)
        : (useTeam ? (row.teamGains ?? row.gains) : row.gains);
    const bArr = onBase ? (useTeam ? (row.teamBBases ?? row.bBases) : row.bBases)
        : (useTeam ? (row.teamBases ?? row.bases) : row.bases);
    const empty = `<td class="ei-td ei-td-num" data-copy="${k}"></td>`;
    if (!gArr || k - 1 >= gArr.length) return empty;
    const g = gArr[k - 1];
    const base = bArr ? bArr[k - 1] : null;
    if (g == null || base == null) return empty;
    const p = base > 0 ? (g / base) * 100 : (g > 0 ? Infinity : 0);
    const cls = Math.abs(p) < 1 ? 'ei-neutral' : (p > 0 ? 'ei-pos' : 'ei-neg');
    const tip = onBase
        ? `Gain of copy ${k} on top of the pinned base: ${Math.round(g).toLocaleString()} dmg${useTeam ? ' · vs team base' : ''}`
        : `Damage gain when adding copy ${k}: ${Math.round(g).toLocaleString()} dmg${useTeam ? ' · vs team baseline' : ''}`;
    return `<td class="ei-td ei-td-num" data-copy="${k}"><span class="${cls} ei-bold" title="${esc(tip)}">${ecFmtGain(g, base)}</span></td>`;
}

function ecBaseGainHtml(row, useTeam) {
    const gArr = useTeam ? (row.teamGains ?? row.gains) : row.gains;
    const bArr = useTeam ? (row.teamBases ?? row.bases) : row.bases;
    if (!gArr || !gArr.length || !bArr || !bArr.length || gArr[0] == null || bArr[0] == null) {
        return `<td class="ei-td ei-td-num"></td>`;
    }
    const g = gArr[0], b = bArr[0];
    const p = b > 0 ? (g / b) * 100 : 0;
    const cls = Math.abs(p) < 1 ? 'ei-neutral' : (p > 0 ? 'ei-pos' : 'ei-neg');
    return `<td class="ei-td ei-td-num"><span class="${cls} ei-bold" title="Gain of one copy against a build with no emblems: ${Math.round(g).toLocaleString()} dmg">${ecFmtGain(g, b)}</span></td>`;
}

// ─── In-place patch after pinning ─────────────────────────────────────────────
function ecPatchBaseCells() {
    if (!ecLastData) return;
    const anyPinnedNow = ecAnyBasePinned(ecBaseSel);
    for (const th of document.querySelectorAll('.ec-table-col .ec-base-th')) {
        const want = anyPinnedNow ? 'equip' : '';
        if (th.textContent !== want) th.textContent = want;
    }
    const cols = [...document.querySelectorAll('.ec-table-col')];
    ecLastData.tables.forEach((t, i) => {
        const col = cols[i];
        if (!col || !t.rows || !t.rows.length) return;
        const useTeam = ((ecScopeByChar[t.charId] || 'team') === 'team');
        const byKey = new Map();
        for (const r of t.rows) {
            const k = ecBaseKeyOf(r);
            if (k && !byKey.has(k)) byKey.set(k, r);
        }
        for (const tr of col.querySelectorAll('tr.ei-row')) {
            const rk = tr.getAttribute('data-rk');
            if (!rk) continue;
            const row = byKey.get(rk);
            if (!row) continue;
            const pinTd = tr.children[1];
            const pinHtml = ecBaseCellHtml(t.charId, row);
            if (pinTd && pinTd.outerHTML !== pinHtml) pinTd.outerHTML = pinHtml;
            for (const td of [...tr.children]) {
                const k = td.getAttribute && td.getAttribute('data-copy');
                if (!k) continue;
                const html = ecCopyCellHtml(row, Number(k), useTeam, anyPinnedNow);
                if (td.outerHTML !== html) td.outerHTML = html;
            }
            if (ecShowVsBase) {
                const last = tr.children[tr.children.length - 1];
                const gainHtml = ecBaseGainHtml(row, useTeam);
                if (last && last.outerHTML !== gainHtml) last.outerHTML = gainHtml;
            }
        }
    });
}

function ecScheduleSoftRefresh() {
    clearTimeout(_ecSoftTimer);
    _ecSoftTimer = setTimeout(async () => {
        _ecSoftTimer = null;
        const panel = document.getElementById('ecPanel');
        if (!panel || !panel.classList.contains('visible')) return;
        const seq = ++_ecRenderSeq;
        ecSetLoading(true);
        try {
            const res = await calcClient.refreshEmblemsBase(ecBaseSel);
            if (!res || seq !== _ecRenderSeq || !panel.classList.contains('visible')) return;
            ecLastData = res;
            const focused = document.activeElement?.closest('.ec-base-sel');
            const focusChar = focused?.dataset.ecPinChar;
            const focusKey = focused?.dataset.ecPinKey;
            renderEmblemsTable();
            if (focusChar && focusKey) {
                [...panel.querySelectorAll('.ec-base-sel')].find(el =>
                    el.dataset.ecPinChar === focusChar && el.dataset.ecPinKey === focusKey)?.focus();
            }
        } finally {
            if (seq === _ecRenderSeq) ecSetLoading(false);
        }
    }, 60);
}

function ecSetBase(charId, key, val) {
    const n = Math.max(0, Math.min(3, parseInt(val, 10) || 0));
    const id = String(charId);
    const parts = String(key).split(':').map(Number);
    let m = ecBaseSel[id];
    if (n > 0) {
        if (!m) m = ecBaseSel[id] = {};
        const row = ecFindRowById(id, key);
        const lbl = row ? `${row.name} ${(row.valueStr || '').replace(/\s*lv$/, '')}`.trim() : null;
        if (row && (row.kind === 'skill' || row.kind === 'pot')) {
            m[key] = { k: row.kind, c: Number(row.charId), id: row.kind === 'skill' ? row.actionSlot : row.potId, n, lbl };
        } else {
            m[key] = { a: parts[0], s: parts[1], v: parts[2], n, lbl };
        }
    } else if (m) {
        delete m[key];
        if (!Object.keys(m).length) delete ecBaseSel[id];
    }
    ecPatchBaseCells();
    ecScheduleSoftRefresh();
}

function ecToggleBase(charId, key) {
    const cur = ecBaseSel[String(charId)]?.[key];
    if (cur && cur.n > 0) { ecSetBase(charId, key, 0); return; }
    const row = ecFindRowById(charId, key);
    const lvl = row && (row.kind === 'skill' || row.kind === 'pot');
    ecSetBase(charId, key, lvl ? 3 : 1);
}

// ─── Table column builder + incremental toolbar/column updates ────────────────
function ecBuildColTableHtml(t, q, activeTiers, visCols, anyPinned) {
    const pctOf = (g, base) => base > 0 ? (g / base) * 100 : (g > 0 ? Infinity : 0);
    let rows = [...t.rows];
    if (q) rows = rows.filter(r => (r.name || '').toLowerCase().includes(q));
    if (activeTiers.length) {
        rows = rows.filter(r => (!r.tiers || !r.tiers.length
            || r.tiers.some(e => activeTiers.includes(e.tier) && (e.rarity ?? 1) >= ecRarityMin)
            || (ecRarityMin >= 4 && r.statNoRainbow && r.isStatMax && r.tiers.some(e => activeTiers.includes(e.tier)))));
    } else if (ecRarityMin > 1) {
        rows = rows.filter(r => (!r.tiers || !r.tiers.length
            || r.tiers.some(e => (e.rarity ?? 1) >= ecRarityMin)
            || (ecRarityMin >= 4 && r.statNoRainbow && r.isStatMax)));
    }

    const useTeam = (ecScopeByChar[t.charId] || 'team') === 'team';
    if (!ecShowZero) {
        const isZeroish = (g, b) => (g != null && b != null) ? (pctOf(g, b) < 0.05) : false;
        rows = rows.filter(r => {
            if (r.kind === 'charge') return false;
            if (ecBaseCountOf(ecBaseSel, t.charId, r) > 0) return true;
            const onBase = anyPinned && r.bGains;
            const gArr = onBase ? (useTeam ? (r.teamBGains ?? r.bGains) : r.bGains) : (useTeam ? (r.teamGains ?? r.gains) : r.gains);
            const bArr = onBase ? (useTeam ? (r.teamBBases ?? r.bBases) : r.bBases) : (useTeam ? (r.teamBases ?? r.bases) : r.bases);
            if (!gArr || !gArr.length) return false;
            return visCols.some(k => {
                const g = gArr[k - 1];
                return g != null && !isZeroish(g, bArr ? bArr[k - 1] : null);
            });
        });
    }
    ecSortRows(rows, useTeam, anyPinned);

    const ths = `<th class="ei-th ei-th-name" style="width:100%">Effect</th>`
        + `<th class="ei-th ei-th-num ec-base-th" title="Click a line's ×1/×2/×3 to pin it into the comparison's base">${anyPinned ? 'equip' : ''}</th>`
        + visCols.map(k => `<th class="ei-th ei-th-num" title="${anyPinned ? 'Gain of copy ' + k + ' on top of the pinned base' : 'Gain of copy ' + k + ' measured against a build with no emblems'}">×${k}</th>`).join('')
        + (ecShowVsBase ? `<th class="ei-th ei-th-num" title="Reference: gain of one copy against a build with no emblems at all">none</th>` : '');

    let tbody = '';
    for (const row of rows) {
        let cells = '';
        for (const k of visCols) cells += ecCopyCellHtml(row, k, useTeam, anyPinned);
        const tierTip = (row.tiers && row.tiers.length && row.kind !== 'skill' && row.kind !== 'pot')
            ? ` · Emblem ${row.tiers.map(e => e.tier).join('/')}` : '';
        const ownerTip = (row.kind === 'skill' || row.kind === 'pot') && row.charName
            ? ` · ${esc(row.charName)}'s emblem affix` : '';
        const inlineVal = row.kind === 'charge'
            ? `<span class="ei-val">${esc(row.valueStr)}</span> <span class="ec-note" title="Charge efficiency affects energy regeneration, not per-hit damage">n/m</span>`
            : `<span class="ei-val">${esc((row.valueStr || '').replace(/\s*lv$/, ''))}</span>`;
        const lowTier = (row.tiers && row.tiers.length) ? Math.min(...row.tiers.map(e => e.tier)) : 0;
        const rowCls = lowTier === 80 ? ' ec-tier-80' : lowTier === 90 ? ' ec-tier-90' : '';
        const canPin = row.kind !== 'charge' && (row.attrType != null || row.kind === 'skill' || row.kind === 'pot');
        const bKey = canPin ? ecBaseKeyOf(row) : '';
        const baseCell = ecBaseCellHtml(t.charId, row);
        const baseGainCell = ecShowVsBase ? ecBaseGainHtml(row, useTeam) : '';
        tbody += `<tr class="ei-row${rowCls}" data-char="${t.charId}" data-rk="${esc(bKey)}"${canPin ? ' data-ec-pin-row="1" style="cursor:pointer"' : ''}>
            <td class="ei-td ei-td-name" title="${esc(row.name)}${row.attrType != null ? ' · attr ' + row.attrType : ''}${tierTip}${ownerTip}${canPin ? ' · click to pin in the base' : ''}">${esc(row.name)} ${inlineVal}</td>
            ${baseCell}
            ${cells}
            ${baseGainCell}
        </tr>`;
    }
    if (rows.length === 0) {
        tbody = `<tr><td colspan="${2 + visCols.length + (ecShowVsBase ? 1 : 0)}" class="ei-empty-row">No emblem lines match the current search.</td></tr>`;
    }
    return { ths, tbody, useTeam };
}

function ecSyncToolbar(panel) {
    panel.querySelectorAll('[data-ec-tier]').forEach(btn => {
        const tier = Number(btn.dataset.ecTier);
        btn.classList.toggle('is-on', ecTierSel === tier);
        btn.title = ecTierSel === tier ? 'Click again to show all emblem tiers' : 'Show only lines from Emblem ' + tier;
    });
    const rar = panel.querySelector('[data-ec-rarity]');
    if (rar) rar.value = String(ecRarityMin);
    panel.querySelector('[data-ec-act="showZero"]')?.classList.toggle('is-on', ecShowZero);
    panel.querySelector('[data-ec-act="showColors"]')?.classList.toggle('is-on', ecShowColors);
    panel.querySelector('[data-ec-act="vsBase"]')?.classList.toggle('is-on', ecShowVsBase);
    const menu = document.getElementById('ecColsMenu');
    if (menu) menu.style.display = ecColsOpen ? 'block' : 'none';
    const tablesEl = panel.querySelector('.ec-tables');
    if (tablesEl) tablesEl.classList.toggle('ec-show-colors', ecShowColors);
}

function ecRenderSingleCol(panel, charId) {
    if (!ecLastData?.tables) return false;
    const t = ecLastData.tables.find(x => String(x.charId) === String(charId));
    const col = panel.querySelector(`.ec-table-col[data-ec-col-char="${charId}"]`);
    if (!t || !col) return false;
    const q = filterState.ecSearchQuery.trim().toLowerCase();
    const anyPinned = ecAnyBasePinned(ecBaseSel);
    const visCols = ecShowVsBase ? [1] : [1, 2, 3].filter(k => ecColsSel[k]);
    const activeTiers = ecTierSel ? [ecTierSel] : [];
    const { ths, tbody, useTeam } = ecBuildColTableHtml(t, q, activeTiers, visCols, anyPinned);
    const scopeBtn = col.querySelector('[data-ec-scope]');
    if (scopeBtn) scopeBtn.textContent = useTeam ? 'Team Dmg' : 'Personal Dmg';
    const trHead = col.querySelector('thead tr');
    if (trHead) trHead.innerHTML = ths;
    const tb = col.querySelector('tbody');
    if (tb) tb.innerHTML = tbody;
    return true;
}

export function renderEmblemsTable() {
    const panel = document.getElementById('ecPanel');
    if (!panel) return;
    if (!ecLastData || !ecLastData.tables || !ecLastData.tables.length) {
        panel.innerHTML = `<div class="ei-empty">No record data in this log. Emblem comparison requires a Boss Blitz record event.</div>`;
        return;
    }

    const { tables } = ecLastData;
    const q = filterState.ecSearchQuery.trim().toLowerCase();
    const anyPinned = ecAnyBasePinned(ecBaseSel);
    const visCols = ecShowVsBase ? [1] : [1, 2, 3].filter(k => ecColsSel[k]);
    const activeTiers = ecTierSel ? [ecTierSel] : [];

    // Incremental fast path: if toolbar & matching character columns already exist,
    // update toolbar classes + each column's thead/tbody in place without rebuilding chrome.
    const existingTables = panel.querySelector('.ec-tables');
    const existingCols = existingTables ? existingTables.querySelectorAll('.ec-table-col') : null;
    if (existingTables && existingCols && existingCols.length === tables.length
        && tables.every((t, i) => String(existingCols[i].dataset.ecColChar) === String(t.charId))) {
        ecSyncToolbar(panel);
        for (let i = 0; i < tables.length; i++) {
            const t = tables[i];
            const col = existingCols[i];
            const { ths, tbody, useTeam } = ecBuildColTableHtml(t, q, activeTiers, visCols, anyPinned);
            const scopeBtn = col.querySelector('[data-ec-scope]');
            if (scopeBtn) scopeBtn.textContent = useTeam ? 'Team Dmg' : 'Personal Dmg';
            const trHead = col.querySelector('thead tr');
            if (trHead) trHead.innerHTML = ths;
            const tb = col.querySelector('tbody');
            if (tb) tb.innerHTML = tbody;
        }
        return;
    }

    let html = `
    <div class="rec-top">
        <span class="ec-seg">
            ${[70, 80, 90].map(tier => `<button type="button" class="rec-btn${ecTierSel === tier ? ' is-on' : ''}" data-ec-tier="${tier}" title="${ecTierSel === tier ? 'Click again to show all emblem tiers' : 'Show only lines from Emblem ' + tier}">${tier}</button>`).join('')}
        </span>
        <select class="ec-rarity-sel" data-ec-rarity="1" title="Minimum rarity of the emblem stat to show (CharGemAttrValue.Rarity: 1 green, 2 blue, 3 gold, 4 rainbow)">
            <option value="1" ${ecRarityMin <= 1 ? 'selected' : ''}>green+</option>
            <option value="2" ${ecRarityMin === 2 ? 'selected' : ''}>blue+</option>
            <option value="3" ${ecRarityMin === 3 ? 'selected' : ''}>gold+</option>
            <option value="4" ${ecRarityMin >= 4 ? 'selected' : ''}>rainbow</option>
        </select>
        <span class="ec-cols-wrap">
            <button type="button" class="rec-btn${ecShowZero ? ' is-on' : ''}" data-ec-act="showZero" title="Also show lines with a 0% gain (Def/MaxHp, off-element lines, display-only stats) and Charge Eff rows - hidden by default">Show 0%</button>
            <button type="button" class="rec-btn${ecShowColors ? ' is-on' : ''}" data-ec-act="showColors" title="Apply the tier background colors (Emblem-80 / Emblem-90 lines) to the table rows">Show colors</button>
            <button type="button" class="rec-btn${ecShowVsBase ? ' is-on' : ''}" data-ec-act="vsBase" title="Show the extra column with the gain against a build with no emblems (and only the ×1 column)">Base gain</button>
            <button type="button" class="rec-btn" data-ec-act="colsBtn" title="Show or hide the gain columns">Columns ▾</button>
            <div class="ec-cols-menu" id="ecColsMenu" style="display:${ecColsOpen ? 'block' : 'none'}">
                ${[1, 2, 3].map(k => `<label><input type="checkbox" data-ec-col="${k}" ${ecColsSel[k] ? 'checked' : ''}> ×${k}</label>`).join('')}
            </div>
        </span>
        <span class="ec-loading${_ecLoading ? ' is-on' : ''}" id="ecLoading">loading...</span>
    </div>
    <div class="ei-scroll-wrap"><div class="ec-tables${ecShowColors ? ' ec-show-colors' : ''}">`;

    for (const t of tables) {
        const { ths, tbody, useTeam } = ecBuildColTableHtml(t, q, activeTiers, visCols, anyPinned);
        const meta = charMeta.get(Number(t.charId));
        const tint = meta?.element ? (REC_ELEM_TINT[meta.element] || null) : null;

        html += `
        <div class="ec-table-col" data-ec-col-char="${t.charId}">
            <header class="rec-col-head${tint ? ' has-tint' : ''}"${tint ? ` style="--rec-tint:${tint}"` : ''}>
                <span class="rec-portrait">
                    <img src="${recHeadUrl(t.charId)}" alt="" width="60" height="60">
                    <span class="rec-portrait-fb" aria-hidden="true">${esc(recInitials(t.charName || ''))}</span>
                </span>
                <span class="rec-col-id"><span class="rec-col-name"><span class="rec-col-name-t">${esc(t.charName || ('Char ' + t.charId))}</span></span></span>
                <button class="ec-scope-btn" data-ec-scope="${t.charId}" title="Click to switch - Team dmg: gains measured against the whole deployed team's damage · Personal dmg: against this character's damage only">${useTeam ? 'Team Dmg' : 'Personal Dmg'}</button>
            </header>
            <table class="ei-table ec-table">
                <thead><tr>${ths}</tr></thead>
                <tbody>${tbody}</tbody></table></div>`;
    }

    html += `</div></div>`;
    panel.innerHTML = html;
}

// ─── Worker-driven full compute ───────────────────────────────────────────────
export async function renderEmblemsTab() {
    const panel = document.getElementById('ecPanel');
    if (!panel || !panel.classList.contains('visible')) return;
    const rec = getOriginRecord();
    if (!getFilteredHits().length || !rec || !Array.isArray(rec.chars) || !rec.chars.length) {
        ecLastData = null;
        panel.innerHTML = `<div class="ei-empty">No record data in this log. Emblem comparison requires a Boss Blitz record event.</div>`;
        return;
    }

    const seq = ++_ecRenderSeq;
    const hasExisting = !!panel.querySelector('.ec-tables');
    if (hasExisting) ecSetLoading(true);
    else panel.innerHTML = `<div class="ei-loading">Computing emblem comparison…</div>`;

    try {
        const res = await calcClient.computeEmblems(ecBaseSel);
        if (seq !== _ecRenderSeq || !panel.classList.contains('visible')) return;
        ecLastData = res;
        ecSetLoading(false);
        renderEmblemsTable();
    } catch (err) {
        console.error('[emblemsTab] compute error:', err);
        if (seq === _ecRenderSeq) ecSetLoading(false);
    }
}

export function abortEmblemsTab() {
    _ecRenderSeq++;
    clearTimeout(_ecSoftTimer);
    ecSetLoading(false);
    calcClient.cancelChannel('emblems');
}

export function resetEmblemsTab() {
    abortEmblemsTab();
    document.getElementById('ecPanel')?.replaceChildren();
    ecLastData = null;
    ecBaseSel = {};
    ecScopeByChar = {};
    ecShowVsBase = false;
}

// ─── Delegated listeners ──────────────────────────────────────────────────────
export function initEmblemsTab() {
    const panel = document.getElementById('ecPanel');
    if (!panel) return;

    panel.addEventListener('click', e => {
        if (e.target.closest('.ec-base-td')) { e.stopPropagation(); return; }
        const tierBtn = e.target.closest('[data-ec-tier]');
        if (tierBtn) {
            const tier = Number(tierBtn.dataset.ecTier);
            ecTierSel = (ecTierSel === tier) ? 0 : tier;
            renderEmblemsTable();
            return;
        }
        const actBtn = e.target.closest('[data-ec-act]');
        if (actBtn) {
            const act = actBtn.dataset.ecAct;
            if (act === 'showZero') { ecShowZero = !ecShowZero; uiPrefSet('ec.showZero', ecShowZero); renderEmblemsTable(); }
            else if (act === 'showColors') {
                ecShowColors = !ecShowColors;
                uiPrefSet('ec.showColors', ecShowColors);
                actBtn.classList.toggle('is-on', ecShowColors);
                panel.querySelector('.ec-tables')?.classList.toggle('ec-show-colors', ecShowColors);
            }
            else if (act === 'vsBase') { ecShowVsBase = !ecShowVsBase; renderEmblemsTable(); }
            else if (act === 'colsBtn') {
                e.stopPropagation();
                ecColsOpen = !ecColsOpen;
                const menu = document.getElementById('ecColsMenu');
                if (menu) menu.style.display = ecColsOpen ? 'block' : 'none';
            }
            return;
        }
        const scopeBtn = e.target.closest('[data-ec-scope]');
        if (scopeBtn) {
            const cid = Number(scopeBtn.dataset.ecScope);
            ecScopeByChar[cid] = ((ecScopeByChar[cid] || 'team') === 'team') ? 'personal' : 'team';
            if (!ecRenderSingleCol(panel, cid)) renderEmblemsTable();
            return;
        }
        const pinRow = e.target.closest('tr[data-ec-pin-row]');
        if (pinRow) {
            ecToggleBase(Number(pinRow.dataset.char), pinRow.dataset.rk);
        }
    });

    panel.addEventListener('change', e => {
        const raritySel = e.target.closest('[data-ec-rarity]');
        if (raritySel) {
            const n = parseInt(raritySel.value, 10);
            ecRarityMin = (n >= 1 && n <= 4) ? n : 1;
            uiPrefSet('ec.rarityMin', ecRarityMin);
            renderEmblemsTable();
            return;
        }
        const colCb = e.target.closest('[data-ec-col]');
        if (colCb) {
            const k = Number(colCb.dataset.ecCol);
            ecColsSel[k] = !!colCb.checked;
            uiPrefSet('ec.cols', ecColsSel);
            ecColsOpen = true;
            renderEmblemsTable();
            return;
        }
        const pinSel = e.target.closest('.ec-base-sel');
        if (pinSel) {
            ecSetBase(Number(pinSel.dataset.ecPinChar), pinSel.dataset.ecPinKey, pinSel.value);
        }
    });

    panel.addEventListener('error', e => {
        const img = e.target;
        if (img && img.tagName === 'IMG') img.classList.add('is-failed');
    }, true);

    document.addEventListener('click', e => {
        if (!ecColsOpen) return;
        if (!e.target?.closest?.('.ec-cols-wrap')) {
            ecColsOpen = false;
            const menu = document.getElementById('ecColsMenu');
            if (menu) menu.style.display = 'none';
        }
    });
}
