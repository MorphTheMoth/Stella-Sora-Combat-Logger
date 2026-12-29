// ─── tabs/logTab.js ───────────────────────────────────────────────────────────
// Raw Combat Log tab: virtualized event list, expandable bodies, Ctrl+F search,
// and incremental streaming fold.
//
// Bug fixes over legacy log.js:
//   - hitBody checks `hc.sourceType === 1` instead of dead `ev.sourceType == 'Player'`.
//   - Escapes Buff owner name in the event header.

import {
    esc, dtName, elName, dsName, htName,
    hitSkillStr, parseTimeToMs, cleanOwner, perfStart,
} from '../core/utils.js';
import { VirtList } from '../core/virtlist.js';
import { getActiveTab } from '../core/tabs.js';
import {
    attrName, effectAttrLabel, effectTypeName, effectSubTypeName,
    resolveRecordDiscName, dcDiscInferBuild, dcDiscCompositeStat,
} from '../data/tables.js';
import {
    getAllEvents, getEventByOrigIndex, getCachedEventDetail, fetchEventDetail,
    isBacklogDone, getCurrentLogName,
} from '../data/logLoader.js';
import {
    filterState, fcRefilterDomain, fcFoldEvent, fcFollowAutoDefender, fcRenderSelects,
} from '../state/filters.js';

let filtered = [];
let filteredDirty = false;
let pendingResetOpen = false;
let refreshTimer = null;
let foldedCount = 0;

let searchQuery = '';
let searchMatches = [];
let searchMatchIdx = -1;
let searchDebounce = null;

let vl = null;
let container = null;
let content = null;
let onIncrementalCallback = null;

function normalizeSearch(s) {
    return s.replace(/[,.]/g, '');
}

function evActorLabel(ev, field) {
    const raw = ev[field];
    if (!raw) return '';
    const disp = ev[field + 'Display'] || raw;
    const clean = cleanOwner(disp);
    return clean !== String(raw) ? `${clean} (${raw})` : String(raw);
}

function getEventSearchText(ev) {
    if (ev._searchText !== undefined) return ev._searchText;
    let typeText = ev.Type || '';
    if (ev.Type === 'Buff') {
        typeText = ev.SubType === 'Effect'
            ? (ev.Action === 'Add' ? 'Effect Add' : 'Effect Remove')
            : (ev.Action === 'Add' ? 'Buff Add' : 'Buff Remove');
    }
    const parts = [typeText];
    if (ev.Type === 'Hit') {
        const hc = ev.HitConfig || {}, dp = ev.DamageParams || {};
        parts.push(ev.AttackerDisplay || ev.Attacker || '');
        parts.push((hc.skillTitle || '') + (hc.hitNum ? ` (#${hc.hitNum})` : ''));
        if (dp.skillPercentAmend != null) parts.push((dp.skillPercentAmend / 10000).toFixed(2) + '%');
        if (dp.finalDamage != null) {
            parts.push(String(dp.finalDamage));
            parts.push(Number(dp.finalDamage).toLocaleString());
        }
        parts.push('Dmg');
    } else if (ev.Type === 'Buff') {
        parts.push(ev.SubType || '');
        parts.push(cleanOwner(ev.OwnerDisplay || ev.Owner || ''));
        parts.push(ev.Name || ev.ConfigId || '');
        parts.push(ev.Action || '');
        if (ev.ReasonName) parts.push(ev.ReasonName);
        if (ev.Stacks != null && ev.Stacks > 0) parts.push('x' + ev.Stacks);
    } else if (ev.Type === 'Skill Cast') {
        parts.push(ev.Owner || '');
        parts.push(ev.Name || ev.SkillId || '');
    } else if (ev.Type === 'CombatEvent') {
        parts.push('event', ev.Event || '');
        for (const f of ['Actor', 'Target', 'Owner', 'Source', 'From', 'To', 'Killer']) {
            if (!ev[f]) continue;
            parts.push(ev[f]);
            if (ev[f + 'Display']) parts.push(cleanOwner(ev[f + 'Display']));
        }
        for (const k of ['Element', 'ElementTag', 'TriggerType', 'ShieldId', 'IsRecovery',
            'CurrentHp', 'MaxHp', 'SkillId', 'SkillName', 'SkillSlotType', 'Broken', 'Count']) {
            if (ev[k] != null) parts.push(String(ev[k]));
        }
    } else if (ev.Type === 'Input') {
        parts.push('input', ev.Kind || '', ev.Key || '', ev.State || '');
        if (ev.Moving != null) parts.push(ev.Moving ? 'moving' : 'stopped');
        if (ev.Sim) parts.push('sim');
        if (ev.Actor) {
            parts.push(ev.Actor);
            if (ev.ActorDisplay) parts.push(cleanOwner(ev.ActorDisplay));
        }
    }
    return (ev._searchText = parts.join(' ').toLowerCase());
}

function logMatchesSearch(ev) {
    const q = filterState.hitSearchQuery.trim();
    if (!q) return true;
    return normalizeSearch(getEventSearchText(ev)).includes(normalizeSearch(q.toLowerCase()));
}

function computeFilteredFull() {
    let evs = fcRefilterDomain('log');
    if (filterState.hitSearchQuery.trim()) evs = evs.filter(logMatchesSearch);
    return evs;
}

