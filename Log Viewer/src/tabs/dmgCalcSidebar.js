// ─── tabs/dmgCalcSidebar.js ───────────────────────────────────────────────────
// Right-hand calculation sidebar shared across all hit-based tabs:
//   - Totals + Compare snapshots
//   - Damage Share ring + per-character ledger
//   - Wide Blade Arc readout + Quick Toggles
//   - Effects panel with inline level steppers/inputs
//
// Bug fixes over legacy dmgCalc.ui.js:
//   - paintFieldToggleBtns honors enableStyle (fixes inverted label on
//     "Disable Env Amend").
//   - Effects panel sign check uses numeric `raw >= 0` instead of string `val >= 0`.
//   - Zero inline onclick=/onchange= attributes (100% delegated events).
//   - Zero full-log synchronous scans (all totals/deltas arrive from calcWorker).

import { esc, fmtVal } from '../core/utils.js';
import { effectAttrLabel, resolveActorKey, discNoteStatOf } from '../data/tables.js';
import { getOriginRecord } from '../data/recordEffects.js';
import { getCurrentHubLog, getAllEvents } from '../data/logLoader.js';
import { dcDiscLevelInfo, dcDiscPartInfo, dcGetLevelOverride } from '../engine/levelTables.js';
import { dcTalentOfEffect, dcTalentUnitOfSource, dcPlayerCharNames, dcCharSlotOrder } from '../engine/simulations.js';
import {
    ctx,
    uiState,
    getFilteredHits,
    getCollectedEffects,
    buildQuickToggleSpecs,
    toggleField,
    toggleChar,
    toggleGroupDisable,
    togglePotsMaxLvl6,
    togglePotsAllLvl6,
    toggleEffectRow,
    disableAllEffects,
    enableAllEffects,
    potIdOfEffect,
    potIsOff,
    talentIsOffNow,
    setTalentOff,
    changeSkillLevel,
    setSkillLevel,
    changeCharLevel,
    setCharLevel,
    setDiscCopies,
    setDiscHarmony,
    changeEffectLevel,
    setEffectLevel,
    addCompare,
    deleteCompare,
    renameCompare,
    requestCharDeltasNow,
} from '../state/calcStore.js';
import { charColor, charFillColor, resolveCharColors, setOnColorsResolved } from './analyticsTab.js';

let _onWbaJump = null;
export function setWbaJumpHandler(fn) { _onWbaJump = fn; }

function stripSidebarTitles() {
    const root = document.getElementById('sidebarDcStats');
    if (!root) return;
    root.querySelectorAll('[title]').forEach(el => el.removeAttribute('title'));
}

function fmtCompact(n) {
    const v = Math.abs(n);
    const units = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    for (const [unit, suffix] of units) {
        if (v >= unit) {
            const x = v / unit;
            const decimals = x >= 100 ? 0 : x >= 10 ? 1 : 2;
            const f = 10 ** decimals;
            const t = Math.floor(x * f) / f;
            const str = t.toFixed(decimals).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
            return (n < 0 ? '-' : '') + str + suffix;
        }
    }
    return String(Math.round(n));
}

function shareLabel(name) {
    const n = String(name || '');
    if (/^p:\d+$/.test(n)) return resolveActorKey(n) || n;
    return n || 'Unknown';
}

