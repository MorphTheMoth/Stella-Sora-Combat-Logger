// ─── state/filters.js ─────────────────────────────────────────────────────────
// Single shared filter state + dropdown engine for the left sidebar.
//
// Two domains derive filtered lists and dropdown options from the same state:
//   - 'log'  - every event (Reset and Record entries always pass).
//   - 'hits' - Type === 'Hit' events only (Dmg Calc / Effect Impact / Analytics / Emblems).
//
// Bug fixes over legacy filterCore.js:
//   - fcFoldEvent now gates on D.folds(ev) at entry (prevents Buff/Effect from
//     passing 'hits' domain during incremental streaming).
//   - Removed dead reenableDefenderAuto().
//   - Scoped sidebar search cleanly: hit-level search ('log'/'dmgcalc') is kept
//     separate from row-level search ('effectimpact'/'emblems') so searching for
//     an effect name on Effect Impact never wipes dcFiltered hits.

import { esc, dtName, cleanOwner } from '../core/utils.js';
import { getActiveTab } from '../core/tabs.js';
import { getAllEvents } from '../data/logLoader.js';

// ─── Per-event derived helpers (cached on event) ──────────────────────────────
export function effType(ev) {
    if (ev._effType === undefined) {
        if (ev.Type === 'CombatEvent' || ev.Type === 'Input') ev._effType = 'Events';
        else ev._effType = (ev.Type === 'Buff' && ev.SubType === 'Effect') ? 'Effect' : ev.Type;
    }
    return ev._effType;
}

export function fcHitIsAlly(ev) {
    const st = (ev.HitConfig || {}).sourceType;
    if (st != null) return st === 1;
    const a = ev.Attacker || '';
    if (a.startsWith('e:')) return false;
    if (a.startsWith('p:')) return true;
    return !(ev.AttackerDisplay || '').includes('(skinId=');
}

function fcActorKeyIsAlly(raw, display) {
    if (raw) {
        if (raw.startsWith('p:')) return true;
        if (raw.startsWith('e:')) return false;
    }
    if (display && String(display).includes('(skinId=')) return false;
    return true;
}

export function getChars(ev) {
    if (ev._chars !== undefined) return ev._chars;
    const s = [];
    if (ev.Type === 'Hit') {
        if (ev.AttackerDisplay && fcHitIsAlly(ev)) s.push(ev.AttackerDisplay);
    } else if (ev.Type === 'Buff') {
        if ((ev.OwnerDisplay || ev.Owner) && fcActorKeyIsAlly(ev.Owner, ev.OwnerDisplay)) {
            s.push(cleanOwner(ev.OwnerDisplay || ev.Owner));
        }
        if ((ev.SourceDisplay || ev.Source) && fcActorKeyIsAlly(ev.Source, ev.SourceDisplay)) {
            s.push(cleanOwner(ev.SourceDisplay || ev.Source));
        }
    } else if (ev.Type === 'Skill Cast') {
        if (ev.Owner) s.push(ev.Owner);
    } else if (ev.Type === 'CombatEvent' || ev.Type === 'Input') {
        for (const f of ['Actor', 'Owner', 'From']) {
            const raw = ev[f];
            const disp = ev[f + 'Display'] || raw;
            if (raw && disp && fcActorKeyIsAlly(raw, disp)) s.push(cleanOwner(disp));
        }
    }
    ev._chars = s;
    return s;
}

export function getSkillName(ev) {
    if (ev._skillName !== undefined) return ev._skillName;
    let n = null;
    if (ev.Type === 'Hit') n = (ev.HitConfig || {}).skillTitle || null;
    else if (ev.Type === 'Buff') n = ev.Name || null;
    else if (ev.Type === 'Skill Cast') n = ev.Name || null;
    else if (ev.Type === 'CombatEvent' && ev.SkillId != null) n = ev.SkillName || null;
    ev._skillName = n;
    return n;
}

export function getDefender(ev) {
    if (ev._defenders !== undefined) return ev._defenders;
    let d = [];
    if (ev.Type === 'Hit') {
        const name = ev.DefenderDisplay || ev.Defender;
        if (name) d = [cleanOwner(name)];
    }
    ev._defenders = d;
    return d;
}

