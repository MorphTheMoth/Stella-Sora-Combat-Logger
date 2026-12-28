// ─── tabs/effectImpactTab.js ──────────────────────────────────────────────────
// Effect Impact tab: displays per-unit, per-disc, and team-wide effect impact
// cards, folding talents, multi-row potentials, and multi-row disc parts.
//
// All impact math (per-effect deltas, disc whole-impact %, talent/potential/
// disc-part fold %) is computed off the main thread in calcWorker.js.
//
// Bug fixes over legacy effectImpact.js:
//   - Fixes "→ Lv.0" tooltip when overriddenIdx === -1 (potential ladder fallback).
//   - Removed dead eiSortCol/eiSortDir/eiSetSort/eiResolveEffectDelta/eiPatchStats.
//   - Resets EI filter/fold state cleanly on log swap.

import { esc } from '../core/utils.js';
import { uiPrefBool, uiPrefSet } from '../core/prefs.js';
import {
    REC_ELEM_TINT, recHeadUrl, recPotUrl, recDiscUrl, recInitials, recDiscTag,
} from '../core/art.js';
import {
    charMeta, potentialNameById, effectAttrLabel, resolveActorKey,
    resolveRecordDiscName, discNoteStatOf, discSimRawTables,
} from '../data/tables.js';
import { getOriginRecord } from '../data/recordEffects.js';
import {
    dcNoteEffectiveLevel, dcDiscLevelInfo, dcDiscPartInfo, dcGetLevelOverride,
} from '../engine/levelTables.js';
import { ELEMENTTYPE_ATTR_FIX, ELEMENTTYPE_ATTR_PERCENT_FIX } from '../engine/damage.js';
import { dcTalentOfEffect } from '../engine/simulations.js';
import { eiUnitOf, eiSubOf, eiTalentRowName } from '../engine/effectImpact.js';
import { filterState } from '../state/filters.js';
import {
    ctx,
    getFilteredHits,
    getCollectedEffects,
    serializeGroupKeys,
} from '../state/calcStore.js';
import { calcClient } from '../worker/calcClient.js';

// ─── State ────────────────────────────────────────────────────────────────────
let eiLastData = [];
let eiDiscWholePcts = {};
let eiGroupPcts = {};
let _eiRenderSeq = 0;

// Hypothetical (unequipped) disc simulator UI state
let eiHypoDiscId = '';
let eiHypoSlot = 'main';
let eiHypoLevel = 90;
let eiHypoCopies = 1;
let eiHypoH1 = 5;
let eiHypoH2 = 5;
let eiHypoFateCards = 0;
let eiHypoResult = null;
let eiHypoBusy = false;
let _eiHypoSeq = 0;

function eiHypoDiscCatalog(rec) {
    const raw = discSimRawTables.get('disc');
    if (!raw) return [];
    const equipped = new Set((rec?.discStats || []).map(d => String(d.id)));
    const out = [];
    for (const d of Object.values(raw)) {
        if (!d?.Id) continue;
        const id = String(d.Id);
        const name = resolveRecordDiscName(d.Id);
        if (!name || name === id) continue;
        out.push({ id, name, equipped: equipped.has(id) });
    }
    out.sort((a, b) => Number(a.equipped) - Number(b.equipped) || a.name.localeCompare(b.name));
    return out;
}