// ─── Body builders ────────────────────────────────────────────────────────────
function sideSection(subOpenStates, oi, key, label, headerRow, rows, wide) {
    if (!rows) return '';
    const open = subOpenStates[`${oi}_${key}-${oi}`] ? ' open' : '';
    return `<div class="collapsible-toggle${open}" data-target="${key}-${oi}">${label}</div>
        <div class="collapsible-content" id="${key}-${oi}" style="${open ? 'display:block' : ''}"><table${wide ? ` class="${wide}"` : ''}>${headerRow}${rows}</table></div>`;
}

function buffRows(buffs) {
    return (buffs || []).map(b =>
        `<tr><td>${esc(b.name)}</td><td>${b.stacks || '1'}</td><td>${b.leftTime != null ? b.leftTime.toFixed(1) + 's' : 'inf'}</td><td>${b.totalTime != null ? b.totalTime.toFixed(1) + 's' : '-'}</td><td>${b.configId}</td></tr>`
    ).join('') || '';
}

function effectRows(effects) {
    if (!effects?.length) return '';
    const m = new Map();
    for (const e of effects) {
        const id = e.configId;
        if (!m.has(id)) m.set(id, { e, count: 0 });
        m.get(id).count++;
    }
    let h = '';
    m.forEach((v, id) => {
        const e = v.e;
        const etName = e.effectType != null ? effectTypeName(e.effectType) : '';
        const atName = e.attrType != null ? effectAttrLabel(e.attrType, e.subType, e.effectType) : '';
        const stName = e.subType != null ? effectSubTypeName(e.subType, e.effectType) : '';
        const raw = e.value;
        const val = raw != null ? (Math.abs(raw) < 15 ? (raw * 100).toFixed(2) + '%' : raw) : '';
        const inherited = e.fromOwnerSnapshot ? ' style="background:#2a2a2a"' : '';
        h += `<tr${inherited}><td>${esc(e.name)}</td><td>${v.count}</td><td>${esc(etName)}</td><td>${esc(atName)}</td><td>${esc(stName)}</td><td>${val}</td><td>${id}</td></tr>`;
    });
    return h;
}

function attrDictRows(list) {
    return (list || []).map(a => {
        const atName = a.attrType != null ? attrName(a.attrType) : '';
        const stName = a.subType != null ? effectSubTypeName(a.subType) : '';
        const raw = a.value;
        const val = raw != null ? (Math.abs(raw) < 15 ? (raw * 100).toFixed(2) + '%' : raw) : '';
        return `<tr><td>${esc(a.name || String(a.attrId))}</td><td>${a.stacks}</td><td>${esc(atName)}</td><td>${esc(stName)}</td><td>${val}</td><td>${a.valueConfigId != null ? a.valueConfigId : '-'}</td><td>${a.attrId}</td></tr>`;
    }).join('') || '';
}

function statsRows(attrs) {
    return (attrs || [])
        .map((a, idx) => ({ a, idx }))
        .filter(({ a }) => a && (a.origin != null || a.base != null || a.pct != null || a.abs != null || a.limPct != null))
        .map(({ a, idx }) => {
            const nm = a.name || attrName(a.id != null ? a.id : idx);
            return `<tr><td>${esc(nm)}</td><td>${a.origin != null ? a.origin : ''}</td><td>${a.base != null ? a.base : ''}</td><td>${a.pct != null ? a.pct : ''}</td><td>${a.abs != null ? a.abs : ''}</td><td>${a.limPct != null ? a.limPct : ''}</td></tr>`;
        })
        .join('') || '';
}

function fmtEnergyNum(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '?';
    return n.toFixed(4).replace(/\.?0+$/, '') || '0';
}

function formatEnergyCell(ev, hc) {
    const en = ev.Energy;
    if (!en) return hc.energyCharge != null ? fmtEnergyNum(hc.energyCharge) : '?';

    const gained = Number(en.gained) || 0;
    const raw = Number(en.raw) || 0;
    const val = Math.abs(gained - raw) > 1e-6
        ? `${fmtEnergyNum(gained)} / ${fmtEnergyNum(raw)}`
        : fmtEnergyNum(gained);

    const meta = [];
    if (en.poolMax != null) meta.push(`${fmtEnergyNum(en.poolCur ?? 0)}/${fmtEnergyNum(en.poolMax)}`);
    if (en.reason === 'capped' || en.reason === 'partial') meta.push('capped');
    else if (en.reason === 'duplicate') meta.push('already gained');
    else if (en.reason === 'expired') meta.push('expired');
    else if (en.reason === 'uncapped') meta.push('uncapped');
    else if (en.reason === 'dot') meta.push('DoT');

    return meta.length ? `${val} (${meta.join(', ')})` : val;
}

