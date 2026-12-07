// ─── tabs/dmgCalcTab.js ───────────────────────────────────────────────────────
// Dmg Calc tab: interactive formula bar + virtualized hit list.
//
// Visible viewport rows (~20 rows) compute synchronously on demand via
// src/engine/damage.js (<0.5ms total), while all full-log totals and deltas
// live in calcWorker.js. Zero chunked loops, zero inline onclick handlers.
//
// Bug fixes over legacy dmgCalc.ui.js:
//   - dcFillHeader checks `showBonus >= 0` (numeric) instead of `fmtVal(...) >= 0`.
//   - dcFillHeader checks `diffPct < 0` instead of `diffPct < 1`.

import { esc, fmtVal, hitSkillStr, parseTimeToMs } from '../core/utils.js';
import { VirtList } from '../core/virtlist.js';
import { getEventByOrigIndex, getAllEvents } from '../data/logLoader.js';
import { DC_FIELDS, hitFieldValues } from '../engine/damage.js';
import {
    ctx,
    uiState,
    getFilteredHits,
    toggleField,
    setBonus,
} from '../state/calcStore.js';
import { calcClient } from '../worker/calcClient.js';
import { buildEventBody } from './logTab.js';
import { renderSidebarTotals, renderCharList, setWbaJumpHandler } from './dmgCalcSidebar.js';

const DISPLAY_ORDER = [
    'multiplier', 'baseAtk', 'atkPct', 'elemPct', 'elemTakenPct',
    'dmgTypePct', 'dmgTypeTakenPct', 'critRate', 'critDmg',
    'penRes', 'effectiveDef', 'defAmend', 'envAmend',
];

const FORMULA_DISPLAY = [
    { key: 'multiplier' }, { sep: '×' },
    { key: 'baseAtk' }, { sep: '×' },
    { key: 'atkPct' }, { sep: '×' },
    { key: 'elemPct' }, { sep: '×' },
    { key: 'elemTakenPct' }, { sep: '×' },
    { key: 'dmgTypePct' }, { sep: '×' },
    { key: 'dmgTypeTakenPct' }, { sep: '×' },
    { key: 'critRate', critRateToggle: true }, { sep: '/' },
    { key: 'critDmg' }, { sep: '×' },
    { key: 'penRes', penResCompound: true }, { sep: '×' },
    { key: 'effectiveDef', effDefDisplay: true }, { sep: '→' },
    { key: 'defAmend' }, { sep: '×' },
    { key: 'envAmend' }, { sep: '=' },
    { result: true },
];

// Worker-backed viewport row cache (caches only visible rows for current stateVersion)
let _rowCacheVer = '';
const _rowCalcCache = new Map(); // origIndex -> { f, d }
const _pendingRowOis = new Set();
let _rowFetchScheduled = false;
let dcVL = null;
let dcContainer = null;

function currentRowCacheVer() {
    return `${ctx.stateVersion}|${ctx.recordStampVersion}`;
}

function getRowCalc(oi) {
    const ver = currentRowCacheVer();
    if (_rowCacheVer !== ver) {
        _rowCacheVer = ver;
        _rowCalcCache.clear();
        _pendingRowOis.clear();
    }
    const cached = _rowCalcCache.get(oi);
    if (cached) return cached;
    _pendingRowOis.add(oi);
    if (!_rowFetchScheduled) {
        _rowFetchScheduled = true;
        queueMicrotask(flushRowFieldFetch);
    }
    return null;
}

async function flushRowFieldFetch() {
    _rowFetchScheduled = false;
    if (!_pendingRowOis.size) return;
    const ver = currentRowCacheVer();
    const batch = [..._pendingRowOis];
    _pendingRowOis.clear();
    try {
        const res = await calcClient.computeRowFields(batch);
        if (!res || currentRowCacheVer() !== ver) return;
        for (let i = 0; i < res.rows.length; i++) {
            const r = res.rows[i];
            _rowCalcCache.set(r.origIndex, { f: r.f, d: r.d });
        }
        if (dcContainer) {
            const els = dcContainer.querySelectorAll('.dc-event');
            for (let i = 0; i < els.length; i++) {
                const el = els[i];
                const oi = parseInt(el.dataset.origIndex, 10);
                const c = _rowCalcCache.get(oi);
                if (!c) continue;
                const fvRow = el.querySelector('.dc-fields-row');
                if (fvRow) {
                    fillHeader(fvRow, [
                        el.querySelector('.dc-result-cell'),
                        el.querySelector('.dc-game-cell'),
                        el.querySelector('.dc-diff-cell'),
                    ], c.f, c.d);
                }
            }
        }
    } catch (err) {
        console.error('[dmgCalcTab] computeRowFields error:', err);
    }
}