// ─── Totals + Compares ────────────────────────────────────────────────────────
export function renderSidebarTotals() {
    const el = document.getElementById('dcSidebarTotals');
    if (!el) return;
    const { totalCalc = 0, totalInGame = 0, durationSec = 0 } = uiState.totals || {};
    const dps = durationSec > 0 ? Math.floor(totalInGame / durationSec) : Math.floor(totalInGame);

    const overallDiff = totalInGame > 0 ? ((totalCalc / totalInGame) - 1) * 100 : null;
    const d1 = overallDiff != null
        ? `<span class="${Math.abs(overallDiff) < 0.05 ? 'dc-diff-close' : overallDiff < 0 ? 'dc-diff-neg' : 'dc-diff-pos'}" style="margin-left:4px">${overallDiff >= 0 ? '+' : ''}${overallDiff.toFixed(1)}%</span>`
        : '';
    const overallDiff2 = totalCalc > 0 ? ((totalInGame / totalCalc) - 1) * 100 : null;
    const d2 = overallDiff2 != null
        ? `<span class="${Math.abs(overallDiff2) < 0.05 ? 'dc-diff-close' : overallDiff2 < 0 ? 'dc-diff-neg' : 'dc-diff-pos'}" style="margin-left:4px">${overallDiff2 >= 0 ? '+' : ''}${overallDiff2.toFixed(1)}%</span>`
        : '';

    let compareRows = '';
    for (const c of uiState.compares) {
        const pct = c.value > 0 ? ((totalCalc / c.value) - 1) * 100 : null;
        const pctStr = pct != null
            ? ` <span class="${Math.abs(pct) < 0.05 ? 'dc-diff-close' : pct < 0 ? 'dc-diff-neg' : 'dc-diff-pos'}" style="margin-left:4px">${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%</span>`
            : '';
        compareRows +=
            `<span class="dc-compare-row">`
            + `<button class="dc-compare-del" data-cmp-del="${c.id}">✕</button>`
            + `<span class="dc-compare-name" id="dcCmpName${c.id}" data-cmp-rename="${c.id}">${esc(c.name)}</span>`
            + `: <strong>${Math.round(c.value).toLocaleString()}</strong>${pctStr}`
            + `</span>`;
    }
    const compareSep = uiState.compares.length ? `<span class="dc-compare-sep"></span>` : '';

    el.innerHTML = `
        <span style="display:flex;align-items:center;justify-content:space-between"><span>Total Calc: <strong>${Math.round(totalCalc).toLocaleString()}</strong>${d1}</span><button class="dc-compare-btn" data-cmp-add="1">Save to Compare</button></span>
        ${compareRows}
        ${compareSep}
        <span style="display:block">Total In-Game: <strong>${Math.round(totalInGame).toLocaleString()}</strong>${d2}</span>
        <span style="display:block">Time: <strong>${durationSec.toFixed(1)}s</strong></span>
        <span style="display:block">DPS: <strong>${dps.toLocaleString()}</strong></span>
    `;
    stripSidebarTitles();
}

function startCompareRename(id) {
    const c = uiState.compares.find(x => x.id === id);
    const el = document.getElementById('dcCmpName' + id);
    if (!c || !el) return;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = c.name;
    input.className = 'dc-compare-name-input';
    input.maxLength = 40;
    el.replaceWith(input);
    input.focus();
    input.select();
    const commit = () => {
        const v = input.value.trim();
        renameCompare(id, v || c.name);
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
        else if (e.key === 'Escape') {
            input.removeEventListener('blur', commit);
            renderSidebarTotals();
        }
    });
}

// ─── Damage Share ring + per-character ledger ─────────────────────────────────
let _colorsPending = false;
const _colorTried = new Set();