function hitBody(ev, oi, subOpenStates) {
    const hc = ev.HitConfig || {}, dp = ev.DamageParams || {};
    // Fixed bug: check hc.sourceType === 1 instead of non-existent ev.sourceType == 'Player'
    const charLabel = hc.sourceType === 1 ? (hc.charName || ev.AttackerDisplay || '?') : (ev.AttackerDisplay || ev.Attacker || '?');
    let h = `<div class="section"><h4>Hit Information</h4><table class="kv">
        <tr><th>Character</th><td>${esc(charLabel)}</td></tr>
        <tr><th>Skill</th><td>${esc(hc.skillTitle || '?')} (ID: ${esc(hc.skillId || '')})</td></tr>
        <tr><th>Hit</th><td>#${esc(hc.hitNum || '')} (ID: ${esc(hc.hitDamageId || '')})</td></tr>
        <tr><th>Skill Level</th><td>${esc(dp.skillLevel || '')}</td></tr>
        <tr><th>Critical</th><td>${dp.isCrit ? 'Yes' : 'No'}</td></tr>
        <tr><th>Source Type</th><td>${dsName(hc.sourceType)}</td></tr>
        <tr><th>Damage Type</th><td>${dtName(hc.damageType)}</td></tr>
        <tr><th>Element Type</th><td>${elName(hc.elementType)}</td></tr>
        <tr><th>Energy Charge</th><td>${formatEnergyCell(ev, hc)}</td></tr>
        <tr><th>Hit Type</th><td>${htName(ev.HitType)}</td></tr>
        ${ev.SnapshotAt ? `<tr><th>Snapshot Age</th><td>${((parseTimeToMs(ev.Time) - parseTimeToMs(ev.SnapshotAt)) / 1000).toFixed(3)}s ago</td></tr>` : ''}
        ${ev.SummonAttrType !== undefined ? `<tr><th>Summon Attr Type</th><td>${ev.UseSummonHit ? 'Live' : ev.SummonAttrType === 1 ? 'inherit' : ev.SummonAttrType === 2 ? 'inheritByInitialSnapshot' : ev.SummonAttrType}</td></tr>` : ''}
    </table></div>`;

    const dmgOpen = subOpenStates[`${oi}_dmg-${oi}`] ? ' open' : '';
    h += `<div class="section"><div class="collapsible-toggle${dmgOpen}" data-target="dmg-${oi}">Damage Calculation</div>
    <div class="collapsible-content" id="dmg-${oi}" style="${dmgOpen ? 'display:block' : ''}"><table class="kv">
        <tr><th>Final Damage</th><td><strong>${Number(dp.finalDamage).toLocaleString()}</strong></td></tr>
        <tr><th>Crit Ratio</th><td>${dp.critRatio != null ? dp.critRatio.toFixed(4) : ''}</td></tr>
        <tr><th>Base Multiplier</th><td>${dp.skillPercentAmend != null ? (dp.skillPercentAmend / 10000).toFixed(2) + '%' : ''}</td></tr>
        <tr><th>Slot DMG Ratio</th><td>${dp.slotDmgRatio != null ? dp.slotDmgRatio.toFixed(4) : ''}</td></tr>
        <tr><th>Element %</th><td>${dp.fromEE != null ? dp.fromEE.toFixed(4) : ''}</td></tr>
        <tr><th>Perk Intensity</th><td>${dp.perkIntensityRatio != null ? dp.perkIntensityRatio.toFixed(4) : ''}</td></tr>
        <tr><th>Skill Intensity</th><td>${dp.skillIntensityRatio != null ? dp.skillIntensityRatio.toFixed(4) : ''}</td></tr>
        <tr><th>Toughness Broken</th><td>${dp.toughnessBrokenDmgRatio != null ? dp.toughnessBrokenDmgRatio.toFixed(4) : ''}</td></tr>
        <tr><th>DEF Amend</th><td>${dp.defAmend != null ? dp.defAmend.toFixed(4) : ''}</td></tr>
        <tr><th>ER Amend</th><td>${dp.erAmend != null ? dp.erAmend.toFixed(4) : ''}</td></tr>
        <tr><th>Env Amend</th><td>${dp.envAmendRatio != null ? dp.envAmendRatio.toFixed(4) : ''}</td></tr>
    </table></div></div>`;

    h += `<div class="section"><h4>Attacker: ${esc(ev.AttackerDisplay || ev.Attacker || '?')}</h4>`;
    if (ev.AttackerBuffs?.buffs?.length) {
        h += sideSection(subOpenStates, oi, 'abuffs', `Attacker Buffs (${ev.AttackerBuffs.buffs.length})`, '<tr><th>Name</th><th>Stacks</th><th>Left</th><th>Total</th><th>ID</th></tr>', buffRows(ev.AttackerBuffs.buffs));
    }
    if (ev.AttackerEffects?.effects?.length) {
        h += sideSection(subOpenStates, oi, 'aeffects', `Attacker Effects (${ev.AttackerEffects.effects.length})`, '<tr><th>Name</th><th>Count</th><th>Type</th><th>Attr</th><th>SubType</th><th>Value</th><th>ID</th></tr>', effectRows(ev.AttackerEffects.effects), 'wide-name');
    }
    if (ev.AttackerRecord?.effects?.length) {
        const recRows = ev.AttackerRecord.effects.filter(e => e.source === 'Discs' || e.source === 'Record Stats');
        const embRows = ev.AttackerRecord.effects.filter(e => e.source !== 'Discs' && e.source !== 'Record Stats');
        const recRowHtml = (e) => {
            const atName = e.attrType != null ? attrName(e.attrType) : '-';
            const raw = e.value;
            const val = raw != null ? (Math.abs(raw) < 15 ? (raw * 100).toFixed(2) + '%' : raw.toLocaleString()) : '';
            return `<tr><td>${esc(e.name)}</td><td>${esc(atName)}</td><td>${val}</td></tr>`;
        };
        if (recRows.length) {
            h += sideSection(subOpenStates, oi, 'arecord', `Attacker Record (${recRows.length})`, '<tr><th>Name</th><th>Attr</th><th>Value</th></tr>', recRows.map(recRowHtml).join(''), 'wide-name');
        }
        if (embRows.length) {
            h += sideSection(subOpenStates, oi, 'aemb', `Emblems (${embRows.length})`, '<tr><th>Name</th><th>Attr</th><th>Value</th></tr>', embRows.map(recRowHtml).join(''), 'wide-name');
        }
    }
    if (ev.AttackerAttrDict?.length) {
        h += sideSection(subOpenStates, oi, 'aattrdict', `Attacker Attr Dict (${ev.AttackerAttrDict.length})`, '<tr><th>Name</th><th>Stacks</th><th>Attr</th><th>SubType</th><th>Value</th><th>Value Config ID</th><th>Attr ID</th></tr>', attrDictRows(ev.AttackerAttrDict), 'wide-name');
    }
    if (ev.AttackerStats?.attrs?.length) {
        h += sideSection(subOpenStates, oi, 'astats', 'Attacker Stats', '<tr><th>Name</th><th>Origin</th><th>Base</th><th>Pct</th><th>Abs</th><th>LimPct</th></tr>', statsRows(ev.AttackerStats.attrs));
    }
    h += `</div>`;

    h += `<div class="section"><h4>Defender: ${esc(ev.DefenderDisplay || ev.Defender || '?')}</h4>`;
    if (ev.DefenderBuffs?.buffs?.length) {
        h += sideSection(subOpenStates, oi, 'dbuffs', `Defender Buffs (${ev.DefenderBuffs.buffs.length})`, '<tr><th>Name</th><th>Stacks</th><th>Left</th><th>Total</th><th>ID</th></tr>', buffRows(ev.DefenderBuffs.buffs));
    }
    if (ev.DefenderEffects?.effects?.length) {
        h += sideSection(subOpenStates, oi, 'deffects', `Defender Effects (${ev.DefenderEffects.effects.length})`, '<tr><th>Name</th><th>Count</th><th>Type</th><th>Attr</th><th>SubType</th><th>Value</th><th>ID</th></tr>', effectRows(ev.DefenderEffects.effects), 'wide-name');
    }
    if (ev.DefenderAttrDict?.length) {
        h += sideSection(subOpenStates, oi, 'dattrdict', `Defender Attr Dict (${ev.DefenderAttrDict.length})`, '<tr><th>Name</th><th>Stacks</th><th>Attr</th><th>SubType</th><th>Value</th><th>Value Config ID</th><th>Attr ID</th></tr>', attrDictRows(ev.DefenderAttrDict), 'wide-name');
    }
    if (ev.DefenderStats?.attrs?.length) {
        h += sideSection(subOpenStates, oi, 'dstats', 'Defender Stats', '<tr><th>Name</th><th>Origin</th><th>Base</th><th>Pct</th><th>Abs</th><th>LimPct</th></tr>', statsRows(ev.DefenderStats.attrs));
    }
    h += `</div>`;
    return h;
}