// ─── Formula bar ──────────────────────────────────────────────────────────────
export function renderFormulaBar(barOnly = false) {
    const bar = document.getElementById('dcFormulaBar');
    if (!bar) return;
    if (!barOnly) {
        renderSidebarTotals();
        renderCharList();
    }
    let html = `<div class="dc-formula-row">`;
    for (const item of FORMULA_DISPLAY) {
        if (item.sep) {
            html += `<span class="dc-sep">${item.sep}</span>`;
        } else if (item.result) {
            html += `<span class="dc-field dc-result-label" data-key="__result">Dmg</span>`;
        } else if (item.penResCompound) {
            const dis = ctx.disabled.has('penRes');
            const penBonus = ctx.bonus.pen || 0;
            const resBonus = ctx.bonus.res || 0;
            html += `<div class="dc-field-wrap dc-penres-wrap" data-key="penRes">
                <div class="dc-penres-inputs">
                    <span class="dc-penres-label">Pen</span>
                    <input class="dc-bonus-input" type="number" step="any" placeholder="+0" data-bonus-key="pen" value="${penBonus !== 0 ? penBonus : ''}">
                    <span class="dc-penres-label">Res</span>
                    <input class="dc-bonus-input" type="number" step="any" placeholder="+0" data-bonus-key="res" value="${resBonus !== 0 ? resBonus : ''}">
                </div>
                <span class="dc-field${dis ? ' dc-disabled' : ''}" data-key="penRes" data-toggle-field="penRes" title="${dis ? 'Click to re-enable' : 'Click to disable'}">${DC_FIELDS.find(f => f.key === 'penRes').label}</span>
            </div>`;
        } else if (item.critRateToggle) {
            const dis = ctx.disabled.has('critRate');
            const bonus = ctx.bonus.critRate || 0;
            const titleMsg = dis
                ? 'Click to re-enable (reverts to per-hit isCrit check)\nCurrently: using CritRate×(CritDmg−1) as expected multiplier'
                : 'Click to disable per-hit crit check\nWill use CritRate×(CritDmg−1) as expected multiplier instead';
            html += `<div class="dc-field-wrap" data-key="critRate">
                <input class="dc-bonus-input" type="number" step="any" placeholder="+0" data-bonus-key="critRate" value="${bonus !== 0 ? bonus : ''}">
                <span class="dc-field${dis ? ' dc-disabled' : ''}" data-key="critRate" data-toggle-field="critRate" title="${titleMsg}">CritRate</span>
            </div>`;
        } else if (item.effDefDisplay) {
            const bonus = ctx.bonus.effectiveDef || 0;
            html += `<div class="dc-field-wrap" data-key="effectiveDef">
                <input class="dc-bonus-input" type="number" step="any" placeholder="+0" data-bonus-key="effectiveDef" value="${bonus !== 0 ? bonus : ''}" title="Adjust EffDEF — DEF multiplier recalculates live">
                <span class="dc-field dc-display-only" data-key="effectiveDef" title="Display only — adjust via bonus input to affect DEF multiplier">EffDEF</span>
            </div>`;
        } else {
            const fd = DC_FIELDS.find(f => f.key === item.key);
            const dis = ctx.disabled.has(item.key);
            const bonus = ctx.bonus[item.key] || 0;
            html += `<div class="dc-field-wrap" data-key="${item.key}">
                <input class="dc-bonus-input" type="number" step="any" placeholder="+0" data-bonus-key="${item.key}" value="${bonus !== 0 ? bonus : ''}">
                <span class="dc-field${dis ? ' dc-disabled' : ''}" data-key="${item.key}" data-toggle-field="${item.key}" title="${dis ? 'Click to re-enable' : 'Click to disable'}">${esc(fd ? fd.label : item.key)}</span>
            </div>`;
        }
    }
    html += `</div>`;
    bar.innerHTML = html;
}

