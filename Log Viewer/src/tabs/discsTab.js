// ─── tabs/discsTab.js ─────────────────────────────────────────────────────────
// Discs comparison tab: strips ALL currently equipped discs to establish a
// clean no-disc baseline, then simulates every disc matching the main damage
// dealer's element on top of that baseline and renders Effect Impact-style
// disc cards ranked by total damage gain.

import { esc } from '../core/utils.js';
import { uiPrefBool, uiPrefSet } from '../core/prefs.js';
import { recDiscUrl, recDiscTag } from '../core/art.js';
import { effectAttrLabel, resolveRecordDiscName, discSimRawTables } from '../data/tables.js';
import { ELEMENTTYPE_ATTR_FIX, ELEMENTTYPE_ATTR_PERCENT_FIX } from '../engine/damage.js';
import { filterState } from '../state/filters.js';
import { getFilteredHits } from '../state/calcStore.js';
import { calcClient } from '../worker/calcClient.js';

// ─── State ────────────────────────────────────────────────────────────────────
let discsLastRes = null;
let _discsRenderSeq = 0;

let discsLevel = 90;
let discsCopies = 1;
let discsH1 = 1;
let discsH2 = 1;
let discsEventC6 = true;
let discsShopC6 = true;
let discsDuplicateC6 = false;
let discsFateCards = 0;
let discsBaseline = 'none';
let discsAddSlot = 'main';
let discsAddDiscId = '';
const discsAdded = new Map(); // added key -> { discId, slot }
const discsOverrides = {};
const discsOpenCards = new Set();
const discsOpenParts = new Set();

let discsShowCoverage = uiPrefBool('discs.showCoverage', false);
let discsShowUnitWord = uiPrefBool('discs.showUnitWord', false);

// ─── Formatting helpers (mirrors effectImpactTab.js) ──────────────────────────
const DISC_FLAT_ATTR_TYPES = new Set([1, 2, 3, 42, 44]);

function clampInt(raw, lo, hi, def) {
    const n = parseInt(raw, 10);
    if (Number.isNaN(n)) return def;
    return Math.max(lo, Math.min(hi, n));
}