function buffBody(ev) {
    const dash = '-';
    const src = ev.SourceDisplay || ev.Source;
    return `<div class="section"><h4>Buff / Effect Details</h4><table class="kv">
        <tr><th>Name</th><td>${esc(ev.Name || ev.ConfigId)}</td></tr>
        <tr><th>Action</th><td>${esc(ev.Action || dash)}</td></tr>
        <tr><th>Owner</th><td>${esc(cleanOwner(ev.OwnerDisplay || ev.Owner || dash))}</td></tr>
        <tr><th>Source</th><td>${src ? esc(cleanOwner(src)) : dash}</td></tr>
        <tr><th>Stacks</th><td>${ev.Stacks != null ? ev.Stacks : dash}</td></tr>
        <tr><th>Type</th><td>${ev.SubType ? esc(ev.SubType) : dash}</td></tr>
        <tr><th>${ev.Action === 'Add' ? 'Add Type' : 'Remove Type'}</th><td>${ev.ReasonName ? esc(ev.ReasonName) + (ev.Reason != null ? ` (${ev.Reason})` : '') : dash}</td></tr>
        <tr><th>Config ID</th><td>${ev.ConfigId}</td></tr>
    </table></div>`;
}

function skillBody(ev) {
    return `<div class="section"><h4>Skill Cast Details</h4><table class="kv">
        <tr><th>Skill Name</th><td>${esc(ev.Name || ev.SkillId)}</td></tr>
        <tr><th>Owner</th><td>${esc(ev.Owner || '?')}</td></tr>
        ${ev.SkillType ? `<tr><th>Type</th><td>${esc(ev.SkillType)}</td></tr>` : ''}
        <tr><th>Skill ID</th><td>${ev.SkillId}</td></tr>
        ${ev.FCPath ? `<tr><th>FC Path</th><td>${esc(ev.FCPath)}</td></tr>` : ''}
    </table></div>`;
}