export function renderDamageShare() {
    const el = document.getElementById('dcDamageShare');
    if (!el) return;
    const totals = uiState.totals || {};
    const byChar = new Map(totals.byChar || []);
    const total = totals.totalCalc || 0;
    const known = dcPlayerCharNames(getFilteredHits());
    const names = [...new Set([...known, ...byChar.keys()])];

    if (!names.length) {
        el.innerHTML = '<div class="dc-share"><div class="dc-share-ledger dc-effects-empty">No damage yet.</div></div>';
        return;
    }

    const order = dcCharSlotOrder(ctx.originRecord || getOriginRecord(), {
        hubTeamOrder: getCurrentHubLog()?.team_order || null,
        events: getAllEvents(),
    });
    const rows = names
        .map(name => {
            const dmg = byChar.get(name) || 0;
            return { name, dmg, share: total > 0 ? dmg / total : 0 };
        })
        .sort((a, b) => {
            const oa = order.has(a.name) ? order.get(a.name) : Infinity;
            const ob = order.has(b.name) ? order.get(b.name) : Infinity;
            return oa !== ob ? oa - ob : b.dmg - a.dmg;
        });

    const dcD = uiState.charDeltas.ready ? uiState.charDeltas : null;
    const R = 16, C = 2 * Math.PI * R;
    let offset = 0;
    const segs = rows.slice(0, 5).map(r => {
        const len = r.share * C;
        const seg = `<circle cx="21" cy="21" r="${R}" fill="none" stroke="${charFillColor(r.name)}"`
            + ` stroke-width="5" stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}"`
            + ` stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 21 21)"></circle>`;
        offset += len;
        return seg;
    }).join('');

    const ledger = rows.map(r => {
        const off = ctx.charsDisabled.has(r.name);
        const delta = dcD ? (dcD.deltas[r.name] || 0) : 0;
        const pct = dcD && (dcD.baseTotal - delta) > 0
            ? ((dcD.baseTotal / (dcD.baseTotal - delta)) - 1) * 100 : null;
        const gain = (pct != null && r.share <= 0.85)
            ? `<span class="dc-share-gain">${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%</span>`
            : '<span class="dc-share-gain"></span>';
        return `<div class="dc-share-row${off ? ' disabled' : ''}">`
            + `<span class="dc-share-dot" style="background:${charFillColor(r.name)}"></span>`
            + `<span class="dc-share-nm">${esc(shareLabel(r.name))}</span>`
            + gain
            + `<span class="dc-share-pct">${(r.share * 100).toFixed(1)}%</span>`
            + `<button class="dc-char-btn${off ? ' on' : ''}" data-char="${esc(r.name)}">${off ? 'Enable' : 'Disable'}</button>`
            + `</div>`;
    }).join('');

    if (!_colorsPending) {
        const missing = rows.map(r => r.name).filter(n => !_colorTried.has(n) && charColor(n) === '#888888');
        if (missing.length) {
            for (const n of missing) _colorTried.add(n);
            _colorsPending = true;
            resolveCharColors(missing)
                .catch(() => {})
                .then(() => { _colorsPending = false; renderDamageShare(); });
        }
    }

    el.innerHTML = `<div class="dc-share">
        <div class="dc-share-ring">
            <svg viewBox="0 0 42 42" width="92" height="92">
                <circle cx="21" cy="21" r="${R}" fill="none" stroke="#232323" stroke-width="5"></circle>
                ${segs}
            </svg>
            <div class="dc-share-mid"><b>${fmtCompact(total)}</b></div>
        </div>
        <div class="dc-share-ledger">${ledger}</div>
    </div>`;
}

// ─── Quick Toggles & Wide Blade Arc ───────────────────────────────────────────
export function paintFieldToggleBtns() {
    const list = document.getElementById('dcCharsList');
    if (!list) return;
    for (const btn of list.querySelectorAll('button.dc-char-btn[data-field]')) {
        const key = btn.dataset.field;
        const on = ctx.disabled.has(key);
        const enableStyle = btn.dataset.enableStyle === '1';
        btn.classList.toggle('on', on);
        // Fixed bug: honor enableStyle so "Disable Env Amend" reads 'Enable' when disabled and 'Disable' when enabled
        btn.textContent = enableStyle ? (on ? 'Disable' : 'Enable') : (on ? 'Enable' : 'Disable');
    }
}

export function renderCharList() {
    const el = document.getElementById('dcCharsList');
    if (!el) return;
    renderDamageShare();

    const list = dcPlayerCharNames(getFilteredHits());
    if (!list.length) {
        el.innerHTML = '<div class="dc-effects-empty">No characters loaded.</div>';
        return;
    }

    const dcD = uiState.charDeltas.ready ? uiState.charDeltas : null;
    let html = '';

    const wba = uiState.totals?.wba || null;
    if (wba) {
        const valStr = fmtVal(wba.rawConv, 'dmgTypePct');
        const capStr = fmtVal(wba.cap, 'dmgTypePct');
        html += `<div class="dc-char-row dc-wba-row${wba.disabled ? ' disabled' : ''}" role="button">
            <span class="dc-char-name">Wide Blade Arc Value:</span>
            <span class="dc-wba-val">${valStr} / ${capStr}</span>
        </div>`;
    }

    const specs = buildQuickToggleSpecs();
    let prevSection = null;
    html += `<div class="dc-quick-sep"></div>`;
    for (const t of specs) {
        if (prevSection && prevSection !== t.section) {
            html += `<div class="dc-quick-sep"></div>`;
        }
        prevSection = t.section;

        let active = false;
        if (t.kind === 'field') active = ctx.disabled.has(t.fieldKey);
        else if (t.kind === 'potsMax') active = uiState.potsMaxLvl6.active;
        else if (t.kind === 'potsAll') active = uiState.potsAllLvl6.active;
        else if (t.kind === 'group') active = uiState.groupEffectKeys.has(t.groupKey);

        const strike = t.strikeWhenActive && active;
        const label = t.enableStyle ? (active ? 'Disable' : 'Enable') : (active ? 'Enable' : 'Disable');

        const qDelta = dcD && dcD.quick ? (dcD.quick[t.label] || 0) : 0;
        const qTotalIf = dcD ? dcD.baseTotal - qDelta : 0;
        const qpct = dcD && qTotalIf > 0 ? ((dcD.baseTotal / qTotalIf) - 1) * 100 : null;
        const qStr = `<span class="dc-quick-num">${qpct != null ? (qpct >= 0 ? '+' : '') + qpct.toFixed(1) + '%' : ''}</span>`;

        let btnAttrs = '';
        if (t.kind === 'group') btnAttrs = `data-group="${esc(t.groupKey)}"`;
        else if (t.kind === 'field') btnAttrs = `data-field="${esc(t.fieldKey)}" data-enable-style="${t.enableStyle ? '1' : '0'}"`;
        else if (t.kind === 'potsMax') btnAttrs = `data-pots="max"`;
        else if (t.kind === 'potsAll') btnAttrs = `data-pots="all"`;

        html += `<div class="dc-char-row${strike ? ' disabled' : ''}">
            ${qStr}
            <span class="dc-char-name">${esc(t.label)}</span>
            <span class="dc-char-spacer"></span>
            <button class="dc-char-btn${active ? ' on' : ''}" ${btnAttrs}>${label}</button>
        </div>`;
    }
    el.innerHTML = html;
    stripSidebarTitles();
}