function discsCatalog() {
    const raw = discSimRawTables.get('disc');
    if (!raw) return [];
    const out = [];
    for (const d of Object.values(raw)) {
        if (!d?.Id) continue;
        const id = Number(d.Id);
        if (!id) continue;
        const name = resolveRecordDiscName(id);
        if (!name || name === String(id)) continue;
        out.push({ id, name });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
}

function discsAddedKey(slot, discId) {
    return `added:${slot === 'support' ? 'support' : 'main'}:${Number(discId)}`;
}

function subTypeLabel(subType, effectType) {
    if (effectType === ELEMENTTYPE_ATTR_FIX || effectType === 54) return 'base';
    if (effectType === ELEMENTTYPE_ATTR_PERCENT_FIX || effectType === 58) return 'pct';
    if (subType === 1) return 'base';
    if (subType === 2) return 'pct';
    if (subType === 3) return 'abs';
    return '?';
}

function statCell(row) {
    const unitWord = row.isRecord
        ? (row.subType === 1 ? 'Origin' : subTypeLabel(row.subType, null))
        : subTypeLabel(row.subType, row.effectType);
    const attrLabel = effectAttrLabel(row.attrType, row.subType, row.effectType);
    const raw = row.value;
    const et = Number(row.effectType) || 0;
    const isElemOrDmgTypeFix = et === 52 || et === 53 || et === 54 || et === 55 || et === 60 || et === 61;
    const isElemOrDmgTypePct = et === 56 || et === 57 || et === 58 || et === 59 || et === 62 || et === 63;
    let isPct;
    if (row.isPercentStat != null) isPct = !!row.isPercentStat;
    else if (isElemOrDmgTypePct || (!isElemOrDmgTypeFix && Number(row.subType) === 2)) isPct = true;
    else if (DISC_FLAT_ATTR_TYPES.has(Number(row.attrType))) isPct = false;
    else isPct = raw != null && Math.abs(raw) < 15;
    const valStr = raw != null
        ? (isPct ? (raw * 100).toFixed(2) + '%' : String(Math.round(raw * 100) / 100))
        : '?';
    const sign = raw != null && raw > 0 ? '+' : '';
    const stacks = row.maxStacks || 1;
    return `${esc(attrLabel)} <b>${sign}${valStr}</b>`
        + (discsShowUnitWord && unitWord ? ` <span class="ei-unit">${esc(unitWord)}</span>` : '')
        + (stacks > 1 ? ` <span class="ei-stacks" title="Max stacks observed">×${stacks}</span>` : '');
}

// ─── Rendering ────────────────────────────────────────────────────────────────
export function renderDiscsView() {
    const panel = document.getElementById('discsPanel');
    if (!panel || !discsLastRes) return;

    const res = discsLastRes;
    const q = (filterState.discsSearchQuery || '').trim().toLowerCase();
    const discHay = d => [
        d.discName,
        d.element,
        ...(d.rows || []).map(r => r.name || ''),
    ].join(' ').toLowerCase();
    const filterList = arr => (q ? (arr || []).filter(d => discHay(d).includes(q)) : (arr || []));
    const mainList = filterList(res.mainDiscs ?? res.discs);
    const supportList = filterList(res.supportDiscs);

    const fPct = v => (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
    const cls = v => v > 0.5 ? 'ei-pos' : v < -0.5 ? 'ei-neg' : 'ei-neutral';

    const dealer = res.mainDealer || {};
    const dealerText = dealer.name
        ? `${dealer.name}${dealer.element ? ` (${dealer.element})` : ''}`
        : 'current team';

    const catalog = discsCatalog();
    const slotList = discsAddSlot === 'support' ? (res.supportDiscs || []) : (res.mainDiscs ?? res.discs ?? []);
    const presentIds = new Set(slotList.map(d => Number(d.discId)));
    const addable = catalog.filter(c => !presentIds.has(c.id));
    if (!addable.some(c => String(c.id) === discsAddDiscId)) {
        discsAddDiscId = addable.length ? String(addable[0].id) : '';
    }
    const addDisabled = !addable.length;
    const addOpts = addDisabled
        ? `<option value="">All discs added</option>`
        : addable.map(c => `<option value="${c.id}"${String(c.id) === discsAddDiscId ? ' selected' : ''}>${esc(c.name)}</option>`).join('');

    const baseOpts = [
        { value: 'none', label: 'No discs' },
        { value: 'f2p_bp', label: '2× Off-Elem + C6 F2P + 2× C1 BP' },
        { value: 'quad12_cataclysm', label: '4× C6 12% Elem + C6 Cataclysm' },
    ].map(o => `<option value="${o.value}"${discsBaseline === o.value ? ' selected' : ''}>${esc(o.label)}</option>`).join('');

    const baseSummary = res.baselineSummary || { label: 'no-disc baseline', detail: '' };
    const baseNoteTitle = baseSummary.detail ? ` title="${esc(baseSummary.detail)}"` : '';

    const toolbar = `<div class="rec-top discs-top">`
        + `<label class="discs-fld">Baseline <select class="discs-base-sel" data-disc-ctrl="baseline" title="Baseline discs equipped before testing each candidate">${baseOpts}</select></label>`
        + `<label class="discs-fld">Lv <input type="number" min="1" max="90" value="${discsLevel}" data-disc-ctrl="level"></label>`
        + `<label class="discs-fld">Copies <input type="number" min="1" max="6" value="${discsCopies}" data-disc-ctrl="copies"></label>`
        + `<label class="discs-fld">H1 <input type="number" min="0" max="5" value="${discsH1}" data-disc-ctrl="h1"></label>`
        + `<label class="discs-fld">H2 <input type="number" min="0" max="5" value="${discsH2}" data-disc-ctrl="h2"></label>`
        + `<label class="discs-fld" title="Destiny Card count (for Fate Card discs)">Cards <input type="number" min="0" max="20" value="${discsFateCards}" data-disc-ctrl="cards"></label>`
        + `<button type="button" class="rec-btn${discsEventC6 ? ' is-on' : ''}" data-disc-opt="eventC6">Event C6</button>`
        + `<button type="button" class="rec-btn${discsShopC6 ? ' is-on' : ''}" data-disc-opt="shopC6">Shop C6</button>`
        + `<button type="button" class="rec-btn${discsDuplicateC6 ? ' is-on' : ''}" data-disc-opt="duplicateC6">Duplicate C6</button>`
        + `<span class="discs-add">`
        + `<select class="discs-add-sel" data-disc-add="disc" title="Disc to add"${addDisabled ? ' disabled' : ''}>${addOpts}</select>`
        + `<select class="discs-add-slot" data-disc-add="slot" title="Slot"><option value="main"${discsAddSlot !== 'support' ? ' selected' : ''}>Main</option><option value="support"${discsAddSlot === 'support' ? ' selected' : ''}>Support</option></select>`
        + `<button type="button" class="rec-btn is-on" data-disc-add-action="add" title="Add this disc to the comparison list"${addDisabled ? ' disabled' : ''}>+ Add Disc</button>`
        + `</span>`
        + `<span class="rec-top-actions">`
        + `<button type="button" class="rec-btn${discsShowCoverage ? ' is-on' : ''}" data-disc-opt="coverage">Show Coverage</button>`
        + `<button type="button" class="rec-btn${discsShowUnitWord ? ' is-on' : ''}" data-disc-opt="unitWord">Show Base/Pct</button>`
        + `</span>`
        + `<span class="discs-base-note"${baseNoteTitle}>vs ${esc(baseSummary.label)} · ${esc(dealerText)}</span>`
        + `</div>`;

    const rowHtml = (r) => {
        const cov = discsShowCoverage ? `<span class="ei-ucov">${r.affectedHits}/${r.hitCount}</span>` : '';
        return `<div class="ei-urow is-flat${discsShowCoverage ? '' : ' no-cov'}">`
            + `<span class="ei-ugain ${cls(r.pctImpact)}">${fPct(r.pctImpact)}</span>`
            + `<span class="ei-uname">${esc(r.name)}</span>`
            + cov
            + `<span class="ei-ustat">${statCell(r)}</span>`
            + `</div>`;
    };

    const chevSvg = `<svg viewBox="0 0 16 16" fill="none"><path d="m6 3.5 4.5 4.5L6 12.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

    const discRowItem = (d, isSup) => {
        const art = `<img src="${recDiscUrl(d.discId)}" alt="" width="60" height="60" loading="lazy">`;
        const fbTag = recDiscTag(d.discId);

        const overrides = discsOverrides[d.key] || {};
        const control = (key, label, max) => `<label class="discs-card-ctrl${overrides[key] != null ? ' is-overridden' : ''}" title="Override ${label}; clear to use the default">${label} <input type="number" min="${key === 'copies' ? 1 : 0}" max="${max}" value="${d[key]}" data-disc-card="${esc(d.key)}" data-disc-part="${key}"></label>`;
        const chips = [control('copies', 'C', 6)];
        if (!isSup) chips.push(control('h1', 'H1', 5), control('h2', 'H2', 5));
        if (d.approxReasons?.length) chips.push(`<span class="ei-lvl-chip discs-approx-chip" title="Approximation: ${esc(d.approxReasons.join(', '))}">Approx</span>`);
        if (d.sanityWarning) {
            const w = d.sanityWarning;
            const relStr = Number.isFinite(w.relDiffPct) ? `${w.relDiffPct >= 0 ? '+' : ''}${w.relDiffPct.toFixed(2)}%` : '∞';
            const tip = `Real disc value (${fPct(w.truePct)}) is too far from calculated value (${fPct(w.calcPct)}, ${relStr}) at Lv${w.level} C${w.copies} H${w.h1}/${w.h2}. Please tell @morph about it.`;
            chips.push(`<span class="ei-lvl-chip discs-warn-chip" title="${esc(tip)}">Warning</span>`);
        }

        const rank = name => {
            const statMatch = /^Stat\s*(\d+)\b/i.exec(name);
            if (statMatch) return Number(statMatch[1]) <= 1 ? 0 : 1;
            if (/^Note\b/i.test(name) || /^Melody of\b/i.test(name)) return 5;
            if (/^Melody\b/i.test(name)) return 2;
            if (/^Harmony\s*1\b/i.test(name)) return 3;
            if (/^Harmony\s*2\b/i.test(name)) return 4;
            return 6;
        };
        const ordered = [...(d.rows || [])].sort((a, b) => rank(a.name) - rank(b.name) || b.pctImpact - a.pctImpact);
        const groups = [];
        for (const row of ordered) {
            const rowRank = rank(row.name);
            const last = groups[groups.length - 1];
            if (last && last.rank === rowRank) last.rows.push(row);
            else groups.push({ rank: rowRank, rows: [row] });
        }
        const fold = group => {
            const label = group.rows[0].name;
            const part = group.rank === 2 ? 'Melody' : group.rank === 3 ? 'Harmony 1' : 'Harmony 2';
            const key = `${d.key}|${label}`;
            const open = discsOpenParts.has(key);
            const total = d.partPcts?.[part] ?? group.rows.reduce((sum, r) => sum + r.pctImpact, 0);
            const top = group.rows[0];
            const covHits = group.rows.reduce((max, r) => Math.max(max, r.affectedHits || 0), 0);
            const children = group.rows.map(r => {
                if (r.name.trim().toLowerCase() !== label.trim().toLowerCase()) return rowHtml(r);
                return `<div class="ei-urow is-flat ei-fold-child">`
                    + `<span class="ei-ugain ${cls(r.pctImpact)}">${fPct(r.pctImpact)}</span>`
                    + (discsShowCoverage ? `<span class="ei-ucov">${r.affectedHits}/${r.hitCount}</span>` : '')
                    + `<span class="ei-uname">${statCell(r)}</span></div>`;
            }).join('');
            return `<div class="ei-talent${open ? ' is-open' : ''}" data-disc-fold="${esc(key)}">`
                + `<button type="button" class="ei-urow is-flat ei-talent-head${discsShowCoverage ? '' : ' no-cov'}" title="${esc(label)}" aria-expanded="${open ? 'true' : 'false'}">`
                + `<span class="ei-talent-chev" aria-hidden="true">${chevSvg}</span>`
                + `<span class="ei-ugain ${cls(total)}">${fPct(total)}</span>`
                + `<span class="ei-uname">${esc(label)}</span>`
                + (discsShowCoverage ? `<span class="ei-ucov">${covHits}/${top.hitCount || 0}</span>` : '')
                + `<span class="ei-ustat">${statCell(top)}</span></button>`
                + `<div class="ei-talent-body">${children}</div></div>`;
        };
        const bodyHtml = groups.map(group => group.rows.length > 1 && group.rank >= 2 && group.rank <= 4
            ? fold(group) : group.rows.map(rowHtml).join('')).join('') || `<div class="ei-uempty">No damage-affecting stats active</div>`;

        const isOpen = discsOpenCards.has(d.key);
        return `<section class="ei-card ei-disc-card discs-row${isOpen ? ' is-open' : ''}" data-disc-key="${esc(d.key)}">`
            + `<header class="rec-col-head discs-row-head" role="button" tabindex="0" aria-expanded="${isOpen ? 'true' : 'false'}">`
            + `<span class="rec-portrait">${art}<span class="rec-portrait-fb" aria-hidden="true">${esc(fbTag)}</span></span>`
            + `<span class="rec-col-id">`
            + `<span class="rec-col-name"><span class="rec-col-name-t">${esc(d.discName)}</span></span>`
            + `<span class="ei-disc-lvls">${chips.join('')}</span>`
            + `</span>`
            + `<span class="ei-disc-sum ${cls(d.deltaPct)}">${fPct(d.deltaPct)}</span>`
            + (d.added ? `<button type="button" class="discs-remove-btn" data-disc-remove="${esc(d.key)}" title="Remove added disc" aria-label="Remove added disc">×</button>` : '')
            + `<span class="discs-row-chev" aria-hidden="true">${chevSvg}</span>`
            + `</header>`
            + `<div class="ei-fam discs-row-body">${bodyHtml}</div>`
            + `</section>`;
    };

    const hasAnyRaw = (res.mainDiscs?.length || res.supportDiscs?.length || res.discs?.length);
    let body = '';
    if (!res.totalHits || !res.noDiscBaseDmg || !hasAnyRaw) {
        let msg = 'No disc data matched the current element/team.';
        if (!res.totalHits) msg = 'No player hits in the current Dmg Calc filter.';
        else if (!res.noDiscBaseDmg) msg = 'No baseline damage to compare discs against.';
        body = `<div class="ei-uempty">${esc(msg)}</div>`;
    } else if (!mainList.length && !supportList.length) {
        body = `<div class="ei-uempty">No discs match the current filter.</div>`;
    } else {
        const renderCol = (title, list, isSup) => `<div class="discs-col">`
            + `<div class="discs-col-head">${esc(title)}</div>`
            + `<div class="discs-list">${list.length ? list.map(d => discRowItem(d, isSup)).join('') : `<div class="ei-uempty">No discs match the current filter.</div>`}</div>`
            + `</div>`;
        body = `<div class="discs-cols">`
            + renderCol('Main Discs', mainList, false)
            + renderCol('Support Discs', supportList, true)
            + `</div>`;
    }

    panel.innerHTML = `<div class="ei-cards">${toolbar}${body}</div>`;
}

// ─── Worker-driven refresh ────────────────────────────────────────────────────
export async function renderDiscsTab() {
    const panel = document.getElementById('discsPanel');
    if (!panel || !panel.classList.contains('visible')) return;
    if (!getFilteredHits().length) {
        _discsRenderSeq++;
        calcClient.cancelChannel('discs');
        discsLastRes = null;
        panel.innerHTML = `<div class="ei-empty">No filtered hits in Dmg Calc. Load a log and switch to Discs.</div>`;
        return;
    }

    const seq = ++_discsRenderSeq;
    const existing = panel.querySelector('.ei-cards');
    if (existing) existing.classList.add('dc-updating');
    else panel.innerHTML = `<div class="ei-loading">Simulating discs…</div>`;

    let res;
    try {
        res = await calcClient.computeDiscsTab({
            level: discsLevel,
            copies: discsCopies,
            h1: discsH1,
            h2: discsH2,
            fateCardCount: discsFateCards,
            baseline: discsBaseline,
            eventC6: discsEventC6, shopC6: discsShopC6, duplicateC6: discsDuplicateC6,
            addedDiscs: [...discsAdded.values()],
            overrides: discsOverrides,
        });
    } catch (err) {
        console.error('[discsTab]', err);
        if (seq === _discsRenderSeq && panel.classList.contains('visible')) {
            discsLastRes = null;
            panel.innerHTML = `<div class="ei-empty">Failed to simulate discs: ${esc(err?.message || String(err))}</div>`;
        }
        return;
    }
    if (!res || seq !== _discsRenderSeq || !panel.classList.contains('visible')) return;

    const validKeys = new Set([
        ...(res.mainDiscs || []).map(d => d.key),
        ...(res.supportDiscs || []).map(d => d.key),
    ]);
    for (const k of Object.keys(discsOverrides)) {
        if (!validKeys.has(k)) delete discsOverrides[k];
    }
    for (const k of [...discsAdded.keys()]) {
        if (!validKeys.has(k)) {
            discsAdded.delete(k);
            delete discsOverrides[k];
        }
    }
    discsLastRes = res;
    renderDiscsView();
}

export function abortDiscsTab() {
    _discsRenderSeq++;
    calcClient.cancelChannel('discs');
}

export function resetDiscsTab() {
    abortDiscsTab();
    discsLastRes = null;
    discsLevel = 90;
    discsCopies = 1;
    discsH1 = 1;
    discsH2 = 1;
    discsEventC6 = true;
    discsShopC6 = true;
    discsDuplicateC6 = false;
    discsFateCards = 0;
    discsBaseline = 'none';
    discsAddSlot = 'main';
    discsAddDiscId = '';
    discsAdded.clear();
    discsOpenCards.clear();
    discsOpenParts.clear();
    for (const k of Object.keys(discsOverrides)) delete discsOverrides[k];
    const panel = document.getElementById('discsPanel');
    if (panel) panel.innerHTML = `<div class="ei-empty">No filtered hits in Dmg Calc. Load a log and switch to Discs.</div>`;
}

// ─── Initialization & delegated listeners ─────────────────────────────────────
export function initDiscsTab() {
    const panel = document.getElementById('discsPanel');
    if (!panel) return;

    const toggleDiscRow = (row, head) => {
        const key = row.dataset.discKey;
        const open = !row.classList.contains('is-open');
        row.classList.toggle('is-open', open);
        head.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) discsOpenCards.add(key); else discsOpenCards.delete(key);
    };

    panel.addEventListener('click', e => {
        const removeBtn = e.target.closest('[data-disc-remove]');
        if (removeBtn) {
            const key = removeBtn.dataset.discRemove;
            if (discsAdded.delete(key)) {
                delete discsOverrides[key];
                discsOpenCards.delete(key);
                for (const k of [...discsOpenParts]) if (k.startsWith(key + '|')) discsOpenParts.delete(k);
                if (discsLastRes) {
                    discsLastRes.mainDiscs = (discsLastRes.mainDiscs || []).filter(d => d.key !== key);
                    discsLastRes.supportDiscs = (discsLastRes.supportDiscs || []).filter(d => d.key !== key);
                    discsLastRes.discs = discsLastRes.mainDiscs;
                    renderDiscsView();
                }
            }
            return;
        }
        const addBtn = e.target.closest('[data-disc-add-action="add"]');
        if (addBtn) {
            const sel = panel.querySelector('[data-disc-add="disc"]');
            const id = Number(sel?.value || discsAddDiscId);
            if (id) {
                const slot = discsAddSlot === 'support' ? 'support' : 'main';
                const key = discsAddedKey(slot, id);
                if (!discsAdded.has(key)) {
                    discsAdded.set(key, { discId: id, slot });
                    discsAddDiscId = '';
                    renderDiscsTab();
                }
            }
            return;
        }
        if (e.target.closest('.discs-card-ctrl')) return;
        const rowHead = e.target.closest('.discs-row-head');
        if (rowHead) {
            const row = rowHead.closest('.discs-row');
            if (row) toggleDiscRow(row, rowHead);
            return;
        }
        const head = e.target.closest('.ei-talent-head');
        const fold = head?.closest('[data-disc-fold]');
        if (fold) {
            const open = !fold.classList.contains('is-open');
            fold.classList.toggle('is-open', open);
            head.setAttribute('aria-expanded', open ? 'true' : 'false');
            if (open) discsOpenParts.add(fold.dataset.discFold); else discsOpenParts.delete(fold.dataset.discFold);
            return;
        }
        const opt = e.target.closest('[data-disc-opt]');
        if (opt) {
            const k = opt.dataset.discOpt;
            if (k === 'coverage') { discsShowCoverage = !discsShowCoverage; uiPrefSet('discs.showCoverage', discsShowCoverage); }
            else if (k === 'unitWord') { discsShowUnitWord = !discsShowUnitWord; uiPrefSet('discs.showUnitWord', discsShowUnitWord); }
            else if (k === 'eventC6') { discsEventC6 = !discsEventC6; if (discsLastRes) renderDiscsView(); renderDiscsTab(); return; }
            else if (k === 'shopC6') { discsShopC6 = !discsShopC6; if (discsLastRes) renderDiscsView(); renderDiscsTab(); return; }
            else if (k === 'duplicateC6') { discsDuplicateC6 = !discsDuplicateC6; if (discsLastRes) renderDiscsView(); renderDiscsTab(); return; }
            renderDiscsView();
        }
    });

    panel.addEventListener('change', e => {
        const addDiscSel = e.target.closest('[data-disc-add="disc"]');
        if (addDiscSel) {
            discsAddDiscId = addDiscSel.value;
            return;
        }
        const addSlotSel = e.target.closest('[data-disc-add="slot"]');
        if (addSlotSel) {
            discsAddSlot = addSlotSel.value === 'support' ? 'support' : 'main';
            discsAddDiscId = '';
            if (discsLastRes) renderDiscsView();
            return;
        }
        const card = e.target.closest('[data-disc-card]');
        if (card) {
            const key = card.dataset.discCard, part = card.dataset.discPart;
            const obj = discsOverrides[key] ||= {};
            if (card.value.trim() === '') delete obj[part];
            else obj[part] = clampInt(card.value, part === 'copies' ? 1 : 0, part === 'copies' ? 6 : 5, part === 'copies' ? 1 : 0);
            if (!Object.keys(obj).length) delete discsOverrides[key];
            renderDiscsTab();
            return;
        }
        const el = e.target.closest('[data-disc-ctrl]');
        if (!el) return;
        const k = el.dataset.discCtrl;
        if (k === 'baseline') discsBaseline = (el.value === 'f2p_bp' || el.value === 'quad12_cataclysm') ? el.value : 'none';
        else if (k === 'level') discsLevel = clampInt(el.value, 1, 90, 90);
        else if (k === 'copies') discsCopies = clampInt(el.value, 1, 6, 1);
        else if (k === 'h1') discsH1 = clampInt(el.value, 0, 5, 0);
        else if (k === 'h2') discsH2 = clampInt(el.value, 0, 5, 0);
        else if (k === 'cards') discsFateCards = clampInt(el.value, 0, 20, 0);
        if (discsLastRes) renderDiscsView();
        renderDiscsTab();
    });

    panel.addEventListener('keydown', e => {
        if (e.key === 'Enter' && e.target.matches('input[type=number]')) {
            e.target.blur();
            return;
        }
        if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.discs-row-head')) {
            e.preventDefault();
            const row = e.target.closest('.discs-row');
            if (row) toggleDiscRow(row, e.target);
        }
    });

    panel.addEventListener('error', e => {
        const img = e.target;
        if (img && img.tagName === 'IMG') img.classList.add('is-failed');
    }, true);
}