const ACTOR_EVENT_FIELDS = new Set(['Actor', 'Target', 'Owner', 'Source', 'From', 'To', 'Killer']);
const EVENT_FIELD_LABELS = {
    Actor: 'Actor', Target: 'Target', Owner: 'Owner', Source: 'Source',
    From: 'From', To: 'To', Killer: 'Killer',
    Element: 'Element', ElementTag: 'Element Tag', TriggerType: 'Trigger Type',
    ShieldId: 'Shield ID', IsRecovery: 'Is Recovery', CurrentHp: 'Current HP',
    MaxHp: 'Max HP', SkillId: 'Skill ID', SkillName: 'Skill Name',
    SkillSlotType: 'Skill Slot Type', Broken: 'Broken', Count: 'Count',
    Kind: 'Kind', Key: 'Key', State: 'State', Sim: 'Simulated', Moving: 'Moving',
};

function eventFieldLabel(k) {
    return EVENT_FIELD_LABELS[k] || k.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
}

function fmtEventVal(v) {
    if (v === true) return 'Yes';
    if (v === false) return 'No';
    if (v == null) return '-';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
}

function combatEventBody(ev) {
    const rows = [`<tr><th>Event</th><td>${esc(ev.Event || '-')}</td></tr>`];
    for (const k of Object.keys(ev)) {
        if (k.startsWith('_') || k === 'Type' || k === 'Event' || k === 'Time' || k.endsWith('Display')) continue;
        let val;
        if (ACTOR_EVENT_FIELDS.has(k) && ev[k]) val = evActorLabel(ev, k);
        else if (k === 'SkillId' && ev.SkillName) val = `${ev.SkillName} (${ev.SkillId})`;
        else val = fmtEventVal(ev[k]);
        rows.push(`<tr><th>${esc(eventFieldLabel(k))}</th><td>${esc(val)}</td></tr>`);
    }
    return `<div class="section"><h4>Combat Event Details</h4><table class="kv">${rows.join('')}</table></div>`;
}

function inputBody(ev) {
    const rows = [];
    const order = ['Kind', 'Actor', 'Key', 'State', 'Sim', 'Moving'];
    const seen = new Set(['Type', 'Time']);
    for (const k of order) {
        if (ev[k] == null) continue;
        seen.add(k);
        const val = (ACTOR_EVENT_FIELDS.has(k) && ev[k]) ? evActorLabel(ev, k) : fmtEventVal(ev[k]);
        rows.push(`<tr><th>${esc(eventFieldLabel(k))}</th><td>${esc(val)}</td></tr>`);
    }
    for (const k of Object.keys(ev)) {
        if (seen.has(k) || k.startsWith('_') || k.endsWith('Display')) continue;
        rows.push(`<tr><th>${esc(eventFieldLabel(k))}</th><td>${esc(fmtEventVal(ev[k]))}</td></tr>`);
    }
    return `<div class="section"><h4>Input Details</h4><table class="kv">${rows.join('')}</table></div>`;
}

function combatEventSummary(ev) {
    const bits = [];
    switch (ev.Event) {
        case 'MarkTrigger':
            if (ev.Actor) bits.push(evActorLabel(ev, 'Actor'));
            if (ev.Target) bits.push('-> ' + evActorLabel(ev, 'Target'));
            if (ev.Element) bits.push(elName(ev.Element));
            if (ev.ElementTag != null) bits.push('tag ' + ev.ElementTag);
            if (ev.TriggerType != null) bits.push('trigger ' + ev.TriggerType);
            break;
        case 'ShieldAdd':
            if (ev.From) bits.push('from ' + evActorLabel(ev, 'From'));
            if (ev.To) bits.push('to ' + evActorLabel(ev, 'To'));
            if (ev.ShieldId != null) bits.push('shield ' + ev.ShieldId);
            break;
        case 'HpChanged':
            if (ev.Actor) bits.push(evActorLabel(ev, 'Actor'));
            if (ev.CurrentHp != null && ev.MaxHp != null) {
                bits.push(`${Math.round(ev.CurrentHp)}/${Math.round(ev.MaxHp)}`);
            }
            if (ev.IsRecovery) bits.push('recovery');
            break;
        case 'Toughness':
            if (ev.Actor) bits.push(evActorLabel(ev, 'Actor'));
            if (ev.Source) bits.push('source ' + evActorLabel(ev, 'Source'));
            bits.push(ev.Broken ? 'broken' : 'not broken');
            break;
        case 'FateCardCount':
            if (ev.Count != null) bits.push('count ' + ev.Count);
            break;
        case 'MinionOwner':
            if (ev.Actor) bits.push(evActorLabel(ev, 'Actor'));
            if (ev.Owner) bits.push('owner ' + evActorLabel(ev, 'Owner'));
            break;
        default:
            if (ev.Actor) bits.push(evActorLabel(ev, 'Actor'));
            if (ev.Target) bits.push('-> ' + evActorLabel(ev, 'Target'));
            if (ev.SkillId != null) bits.push(ev.SkillName || `skill ${ev.SkillId}`);
            if (ev.SkillSlotType != null) bits.push('slot ' + ev.SkillSlotType);
            break;
    }
    return bits.filter(Boolean).join(' - ');
}