// ─── Virtualized hit row rendering ────────────────────────────────────────────
function fillHeader(fvRow, resultCells, fields, calcDmg) {
    const fvs = hitFieldValues(fields, ctx.bonus);
    const cells = fvRow.querySelectorAll('.dc-field-cell');
    let ci = 0;
    for (const key of DISPLAY_ORDER) {
        const cell = cells[ci++];
        if (!cell) continue;
        const fv = fvs.find(f => f.key === key);
        const showBonus = ctx.bonus[key] || 0;
        const rawVal = fv ? fv.val : null;
        const skipBonusLabel = (key === 'effectiveDef' || key === 'defAmend');
        // Fixed bug: check numeric `showBonus >= 0` instead of string `fmtVal(...) >= 0`
        cell.innerHTML = (showBonus !== 0 && !skipBonusLabel)
            ? `${fmtVal(rawVal, key)} <span class="dc-bonus-label">(${showBonus >= 0 ? '+' : ''}${fmtVal(showBonus, key)})</span>`
            : fmtVal(rawVal, key);
        const isDisplayOnly = key === 'effectiveDef' || DC_FIELDS.find(f => f.key === key)?.display_only;
        cell.className = 'dc-field-cell'
            + (ctx.disabled.has(key) ? ' dc-disabled' : '')
            + (isDisplayOnly ? ' dc-display-only' : '');
        cell.dataset.key = key;
    }
    const [calcCell, gameCell, diffCell] = resultCells;
    if (calcCell) calcCell.innerHTML = `<span class="dc-calc">${Math.round(calcDmg).toLocaleString()}</span>`;
    if (gameCell) gameCell.innerHTML = `<span class="dc-game">${Number(fields.finalDamage).toLocaleString()}</span>`;
    if (diffCell) {
        const diffPct = fields.finalDamage > 0 ? ((calcDmg / fields.finalDamage - 1) * 100) : null;
        if (diffPct != null) {
            // Fixed bug: check `diffPct < 0` instead of `diffPct < 1`
            const cls = Math.abs(diffPct) < 0.05 ? 'dc-diff-close' : diffPct < 0 ? 'dc-diff-neg' : 'dc-diff-pos';
            diffCell.innerHTML = `<span class="${cls}">${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(1)}%</span>`;
        } else {
            diffCell.innerHTML = '';
        }
    }
}

function createEventDiv(ev, fi) {
    const oi = ev._origIndex;
    const isOpen = dcVL.openStates[oi] || false;
    const hc = ev.HitConfig || {};
    const dp = ev.DamageParams || {};

    const c = getRowCalc(oi);

    const attName = esc(ev.AttackerDisplay || ev.Attacker || '?');
    const skillStr = hitSkillStr(hc, esc);
    const baseMult = dp.skillPercentAmend != null ? ` [${(dp.skillPercentAmend / 10000).toFixed(2)}%]` : '';
    const snapAgeSec = ev.SnapshotAt ? (parseTimeToMs(ev.Time) - parseTimeToMs(ev.SnapshotAt)) / 1000 : null;
    const snapAge = snapAgeSec ? ` [${snapAgeSec.toFixed(3)}s ago]` : '';

    const div = document.createElement('div');
    div.className = 'event dc-event' + (isOpen ? ' open' : '');
    div.style.top = dcVL.topOf(fi) + 'px';
    div.dataset.origIndex = oi;
    div.dataset.filteredIndex = fi;

    const header = document.createElement('div');
    header.className = 'event-header dc-event-header';

    const topRow = document.createElement('div');
    topRow.className = 'dc-header-top';

    const leftDiv = document.createElement('div');
    leftDiv.className = 'dc-header-left';
    leftDiv.innerHTML = `<span class="dc-att-name">${attName}${skillStr}${baseMult}${snapAge}</span>`;
    topRow.appendChild(leftDiv);

    const fvRow = document.createElement('div');
    fvRow.className = 'dc-fields-row';
    for (let i = 0; i < DISPLAY_ORDER.length; i++) {
        const cell = document.createElement('div');
        cell.className = 'dc-field-cell';
        fvRow.appendChild(cell);
    }

    const calcCell = document.createElement('div');
    calcCell.className = 'dc-field-cell dc-result-cell';
    const gameCell = document.createElement('div');
    gameCell.className = 'dc-field-cell dc-game-cell';
    const diffCell = document.createElement('div');
    diffCell.className = 'dc-field-cell dc-diff-cell';

    const resultStack = document.createElement('div');
    resultStack.className = 'dc-result-stack';
    resultStack.appendChild(calcCell);
    resultStack.appendChild(gameCell);
    resultStack.appendChild(diffCell);

    if (c) {
        fillHeader(fvRow, [calcCell, gameCell, diffCell], c.f, c.d);
    } else if (dp.finalDamage != null) {
        gameCell.innerHTML = `<span class="dc-game">${Number(dp.finalDamage).toLocaleString()}</span>`;
    }

    const arrow = document.createElement('span');
    arrow.className = 'arrow';
    arrow.textContent = '▶';
    topRow.appendChild(arrow);

    header.appendChild(topRow);
    header.appendChild(fvRow);
    header.appendChild(resultStack);
    header.addEventListener('click', e => { e.stopPropagation(); dcVL.toggleEvent(oi); });

    const body = document.createElement('div');
    body.className = 'event-body';
    if (isOpen) body.innerHTML = buildEventBody(ev, dcVL.subOpenStates, body, () => dcVL.remeasureOpenRow(oi));

    div.appendChild(header);
    div.appendChild(body);
    return div;
}