// ─── Effects panel ────────────────────────────────────────────────────────────
function talentOrderedItems(groupEffects) {
    const byName = (a, b) => String(a.name).localeCompare(String(b.name));
    const src = groupEffects.length ? groupEffects[0].source : null;
    if (!dcTalentUnitOfSource(src)) return [...groupEffects].sort(byName).map(ef => ({ ef }));
    const talents = new Map();
    const plain = [];
    for (const ef of groupEffects) {
        const ti = dcTalentOfEffect(ef);
        if (!ti) { plain.push(ef); continue; }
        let b = talents.get(ti.index);
        if (!b) { b = { index: ti.index, title: ti.title || null, rows: [] }; talents.set(ti.index, b); }
        if (!b.title && ti.title) b.title = ti.title;
        b.rows.push(ef);
    }
    if (!talents.size) return [...groupEffects].sort(byName).map(ef => ({ ef }));
    const items = [];
    for (const b of [...talents.values()].sort((a, b) => a.index - b.index)) {
        items.push({ talent: b });
        b.rows.sort(byName).forEach(ef => items.push({ ef, nested: true }));
    }
    plain.sort(byName).forEach(ef => items.push({ ef }));
    return items;
}

function talentHeadHtml(b) {
    const unit = dcTalentUnitOfSource(b.rows.length ? b.rows[0].source : '') || '';
    const off = unit ? talentIsOffNow(unit, b.index) : false;
    const label = b.title ? `Talent ${b.index}: ${b.title}` : `Talent ${b.index}`;
    return `<div class="dc-talent-head${off ? ' disabled' : ''}"`
        + ` data-talent-unit="${esc(unit)}" data-talent-index="${b.index}" role="button">`
        + `<span class="dc-talent-name">${esc(label)}</span>`
        + `<span class="dc-talent-count">${b.rows.length}</span>`
        + `</div>`;
}

export function isEffectsLevelEditing() {
    const panel = document.getElementById('dcEffectsPanel');
    const a = document.activeElement;
    return !!a && !!a.classList && a.classList.contains('dc-lvl-input') && !!panel && panel.contains(a);
}