function eiHypoDiscHtml(rec) {
    const catalog = eiHypoDiscCatalog(rec);
    if (!catalog.length) return '';
    if (!eiHypoDiscId || !catalog.some(c => c.id === eiHypoDiscId)) {
        eiHypoDiscId = catalog[0].id;
    }
    const opts = catalog.map(c =>
        `<option value="${esc(c.id)}"${c.id === eiHypoDiscId ? ' selected' : ''}>${esc(c.name)}${c.equipped ? ' (equipped)' : ''}</option>`
    ).join('');
    const fmtPct = v => {
        if (v == null || !Number.isFinite(v)) return '-';
        if (Math.abs(v) < 0.005) return '0.00%';
        return (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
    };
    const fmtDmg = v => (v >= 0 ? '+' : '') + Math.round(v).toLocaleString();
    let resHtml = '';
    if (eiHypoBusy) {
        resHtml = `<div class="ei-hypo-res is-busy">Simulating disc replay…</div>`;
    } else if (eiHypoResult) {
        const r = eiHypoResult;
        const gCls = r.deltaPct > 0.005 ? 'is-pos' : r.deltaPct < -0.005 ? 'is-neg' : 'is-zero';
        const approx = (r.approxReasons && r.approxReasons.length)
            ? `<span class="ei-hypo-approx" title="This log lacks some native CombatEvent triggers; approximated from hits/casts">Approx: ${esc(r.approxReasons.join(', '))}</span>`
            : '';
        resHtml = `<div class="ei-hypo-res">`
            + `<span class="ei-hypo-total ${gCls}">${fmtPct(r.deltaPct)}</span>`
            + `<span class="ei-hypo-meta">${fmtDmg(r.deltaDmg)} dmg · Static ${fmtPct(r.staticPct)} · Dynamic ${fmtPct(r.dynamicPct)} · Active ${r.activeHits}/${r.totalHits} hits</span>`
            + approx
            + `</div>`;
    }
    const isSup = eiHypoSlot === 'support';
    return `<section class="ei-card ei-hypo-card">`
        + `<header class="rec-col-head"><span class="rec-col-id"><span class="rec-col-name"><span class="rec-col-name-t">Simulate Unequipped Disc</span></span></span></header>`
        + `<div class="ei-hypo-form">`
        + `<select class="ei-hypo-sel" data-hypo="disc">${opts}</select>`
        + `<label class="ei-hypo-fld">Slot <select data-hypo="slot"><option value="main"${!isSup ? ' selected' : ''}>Main</option><option value="support"${isSup ? ' selected' : ''}>Support</option></select></label>`
        + `<label class="ei-hypo-fld">Lv <input type="number" min="1" max="90" value="${eiHypoLevel}" data-hypo="level"></label>`
        + `<label class="ei-hypo-fld">Copies <input type="number" min="1" max="6" value="${eiHypoCopies}" data-hypo="copies"></label>`
        + `<label class="ei-hypo-fld"${isSup ? ' style="opacity:.45"' : ''}>H1 <input type="number" min="0" max="5" value="${eiHypoH1}" data-hypo="h1"${isSup ? ' disabled' : ''}></label>`
        + `<label class="ei-hypo-fld"${isSup ? ' style="opacity:.45"' : ''}>H2 <input type="number" min="0" max="5" value="${eiHypoH2}" data-hypo="h2"${isSup ? ' disabled' : ''}></label>`
        + `<label class="ei-hypo-fld" title="Destiny Card count (for Fate Card discs)">Cards <input type="number" min="0" max="20" value="${eiHypoFateCards}" data-hypo="cards"></label>`
        + `<button type="button" class="rec-btn is-on" data-hypo-run="1">Simulate</button>`
        + `</div>`
        + resHtml
        + `</section>`;
}

async function runHypoDiscSim() {
    if (!eiHypoDiscId) return;
    const seq = ++_eiHypoSeq;
    eiHypoBusy = true;
    eiHypoResult = null;
    renderEiTable();
    try {
        const res = await calcClient.computeHypotheticalDisc({
            discId: Number(eiHypoDiscId),
            slot: eiHypoSlot,
            level: eiHypoLevel,
            copies: eiHypoCopies,
            h1: eiHypoH1,
            h2: eiHypoH2,
            fateCardCount: eiHypoFateCards,
        });
        if (seq !== _eiHypoSeq) return;
        if (res) eiHypoResult = res;
    } catch (err) {
        if (seq === _eiHypoSeq) console.error('[hypoDisc]', err);
    } finally {
        if (seq === _eiHypoSeq) {
            eiHypoBusy = false;
            renderEiTable();
        }
    }
}

const eiHiddenSources = new Set();
const eiShownSources = new Set();
const eiOpenTalents = new Set();

let eiHideZeroGain = uiPrefBool('ei.hideZeroGain', true);
let eiShowPotImg = uiPrefBool('ei.showPotImg', true);
let eiShowCoverage = uiPrefBool('ei.showCoverage', false);
let eiShowUnitWord = uiPrefBool('ei.showUnitWord', false);

function eiSourceHiddenByDefault(srcKey) {
    return typeof srcKey === 'string' && srcKey.endsWith('Emblems');
}

function eiIsSourceHidden(srcKey) {
    if (eiShownSources.has(srcKey)) return false;
    return eiHiddenSources.has(srcKey) || eiSourceHiddenByDefault(srcKey);
}

export function eiSyncZeroGainChip() {
    const btn = document.getElementById('eiZeroGainBtn');
    if (btn) btn.classList.toggle('ei-chip-active', !eiHideZeroGain);
}

// ─── Source filter chips ──────────────────────────────────────────────────────
const EI_CHIP_SUB_RANK = { Potentials: 0, Skills: 1, Talents: 2, Emblems: 3 };
const EI_CHIP_SRC_RE = /^(.*) (Potentials|Skills|Talents|Emblems)$/;

function eiCharSlotOrder() {
    const rec = getOriginRecord();
    const order = new Map();
    let i = 0;
    const add = (charId) => {
        const nm = resolveActorKey('p:' + charId);
        if (nm && !order.has(String(nm))) order.set(String(nm), i++);
    };
    if (rec && Array.isArray(rec.team) && rec.team.length) for (const id of rec.team) add(Number(id));
    if (rec && Array.isArray(rec.chars)) for (const c of rec.chars) add(Number(c.charId));
    return order;
}

function eiCollectSourceKeys(efs) {
    const seen = new Set();
    const out = [];
    for (const ef of efs) {
        const srcKey = ef.source ?? 'Unknown';
        if (!seen.has(srcKey)) { seen.add(srcKey); out.push({ srcKey, source: srcKey }); }
    }
    const slots = eiCharSlotOrder();
    const kindOf = k => {
        const m = EI_CHIP_SRC_RE.exec(k);
        return m ? { tier: 0, unit: m[1], sub: m[2] } : { tier: k === 'Discs' ? 1 : 2, unit: null, sub: '' };
    };
    out.sort((a, b) => {
        const ka = kindOf(a.srcKey), kb = kindOf(b.srcKey);
        if (ka.tier !== kb.tier) return ka.tier - kb.tier;
        if (ka.tier === 0) {
            const sa = slots.has(ka.unit) ? slots.get(ka.unit) : 9999;
            const sb = slots.has(kb.unit) ? slots.get(kb.unit) : 9999;
            if (sa !== sb) return sa - sb;
            if (ka.unit !== kb.unit) return ka.unit.localeCompare(kb.unit);
            return EI_CHIP_SUB_RANK[ka.sub] - EI_CHIP_SUB_RANK[kb.sub];
        }
        return a.srcKey.localeCompare(b.srcKey);
    });
    return out;
}

function eiSourceChipsHtml(sourceKeys) {
    let html = '';
    for (const { srcKey, source } of sourceKeys) {
        const active = !eiIsSourceHidden(srcKey);
        html += `<button class="ei-src-chip ei-chip-src ${active ? 'ei-chip-active' : ''}" data-ei-src="${esc(srcKey)}">${esc(source)}</button>`;
    }
    return html + `<button class="ei-chip-all" data-ei-all="1">All</button>`;
}

export function renderEiSidebarChips() {
    const chipsEl = document.getElementById('eiFilterChips');
    if (!chipsEl) return;
    chipsEl.innerHTML = eiSourceChipsHtml(eiCollectSourceKeys(getCollectedEffects()));
}

// ─── Helpers for rendering ────────────────────────────────────────────────────
function eiSubTypeLabel(subType, effectType) {
    if (effectType === ELEMENTTYPE_ATTR_FIX) return 'base';
    if (effectType === ELEMENTTYPE_ATTR_PERCENT_FIX) return 'pct';
    if (subType === 1) return 'base';
    if (subType === 2) return 'pct';
    if (subType === 3) return 'abs';
    return '?';
}

function efLvlBadge(ef) {
    if (ef.isPotentialsGroup || !ef.allValueConfigIds || ef.currentLevelIdx < 0) return '';
    if (dcDiscPartInfo(ctx, ef)) return '';
    const override = dcGetLevelOverride(ctx, ef, ef.side);
    if (!override) return '';
    let diff, origLv, newLv;
    const overriddenIdx = ef.allValueConfigIds.findIndex(v => v.valueConfigId === override.newValueConfigId);
    if (overriddenIdx >= 0) {
        diff = overriddenIdx - ef.currentLevelIdx;
        origLv = ef.currentLevelIdx + 1;
        newLv = overriddenIdx + 1;
    } else if (override.newValueConfigId != null && ef.configId != null) {
        const lo = ef.configId - (ef.configId % 1000);
        const relCur = ef.valueConfigId > lo ? ef.valueConfigId - lo : 0;
        const relNew = override.newValueConfigId > lo ? override.newValueConfigId - lo : 0;
        const curL = relCur > 0 ? Math.floor((relCur % 100) / 10) : 0;
        const nL = relNew > 0 ? Math.floor((relNew % 100) / 10) : 0;
        diff = nL - curL;
        // Fixed bug: show actual decoded target level instead of `overriddenIdx + 1` (= 0)
        origLv = curL;
        newLv = nL;
    } else {
        return '';
    }
    if (diff === 0) return '';
    const cls = diff > 0 ? 'ei-lvl-up' : 'ei-lvl-down';
    return ` <span class="ei-lvl-badge ${cls}" title="Level overridden: original Lv.${origLv} → Lv.${newLv}">lvl ${diff > 0 ? '+' : ''}${diff}</span>`;
}

function statCell(ef, row) {
    if (ef.isPotRow) {
        return `<span class="ei-val">${ef.linkPotential.addLv < 0 ? '' : '+'}${ef.linkPotential.addLv} lv</span>`;
    }
    if (ef.displayOnly) {
        if (ef._noteAdd != null) {
            const st = discNoteStatOf(ef);
            const notes = `${ef._noteAdd < 0 ? '' : '+'}${ef._noteAdd} note${ef._noteAdd !== 1 && ef._noteAdd !== -1 ? 's' : ''}`;
            return st
                ? `${esc(st.attr ?? '')} <b>${String(st.val).startsWith('-') ? '' : '+'}${st.val}</b> | ${notes}`
                : `<b>${notes}</b>`;
        }
        return `<b>+${ef._skillAddLv || 0} lv</b>`;
    }
    if (ef.isPotentialsGroup) {
        const nums = [...ef.value].sort((a, b) => a - b);
        const lo = nums[0], hi = nums[nums.length - 1];
        const body = nums.length <= 5 ? nums.map(n => n + '%').join(', ') : `${lo}% – ${hi}% (${nums.length} hits)`;
        return `Hit Damage <b>${lo === hi ? lo + '%' : body}</b>`;
    }
    const override = dcGetLevelOverride(ctx, ef, ef.side);
    const raw = override ? override.newValue : ef.value;
    const overrideSubType = override ? override.newSubType : ef.subType;
    const overrideAttrType = override ? override.newAttrType : ef.attrType;
    const unitWord = ef.isRecordEffect
        ? (overrideSubType === 1 ? 'Origin' : eiSubTypeLabel(overrideSubType, null))
        : eiSubTypeLabel(overrideSubType, ef.effectType);
    const gemTxt = ef._gemLevel ? `+${ef._gemLevel}` : '';
    const unitTxt = [eiShowUnitWord ? unitWord : '', gemTxt].filter(Boolean).join(' ');
    const attrLabel = effectAttrLabel(overrideAttrType != null ? overrideAttrType : ef.attrType, overrideSubType, ef.effectType);
    const isSmall = raw != null && Math.abs(raw) < 15;
    const valStr = raw != null ? (isSmall ? (raw * 100).toFixed(2) + '%' : String(raw)) : '?';
    const sign = raw != null && raw < 0 ? '' : '+';
    const stacks = (row && row.maxStacks) || ef.maxStacks || 1;
    return `${esc(attrLabel)} <b>${sign}${valStr}</b>`
        + (unitTxt ? ` <span class="ei-unit">${unitTxt}</span>` : '')
        + (stacks > 1 ? ` <span class="ei-stacks" title="Max stacks observed">×${stacks}</span>` : '');
}

function eiNoteLevelTag(ef) {
    if (!ef || ef.levelTypeData !== 5 || ef.levelData == null) return '';
    const st = ctx.noteLevels.get(Number(ef.levelData));
    return st ? ` x${dcNoteEffectiveLevel(ctx, st)}` : '';
}

function stripUnitName(nm, unit) {
    const s = String(nm || '');
    const i = s.indexOf('/');
    if (i <= 0) return s;
    if (s.slice(0, i).trim().toLowerCase() !== String(unit || '').trim().toLowerCase()) return s;
    return s.slice(i + 1).trim() || s;
}

function discRowRank(name) {
    const n = String(name || '');
    if (/^Stat\s*1\b/i.test(n)) return 0;
    if (/^Stat\s*2\b/i.test(n)) return 1;
    if (/^Note\b/i.test(n) || /^Melody of\b/i.test(n)) return 5;
    if (/^Melody\b/i.test(n)) return 2;
    if (/^Harmony\s*1\b/i.test(n)) return 3;
    if (/^Harmony\s*2\b/i.test(n)) return 4;
    return 6;
}

// Pack cards into 3 shortest-first columns BEFORE DOM insertion using
// deterministic height estimates (avoids synchronous getBoundingClientRect()
// forced reflow and double DOM layout on render).
function eiPackHtml(items) {
    const GAP = 10;
    const cols = [[], [], []];
    const acc = [0, 0, 0];
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        let k = 0;
        if (acc[1] < acc[k]) k = 1;
        if (acc[2] < acc[k]) k = 2;
        cols[k].push(it.html);
        acc[k] += it.estH + GAP;
    }
    return `<div class="ei-pack">`
        + cols.map(c => `<div class="ei-pack-col">${c.join('')}</div>`).join('')
        + `</div>`;
}