function inputSummary(ev) {
    if (ev.Kind === 'Button') return `${ev.Key || '?'} ${ev.State || ''}${ev.Sim ? ' (sim)' : ''}`.trim();
    if (ev.Kind === 'Assist') return `${evActorLabel(ev, 'Actor')} ${ev.Key || ''}`.trim();
    if (ev.Kind === 'Move') return ev.Moving ? 'moving' : 'stopped';
    const bits = [];
    if (ev.Kind) bits.push(ev.Kind);
    if (ev.Actor) bits.push(evActorLabel(ev, 'Actor'));
    if (ev.Key) bits.push(ev.Key);
    if (ev.State) bits.push(ev.State);
    if (ev.Moving != null) bits.push(ev.Moving ? 'moving' : 'stopped');
    return bits.join(' - ');
}

export function buildEventBody(ev, subOpenStates = null, bodyEl = null, onLoaded = null) {
    const states = subOpenStates || (vl ? vl.subOpenStates : {});
    if (!ev) return '';
    const oi = ev._origIndex;
    if (ev.Type === 'Hit') {
        if (ev._isSummary) {
            const cached = getCachedEventDetail(oi);
            if (cached) return hitBody(cached, oi, states);
            if (bodyEl) {
                fetchEventDetail(oi).then(fullEv => {
                    if (!fullEv || !bodyEl.isConnected) return;
                    const parent = bodyEl.closest('.event');
                    if (parent && !parent.classList.contains('open')) return;
                    bodyEl.innerHTML = hitBody(fullEv, oi, states);
                    if (onLoaded) onLoaded();
                });
            }
            return `<div class="section" style="color:#666;font-style:italic;padding:8px">Loading details…</div>`;
        }
        return hitBody(ev, oi, states);
    }
    if (ev.Type === 'Buff') return buffBody(ev);
    if (ev.Type === 'Skill Cast') return skillBody(ev);
    if (ev.Type === 'CombatEvent') return combatEventBody(ev);
    if (ev.Type === 'Input') return inputBody(ev);
    if (ev.Type === 'Reset') return '<div class="section" style="text-align:center;color:#5a3030;padding:10px 0;">battle restarted</div>';
    if (ev.Type === 'Record' || ev.Type === 'Origin') {
        let h = `<div class="section"><h4>Record</h4><table class="kv">
            <tr><th>Mode</th><td>${esc(ev.mode || '')}</td></tr>
            <tr><th>Team</th><td>${esc((ev.team || []).join(', '))}</td></tr>`;
        (ev.discStats || []).forEach(d => {
            const name = resolveRecordDiscName(d.id) || ('Disc ' + d.id);
            const parts = Object.entries(d.attrs || {}).map(([k, v]) =>
                ev.pct?.[k] ? `${k} +${(v * (ev.ifp || 1e-4) * 100).toFixed(2)}%` : `${k} +${v}`
            );
            const inferred = dcDiscInferBuild(d.id, d.attrs || {});
            const comp = inferred?.compositeEffectId ? dcDiscCompositeStat(inferred.compositeEffectId) : null;
            if (comp) parts.push(`${comp.label} +${(comp.value * 100).toFixed(2)}%`);
            h += `<tr><th>${esc(name)}</th><td>${esc(parts.join(', ') || '(no stats)')}</td></tr>`;
        });
        h += `</table></div>`;
        return h;
    }
    return `<pre>${esc(JSON.stringify(ev, null, 2))}</pre>`;
}

