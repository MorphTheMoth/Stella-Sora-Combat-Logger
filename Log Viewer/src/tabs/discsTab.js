// ─── tabs/discsTab.js ─────────────────────────────────────────────────────────
// Discs comparison tab: strips ALL currently equipped discs to establish a
// clean no-disc baseline, then simulates every disc matching the main damage
// dealer's element on top of that baseline and renders Effect Impact-style
// disc cards ranked by total damage gain.

import { esc } from '../core/utils.js';
import { uiPrefBool, uiPrefSet } from '../core/prefs.js';
import { recDiscUrl, recDiscTag } from '../core/art.js';
import { effectAttrLabel } from '../data/tables.js';
import { ELEMENTTYPE_ATTR_FIX, ELEMENTTYPE_ATTR_PERCENT_FIX } from '../engine/damage.js';
import { filterState } from '../state/filters.js';
import { getFilteredHits } from '../state/calcStore.js';
import { calcClient } from '../worker/calcClient.js';

// ─── State ────────────────────────────────────────────────────────────────────
let discsLastRes = null;
let _discsRenderSeq = 0;

let discsSlot = 'main';
let discsLevel = 90;
let discsCopies = 1;
let discsH1 = 1;
let discsH2 = 1;
let discsEventC6 = true;
let discsShopC6 = true;
let discsDuplicateC6 = false;
const discsOverrides = {};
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
    const list = q
        ? (res.discs || []).filter(d => discHay(d).includes(q))
        : (res.discs || []);

    const fPct = v => (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
    const cls = v => v > 0.5 ? 'ei-pos' : v < -0.5 ? 'ei-neg' : 'ei-neutral';

    const isSup = discsSlot === 'support';
    const dealer = res.mainDealer || {};
    const dealerText = dealer.name
        ? `${dealer.name}${dealer.element ? ` (${dealer.element})` : ''}`
        : 'current team';

    const toolbar = `<div class="rec-top discs-top">`
        + `<span class="ec-seg" role="group" aria-label="Disc slot">`
        + `<button type="button" class="rec-btn${!isSup ? ' is-on' : ''}" data-disc-slot="main">Main</button>`
        + `<button type="button" class="rec-btn${isSup ? ' is-on' : ''}" data-disc-slot="support">Support</button>`
        + `</span>`
        + `<label class="discs-fld">Lv <input type="number" min="1" max="90" value="${discsLevel}" data-disc-ctrl="level"></label>`
        + `<label class="discs-fld">Copies <input type="number" min="1" max="6" value="${discsCopies}" data-disc-ctrl="copies"></label>`
        + `<label class="discs-fld${isSup ? ' is-dim' : ''}">H1 <input type="number" min="0" max="5" value="${discsH1}" data-disc-ctrl="h1"${isSup ? ' disabled' : ''}></label>`
        + `<label class="discs-fld${isSup ? ' is-dim' : ''}">H2 <input type="number" min="0" max="5" value="${discsH2}" data-disc-ctrl="h2"${isSup ? ' disabled' : ''}></label>`
        + `<button type="button" class="rec-btn${discsEventC6 ? ' is-on' : ''}" data-disc-opt="eventC6">Event C6</button>`
        + `<button type="button" class="rec-btn${discsShopC6 ? ' is-on' : ''}" data-disc-opt="shopC6">Shop C6</button>`
        + `<button type="button" class="rec-btn${discsDuplicateC6 ? ' is-on' : ''}" data-disc-opt="duplicateC6">Duplicate C6</button>`
        + `<span class="rec-top-actions">`
        + `<button type="button" class="rec-btn${discsShowCoverage ? ' is-on' : ''}" data-disc-opt="coverage">Show Coverage</button>`
        + `<button type="button" class="rec-btn${discsShowUnitWord ? ' is-on' : ''}" data-disc-opt="unitWord">Show Base/Pct</button>`
        + `</span>`
        + `<span class="discs-base-note">vs no-disc baseline · ${esc(dealerText)}</span>`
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

    const discCardItem = (d) => {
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
                + `<span class="ei-talent-chev" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"><path d="m6 3.5 4.5 4.5L6 12.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`
                + `<span class="ei-ugain ${cls(total)}">${fPct(total)}</span>`
                + `<span class="ei-uname">${esc(label)}</span>`
                + (discsShowCoverage ? `<span class="ei-ucov">${covHits}/${top.hitCount || 0}</span>` : '')
                + `<span class="ei-ustat">${statCell(top)}</span></button>`
                + `<div class="ei-talent-body">${children}</div></div>`;
        };
        const bodyHtml = groups.map(group => group.rows.length > 1 && group.rank >= 2 && group.rank <= 4
            ? fold(group) : group.rows.map(rowHtml).join('')).join('') || `<div class="ei-uempty">No damage-affecting stats active</div>`;

        const html = `<section class="ei-card ei-disc-card">`
            + `<header class="rec-col-head">`
            + `<span class="rec-portrait">${art}<span class="rec-portrait-fb" aria-hidden="true">${esc(fbTag)}</span></span>`
            + `<span class="rec-col-id">`
            + `<span class="rec-col-name"><span class="rec-col-name-t">${esc(d.discName)}</span></span>`
            + `<span class="ei-disc-lvls">${chips.join('')}</span>`
            + `</span>`
            + `<span class="ei-disc-sum ${cls(d.deltaPct)}">${fPct(d.deltaPct)}</span>`
            + `</header>`
            + `<div class="ei-fam">${bodyHtml}</div>`
            + `</section>`;

        return { html };
    };

    let body = '';
    if (!list.length) {
        let msg = 'No discs match the current filter.';
        if (!res.totalHits) msg = 'No player hits in the current Dmg Calc filter.';
        else if (!res.noDiscBaseDmg) msg = 'No baseline damage to compare discs against.';
        else if (!res.discs?.length) msg = 'No disc data matched the current element/team.';
        body = `<div class="ei-uempty">${esc(msg)}</div>`;
    } else {
        body = `<div class="discs-grid">${list.map(discCardItem).map(item => item.html).join('')}</div>`;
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
    else panel.innerHTML = `<div class="ei-loading">Simulating discs against no-disc baseline…</div>`;

    let res;
    try {
        res = await calcClient.computeDiscsTab({
            slot: discsSlot,
            level: discsLevel,
            copies: discsCopies,
            h1: discsH1,
            h2: discsH2,
            eventC6: discsEventC6, shopC6: discsShopC6, duplicateC6: discsDuplicateC6,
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

    // Prune stale overrides only within the active slot so switching between
    // main and support slots preserves the other slot's overrides.
    if (res.discs) {
        const slotPrefix = `${discsSlot}:`;
        const validKeys = new Set(res.discs.map(d => d.key));
        for (const k of Object.keys(discsOverrides)) {
            if (k.startsWith(slotPrefix) && !validKeys.has(k)) delete discsOverrides[k];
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
    discsSlot = 'main';
    discsLevel = 90;
    discsCopies = 1;
    discsH1 = 1;
    discsH2 = 1;
    discsEventC6 = true;
    discsShopC6 = true;
    discsDuplicateC6 = false;
    discsOpenParts.clear();
    for (const k of Object.keys(discsOverrides)) delete discsOverrides[k];
    const panel = document.getElementById('discsPanel');
    if (panel) panel.innerHTML = `<div class="ei-empty">No filtered hits in Dmg Calc. Load a log and switch to Discs.</div>`;
}

// ─── Initialization & delegated listeners ─────────────────────────────────────
export function initDiscsTab() {
    const panel = document.getElementById('discsPanel');
    if (!panel) return;

    panel.addEventListener('click', e => {
        const slotBtn = e.target.closest('[data-disc-slot]');
        if (slotBtn) {
            const next = slotBtn.dataset.discSlot === 'support' ? 'support' : 'main';
            if (next !== discsSlot) {
                discsSlot = next;
                if (discsLastRes) renderDiscsView();
                renderDiscsTab();
            }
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
        if (k === 'level') discsLevel = clampInt(el.value, 1, 90, 90);
        else if (k === 'copies') discsCopies = clampInt(el.value, 1, 6, 1);
        else if (k === 'h1') discsH1 = clampInt(el.value, 0, 5, 0);
        else if (k === 'h2') discsH2 = clampInt(el.value, 0, 5, 0);
        if (discsLastRes) renderDiscsView();
        renderDiscsTab();
    });

    panel.addEventListener('keydown', e => {
        if (e.key === 'Enter' && e.target.matches('input[type=number]')) e.target.blur();
    });

    panel.addEventListener('error', e => {
        const img = e.target;
        if (img && img.tagName === 'IMG') img.classList.add('is-failed');
    }, true);
}