// ─── DOM Rendering (reads precomputed worker results only - zero math!) ───────
export function renderEiTable() {
    const panel = document.getElementById('eiPanel');
    if (!panel || !eiLastData) return;

    let rows = [...eiLastData];
    const q = filterState.eiSearchQuery.trim().toLowerCase();
    if (q) {
        rows = rows.filter(r => {
            if ((r.ef.name || '').toLowerCase().includes(q)) return true;
            const t = dcTalentOfEffect(r.ef);
            return !!(t && t.title && `talent ${t.index}: ${t.title}`.toLowerCase().includes(q));
        });
    }

    if (eiHideZeroGain) rows = rows.filter(r => !Number.isFinite(r.pctImpact) || r.pctImpact !== 0);

    const allSourceKeys = eiCollectSourceKeys(rows.map(r => r.ef));
    const chipsEl = document.getElementById('eiFilterChips');
    if (chipsEl) chipsEl.innerHTML = eiSourceChipsHtml(allSourceKeys);
    rows = rows.filter(r => !eiIsSourceHidden(r.ef.source ?? 'Unknown'));

    const pct = r => Number.isFinite(r.pctImpact) ? r.pctImpact : 0;
    const fPct = v => (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
    const cls = v => v > 0.5 ? 'ei-pos' : v < -0.5 ? 'ei-neg' : 'ei-neutral';
    const sumOf = arr => arr.reduce((a, r) => a + pct(r), 0);

    const rec = getOriginRecord();
    const nameToId = new Map();
    if (rec && rec.chars) {
        for (const c of rec.chars) {
            const nm = resolveActorKey('p:' + c.charId);
            if (nm) nameToId.set(String(nm).toLowerCase(), c.charId);
        }
    }
    const SUB_ORDER = ['Potentials', 'Skills', 'Talents', 'Emblems', 'Other'];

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

    const units = new Map();
    for (const r of rows) {
        const u = eiUnitOf(r);
        if (!units.has(u)) units.set(u, { name: u, rows: [], subs: new Map() });
        const g = units.get(u);
        g.rows.push(r);
        const s = eiSubOf(r);
        if (!g.subs.has(s)) g.subs.set(s, []);
        g.subs.get(s).push(r);
    }

    const list = [...units.values()];
    const chars = list.filter(g => nameToId.has(g.name.toLowerCase()));
    const team = list.filter(g => !nameToId.has(g.name.toLowerCase()));
    const byGain = (a, b) => sumOf(b.rows) - sumOf(a.rows);

    const deployOrder = (rec && Array.isArray(rec.team) && rec.team.length)
        ? rec.team.map(Number)
        : (rec && Array.isArray(rec.chars) ? rec.chars.map(c => Number(c.charId)) : []);
    const slotOf = g => {
        const idx = deployOrder.indexOf(nameToId.get(g.name.toLowerCase()));
        return idx < 0 ? deployOrder.length : idx;
    };
    const charsOrdered = [...chars].sort((a, b) => slotOf(a) - slotOf(b));

    const talentAll = new Map();
    for (const r of eiLastData) {
        if (eiSubOf(r) !== 'Talents') continue;
        const info = dcTalentOfEffect(r.ef);
        if (!info) continue;
        const k = `${eiUnitOf(r)}|${info.index}`;
        if (!talentAll.has(k)) talentAll.set(k, []);
        talentAll.get(k).push(r);
    }

    const potIdOfRow = (ef, unit, displayName) => {
        let potId = ef?.linkPotential?.potId ?? ef?.levelSource ?? null;
        if (potId == null && displayName) potId = potIdByName.get(`${unit}|${String(displayName).toLowerCase()}`) ?? null;
        return potId;
    };
    const potIconHtml = (potId) => potId == null ? '' : `<span class="ei-icon"><img src="${recPotUrl(potId)}" alt="" loading="lazy"></span>`;
    const rowName = (r, unit) => eiTalentRowName({ name: stripUnitName(r.ef.name, unit) }) + eiNoteLevelTag(r.ef);

    const rowHtml = (r, nameOverride, unit, reserveIcon) => {
        const added = r.isAdded ? ` <span class="ei-added-badge" title="Toggled OFF in Dmg Calc - this is what adding it back contributes">+added</span>` : '';
        const shown = nameOverride ?? r.ef.name;
        const icon = eiShowPotImg ? potIconHtml(potIdOfRow(r.ef, unit ?? eiUnitOf(r), shown)) : '';
        const keepIconCol = !!(icon || reserveIcon);
        const cov = eiShowCoverage ? `<span class="ei-ucov">${r.affectedHits}/${r.hitCount}</span>` : '';
        return `<div class="ei-urow${keepIconCol ? '' : ' is-flat'}${eiShowCoverage ? '' : ' no-cov'}">`
            + `<span class="ei-ugain ${cls(pct(r))}">${fPct(pct(r))}</span>`
            + icon
            + `<span class="ei-uname">${esc(shown)}${added}${efLvlBadge(r.ef)}</span>`
            + cov
            + `<span class="ei-ustat">${statCell(r.ef, r)}</span>`
            + `</div>`;
    };

    const foldReadingRow = (r, name, label, unit) => {
        if (String(name).trim().toLowerCase() !== String(label || '').trim().toLowerCase()) {
            return rowHtml(r, name, unit);
        }
        const added = r.isAdded ? ` <span class="ei-added-badge" title="Toggled OFF in Dmg Calc - this is what adding it back contributes">+added</span>` : '';
        const cov = eiShowCoverage ? `<span class="ei-ucov">${r.affectedHits}/${r.hitCount}</span>` : '';
        return `<div class="ei-urow is-flat ei-fold-child">`
            + `<span class="ei-ugain ${cls(pct(r))}">${fPct(pct(r))}</span>`
            + cov
            + `<span class="ei-uname">${statCell(r.ef, r)}${added}${efLvlBadge(r.ef)}</span>`
            + `</div>`;
    };

    const foldChevron = `<span class="ei-talent-chev" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"><path d="m6 3.5 4.5 4.5L6 12.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;

    const talentBlock = (unit, t) => {
        const key = `${unit}|${t.index}`;
        const open = eiOpenTalents.has(key);
        const all = talentAll.get(key) || t.rows;
        const whole = eiGroupPcts[key];
        const total = whole != null ? whole : sumOf(all);
        const label = t.title ? `Talent ${t.index}: ${t.title}` : `Talent ${t.index}`;
        const main = t.title ? (all.find(r => rowName(r, unit).toLowerCase() === String(t.title).toLowerCase()) || null) : null;
        const statLine = main ? statCell(main.ef, main) : '';
        const covHits = main ? (main.affectedHits || 0) : all.reduce((m, r) => Math.max(m, r.affectedHits || 0), 0);
        const covAll = all.length ? (all[0].hitCount || 0) : 0;
        return `<div class="ei-talent${open ? ' is-open' : ''}" data-ei-talent="${esc(key)}">`
            + `<button type="button" class="ei-urow is-flat ei-talent-head${eiShowCoverage ? '' : ' no-cov'}" title="${esc(label)}" aria-expanded="${open ? 'true' : 'false'}">`
            + foldChevron
            + `<span class="ei-ugain ${cls(total)}">${fPct(total)}</span>`
            + `<span class="ei-uname">${esc(label)}</span>`
            + (eiShowCoverage ? `<span class="ei-ucov">${covHits}/${covAll}</span>` : '')
            + `<span class="ei-ustat">${statLine}</span>`
            + `</button>`
            + `<div class="ei-talent-body">${[...t.rows].sort((a, b) => pct(b) - pct(a)).map(r => rowHtml(r, rowName(r, unit), unit)).join('')}</div>`
            + `</div>`;
    };

    const potBlock = (unit, p, reserveIcon) => {
        const open = eiOpenTalents.has(p.key);
        const total = p.pct != null ? p.pct : sumOf(p.rows);
        const top = [...p.rows].sort((a, b) => pct(b) - pct(a))[0];
        const statLine = top ? statCell(top.ef, top) : '';
        const covHits = p.rows.reduce((m, r) => Math.max(m, r.affectedHits || 0), 0);
        const covAll = p.rows[0].hitCount || 0;
        const icon = eiShowPotImg ? potIconHtml(p.potId) : '';
        const keepIconCol = !!(icon || reserveIcon);
        return `<div class="ei-talent${open ? ' is-open' : ''}" data-ei-talent="${esc(p.key)}">`
            + `<button type="button" class="ei-urow ei-talent-head${keepIconCol ? '' : ' is-flat'}${eiShowCoverage ? '' : ' no-cov'}" title="${esc(p.label)}" aria-expanded="${open ? 'true' : 'false'}">`
            + foldChevron
            + `<span class="ei-ugain ${cls(total)}">${fPct(total)}</span>`
            + icon
            + `<span class="ei-uname">${esc(p.label)}</span>`
            + (eiShowCoverage ? `<span class="ei-ucov">${covHits}/${covAll}</span>` : '')
            + `<span class="ei-ustat">${statLine}</span>`
            + `</button>`
            + `<div class="ei-talent-body">${[...p.rows].sort((a, b) => pct(b) - pct(a)).map(r => foldReadingRow(r, rowName(r, unit), p.label, unit)).join('')}</div>`
            + `</div>`;
    };

    const potItems = (rowsIn, unit) => {
        const byKey = new Map();
        for (const r of rowsIn) {
            const shown = stripUnitName(r.ef.name, unit) || String(r.ef.name || 'Potential');
            const potId = potIdOfRow(r.ef, unit, shown);
            const id = potId != null
                ? { key: 'pot:' + potId, potId: Number(potId), label: potentialNameById.get(Number(potId)) || shown }
                : { key: `potname:${unit}|${shown.toLowerCase()}`, potId: null, label: shown };
            if (!byKey.has(id.key)) byKey.set(id.key, { ...id, rows: [], pct: null });
            byKey.get(id.key).rows.push(r);
        }
        const items = [];
        for (const p of byKey.values()) {
            if (p.rows.length < 2) { items.push({ row: p.rows[0], gain: pct(p.rows[0]) }); continue; }
            p.pct = eiGroupPcts[p.key] ?? null;
            items.push({ group: p, gain: p.pct != null ? p.pct : sumOf(p.rows) });
        }
        items.sort((a, b) => b.gain - a.gain);
        return items;
    };

    const card = (g, isTeam) => {
        const cid = nameToId.get(g.name.toLowerCase()) || null;
        const meta = cid != null ? (charMeta.get(Number(cid)) || null) : null;
        const tint = meta?.element ? (REC_ELEM_TINT[meta.element] || null) : null;
        const head = isTeam
            ? `<div class="rec-sec-head"><span class="rec-sec-title">${esc(g.name)}</span></div>`
            : `<header class="rec-col-head${tint ? ' has-tint' : ''}"${tint ? ` style="--rec-tint:${tint}"` : ''}>`
                + `<span class="rec-portrait">${cid != null ? `<img src="${recHeadUrl(cid)}" alt="" width="60" height="60">` : ''}<span class="rec-portrait-fb" aria-hidden="true">${esc(recInitials(g.name))}</span></span>`
                + `<span class="rec-col-id"><span class="rec-col-name"><span class="rec-col-name-t">${esc(g.name)}</span></span></span>`
                + `</header>`;
        const onlyOther = g.subs.size === 1 && g.subs.has('Other');
        const parts = [];
        for (const s of SUB_ORDER.filter(s => g.subs.has(s))) {
            const subRows = [...g.subs.get(s)].sort((a, b) => pct(b) - pct(a));
            if (s === 'Potentials') {
                const items = potItems(subRows, g.name);
                const hasIcon = eiShowPotImg && items.some(it =>
                    (it.group ? it.group.potId : potIdOfRow(it.row.ef, g.name, rowName(it.row, g.name))) != null);
                const subHead = onlyOther ? '' : `<div class="rec-sec-head"><span class="rec-sec-title">Potentials</span></div>`;
                const inner = items.map(it => it.group
                    ? potBlock(g.name, it.group, hasIcon)
                    : rowHtml(it.row, rowName(it.row, g.name), g.name, hasIcon)).join('');
                parts.push(`<div class="ei-fam">${subHead}${inner}</div>`);
            } else if (s === 'Talents') {
                const byIndex = new Map(), rest = [];
                for (const r of subRows) {
                    const info = dcTalentOfEffect(r.ef);
                    if (!info) { rest.push(r); continue; }
                    if (!byIndex.has(info.index)) byIndex.set(info.index, { index: info.index, title: info.title, rows: [] });
                    byIndex.get(info.index).rows.push(r);
                }
                const groups = [...byIndex.values()].sort((a, b) => a.index - b.index);
                const subHead = onlyOther ? '' : `<div class="rec-sec-head"><span class="rec-sec-title">Talents</span></div>`;
                const inner = groups.map(t => talentBlock(g.name, t)).join('')
                    + rest.map(r => rowHtml(r, rowName(r, g.name), g.name)).join('');
                parts.push(`<div class="ei-fam">${subHead}${inner}</div>`);
            } else {
                const subHead = onlyOther ? '' : `<div class="rec-sec-head"><span class="rec-sec-title">${s}</span></div>`;
                parts.push(`<div class="ei-fam">${subHead}${subRows.map(r => rowHtml(r, rowName(r, g.name), g.name)).join('')}</div>`);
            }
        }
        return `<section class="ei-card">${head}${parts.join('')}</section>`;
    };

    // Disc cards
    const discUnit = list.find(g => /^Discs$/i.test(g.name)) || null;
    const discIdByName = new Map();
    const discSlotByName = new Map();
    if (rec && Array.isArray(rec.discStats)) {
        rec.discStats.forEach((d, i) => {
            const nm = resolveRecordDiscName(d.id);
            if (!nm) return;
            const k = String(nm).toLowerCase();
            if (!discIdByName.has(k)) { discIdByName.set(k, d.id); discSlotByName.set(k, i); }
        });
    }
    const discGroups = new Map();
    if (discUnit) {
        for (const r of discUnit.rows) {
            const nm = String(r.ef.name || '').split(':')[0].trim() || 'Disc';
            const k = nm.toLowerCase();
            if (!discGroups.has(k)) discGroups.set(k, { name: nm, rows: [] });
            discGroups.get(k).rows.push(r);
        }
    }
    const discSlot = d => discSlotByName.has(d.name.toLowerCase()) ? discSlotByName.get(d.name.toLowerCase()) : 999;
    const discList = [...discGroups.values()].sort((a, b) => discSlot(a) - discSlot(b) || a.name.localeCompare(b.name));

    const stripDiscPrefix = r => {
        const nm = String(r.ef.name || '');
        const i = nm.indexOf(':');
        if (i < 0) return r;
        const rest = nm.slice(i + 1).trim();
        return rest ? { ...r, ef: { ...r.ef, name: rest } } : r;
    };

    const discPartFold = (d, g) => {
        const label = g.rows[0].ef.name;
        const partKey = g.rank === 2 ? 'melody' : g.rank === 3 ? 'h1' : g.rank === 4 ? 'h2' : label;
        const uiKey = `discpart:${d.name}|${label}`;
        const pctKey = `discpart:${d.name}|${partKey}`;
        const open = eiOpenTalents.has(uiKey);
        const whole = eiGroupPcts[pctKey];
        const total = whole != null ? whole : sumOf(g.rows);
        const top = [...g.rows].sort((a, b) => pct(b) - pct(a))[0];
        const statLine = top ? statCell(top.ef, top) : '';
        const covHits = g.rows.reduce((m, r) => Math.max(m, r.affectedHits || 0), 0);
        const covAll = g.rows[0].hitCount || 0;
        return `<div class="ei-talent${open ? ' is-open' : ''}" data-ei-talent="${esc(uiKey)}">`
            + `<button type="button" class="ei-urow is-flat ei-talent-head${eiShowCoverage ? '' : ' no-cov'}" title="${esc(label)}" aria-expanded="${open ? 'true' : 'false'}">`
            + foldChevron
            + `<span class="ei-ugain ${cls(total)}">${fPct(total)}</span>`
            + `<span class="ei-uname">${esc(label)}</span>`
            + (eiShowCoverage ? `<span class="ei-ucov">${covHits}/${covAll}</span>` : '')
            + `<span class="ei-ustat">${statLine}</span>`
            + `</button>`
            + `<div class="ei-talent-body">${[...g.rows].sort((a, b) => pct(b) - pct(a)).map(r => foldReadingRow(r, r.ef.name, label, null)).join('')}</div>`
            + `</div>`;
    };

    const discCard = d => {
        const did = discIdByName.get(d.name.toLowerCase()) ?? null;
        const whole = eiDiscWholePcts[d.name];
        const total = whole != null ? whole : sumOf(d.rows);
        const art = did != null ? `<img src="${recDiscUrl(did)}" alt="" width="60" height="60">` : '';
        const fbTag = did != null ? recDiscTag(did) : d.name.replace(/[^A-Za-z]/g, '').slice(0, 2).toUpperCase();
        const lvlIdx = did != null ? (rec?.discStats || []).findIndex(x => String(x.id) === String(did)) : -1;
        const lvlInfo = lvlIdx >= 0 ? dcDiscLevelInfo(ctx, lvlIdx) : null;
        let lvlChips = '';
        if (lvlInfo) {
            const parts = [`Copies ${lvlInfo.copies}/${lvlInfo.copiesMax}`];
            (lvlInfo.harmony || []).forEach((h, i) => {
                if (h) parts.push(h.editable === false ? `H${i + 1} off` : `H${i + 1} ${h.level}/${h.max}`);
            });
            lvlChips = `<span class="ei-disc-lvls">${parts.map(t => `<span class="ei-lvl-chip">${esc(t)}</span>`).join('')}</span>`;
        }
        const ordered = [...d.rows].map(stripDiscPrefix)
            .sort((a, b) => discRowRank(a.ef.name) - discRowRank(b.ef.name) || pct(b) - pct(a));
        const groups = [];
        for (const r of ordered) {
            const rank = discRowRank(r.ef.name);
            const last = groups[groups.length - 1];
            if (last && last.rank === rank) last.rows.push(r);
            else groups.push({ rank, rows: [r] });
        }
        const body = groups.map(g => (g.rows.length > 1 && g.rank >= 2 && g.rank <= 4)
            ? discPartFold(d, g) : g.rows.map(r => rowHtml(r)).join('')).join('');
        return `<section class="ei-card ei-disc-card">`
            + `<header class="rec-col-head">`
            + `<span class="rec-portrait">${art}<span class="rec-portrait-fb" aria-hidden="true">${esc(fbTag)}</span></span>`
            + `<span class="rec-col-id"><span class="rec-col-name"><span class="rec-col-name-t">${esc(d.name)}</span></span>${lvlChips}</span>`
            + `<span class="ei-disc-sum ${cls(total)}">${fPct(total)}</span>`
            + `</header><div class="ei-fam">${body}</div></section>`;
    };

    const cardItem = (g, isTeam) => {
        const htmlStr = card(g, isTeam);
        const headH = isTeam ? 26 : 74;
        const rowH = 34;
        const subCount = (g.subs.size === 1 && g.subs.has('Other')) ? 0 : g.subs.size;
        return { html: htmlStr, estH: headH + subCount * 26 + g.rows.length * rowH };
    };

    const discCardItem = d => {
        const ordered = [...d.rows].map(stripDiscPrefix)
            .sort((a, b) => discRowRank(a.ef.name) - discRowRank(b.ef.name) || pct(b) - pct(a));
        const groups = [];
        for (const r of ordered) {
            const rank = discRowRank(r.ef.name);
            const last = groups[groups.length - 1];
            if (last && last.rank === rank) last.rows.push(r);
            else groups.push({ rank, rows: [r] });
        }
        let visibleRows = 0;
        for (const g of groups) {
            if (g.rows.length > 1 && g.rank >= 2 && g.rank <= 4) {
                visibleRows += 1;
                const uiKey = `discpart:${d.name}|${g.rows[0].ef.name}`;
                if (eiOpenTalents.has(uiKey)) visibleRows += g.rows.length;
            } else {
                visibleRows += g.rows.length;
            }
        }
        return { html: discCard(d), estH: 74 + visibleRows * 34 };
    };

    let html = `<div class="ei-cards"><div class="rec-top"><span class="rec-top-actions">`
        + `<button type="button" class="rec-btn${eiShowPotImg ? ' is-on' : ''}" data-ei-opt="potImg" title="Show each row's potential icon (rows that belong to no potential have none)">Show Pot Img</button>`
        + `<button type="button" class="rec-btn${eiShowCoverage ? ' is-on' : ''}" data-ei-opt="coverage" title="Show how many hits each effect affected (affected / total)">Show Coverage</button>`
        + `<button type="button" class="rec-btn${eiShowUnitWord ? ' is-on' : ''}" data-ei-opt="unitWord" title="Show the base / pct / abs word after each effect's value (the one before the ×N stacks)">Show Base/Pct</button>`
        + `</span></div>`;

    // Hypothetical unequipped-disc simulator card (uses the full log replay).
    html += eiHypoDiscHtml(getOriginRecord());

    if (!rows.length) {
        html += `<div class="ei-uempty">No effects found in current filter.</div>`;
    } else {
        if (chars.length) html += `<div class="ei-grid">${charsOrdered.map(g => card(g, false)).join('')}</div>`;
        if (discList.length) html += `<div class="ei-team-h">Discs</div>${eiPackHtml(discList.map(discCardItem))}`;
        const others = team.filter(g => g !== discUnit);
        if (others.length) html += `<div class="ei-team-h">Team-wide</div>${eiPackHtml([...others].sort(byGain).map(g => cardItem(g, true)))}`;
    }
    html += `</div>`;
    panel.innerHTML = html;
}

// ─── Worker-driven refresh ────────────────────────────────────────────────────
export async function renderEffectImpact() {
    const panel = document.getElementById('eiPanel');
    if (!panel || !panel.classList.contains('visible')) return;
    if (!getFilteredHits().length) {
        eiLastData = [];
        eiDiscWholePcts = {};
        eiGroupPcts = {};
        panel.innerHTML = `<div class="ei-empty">No filtered hits in Dmg Calc. Load a log and switch to Dmg Calc or Effect Impact.</div>`;
        return;
    }

    const seq = ++_eiRenderSeq;
    const existing = panel.querySelector('.ei-cards');
    if (existing) existing.classList.add('dc-updating');
    else panel.innerHTML = `<div class="ei-loading">Computing effect impact…</div>`;

    const res = await calcClient.computeEffectImpact(serializeGroupKeys());
    if (!res || seq !== _eiRenderSeq || !panel.classList.contains('visible')) return;

    eiLastData = res.rows || [];
    eiDiscWholePcts = res.discWholePcts || {};
    eiGroupPcts = res.groupPcts || {};
    renderEiTable();
}

export function abortEffectImpact() {
    _eiRenderSeq++;
    _eiHypoSeq++;
    calcClient.cancelChannel('ei');
    calcClient.cancelChannel('hypoDisc');
}

export function resetEffectImpactTab() {
    abortEffectImpact();
    document.getElementById('eiPanel')?.replaceChildren();
    eiLastData = [];
    eiDiscWholePcts = {};
    eiGroupPcts = {};
    eiHiddenSources.clear();
    eiShownSources.clear();
    eiOpenTalents.clear();
    eiHypoDiscId = '';
    eiHypoSlot = 'main';
    eiHypoLevel = 90;
    eiHypoCopies = 1;
    eiHypoH1 = 5;
    eiHypoH2 = 5;
    eiHypoFateCards = 0;
    eiHypoResult = null;
    eiHypoBusy = false;
    eiSyncZeroGainChip();
}

// ─── Initialization & delegated listeners ─────────────────────────────────────
export function initEffectImpactTab() {
    eiSyncZeroGainChip();

    document.getElementById('eiZeroGainBtn')?.addEventListener('click', () => {
        eiHideZeroGain = !eiHideZeroGain;
        uiPrefSet('ei.hideZeroGain', eiHideZeroGain);
        eiSyncZeroGainChip();
        const panel = document.getElementById('eiPanel');
        if (panel && panel.classList.contains('visible') && eiLastData.length) renderEiTable();
    });

    const chipsEl = document.getElementById('eiFilterChips');
    if (chipsEl) {
        chipsEl.addEventListener('click', e => {
            if (e.target.closest('[data-ei-all]')) {
                eiHiddenSources.clear();
                const keys = new Set(eiShownSources);
                for (const ef of getCollectedEffects()) keys.add(ef.source ?? 'Unknown');
                chipsEl.querySelectorAll('[data-ei-src]').forEach(el => { if (el.dataset.eiSrc) keys.add(el.dataset.eiSrc); });
                eiShownSources.clear();
                for (const k of keys) eiShownSources.add(k);
                renderEiTable();
                return;
            }
            const chip = e.target.closest('[data-ei-src]');
            if (!chip) return;
            const srcKey = chip.dataset.eiSrc;
            if (eiIsSourceHidden(srcKey)) {
                eiHiddenSources.delete(srcKey);
                if (eiSourceHiddenByDefault(srcKey)) eiShownSources.add(srcKey);
            } else {
                eiHiddenSources.add(srcKey);
                eiShownSources.delete(srcKey);
            }
            renderEiTable();
        });
    }

    const panel = document.getElementById('eiPanel');
    if (panel) {
        panel.addEventListener('click', e => {
            const opt = e.target.closest('[data-ei-opt]');
            if (opt) {
                const k = opt.dataset.eiOpt;
                if (k === 'potImg') { eiShowPotImg = !eiShowPotImg; uiPrefSet('ei.showPotImg', eiShowPotImg); }
                else if (k === 'coverage') { eiShowCoverage = !eiShowCoverage; uiPrefSet('ei.showCoverage', eiShowCoverage); }
                else if (k === 'unitWord') { eiShowUnitWord = !eiShowUnitWord; uiPrefSet('ei.showUnitWord', eiShowUnitWord); }
                renderEiTable();
                return;
            }
            if (e.target.closest('[data-hypo-run]')) {
                runHypoDiscSim();
                return;
            }
            const head = e.target.closest('.ei-talent-head');
            const wrap = head && head.closest('.ei-talent');
            if (wrap) {
                const open = !wrap.classList.contains('is-open');
                wrap.classList.toggle('is-open', open);
                head.setAttribute('aria-expanded', open ? 'true' : 'false');
                const key = wrap.dataset.eiTalent || '';
                if (open) eiOpenTalents.add(key); else eiOpenTalents.delete(key);
            }
        });

        panel.addEventListener('change', e => {
            const el = e.target.closest('[data-hypo]');
            if (!el) return;
            const k = el.dataset.hypo;
            const clampNum = (raw, lo, hi, def) => {
                const n = parseInt(raw, 10);
                return Number.isNaN(n) ? def : Math.max(lo, Math.min(hi, n));
            };
            if (k === 'disc') { eiHypoDiscId = el.value; eiHypoResult = null; }
            else if (k === 'slot') { eiHypoSlot = el.value === 'support' ? 'support' : 'main'; eiHypoResult = null; }
            else if (k === 'level') { eiHypoLevel = clampNum(el.value, 1, 90, 90); eiHypoResult = null; }
            else if (k === 'copies') { eiHypoCopies = clampNum(el.value, 1, 6, 1); eiHypoResult = null; }
            else if (k === 'h1') { eiHypoH1 = clampNum(el.value, 0, 5, 0); eiHypoResult = null; }
            else if (k === 'h2') { eiHypoH2 = clampNum(el.value, 0, 5, 0); eiHypoResult = null; }
            else if (k === 'cards') { eiHypoFateCards = clampNum(el.value, 0, 20, 0); eiHypoResult = null; }
            _eiHypoSeq++;
            eiHypoBusy = false;
            renderEiTable();
        });

        panel.addEventListener('error', e => {
            const img = e.target;
            if (img && img.tagName === 'IMG') img.classList.add('is-failed');
        }, true);
    }
}
