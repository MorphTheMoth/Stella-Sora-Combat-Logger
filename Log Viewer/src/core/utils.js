// ─── core/utils.js ────────────────────────────────────────────────────────────
// Shared pure formatting, escaping, enum-name, time, and DOM select helpers.

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };

export function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ESC_MAP[c]);
}

export const damageSourceNames = { 1: 'Player', 2: 'Monster', 3: 'Trap', 4: 'Perk', 5: 'Fatecard' };
export const damageTypeNames = {
    0: 'None', 1: 'Auto Attack', 2: 'Skill', 3: 'Ultimate',
    4: 'Other', 5: 'Mark', 6: 'Projectile', 7: 'Minion',
};
export const elementTypeNames = { 1: 'Aqua', 2: 'Ignis', 3: 'Terra', 4: 'Ventus', 5: 'Lux', 6: 'Umbra' };

export function dsName(v) { return v != null ? (damageSourceNames[v] || v + ' (?)') : ''; }
export function dtName(v) { return v != null ? (damageTypeNames[v] || v + ' (?)') : ''; }
export function elName(v) { return v != null ? (elementTypeNames[v] || v + ' (?)') : ''; }
export function htName(v) { return v == 1 ? 'Actor' : v == 2 ? 'Weapon' : v == 5 ? 'Area' : 'Unknown'; }
export function cleanOwner(s) { return s ? String(s).replace(/^\[|\]$/g, '') : '?'; }

export function isPlayerHit(ev) {
    return ev.Type === 'Hit' && (ev.HitConfig || {}).sourceType === 1;
}

export function hitSkillStr(hc, escFn) {
    const skillPart = (hc && hc.skillTitle) ? (escFn ? escFn(hc.skillTitle) : hc.skillTitle) : '';
    const hitPart = hc && hc.hitNum != null ? ` (#${hc.hitNum})` : '';
    return (skillPart || hitPart) ? ` - ${skillPart}${hitPart}` : '';
}

export function parseTimeToMs(t) {
    if (!t) return 0;
    const m = String(t).match(/(\d+):(\d+)\.(\d+)/);
    if (!m) return 0;
    return parseInt(m[1], 10) * 60000 + parseInt(m[2], 10) * 1000 + parseInt(m[3], 10);
}

export const DC_PCT_FIELDS = new Set([
    'multiplier', 'atkPct', 'elemPct', 'elemTakenPct',
    'dmgTypePct', 'dmgTypeTakenPct', 'critRate', 'critDmg',
    'penRes', 'defAmend', 'envAmend',
]);

export function fmtVal(v, key) {
    if (v == null || isNaN(v)) return '—';
    if (key && DC_PCT_FIELDS.has(key)) {
        const pct = v * 100;
        const str = Number.isInteger(pct)
            ? pct.toLocaleString()
            : parseFloat(pct.toFixed(2)).toLocaleString();
        return str + '%';
    }
    if (Number.isInteger(v)) return v.toLocaleString();
    return v.toFixed(4).replace(/\.?0+$/, '');
}

export function fillSelectOptions(sel, values, opts) {
    if (!sel) return;
    const o = opts || {};
    const max = o.max;
    const keep = o.keepVal != null ? String(o.keepVal) : '';
    sel.innerHTML = `<option value="">${o.emptyLabel || 'All'}</option>`;
    const addOption = (v, label) => {
        const disp = (max != null && label.length > max) ? label.slice(0, max) + '…' : label;
        const el = document.createElement('option');
        el.value = String(v);
        el.textContent = disp;
        if (max != null) el.title = label;
        sel.appendChild(el);
    };
    [...values].sort(o.sortFn || undefined).forEach(v => addOption(v, o.format ? o.format(v) : String(v)));
    if (o.keepVanished && keep && ![...sel.options].some(el => el.value === keep)) {
        addOption(keep, o.format ? o.format(keep) : keep);
    }
    sel.value = keep && [...sel.options].some(el => el.value === keep) ? keep : '';
}

export function perfStart(tag) {
    const base = performance.now();
    console.log(`[${tag}] compute start`);
    const fmt = (ms) => `${ms < 100 ? ms.toFixed(1) : Math.round(ms)} ms`;
    const pf = (label, since) => {
        const t = performance.now();
        console.log(`[${tag}] ${label}: ${fmt(t - (since ?? base))} (t=+${((t - base) / 1000).toFixed(2)} s)`);
        return t;
    };
    pf.dur = (label, ms) => {
        console.log(`[${tag}] ${label}: ${fmt(ms)} (t=+${((performance.now() - base) / 1000).toFixed(2)} s)`);
        return performance.now();
    };
    return pf;
}