// ─── Shared filter state ──────────────────────────────────────────────────────
export const filterState = {
    typeFilter: new Set(['Hit', 'Skill Cast']),
    charFilter: '',
    skillFilter: '',
    damageTypeFilter: '',
    defenderFilter: '',
    defenderAuto: true,
    // Separate hit/log search from effect/emblem/discs panel row search
    hitSearchQuery: '',
    eiSearchQuery: '',
    ecSearchQuery: '',
    discsSearchQuery: '',
    dirtyLog: false,
    dirtyHits: false,
};

export function isHitsDomainTab(tab = getActiveTab()) {
    return tab === 'dmgcalc' || tab === 'effectimpact' || tab === 'analytics' || tab === 'emblemscomp' || tab === 'discs';
}

export function fcActiveDomain() {
    return isHitsDomainTab() ? 'hits' : 'log';
}

export function getSearchQueryForTab(tab = getActiveTab()) {
    if (tab === 'effectimpact') return filterState.eiSearchQuery;
    if (tab === 'emblemscomp') return filterState.ecSearchQuery;
    if (tab === 'discs') return filterState.discsSearchQuery;
    return filterState.hitSearchQuery;
}

export function setSearchQueryForTab(val, tab = getActiveTab()) {
    const v = String(val || '');
    if (tab === 'effectimpact') filterState.eiSearchQuery = v;
    else if (tab === 'emblemscomp') filterState.ecSearchQuery = v;
    else if (tab === 'discs') filterState.discsSearchQuery = v;
    else filterState.hitSearchQuery = v;
}

export function syncSearchInputToTab(tab = getActiveTab()) {
    const el = document.getElementById('eiSearchInput');
    if (el) el.value = getSearchQueryForTab(tab);
}

// ─── Domain definitions ───────────────────────────────────────────────────────
function fcMakeOpts() {
    return { chars: new Set(), skills: new Set(), dmgTypes: new Set(), defenderWeights: new Map() };
}

export const fcDomains = {
    log: {
        opts: fcMakeOpts(),
        folds: () => true,
        charsOf: ev => getChars(ev),
        defendersOf: ev => getDefender(ev),
        defenderWeight: () => 1,
        matchesTypeChar(ev) {
            if (ev.Type === 'Reset' || ev.Type === 'Record') return true;
            if (filterState.typeFilter.size > 0 && !filterState.typeFilter.has(effType(ev))) return false;
            if (filterState.charFilter && !getChars(ev).includes(filterState.charFilter)) return false;
            return true;
        },
        skillOf: ev => getSkillName(ev),
        dmgTypeOf(ev) {
            if (ev.Type === 'Reset' || ev.Type === 'Record') return null;
            return (ev.HitConfig && ev.HitConfig.damageType != null)
                ? String(ev.HitConfig.damageType) : null;
        },
        matchesSkill(ev) {
            if (ev.Type === 'Reset' || ev.Type === 'Record') return true;
            return !filterState.skillFilter || getSkillName(ev) === filterState.skillFilter;
        },
        matchesDmgType(ev) {
            if (ev.Type === 'Reset' || ev.Type === 'Record') return true;
            if (!filterState.damageTypeFilter) return true;
            return !!(ev.HitConfig && ev.HitConfig.damageType != null
                && String(ev.HitConfig.damageType) === filterState.damageTypeFilter);
        },
        matchesDefender(ev) {
            if (ev.Type === 'Reset' || ev.Type === 'Record') return true;
            if (!filterState.defenderFilter) return true;
            const d = getDefender(ev);
            return d.includes(filterState.defenderFilter) || d.length === 0;
        },
    },
    hits: {
        opts: fcMakeOpts(),
        folds: ev => ev.Type === 'Hit',
        charsOf: ev => {
            if (!fcHitIsAlly(ev)) return [];
            const n = ev.AttackerDisplay || ev.Attacker;
            return n ? [n] : [];
        },
        defendersOf: ev => getDefender(ev),
        defenderWeight: ev => (ev.DamageParams && ev.DamageParams.finalDamage) || 0,
        matchesTypeChar(ev) {
            return !filterState.charFilter || ((ev.AttackerDisplay || ev.Attacker || '') === filterState.charFilter);
        },
        skillOf: ev => (ev.HitConfig || {}).skillTitle || null,
        dmgTypeOf: ev => (ev.HitConfig && ev.HitConfig.damageType != null)
            ? String(ev.HitConfig.damageType) : null,
        matchesSkill(ev) {
            return !filterState.skillFilter || ((ev.HitConfig || {}).skillTitle || '') === filterState.skillFilter;
        },
        matchesDmgType(ev) {
            if (!filterState.damageTypeFilter) return true;
            return !!(ev.HitConfig && ev.HitConfig.damageType != null
                && String(ev.HitConfig.damageType) === filterState.damageTypeFilter);
        },
        matchesDefender(ev) {
            if (!filterState.defenderFilter) return true;
            const d = getDefender(ev);
            return d.includes(filterState.defenderFilter) || d.length === 0;
        },
    },
};