function createEventDiv(ev, filteredIdx) {
    const oi = ev._origIndex;
    const isOpen = vl.openStates[oi] || false;
    const div = document.createElement('div');
    div.className = 'event' + (isOpen ? ' open' : '') + (ev.Type === 'Reset' || ev.Type === 'Record' ? ' event-reset' : '');
    div.style.top = vl.topOf(filteredIdx) + 'px';
    div.dataset.origIndex = oi;
    div.dataset.filteredIndex = filteredIdx;

    const header = document.createElement('div');
    header.className = 'event-header';
    const h3 = document.createElement('h3');

    let typeText = ev.Type;
    if (ev.Type === 'Buff') {
        typeText = ev.SubType === 'Effect'
            ? (ev.Action === 'Add' ? 'Effect Add' : 'Effect Remove')
            : (ev.Action === 'Add' ? 'Buff Add' : 'Buff Remove');
    } else if (ev.Type === 'CombatEvent') {
        typeText = 'Event';
    }
    h3.innerHTML = `<span class="time">${esc(ev.Time || '--:--')}</span> <span class="type">${esc(typeText)}</span>`;

    let desc = '';
    if (ev.Type === 'Hit') {
        const dp = ev.DamageParams || {};
        const attName = esc(ev.AttackerDisplay || ev.Attacker || '?');
        const skillStr = hitSkillStr(ev.HitConfig, esc);
        const baseMult = dp.skillPercentAmend != null ? ` [${(dp.skillPercentAmend / 10000).toFixed(2)}%]` : '';
        const snapAgeSec = ev.SnapshotAt ? (parseTimeToMs(ev.Time) - parseTimeToMs(ev.SnapshotAt)) / 1000 : null;
        const snapAge = snapAgeSec ? ` [${snapAgeSec.toFixed(3)}s ago]` : '';
        desc = `${attName}${skillStr}${baseMult}${snapAge} - Dmg: ${Number(dp.finalDamage).toLocaleString()}`;
    } else if (ev.Type === 'Buff') {
        // Fixed bug: HTML-escape owner
        const owner = esc(cleanOwner(ev.OwnerDisplay || ev.Owner || '?'));
        const name = esc(ev.Name || ev.ConfigId);
        const stacks = (ev.Stacks != null && ev.Stacks > 0) ? ' x' + ev.Stacks : '';
        desc = `${owner} - ${name}${stacks}`;
    } else if (ev.Type === 'Skill Cast') {
        desc = `${esc(ev.Owner || '')} / ${esc(ev.Name || ev.SkillId)}`;
    } else if (ev.Type === 'CombatEvent') {
        const summary = combatEventSummary(ev);
        desc = `${esc(ev.Event || '')}${summary ? ' - ' + esc(summary) : ''}`;
    } else if (ev.Type === 'Input') {
        desc = esc(inputSummary(ev));
    } else if (ev.Type === 'Reset') {
        desc = 'battle restarted';
    } else if (ev.Type === 'Record') {
        desc = `record entered - team ${(ev.team || []).join(', ')}`;
    }
    h3.innerHTML += `<span class="desc">${desc}</span>`;
    header.appendChild(h3);
    header.insertAdjacentHTML('beforeend', '<span class="arrow">▶</span>');

    header.addEventListener('click', (e) => {
        e.stopPropagation();
        vl.toggleEvent(oi);
    });

    const body = document.createElement('div');
    body.className = 'event-body';
    if (isOpen) body.innerHTML = buildEventBody(ev, vl.subOpenStates, body, () => vl.remeasureOpenRow(oi));

    div.appendChild(header);
    div.appendChild(body);

    const trigger = document.createElement('div');
    trigger.className = 'spacer-trigger';
    trigger.addEventListener('click', e => { e.stopPropagation(); vl.toggleSpacer(oi); });
    div.appendChild(trigger);

    return div;
}

// ─── Ctrl+F Search ────────────────────────────────────────────────────────────
function applySearchHighlight() {
    if (!content) return;
    if (searchQuery) {
        const matchSet = new Set(searchMatches);
        const currentFi = searchMatchIdx >= 0 ? searchMatches[searchMatchIdx] : -1;
        content.querySelectorAll('.event').forEach(el => {
            const fi = parseInt(el.dataset.filteredIndex, 10);
            el.classList.toggle('search-match', matchSet.has(fi) && fi !== currentFi);
            el.classList.toggle('search-current', fi === currentFi);
        });
    } else {
        content.querySelectorAll('.event').forEach(el => {
            el.classList.remove('search-match', 'search-current');
        });
    }
}

function buildSearchMatches() {
    searchMatches = [];
    if (!searchQuery) return;
    const q = normalizeSearch(searchQuery.toLowerCase());
    for (let fi = 0; fi < filtered.length; fi++) {
        if (normalizeSearch(getEventSearchText(filtered[fi])).includes(q)) {
            searchMatches.push(fi);
        }
    }
}

function fixSearchIdx() {
    if (searchMatchIdx >= searchMatches.length) searchMatchIdx = searchMatches.length > 0 ? 0 : -1;
}

function updateSearchCount() {
    const el = document.getElementById('searchCount');
    if (!el) return;
    if (!searchQuery) { el.textContent = ''; return; }
    if (searchMatches.length === 0) { el.textContent = 'No matches'; el.style.color = '#a04040'; return; }
    el.style.color = '#888';
    el.textContent = `${searchMatchIdx + 1} / ${searchMatches.length}`;
}

function scrollToMatch(fi) {
    const top = vl.topOf(fi);
    const orig = filtered[fi]._origIndex;
    const itemH = (vl.heights[fi] - (vl.spacerByOrig.get(orig) || 0)) || vl.cfg.est;
    const viewH = container.clientHeight;
    const scrollTop = container.scrollTop;
    if (top < scrollTop) container.scrollTop = top;
    else if (top + itemH > scrollTop + viewH) container.scrollTop = top + itemH - viewH;
    vl.render();
}

export function navigateSearch(dir) {
    if (searchMatches.length === 0) return;
    searchMatchIdx = (searchMatchIdx + dir + searchMatches.length) % searchMatches.length;
    updateSearchCount();
    scrollToMatch(searchMatches[searchMatchIdx]);
}

export function openSearch() {
    document.getElementById('searchBar')?.classList.add('visible');
    document.getElementById('searchInput')?.focus();
}

export function closeSearch() {
    document.getElementById('searchBar')?.classList.remove('visible');
    searchQuery = '';
    searchMatches = [];
    searchMatchIdx = -1;
    const inp = document.getElementById('searchInput');
    if (inp) inp.value = '';
    updateSearchCount();
    if (vl) vl.render();
}