export function renderEffectsPanel() {
    const panel = document.getElementById('dcEffectsPanel');
    if (!panel) return;
    const effects = getCollectedEffects();

    let html = '';
    if (!effects.length) {
        html = `<div class="dc-effects-body"><span class="dc-effects-empty">No effects found in current filter.</span></div>`;
    } else {
        html = `<div class="dc-effects-body"><div class="dc-effects-rows">`;
        const groupMap = new Map();
        for (const ef of effects) {
            const gkey = `${ef.side}||${ef.source ?? 'Unknown'}`;
            if (!groupMap.has(gkey)) groupMap.set(gkey, []);
            groupMap.get(gkey).push(ef);
        }

        const renderGroup = (gkey, label, groupEffects) => {
            if (!groupEffects.length) return '';
            const isOpen = uiState.sourceOpenStates[gkey] === true;
            let g = `<div class="dc-source-toggle" data-gkey="${esc(gkey)}">
                <span class="dc-source-arrow">${isOpen ? '▾' : '▸'}</span><span>${esc(label)}</span>
                <span class="dc-source-count">${groupEffects.length}</span>
            </div>`;
            if (isOpen) {
                for (const item of talentOrderedItems(groupEffects)) {
                    if (item.talent) { g += talentHeadHtml(item.talent); continue; }
                    const ef = item.ef;
                    const nested = !!item.nested;
                    const disabled = ctx.effectsDisabled.has(ef.key);
                    let valStr;
                    if (ef.isPotentialsGroup) {
                        valStr = `${ef.count} hit${ef.count !== 1 ? 's' : ''}`;
                    } else if (ef.isPotRow) {
                        valStr = `+${ef.linkPotential.addLv} lv`;
                    } else if (ef.displayOnly) {
                        if (ef._noteAdd != null) {
                            const st = discNoteStatOf(ef);
                            const notes = `+${ef._noteAdd} note${ef._noteAdd !== 1 ? 's' : ''}`;
                            valStr = st ? `${st.attr ? st.attr + ' ' : ''}${st.val} | ${notes}` : notes;
                        } else {
                            valStr = `+${ef._skillAddLv || 0} lv`;
                        }
                    } else {
                        const override = dcGetLevelOverride(ctx, ef, ef.side);
                        const raw = override ? override.newValue : ef.value;
                        const overrideSubType = override ? override.newSubType : ef.subType;
                        const overrideAttrType = override ? override.newAttrType : ef.attrType;
                        const displayAttrLabel = overrideAttrType != null ? effectAttrLabel(overrideAttrType, overrideSubType, ef.effectType) : '';
                        const isSmall = raw != null && Math.abs(raw) < 15;
                        const val = raw != null ? (isSmall ? (raw * 100).toFixed(2) + '%' : String(raw)) : '?';
                        const countStr = ef.count > 1 ? ` ×${ef.count}` : '';
                        const overrideMarker = override ? ' *' : '';
                        // Fixed bug: check numeric `raw >= 0` instead of string `val >= 0`
                        const sign = (raw != null && raw >= 0) ? '+' : '';
                        valStr = `${displayAttrLabel} ${sign}${val}${countStr}${overrideMarker}`;
                    }

                    const discPart = (!ef.isPotentialsGroup && !ef.isPotRow && !ef.displayOnly)
                        ? dcDiscPartInfo(ctx, ef) : null;
                    const hasLevels = !discPart && !ef.isPotentialsGroup
                        && ef.allValueConfigIds && ef.allValueConfigIds.length > 1 && ef.currentLevelIdx >= 0;
                    let effectiveLevelIdx = ef.currentLevelIdx;
                    if (hasLevels) {
                        const effOverride = dcGetLevelOverride(ctx, ef, ef.side);
                        if (effOverride) {
                            const overriddenIdx = ef.allValueConfigIds.findIndex(v => v.valueConfigId === effOverride.newValueConfigId);
                            if (overriddenIdx >= 0) effectiveLevelIdx = overriddenIdx;
                            else if (ef.configId != null) {
                                const lo = ef.configId - (ef.configId % 1000);
                                const rel = effOverride.newValueConfigId > lo ? effOverride.newValueConfigId - lo : 0;
                                effectiveLevelIdx = rel > 0 ? Math.floor((rel % 100) / 10) - 1 : -1;
                            }
                        }
                    }
                    const maxLvl = hasLevels ? ef.allValueConfigIds.length - 1 : 0;

                    let levelBtns = '';
                    if (hasLevels) {
                        levelBtns = `
                            <button class="dc-lvl-btn${effectiveLevelIdx <= 0 ? ' dc-lvl-disabled' : ''}" data-dir="-1">−</button>
                            <span class="dc-lvl-indicator"><input class="dc-lvl-input" type="number" min="1" max="${maxLvl + 1}" step="1" value="${effectiveLevelIdx + 1}">/ ${maxLvl + 1}</span>
                            <button class="dc-lvl-btn${effectiveLevelIdx >= maxLvl ? ' dc-lvl-disabled' : ''}" data-dir="1">+</button>`;
                    } else if (discPart && !discPart.editable && discPart.lead) {
                        levelBtns = `<span class="dc-lvl-indicator is-disc is-static">off</span>`;
                    } else if (discPart && discPart.editable && discPart.lead) {
                        const lo = discPart.part === 'copies' ? 1 : 0;
                        const attrs = `data-disc="${discPart.idx}" data-part="${discPart.part}" data-dslot="${discPart.slot || 0}"`;
                        levelBtns = `
                            <button class="dc-lvl-btn${discPart.level <= lo ? ' dc-lvl-disabled' : ''}" ${attrs} data-dir="-1">−</button>
                            <span class="dc-lvl-indicator is-disc">${discPart.level}/${discPart.max}</span>
                            <button class="dc-lvl-btn${discPart.level >= discPart.max ? ' dc-lvl-disabled' : ''}" ${attrs} data-dir="1">+</button>`;
                    }

                    const potId = potIdOfEffect(ef);
                    const dim = disabled || (potId != null && potIsOff(potId));

                    g += `<div class="dc-effect-row${dim ? ' disabled' : ''}${nested ? ' is-nested' : ''}${discPart ? ' has-disc' : ''}" data-key="${esc(ef.key)}">
                        <span class="dc-effect-row-name">${esc(ef.name)}</span>
                        <span class="dc-effect-row-val">${valStr}</span>
                        <span class="dc-effect-row-lvl">${levelBtns}</span>
                    </div>`;
                }
            }
            return g;
        };

        for (const side of ['attacker', 'defender']) {
            const sideEntries = [...groupMap.entries()].filter(([k]) => k.startsWith(side + '||'));
            if (!sideEntries.length) continue;
            html += `<div class="dc-effects-side-header">${side === 'attacker' ? 'Attacker' : 'Defender'}</div>`;
            for (const [gkey, groupEffects] of sideEntries) {
                html += renderGroup(gkey, gkey.slice(side.length + 2), groupEffects);
            }
        }
        const potentialsEntries = [...groupMap.entries()].filter(([k]) => k.startsWith('potentials||'));
        if (potentialsEntries.length) {
            html += `<div class="dc-effects-side-header">Potentials</div>`;
            for (const [gkey, groupEffects] of potentialsEntries) {
                html += renderGroup(gkey, gkey.slice('potentials||'.length), groupEffects);
            }
        }
        html += `</div></div>`;
    }
    panel.innerHTML = html;
    stripSidebarTitles();
}