// ─── Select descriptors ───────────────────────────────────────────────────────
function fcSortNumeric(a, b) { return Number(a) - Number(b); }

const FC_SELECTS = [
    { id: 'charFilter', values: D => D.opts.chars, emptyLabel: 'All Characters', max: 28, stateVal: () => filterState.charFilter },
    { id: 'skillFilter', values: D => D.opts.skills, emptyLabel: 'All Skills', max: 28, stateVal: () => filterState.skillFilter },
    { id: 'damageTypeFilter', values: D => D.opts.dmgTypes, emptyLabel: 'All Damage Types', format: v => dtName(v), sortFn: fcSortNumeric, max: 28, stateVal: () => filterState.damageTypeFilter },
    { id: 'defenderFilter', values: D => D.opts.defenderWeights.keys(), emptyLabel: 'All Defenders', max: 28, stateVal: () => filterState.defenderFilter },
];

export function fcSyncSelect(id, val) {
    const sel = document.getElementById(id);
    if (sel) sel.value = val;
}

function fcRenderSelect(def, D) {
    const sel = document.getElementById(def.id);
    if (!sel) return;
    const items = [...def.values(D)].sort(def.sortFn);
    let html = `<option value="">${def.emptyLabel}</option>`;
    const desired = [['', def.emptyLabel, '']];
    for (const v of items) {
        const text = String(def.format ? def.format(v) : v);
        const disp = text.length > def.max ? text.slice(0, def.max) + '…' : text;
        const title = text.length > def.max ? text : '';
        html += `<option value="${esc(String(v))}"${title ? ` title="${esc(title)}"` : ''}>${esc(disp)}</option>`;
        desired.push([String(v), disp, title]);
    }
    const curOpts = sel.options ? [...sel.options].map(o => [o.value, o.textContent, o.title || '']) : null;
    const unchanged = !!curOpts && curOpts.length === desired.length
        && desired.every((d, i) => d[0] === curOpts[i][0] && d[1] === curOpts[i][1] && d[2] === curOpts[i][2]);
    if (!unchanged) sel.innerHTML = html;

    const cur = def.stateVal();
    const curStr = cur == null || cur === '' ? '' : String(cur);
    let present = curStr === '';
    if (!present && sel.options) {
        for (const o of sel.options) if (o.value === curStr) { present = true; break; }
    }
    sel.value = present ? curStr : '';
}

export function fcRenderSelects(domainKey, force = false) {
    const D = fcDomains[domainKey];
    for (const def of FC_SELECTS) {
        const sel = document.getElementById(def.id);
        if (!sel) continue;
        if (!force && typeof document !== 'undefined' && document.activeElement === sel) {
            if (!sel._fcDefer) {
                sel._fcDefer = true;
                sel.addEventListener('focusout', () => {
                    sel._fcDefer = false;
                    fcRenderSelects(fcActiveDomain(), false);
                }, { once: true });
            }
            continue;
        }
        fcRenderSelect(def, D);
    }
}

// ─── Canonicalization + full pass ─────────────────────────────────────────────
function fcCanonicalizePre(domainKey) {
    const D = fcDomains[domainKey];
    const allEvents = getAllEvents();
    if (filterState.charFilter) {
        let found = false;
        for (const ev of allEvents) {
            if (!D.folds(ev)) continue;
            if (D.charsOf(ev).includes(filterState.charFilter)) { found = true; break; }
        }
        if (!found) { filterState.charFilter = ''; fcSyncSelect('charFilter', ''); }
    }
    if (filterState.defenderFilter) {
        let found = false;
        for (const ev of allEvents) {
            if (!D.folds(ev)) continue;
            if (D.defendersOf(ev).includes(filterState.defenderFilter)) { found = true; break; }
        }
        if (!found) { filterState.defenderFilter = ''; fcSyncSelect('defenderFilter', ''); }
    }
}