function updateRow(el, ev) {
    const c = getRowCalc(ev._origIndex);
    if (!c) return;
    const fvRow = el.querySelector('.dc-fields-row');
    if (fvRow) {
        fillHeader(fvRow, [
            el.querySelector('.dc-result-cell'),
            el.querySelector('.dc-game-cell'),
            el.querySelector('.dc-diff-cell'),
        ], c.f, c.d);
    }
}

export function renderDmgCalcList(opts = {}) {
    if (!dcVL) return;
    const hits = getFilteredHits();
    if (opts.resetScroll) {
        dcVL.reset();
        if (dcContainer) dcContainer.scrollTop = 0;
    }
    if (opts.refiltered || dcVL.filtered !== hits) {
        dcVL.setFiltered(hits);
        dcVL.build(getAllEvents().length);
    }
    dcVL.render();
}

export function resetDmgCalcTab() {
    _rowCacheVer = '';
    _rowCalcCache.clear();
    _pendingRowOis.clear();
    if (dcVL) {
        dcVL.reset();
        dcVL.setFiltered([]);
        dcVL.render();
    }
}

function wbaJumpToHit() {
    const wba = uiState.totals?.wba;
    const hits = getFilteredHits();
    if (!wba || wba.bestFi == null || !dcVL || !dcContainer) return;
    const fi = wba.bestFi;
    if (fi < 0 || fi >= hits.length) return;
    dcContainer.scrollTop = Math.max(0, dcVL.topOf(fi) - 6);
    dcVL.render();
    const oi = hits[fi]?._origIndex;
    const el = oi != null ? dcContainer.querySelector(`.event[data-orig-index="${oi}"]`) : null;
    if (el) {
        el.classList.add('dc-wba-flash');
        setTimeout(() => el.classList.remove('dc-wba-flash'), 1500);
    }
}

export function initDmgCalcTab() {
    dcContainer = document.getElementById('dcScrollContainer');
    dcVL = new VirtList({
        est: 54,
        buffer: 15,
        container: dcContainer,
        content: document.getElementById('dcScrollContent'),
        spacer: document.getElementById('dcScrollSpacer'),
        buildBody: (ev, bodyEl, onLoaded) => buildEventBody(ev, dcVL.subOpenStates, bodyEl, onLoaded),
        createRow: createEventDiv,
        refreshRow: updateRow,
        subKeyPrefix: 'dc_',
        getEvent: getEventByOrigIndex,
    });
    setWbaJumpHandler(wbaJumpToHit);

    // Formula bar delegated events
    const bar = document.getElementById('dcFormulaBar');
    if (bar) {
        bar.addEventListener('click', e => {
            if (e.target.closest('.dc-bonus-input')) { e.stopPropagation(); return; }
            const fld = e.target.closest('[data-toggle-field]');
            if (fld) toggleField(fld.dataset.toggleField);
        });
        bar.addEventListener('change', e => {
            const inp = e.target.closest?.('[data-bonus-key]');
            if (inp) setBonus(inp.dataset.bonusKey, inp.value);
        });
    }
}