function stepDiscPart(idx, part, slot, dir) {
    const info = dcDiscLevelInfo(ctx, idx);
    if (!info) return;
    const cur = part === 'copies' ? info.copies : (info.harmony[(slot || 1) - 1]?.level ?? 0);
    const max = part === 'copies' ? info.copiesMax : (info.harmony[(slot || 1) - 1]?.max ?? 0);
    const next = Math.min(Math.max(cur + (dir > 0 ? 1 : -1), part === 'copies' ? 1 : 0), max);
    if (next === cur) return;
    if (part === 'copies') setDiscCopies(idx, next);
    else setDiscHarmony(idx, slot || 1, next);
}

// ─── Initialization & delegated event binding ─────────────────────────────────
export function initDmgCalcSidebar() {
    setOnColorsResolved(renderDamageShare);

    // Totals + Compares delegated clicks
    const totEl = document.getElementById('dcSidebarTotals');
    if (totEl) {
        totEl.addEventListener('click', e => {
            if (e.target.closest('[data-cmp-add]')) { addCompare(); return; }
            const del = e.target.closest('[data-cmp-del]');
            if (del) { deleteCompare(Number(del.dataset.cmpDel)); return; }
            const ren = e.target.closest('[data-cmp-rename]');
            if (ren) { startCompareRename(Number(ren.dataset.cmpRename)); }
        });
    }

    // Damage Share + Quick Toggles delegated clicks
    const onCharBoxClick = e => {
        if (e.target.closest('.dc-wba-row')) { if (_onWbaJump) _onWbaJump(); return; }
        const btn = e.target.closest('.dc-char-btn');
        if (!btn) return;
        if (btn.dataset.char) toggleChar(btn.dataset.char);
        else if (btn.dataset.group) toggleGroupDisable(btn.dataset.group);
        else if (btn.dataset.field) toggleField(btn.dataset.field);
        else if (btn.dataset.pots === 'max') togglePotsMaxLvl6();
        else if (btn.dataset.pots === 'all') togglePotsAllLvl6();
    };
    for (const id of ['dcCharsList', 'dcDamageShare']) {
        document.getElementById(id)?.addEventListener('click', onCharBoxClick);
    }

    // Calculate button + Enable All / Disable All buttons
    document.getElementById('dcCalcDeltasBtn')?.addEventListener('click', requestCharDeltasNow);
    document.getElementById('dcDisableAllBtn')?.addEventListener('click', disableAllEffects);
    document.getElementById('dcEnableAllBtn')?.addEventListener('click', enableAllEffects);

    // Effects panel delegated clicks & inline level edits
    const panelEl = document.getElementById('dcEffectsPanel');
    if (panelEl) {
        panelEl.addEventListener('click', e => {
            if (e.target.closest('.dc-lvl-input')) { e.stopPropagation(); return; }
            const lvlBtn = e.target.closest('.dc-lvl-btn');
            if (lvlBtn) {
                e.stopPropagation();
                if (lvlBtn.dataset.disc != null) {
                    stepDiscPart(Number(lvlBtn.dataset.disc), lvlBtn.dataset.part, Number(lvlBtn.dataset.dslot || 0), Number(lvlBtn.dataset.dir));
                } else if (lvlBtn.dataset.charid != null) {
                    if (lvlBtn.dataset.slot != null) changeSkillLevel(Number(lvlBtn.dataset.charid), Number(lvlBtn.dataset.slot), Number(lvlBtn.dataset.dir));
                    else if (lvlBtn.dataset.charlvl != null) changeCharLevel(Number(lvlBtn.dataset.charid), Number(lvlBtn.dataset.dir));
                } else {
                    const row = lvlBtn.closest('.dc-effect-row');
                    if (row && row.dataset.key) changeEffectLevel(row.dataset.key, Number(lvlBtn.dataset.dir));
                }
                return;
            }
            const thead = e.target.closest('.dc-talent-head');
            if (thead && thead.dataset.talentUnit != null) {
                const u = thead.dataset.talentUnit;
                const idx = Number(thead.dataset.talentIndex);
                setTalentOff(u, idx, !talentIsOffNow(u, idx));
                return;
            }
            const row = e.target.closest('.dc-effect-row');
            if (row && row.dataset.key !== undefined) { toggleEffectRow(row.dataset.key); return; }
            const sec = e.target.closest('.dc-source-toggle');
            if (sec && sec.dataset.gkey !== undefined) {
                uiState.sourceOpenStates[sec.dataset.gkey] = !uiState.sourceOpenStates[sec.dataset.gkey];
                renderEffectsPanel();
            }
        });

        panelEl.addEventListener('change', e => {
            const inp = e.target.closest?.('.dc-lvl-input');
            if (!inp || !panelEl.contains(inp)) return;
            if (inp.dataset.cancelled === '1') { renderEffectsPanel(); return; }
            const d = String(inp.value).match(/-?\d+/);
            const v = d ? parseInt(d[0], 10) : NaN;
            if (!Number.isFinite(v)) { renderEffectsPanel(); return; }
            if (inp.dataset.disc != null) {
                if (inp.dataset.part === 'copies') setDiscCopies(Number(inp.dataset.disc), v);
                else setDiscHarmony(Number(inp.dataset.disc), Number(inp.dataset.dslot || 1), v);
            } else if (inp.dataset.charid != null) {
                if (inp.dataset.slot != null) setSkillLevel(Number(inp.dataset.charid), Number(inp.dataset.slot), v);
                else if (inp.dataset.charlvl != null) setCharLevel(Number(inp.dataset.charid), v);
            } else {
                const row = inp.closest('.dc-effect-row');
                if (row && row.dataset.key) setEffectLevel(row.dataset.key, v);
            }
            if (panelEl.contains(inp)) renderEffectsPanel();
        });

        panelEl.addEventListener('keydown', e => {
            const inp = e.target.closest?.('.dc-lvl-input');
            if (!inp) return;
            e.stopPropagation();
            if (e.key === 'Enter') { e.preventDefault(); inp.blur(); }
            else if (e.key === 'Escape') { e.preventDefault(); inp.dataset.cancelled = '1'; inp.blur(); }
        });
    }
}