export function fcFullPass(domainKey) {
    const D = fcDomains[domainKey];
    const O = D.opts;
    const allEvents = getAllEvents();
    O.chars.clear();
    O.dmgTypes.clear();
    O.defenderWeights.clear();
    const typeChar = [];
    for (let i = 0; i < allEvents.length; i++) {
        const ev = allEvents[i];
        if (!D.folds(ev)) continue;
        for (const c of D.charsOf(ev)) O.chars.add(c);
        for (const d of D.defendersOf(ev)) {
            O.defenderWeights.set(d, (O.defenderWeights.get(d) || 0) + D.defenderWeight(ev, d));
        }
        if (D.matchesTypeChar(ev)) typeChar.push(ev);
    }
    if (filterState.charFilter && !O.chars.has(filterState.charFilter)) {
        filterState.charFilter = '';
        fcSyncSelect('charFilter', '');
    }
    if (filterState.defenderFilter && !O.defenderWeights.has(filterState.defenderFilter)) {
        filterState.defenderFilter = '';
        fcSyncSelect('defenderFilter', '');
    }
    O.skills.clear();
    for (const ev of typeChar) {
        const n = D.skillOf(ev);
        if (n) O.skills.add(n);
    }
    if (filterState.skillFilter && !O.skills.has(filterState.skillFilter)) {
        filterState.skillFilter = '';
        fcSyncSelect('skillFilter', '');
    }
    const out = [];
    for (const ev of typeChar) {
        if (!D.matchesSkill(ev)) continue;
        const dt = D.dmgTypeOf(ev);
        if (dt != null) O.dmgTypes.add(dt);
        if (!D.matchesDmgType(ev)) continue;
        if (!D.matchesDefender(ev)) continue;
        out.push(ev);
    }
    if (filterState.damageTypeFilter && !O.dmgTypes.has(filterState.damageTypeFilter)) {
        filterState.damageTypeFilter = '';
        fcSyncSelect('damageTypeFilter', '');
        return fcFullPass(domainKey);
    }
    return out;
}

// Fixed bug: guard with `if (!D.folds(ev)) return false` at entry!
export function fcFoldEvent(ev, domainKey = 'log') {
    const D = fcDomains[domainKey];
    if (!D.folds(ev)) return false;
    const O = D.opts;
    for (const c of D.charsOf(ev)) O.chars.add(c);
    for (const d of D.defendersOf(ev)) {
        O.defenderWeights.set(d, (O.defenderWeights.get(d) || 0) + D.defenderWeight(ev, d));
    }
    if (!D.matchesTypeChar(ev)) return false;
    const n = D.skillOf(ev);
    if (n) O.skills.add(n);
    if (!D.matchesSkill(ev)) return false;
    const dt = D.dmgTypeOf(ev);
    if (dt != null) O.dmgTypes.add(dt);
    if (!D.matchesDmgType(ev)) return false;
    if (!D.matchesDefender(ev)) return false;
    return true;
}

export function fcRefilterDomain(domainKey) {
    fcCanonicalizePre(domainKey);
    return fcFullPass(domainKey);
}

export function fcFollowAutoDefender(domainKey) {
    if (!filterState.defenderAuto) return false;
    const weights = fcDomains[domainKey].opts.defenderWeights;
    let top = '', best = 0;
    for (const [d, c] of weights) {
        if (c > best) { best = c; top = d; }
    }
    if (!top || filterState.defenderFilter === top) return false;
    filterState.defenderFilter = top;
    fcSyncSelect('defenderFilter', top);
    return true;
}

// Reset all filters (called from resetClientState on log swap/clear).
export function fcResetFilters() {
    filterState.typeFilter = new Set(['Hit', 'Skill Cast']);
    filterState.charFilter = '';
    filterState.skillFilter = '';
    filterState.damageTypeFilter = '';
    filterState.defenderFilter = '';
    filterState.defenderAuto = true;
    filterState.hitSearchQuery = '';
    filterState.eiSearchQuery = '';
    filterState.ecSearchQuery = '';
    filterState.discsSearchQuery = '';
    filterState.dirtyLog = false;
    filterState.dirtyHits = false;
    for (const key of ['log', 'hits']) {
        const O = fcDomains[key].opts;
        O.chars.clear();
        O.skills.clear();
        O.dmgTypes.clear();
        O.defenderWeights.clear();
    }
    document.querySelectorAll('.type-filter-btn').forEach(b => {
        b.classList.toggle('active', filterState.typeFilter.has(b.dataset.type));
    });
    ['charFilter', 'skillFilter', 'damageTypeFilter', 'defenderFilter', 'eiSearchInput'].forEach(id => fcSyncSelect(id, ''));
}