// ─── Refresh / render API ─────────────────────────────────────────────────────
export function updateLogStats() {
    const el = document.getElementById('stats');
    if (!el) return;
    if (!isBacklogDone()) {
        el.textContent = `loading '${getCurrentLogName()}'...`;
        return;
    }
    el.textContent = `${filtered.length} / ${getAllEvents().length} events`;
}

export function logRefilterAndRender(resetScroll = false, resetOpen = true) {
    if (!vl) return;
    const allEvents = getAllEvents();
    if (resetOpen) vl.reset();
    filtered = computeFilteredFull();
    vl.setFiltered(filtered);
    foldedCount = allEvents.length;
    vl.build(allEvents.length);
    buildSearchMatches();
    fixSearchIdx();
    updateSearchCount();
    updateLogStats();
    if (resetScroll || resetOpen) container.scrollTop = 0;
    fcRenderSelects('log', true);
    vl.render();
}

function foldIncremental() {
    const allEvents = getAllEvents();
    const start = foldedCount;
    if (start >= allEvents.length) {
        updateLogStats();
        fcRenderSelects('log', false);
        return;
    }
    if (!vl.fenwick || allEvents.length > vl.fenwick.size) {
        vl.build(vl.fenwick ? Math.max(vl.fenwick.size * 2, allEvents.length) : allEvents.length);
    }
    const searchStartFi = filtered.length;
    for (let i = start; i < allEvents.length; i++) {
        const ev = allEvents[i];
        foldedCount = i + 1;
        if (!fcFoldEvent(ev, 'log')) continue;
        if (!logMatchesSearch(ev)) continue;
        filtered.push(ev);
        vl.appendHeight(vl.heightFor(ev._origIndex) + vl.extraHeight(ev._origIndex));
    }
    vl.syncSpacer();
    if (searchQuery) {
        const q = normalizeSearch(searchQuery.toLowerCase());
        for (let fi = searchStartFi; fi < filtered.length; fi++) {
            if (normalizeSearch(getEventSearchText(filtered[fi])).includes(q)) {
                searchMatches.push(fi);
            }
        }
        fixSearchIdx();
        updateSearchCount();
    }
    updateLogStats();
    fcRenderSelects('log', false);
    vl.render();
}

function flushLogRefresh() {
    const resetOpen = pendingResetOpen;
    pendingResetOpen = false;
    if (resetOpen) filteredDirty = true;
    if (fcFollowAutoDefender('log')) filteredDirty = true;
    if (filteredDirty) {
        filteredDirty = false;
        const pf = resetOpen ? perfStart('LOG') : null;
        logRefilterAndRender(resetOpen, resetOpen);
        if (pf) pf('filter + log render');
    } else {
        foldIncremental();
        if (onIncrementalCallback) onIncrementalCallback();
    }
    if (fcFollowAutoDefender('log')) {
        logRefilterAndRender(false, false);
    }
}

export function scheduleLogRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
        refreshTimer = null;
        flushLogRefresh();
    }, 50);
}

export function markLogDirty(resetOpen = false) {
    filteredDirty = true;
    if (resetOpen) pendingResetOpen = true;
}

export function resetLogTab() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    filtered = [];
    filteredDirty = false;
    pendingResetOpen = false;
    foldedCount = 0;
    if (vl) {
        vl.reset();
        vl.setFiltered([]);
        vl.render();
    }
    updateLogStats();
}

export function onLogTabEnter() {
    if (filterState.dirtyLog) {
        filterState.dirtyLog = false;
        logRefilterAndRender(false, false);
    } else {
        fcRenderSelects('log', true);
        if (vl) vl.render();
    }
}

export function initLogTab({ onIncremental } = {}) {
    onIncrementalCallback = onIncremental || null;
    container = document.getElementById('scrollContainer');
    content = document.getElementById('scrollContent');
    vl = new VirtList({
        est: 40,
        buffer: 20,
        container,
        content,
        spacer: document.getElementById('scrollSpacer'),
        spacerHeight: 60,
        buildBody: (ev, bodyEl, onLoaded) => buildEventBody(ev, vl.subOpenStates, bodyEl, onLoaded),
        createRow: createEventDiv,
        decorate: applySearchHighlight,
        subKeyPrefix: '',
        getEvent: getEventByOrigIndex,
    });

    const searchInput = document.getElementById('searchInput');
    if (searchInput) {
        searchInput.addEventListener('input', e => {
            searchQuery = e.target.value.trim();
            if (searchDebounce) clearTimeout(searchDebounce);
            searchDebounce = setTimeout(() => {
                searchDebounce = null;
                buildSearchMatches();
                searchMatchIdx = searchMatches.length > 0 ? 0 : -1;
                updateSearchCount();
                if (searchMatchIdx >= 0) scrollToMatch(searchMatches[searchMatchIdx]);
                else vl.render();
            }, 100);
        });
        searchInput.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                e.preventDefault();
                navigateSearch(e.shiftKey ? -1 : 1);
            } else if (e.key === 'Escape') {
                closeSearch();
            }
        });
    }

    document.addEventListener('keydown', e => {
        if (getActiveTab() === 'log' && (e.ctrlKey || e.metaKey) && e.key === 'f') {
            e.preventDefault();
            openSearch();
        } else if (e.key === 'Escape' && document.getElementById('searchBar')?.classList.contains('visible')) {
            closeSearch();
        }
    });
}
