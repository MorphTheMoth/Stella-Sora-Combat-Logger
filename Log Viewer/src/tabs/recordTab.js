// ─── tabs/recordTab.js ────────────────────────────────────────────────────────
// Record editor tab: character columns (skills, potentials, talents), emblems,
// discs (copies + harmony layers), notes, build stats, and Nebula Builder export.
//
// Bug fixes over legacy record.js:
//   - recPatchAll counts fixed-level potential edits in `edited` so "Reset all" enables.
//   - Individual disc sub-row ↺ resets ONLY copies or ONLY that harmony slot.
//   - recApplyGemChange does not upper-clamp pot row[2], preventing cap swallowing.
//   - Clears recView.rec on empty state and detects streaming synthetic record growth.
//   - Handles slot-less gems consistently in recEmblemOrigMap & recEmblemRowsOfGem.
//   - Marks cleared emblem rows as .is-changed when a logged roll was removed.
//   - Batches "Reset all" into a single restamp + worker sync + recalc pass.

import { esc } from '../core/utils.js';
import { calcClient } from '../worker/calcClient.js';
import {
    REC_ELEM_TINT, recHeadUrl, recHeadFallbackUrl,
    recPotUrl, recNoteUrl, recDiscUrl, recInitials, recDiscTag,
} from '../core/art.js';
import {
    SKILL_SLOT_NAMES, SKILL_SLOT_ORDER, GEM_SLOT_TO_ACTION,
    EMBLEM_SLOT_NAME, RECORD_SKEY_TO_ATTR,
    charMeta, potentialNameById, gemAttrValueById, gemAttrValueByEffectId,
    emblemLinesBySlot, attrName, resolveActorKey, resolveRecordDiscName,
    subNoteName, discBonusNotesFor, dcDiscStarAtk, dcPotLevelable,
} from '../data/tables.js';
import {
    getOriginRecord, snapshotRecordGems,
    emblemLineOfEntry, emblemEntryLabel, emblemLineName, emblemLinesForChar,
} from '../data/recordEffects.js';
import {
    dcPotLevelInfo, dcSkillLevelInfo, dcCharLevelInfo,
    dcNoteLevelInfo, dcEnsureNoteLevel, dcDiscLevelInfo,
    dcDiscEffectiveStatValue, dcDiscEffectiveCompositeStat, dcRecordBuildLevelInfo, dcSyntheticRecord,
} from '../engine/levelTables.js';
import { dcTalentGroupsOf } from '../engine/simulations.js';
import { EC_UNROLLABLE_IDS } from '../engine/emblems.js';
import { captureRecordEdits } from '../engine/recordShare.js';
import { dcGroupSourceMatcher } from '../engine/simulations.js';
import {
    ctx,
    uiState,
    getFilteredHits,
    getCollectedEffects,
    isCollectCacheValid,
    setPotLevel,
    resetPotLevelChange,
    togglePotOff,
    talentIsOffNow,
    setTalentOff,
    setSkillLevel,
    resetSkillLevelChange,
    setCharLevel,
    resetCharLevelChange,
    setNoteLevel,
    resetNoteLevelChange,
    setDiscLevel,
    resetDiscLevel,
    setRecordBuildLevel,
    resetRecordBuildLevel,
    setDiscCopies,
    setDiscHarmony,
    resetDiscCopies,
    resetDiscHarmony,
    commitRecordEmblemEdit,
    resetAllRecordEdits,
} from '../state/calcStore.js';

const REC_POT_MAX = 9;
const REC_POT_BASE = 6;
const REC_EMB_ROWS = 4;
const REC_EMB_TIERS = [1, 2, 3];
const REC_BUILDER_URL = 'https://morphthemoth.github.io/Nebula-Record-Builder/';

export function captureSharedRecordEdits() {
    const rec = getOriginRecord();
    if (!rec) throw new Error('This log has no recorded build to share.');
    const descriptions = [];
    const talentKeys = new Set();
    const talentGroups = [];
    for (const ch of rec.chars || []) {
        const name = resolveActorKey('p:' + ch.charId) || String(ch.charId);
        for (const row of [recCharLevelRow(ch), ...recPotRows(ch), ...recSkillRows(ch)]) {
            if (row.change) {
                const original = row.kind === 'char' ? ch.level : row.edit - row.change;
                descriptions.push(`${name}: ${row.name} ${original} → ${row.edit}`);
            }
        }
        for (const row of recTalentRows(ch)) {
            if (!row.off) continue;
            descriptions.push(`${name}: ${row.name} disabled`);
            talentGroups.push([row.unit, row.index]);
            const matches = dcGroupSourceMatcher(`talent:${row.unit}|${row.index}`);
            for (const effect of getCollectedEffects()) if (matches(effect.source, effect.name)) talentKeys.add(effect.key);
        }
        for (const slot of REC_EMB_TIERS) {
            if (!recEmblemIsEdited(rec, ch, slot)) continue;
            const labels = rows => rows.filter(r => r.lineKey && r.entryId).map(r => {
                const line = emblemLinesBySlot.get(slot)?.get(r.lineKey);
                const entry = line?.entries.find(e => String(e.id) === String(r.entryId));
                return line && entry ? `${emblemLineName(line, ch.charId)} ${emblemEntryLabel(line, entry)}` : r.entryId;
            }).join(', ') || 'empty';
            descriptions.push(`${name}: emblem ${slot}: ${labels(recEmblemLoggedRows(rec, ch, slot))} → ${labels(recEmblemRows(ch, slot, rec))}`);
        }
    }
    for (let i = 0; i < (rec.discStats || []).length; i++) {
        const info = dcDiscLevelInfo(ctx, i);
        for (const row of recDiscLevelRows(i)) if (row.change) {
            const original = row.kind === 'discLevel' ? info.levelRec : row.edit - row.change;
            descriptions.push(`Disc ${i + 1}: ${row.name} ${original} → ${row.edit}`);
        }
    }
    for (const row of recNoteRows(rec)) if (row.change) descriptions.push(`${row.name} ${row.edit - row.change} → ${row.edit}`);
    const build = recBuildLevelRow();
    if (build?.change) descriptions.push(`${build.name} ${build.edit - build.change} → ${build.edit}`);
    const snapshot = captureRecordEdits(ctx, rec, talentKeys, descriptions);
    snapshot.talentGroups = talentGroups;
    snapshot.charPots = (rec.chars || []).map(ch => ({
        id: `p:${ch.charId}`,
        count: recPotRows(ch).reduce((sum, row) => sum + Math.max(row.edit - (row.grant || 0), 0), 0),
    }));
    return snapshot;
}

const recView = {
    bound: false,
    resetTimer: null,
    rec: null,
    synthetic: false,
    synSig: '',
    showPotMinus: false,
    showPotPlus: false,
    valueRequest: 0,
    valueTimer: null,
};

const recEmblemOrig = new WeakMap();

// ─── Row model helpers ────────────────────────────────────────────────────────
function recRowMin(row) {
    return (row.kind === 'char' || row.kind === 'copies' || row.kind === 'discLevel' || row.kind === 'buildLevel') ? 1 : 0;
}

function recRowStep(row) {
    return (row && row.kind === 'note') ? 5 : 1;
}

function recRowOff(row) {
    if (!row) return false;
    if (row.kind === 'pot') return row.edit <= 0;
    if (row.kind === 'talent') return !!row.off;
    return false;
}

function recShown(row) {
    return row.bonus > 0 ? `${row.base}+${row.bonus}` : String(row.base);
}

function parseRecLevel(raw) {
    const s = String(raw).trim();
    let m = /^(-?\d+)\s*\+\s*(\d+)$/.exec(s);
    if (m) return parseInt(m[1], 10) + parseInt(m[2], 10);
    m = /^(-?\d+)$/.exec(s);
    return m ? parseInt(m[1], 10) : null;
}

function recPotRows(ch) {
    const rows = [];
    for (const p of (ch.pots || [])) {
        const potId = Number(p[0]);
        const recordLv = Number(p[1]) || 0;
        const recordEff = Number(p[2]) || recordLv;
        const info = dcPotLevelInfo(ctx, potId);
        const grant = info ? (info.bonus || 0) : Math.max(recordEff - recordLv, 0);
        const change = info ? (info.change || 0) : 0;
        const edit = Math.min(Math.max((info && info.eff != null) ? info.eff : recordLv + grant + change, 0), REC_POT_MAX);
        const base = Math.min(edit, REC_POT_BASE);
        const logged = Math.min(Math.max(recordLv + grant, 0), REC_POT_MAX);
        const levelable = dcPotLevelable(potId);
        rows.push({
            key: `pot-${ch.charId}-${potId}`,
            kind: 'pot',
            potId,
            name: potentialNameById.get(potId) || `Potential ${potId}`,
            edit,
            base,
            bonus: edit - base,
            grant,
            change,
            logged,
            max: levelable ? REC_POT_MAX : 1,
            editable: levelable,
            icon: recPotUrl(potId),
        });
    }
    return rows;
}

function recTalentRows(ch) {
    const unit = String(ch.charId) === '0' ? null : resolveActorKey('p:' + ch.charId);
    if (!unit) return [];
    return dcTalentGroupsOf(getCollectedEffects(), unit).map(g => ({
        key: `talent-${ch.charId}-${g.index}`,
        kind: 'talent',
        unit,
        index: g.index,
        title: g.title || null,
        name: g.title ? `Talent ${g.index}: ${g.title}` : `Talent ${g.index}`,
        count: g.effects.length,
        off: talentIsOffNow(unit, g.index),
        edit: 0, base: 0, bonus: 0, change: 0, logged: 0, max: 0,
        editable: false,
        icon: null,
    }));
}

function recSkillRows(ch) {
    const out = [];
    const list = (ch.skills || []).slice().sort(
        (a, b) => SKILL_SLOT_ORDER.indexOf(Number(a[0])) - SKILL_SLOT_ORDER.indexOf(Number(b[0]))
    );
    for (const s of list) {
        const slot = Number(s[0]);
        const recordLv = Number(s[1]) || 0;
        const recordEff = Number(s[2]) || recordLv;
        const info = dcSkillLevelInfo(ctx, ch.charId, slot);
        const grant = info ? (info.bonus || 0) : Math.max(recordEff - recordLv, 0);
        const change = info ? (info.change || 0) : 0;
        const loggedMax = Number(s[3]) || 0;
        const skillMax = (info && info.recordMax) || (loggedMax > 0 && loggedMax <= 15 ? loggedMax : 10);
        const eff = (info && info.eff != null) ? info.eff : recordLv + grant + change;
        const base = Math.min(eff, skillMax);
        const cap = Math.max((info && info.max && info.max <= 99 ? info.max : skillMax + grant), eff);
        out.push({
            key: `skill-${ch.charId}-${slot}`,
            kind: 'skill',
            charId: ch.charId,
            slot,
            name: SKILL_SLOT_NAMES[slot] || ('Skill ' + slot),
            edit: eff,
            base,
            bonus: eff - base,
            grant,
            change,
            max: cap,
            editable: true,
            icon: null,
        });
    }
    return out;
}

function recCharLevelRow(ch) {
    const info = dcCharLevelInfo(ctx, ch.charId);
    const cid = String(ch.charId);
    const lvl = info ? info.effLevel : (ch.level ?? 0);
    return {
        key: `char-${ch.charId}`,
        kind: 'char',
        charId: ch.charId,
        name: cid === '0' ? 'Unknown' : resolveActorKey('p:' + cid),
        edit: lvl,
        base: lvl,
        bonus: 0,
        grant: 0,
        change: info ? (info.change || 0) : 0,
        max: 91,
    };
}

function recDiscLevelRows(index) {
    const info = dcDiscLevelInfo(ctx, index);
    if (!info) return [];
    const rows = [];
    rows.push({
        key: `disc-${index}-level`,
        kind: 'discLevel',
        discIdx: index,
        name: 'Level',
        label: 'Level',
        edit: info.level ?? 1,
        base: info.level ?? 1,
        bonus: 0,
        change: info.levelChange || 0,
        max: info.levelMax || 90,
        editable: !!info.editable,
        title: info.editable
            ? `Disc level ${info.level}/${info.levelMax || 90} (logged ${info.levelRec})`
            : 'Disc level could not be matched to datamine',
    });
    const starAtk = dcDiscStarAtk(info.discId, info.copies - 1);
    const melodyName = info.melody?.levels?.[Math.max(0, Math.min(info.copies, info.melody.levels.length) - 1)]?.name
        || info.melody?.levels?.[0]?.name || 'Melody';
    rows.push({
        key: `disc-${index}-copies`,
        kind: 'copies',
        discIdx: index,
        name: 'Copies',
        label: 'Copies',
        edit: info.copies,
        base: info.copies,
        bonus: 0,
        change: info.copiesChange || 0,
        max: info.copiesMax,
        editable: !!info.editable,
        title: `Crescendo copies ${info.copies}/${info.copiesMax} (logged ${info.copiesRec})`
            + (info.isMain === false ? ' · support slot: melody does not apply' : ` · ${melodyName} lv ${info.copies}`)
            + (starAtk ? ` · +${starAtk} Atk` : ''),
    });
    (info.harmony || []).forEach((h, i) => {
        if (!h) return;
        const layer = h.level > 0 ? h.layers[h.level - 1] : null;
        const needTxt = Object.entries(layer?.need || {})
            .map(([nid, n]) => `${subNoteName(Number(nid))} ${n}`).join(', ');
        const layerTxt = h.level > 0 ? (layer?.name || `layer ${h.level}`) : 'off';
        const locked = !h.editable;
        rows.push({
            key: `disc-${index}-h${i + 1}`,
            kind: 'harmony',
            discIdx: index,
            slot: i + 1,
            name: `Harmony ${i + 1}`,
            label: `Harmony ${i + 1}`,
            edit: h.level,
            base: h.level,
            bonus: 0,
            change: h.change || 0,
            max: h.max,
            editable: !locked,
            lockedNote: locked ? 'not active in this record - cannot be levelled' : null,
            title: locked
                ? `Harmony ${i + 1}` + (needTxt ? ` · needs ${needTxt}` : '')
                : `Harmony ${i + 1} · ${layerTxt} lv ${h.level}/${h.max} (record: lv ${h.rec})`
                    + (needTxt ? ` · needs ${needTxt}` : ''),
        });
    });
    return rows;
}

function recBuildLevelRow() {
    const info = dcRecordBuildLevelInfo(ctx);
    if (!info) return null;
    const lv = info.level ?? 1;
    return {
        key: 'build-level',
        kind: 'buildLevel',
        name: 'Record Level',
        label: 'Record Level',
        edit: lv,
        base: lv,
        bonus: 0,
        change: info.change || 0,
        max: info.max || 40,
        editable: !!info.editable,
        title: info.editable
            ? `Record level ${lv}/${info.max} (logged ${info.recordLv})`
            : 'Record level could not be matched to build stats',
    };
}

function recNoteRows(rec) {
    const out = [];
    const ids = [];
    for (const entry of (rec?.notes || [])) {
        const noteId = Number(Array.isArray(entry) ? entry[0] : entry?.noteId);
        if (noteId && !ids.includes(noteId)) ids.push(noteId);
    }
    ids.sort((a, b) => a - b);
    for (const noteId of ids) {
        let info = dcNoteLevelInfo(ctx, noteId);
        if (!info) {
            const qty = Number((rec.notes.find(e => Number(Array.isArray(e) ? e[0] : e?.noteId) === noteId) || [])[1]) || 0;
            if (dcEnsureNoteLevel(ctx, noteId, qty)) info = dcNoteLevelInfo(ctx, noteId);
        }
        if (!info) continue;
        out.push({
            key: `note-${noteId}`,
            kind: 'note',
            noteId,
            name: subNoteName(noteId),
            edit: info.eff,
            base: info.eff,
            bonus: 0,
            change: info.change || 0,
            max: info.max,
            editable: true,
            icon: recNoteUrl(noteId),
            title: `${subNoteName(noteId)} lv ${info.eff}`
                + (info.bonus ? ` (${info.recordLv} + ${info.bonus} from discs)` : '')
                + (info.change ? ` · ${info.change > 0 ? '+' : ''}${info.change} edited` : ''),
        });
    }
    return out;
}

function recBuildRowMap(rec) {
    const map = new Map();
    let potLevelSum = 0;
    if (!rec) return { map, potLevelSum };
    for (const ch of (rec.chars || [])) {
        const lvl = recCharLevelRow(ch);
        map.set(lvl.key, lvl);
        for (const r of recSkillRows(ch)) map.set(r.key, r);
        for (const r of recPotRows(ch)) {
            map.set(r.key, r);
            potLevelSum += Math.max(r.edit - (r.grant || 0), 0);
        }
        for (const r of recTalentRows(ch)) map.set(r.key, r);
    }
    for (let i = 0; i < (rec.discStats || []).length; i++) {
        for (const r of recDiscLevelRows(i)) map.set(r.key, r);
    }
    for (const r of recNoteRows(rec)) map.set(r.key, r);
    const buildLvl = recBuildLevelRow();
    if (buildLvl) map.set(buildLvl.key, buildLvl);
    return { map, potLevelSum };
}

// ─── Emblems helpers ──────────────────────────────────────────────────────────
function recEmblemSig(gem) {
    if (!gem) return '';
    const num = v => { const n = Number(v); return Number.isFinite(n) ? +n.toPrecision(10) : 0; };
    const attrs = (gem.attrs || []).map(a => [Number(a && a[0]) || 0, num(a && a[2])]).sort((a, b) => a[0] - b[0]);
    const effects = (gem.effects || []).map(Number).sort((a, b) => a - b);
    const pots = (gem.pots || []).map(p => [Number(p && p[0]) || 0, num(p && p[1])]).sort((a, b) => a[0] - b[0]);
    const skills = (gem.skills || []).map(s => [Number(s && s[0]) || 0, num(s && s[1])]).sort((a, b) => a[0] - b[0]);
    return JSON.stringify([Number(gem.slot) || 0, attrs, effects, pots, skills]);
}

function recEmblemGem(ch, slot) {
    slot = Number(slot);
    const gems = ch.gems || [];
    return gems.find((g, i) => Number(g && g.slot) === slot || (!Number(g && g.slot) && i + 1 === slot)) || null;
}

function recEmblemOrigMap(rec) {
    if (!rec) return new Map();
    if (!rec._gemsOrig) snapshotRecordGems(rec);
    const src = rec._gemsOrig;
    const cached = recEmblemOrig.get(rec);
    if (cached && cached.src === src) return cached.map;
    const map = new Map();
    const sigMap = new Map();
    const rowsCache = new Map();
    for (const c of (src || [])) {
        const gems = c.gems || [];
        for (const slot of REC_EMB_TIERS) {
            // Fixed bug: support slot-less gems consistently via positional fallback
            const g = gems.find((x, i) => Number(x && x.slot) === Number(slot)
                || (!Number(x && x.slot) && i + 1 === Number(slot))) || null;
            const normG = g ? { ...g, slot: Number(g.slot) || slot } : null;
            const k = `${c.charId}:${slot}`;
            map.set(k, JSON.stringify(normG));
            sigMap.set(k, recEmblemSig(normG));
        }
    }
    recEmblemOrig.set(rec, { src, map, sigMap, rowsCache });
    return map;
}

function recEmblemOrigBundle(rec) {
    recEmblemOrigMap(rec);
    return recEmblemOrig.get(rec) || null;
}

function recEmblemRows(ch, slot, rec) {
    slot = Number(slot);
    const g = recEmblemGem(ch, slot);
    const lines = emblemLinesForChar(ch.charId, slot, rec);
    const rows = [];
    const push = (line, entry) => rows.push({ lineKey: line ? line.key : '', entryId: entry ? String(entry.id) : '' });
    if (g) {
        for (const roll of (g.attrs || [])) {
            const gv = gemAttrValueById.get(Number(roll && roll[0])) || null;
            push(gv ? emblemLineOfEntry(gv) : null, gv);
        }
        for (const eid of (g.effects || [])) {
            const gv = gemAttrValueByEffectId.get(Number(eid)) || null;
            push(gv ? emblemLineOfEntry(gv) : null, gv);
        }
        for (const sk of (g.skills || [])) {
            const affix = Number(sk && sk[0]);
            const lv = Number(sk && sk[1]) || 0;
            const line = lines.find(l => l.kinds === 7 && Number(l.actionSlot) === affix)
                || [...(emblemLinesBySlot.get(slot)?.values() || [])].find(l => l.kinds === 7 && Number(l.actionSlot) === affix);
            const entry = line ? (line.entries.find(e => Number(e.value) === lv) || null) : null;
            push(line, entry);
        }
        for (const p of (g.pots || [])) {
            const idx = Number(p && p[0]);
            const lv = Number(p && p[1]) || 0;
            const line = lines.find(l => l.kinds === 99 && Number(l.potIdx) === idx)
                || [...(emblemLinesBySlot.get(slot)?.values() || [])].find(l => l.kinds === 99 && Number(l.potIdx) === idx);
            const entry = line ? (line.entries.find(e => Number(e.value) === lv) || null) : null;
            push(line, entry);
        }
        // New records retain the game's tbAffix order; old records only have
        // separate type arrays, so their original interleaving is unavailable.
        if (Array.isArray(g.affixOrder) && g.affixOrder.length) {
            const remaining = rows.slice();
            const ordered = [];
            for (const id of g.affixOrder) {
                const index = remaining.findIndex(r => r.entryId === String(id));
                if (index >= 0) ordered.push(...remaining.splice(index, 1));
            }
            rows.splice(0, rows.length, ...ordered, ...remaining);
        } else {
            // Legacy records lack cross-type order: display pots, skills,
            // effects, then attrs, preserving the order within each group.
            const attrs = (g.attrs || []).length;
            const effects = (g.effects || []).length;
            const skills = (g.skills || []).length;
            const groups = [
                rows.slice(0, attrs),
                rows.slice(attrs, attrs + effects),
                rows.slice(attrs + effects, attrs + effects + skills),
                rows.slice(attrs + effects + skills),
            ];
            rows.splice(0, rows.length, ...groups.reverse().flat());
        }
    }
    while (rows.length < REC_EMB_ROWS) rows.push({ lineKey: '', entryId: '' });
    return rows.slice(0, REC_EMB_ROWS);
}

function recEmblemRowsOfGem(ch, slot, gem, rec) {
    const saved = ch.gems;
    // Fixed bug: normalize slot on copied gem so positional fallback never drops it
    ch.gems = [{ ...gem, slot: Number(gem.slot) || Number(slot) }];
    const rows = recEmblemRows(ch, slot, rec);
    ch.gems = saved;
    return rows;
}

function recEmblemLoggedRows(rec, ch, slot) {
    const bundle = recEmblemOrigBundle(rec);
    if (!bundle) return [];
    const key = `${ch.charId}:${slot}`;
    if (bundle.rowsCache.has(key)) return bundle.rowsCache.get(key);
    const raw = bundle.map.get(key);
    const gem = raw ? JSON.parse(raw) : null;
    const rows = gem ? recEmblemRowsOfGem(ch, slot, gem, rec) : [];
    bundle.rowsCache.set(key, rows);
    return rows;
}

// Fixed bug: mark cleared rows as .is-changed when a logged roll was removed
function recEmblemEditedRowMask(loggedRows, rows) {
    const key = r => `${(r && r.lineKey) || ''}|${(r && r.entryId) || ''}`;
    const used = new Array(loggedRows.length).fill(false);
    const mask = rows.map(r => {
        const k = key(r);
        const hit = loggedRows.findIndex((o, i) => !used[i] && key(o) === k);
        if (hit >= 0) { used[hit] = true; return false; }
        return !!(r && r.lineKey && r.entryId);
    });
    // Any remaining unmatched non-empty logged rows mean the user cleared a roll
    let missingLogged = 0;
    for (let i = 0; i < loggedRows.length; i++) {
        if (!used[i] && loggedRows[i] && loggedRows[i].lineKey && loggedRows[i].entryId) missingLogged++;
    }
    for (let i = 0; i < rows.length && missingLogged > 0; i++) {
        if (!mask[i] && !(rows[i] && rows[i].lineKey && rows[i].entryId)) {
            mask[i] = true;
            missingLogged--;
        }
    }
    return mask;
}

function recEmblemIsEdited(rec, ch, slot) {
    const bundle = recEmblemOrigBundle(rec);
    if (!bundle) return false;
    const key = `${ch.charId}:${slot}`;
    if (!bundle.sigMap.has(key)) return false;
    return recEmblemSig(recEmblemGem(ch, slot)) !== bundle.sigMap.get(key);
}

function recEmblemTotals(ch) {
    const pots = new Map();
    const skills = new Map();
    for (const g of (ch.gems || [])) {
        for (const p of (g.pots || [])) {
            const idx = Number(p && p[0]);
            if (idx) pots.set(idx, (pots.get(idx) || 0) + (Number(p[1]) || 0));
        }
        for (const s of (g.skills || [])) {
            const slot = Number(s && s[0]);
            if (slot) skills.set(slot, (skills.get(slot) || 0) + (Number(s[1]) || 0));
        }
    }
    return { pots, skills };
}

function recWriteGem(ch, slot, rows) {
    slot = Number(slot);
    if (!Array.isArray(ch.gems)) ch.gems = [];
    let gi = ch.gems.findIndex((g, i) => Number(g && g.slot) === slot || (!Number(g && g.slot) && i + 1 === slot));
    if (gi < 0) {
        ch.gems.push({ slot, attrs: [], effects: [], pots: [], skills: [] });
        gi = ch.gems.length - 1;
    }
    const g = ch.gems[gi];
    g.slot = slot;
    g.attrs = [];
    g.effects = [];
    g.pots = [];
    g.skills = [];
    g.affixOrder = [];
    const byKey = emblemLinesBySlot.get(slot) || null;
    for (const r of rows) {
        if (!r || !r.lineKey || !r.entryId) continue;
        const line = byKey ? byKey.get(r.lineKey) : null;
        if (!line) continue;
        const entry = line.entries.find(e => String(e.id) === String(r.entryId));
        if (!entry) continue;
        g.affixOrder.push(Number(entry.id));
        if (line.kinds === 7) g.skills.push([Number(entry.first), Number(entry.value) || 0]);
        else if (line.kinds === 99) g.pots.push([Number(entry.first), Number(entry.value) || 0]);
        else if (line.kinds === 12 && line.subType === 2 && entry.effectId) g.effects.push(entry.effectId);
        else {
            const v = Number(entry.value) || 0;
            g.attrs.push([entry.id, v * 10000, v]);
        }
    }
    if (!g.attrs.length && !g.effects.length && !g.pots.length && !g.skills.length) {
        ch.gems.splice(gi, 1);
    }
}

function recApplyGemChange(ch, slot, rows) {
    const before = recEmblemTotals(ch);
    recWriteGem(ch, slot, rows);
    const after = recEmblemTotals(ch);

    for (const idx of new Set([...before.pots.keys(), ...after.pots.keys()])) {
        const d = (after.pots.get(idx) || 0) - (before.pots.get(idx) || 0);
        if (!d) continue;
        const potId = 500000 + Number(ch.charId) * 100 + idx;
        const row = (ch.pots || []).find(p => Number(p && p[0]) === potId);
        if (!row) continue;
        const base = Number(row[1]) || 0;
        // Fixed bug: do not upper-clamp row[2], mirroring skills so overflow isn't lost on reset
        row[2] = Math.max((Number(row[2]) || 0) + d, base);
    }
    for (const affix of new Set([...before.skills.keys(), ...after.skills.keys()])) {
        const d = (after.skills.get(affix) || 0) - (before.skills.get(affix) || 0);
        if (!d) continue;
        const action = GEM_SLOT_TO_ACTION[affix] || affix;
        const row = (ch.skills || []).find(s => Number(s && s[0]) === Number(action));
        if (!row) continue;
        const base = Number(row[1]) || 0;
        row[2] = Math.max((Number(row[2]) || 0) + d, base);
    }
}

function restoreAllGemsOnly(rec) {
    if (!rec || !rec._gemsOrig) return false;
    const m = recEmblemOrigMap(rec);
    let touched = false;
    for (const ch of (rec.chars || [])) {
        const slots = new Set((ch.gems || []).map((g, i) => Number(g && g.slot) || (i + 1)));
        for (const key of m.keys()) {
            const [cid, slot] = key.split(':');
            if (String(cid) === String(ch.charId)) slots.add(Number(slot));
        }
        for (const slot of slots) {
            const orig = m.get(`${ch.charId}:${slot}`) || 'null';
            const live = recEmblemSig(recEmblemGem(ch, slot));
            const target = JSON.parse(orig);
            if (live === recEmblemSig(target)) continue;
            const rows = target ? recEmblemRowsOfGem(ch, slot, target, rec) : [];
            recApplyGemChange(ch, slot, rows);
            touched = true;
        }
    }
    return touched;
}

function resetTalentGroupsOnly() {
    let touched = false;
    for (const [gk, keys] of [...uiState.groupEffectKeys]) {
        if (gk === 'talents' || gk.startsWith('talent:')) {
            for (const k of keys) ctx.effectsDisabled.delete(k);
            uiState.groupEffectKeys.delete(gk);
            touched = true;
        }
    }
    return touched;
}

// ─── HTML Builders ────────────────────────────────────────────────────────────
function recStepper(row) {
    if (row.editable === false) return '';
    const changed = row.change !== 0;
    const what = row.kind === 'char' ? `${row.name} level` : row.name;
    const min = recRowMin(row);
    const value = dir => row.kind === 'pot' && (dir < 0 ? recView.showPotMinus : recView.showPotPlus)
        ? `<span class="rec-pot-value" data-pot-value="${dir}" data-pot-id="${row.potId}" title="Change in total calculated damage">…</span>` : '';
    return value(-1) + `<span class="rec-step${changed ? ' is-changed' : ''}">`
        + `<button type="button" class="rec-step-btn${row.edit <= min ? ' is-limit' : ''}" data-act="dec" data-row="${row.key}" aria-label="Lower ${esc(what)}">−</button>`
        + `<input class="rec-step-val" type="text" inputmode="numeric" spellcheck="false" autocomplete="off" data-row="${row.key}" data-edit="${row.edit}" aria-label="${esc(row.kind === 'char' ? what : what + ' level')}" value="${esc(recShown(row))}">`
        + `<button type="button" class="rec-step-btn${row.edit >= row.max ? ' is-limit' : ''}" data-act="inc" data-row="${row.key}" aria-label="Raise ${esc(what)}">+</button>`
        + `</span>` + value(1);
}

function recRowTitle(row) {
    let t = row.title || row.name;
    if (row.bonus > 0) t += ` · lv ${row.base} + ${row.bonus} bonus level${row.bonus === 1 ? '' : 's'}`;
    if (row.kind === 'note') t += ` · ±${recRowStep(row)} per step (type an exact level)`;
    if (row.editable === false) t += row.lockedNote ? ` · ${row.lockedNote}` : ' · no levelling row in the game';
    else if (row.change !== 0) t += ` · ${row.change > 0 ? '+' : ''}${row.change} edited`;
    if (row.kind === 'pot') t += row.edit <= 0 ? ' · disabled - click to enable' : ' · click to disable';
    else if (row.kind === 'talent') t += ` · ${row.count} effect${row.count === 1 ? '' : 's'}${row.off ? ' · disabled - click to enable' : ' · click to disable'}`;
    return t;
}

function recRow(row) {
    const changed = row.change !== 0;
    const disabled = recRowOff(row);
    const cls = 'rec-row' + (changed ? ' is-changed' : '')
        + ((row.kind === 'pot' || row.kind === 'talent') ? ' is-toggle' : '')
        + (disabled ? ' is-disabled' : '');
    const art = row.icon
        ? `<span class="rec-art-wrap"><img class="rec-art" src="${row.icon}" alt="" width="20" height="26"><span class="rec-art-fb" aria-hidden="true">${esc(recInitials(row.name))}</span></span>`
        : '';
    const reset = changed
        ? `<button type="button" class="rec-row-reset" data-act="reset" data-row="${row.key}" title="Back to the logged level" aria-label="Reset ${esc(row.name)}">↺</button>`
        : '<span class="rec-row-reset is-empty" aria-hidden="true"></span>';
    return `<div class="${cls}" data-row="${row.key}" title="${esc(recRowTitle(row))}">`
        + art + `<span class="rec-row-name">${esc(row.name)}</span>` + reset + recStepper(row) + `</div>`;
}

function recSection(title, rows, extraClass) {
    if (!rows.length) {
        return `<section class="rec-sec ${extraClass || ''}"><div class="rec-sec-head"><span class="rec-sec-title">${esc(title)}</span></div><div class="rec-sec-empty">None in this record.</div></section>`;
    }
    return `<section class="rec-sec ${extraClass || ''}"><div class="rec-sec-head"><span class="rec-sec-title">${esc(title)}</span></div><div class="rec-sec-body">${rows.map(recRow).join('')}</div></section>`;
}

function recColumn(ch) {
    const cid = String(ch.charId);
    const name = cid === '0' ? 'Unknown' : resolveActorKey('p:' + cid);
    const meta = charMeta.get(Number(ch.charId)) || null;
    const tint = meta?.element ? (REC_ELEM_TINT[meta.element] || null) : null;

    const lvl = recCharLevelRow(ch);
    const skills = recSkillRows(ch);
    const pots = recPotRows(ch);
    const talents = recTalentRows(ch);

    const head = `<header class="rec-col-head${tint ? ' has-tint' : ''}"${tint ? ` style="--rec-tint:${tint}"` : ''}>`
        + `<span class="rec-portrait"><img src="${recHeadUrl(ch.charId)}" alt="" width="60" height="60" data-fb="${esc(recHeadFallbackUrl(ch.charId))}"><span class="rec-portrait-fb" aria-hidden="true">${esc(recInitials(name))}</span></span>`
        + `<span class="rec-col-id"><span class="rec-col-name"><span class="rec-col-name-t">${esc(name)}</span></span></span>`
        + `<span class="rec-col-lvl"><span class="rec-row-reset is-empty" aria-hidden="true"></span>${recStepper(lvl)}</span>`
        + `</header>`;

    return `<div class="rec-col" data-col="${esc(cid)}">${head}<div class="rec-col-body">`
        + recSection('Skills', skills, 'rec-sec-skills')
        + recSection('Potentials', pots, 'rec-sec-pots')
        + (talents.length ? recSection('Talents', talents, 'rec-sec-talents') : '')
        + `</div></div>`;
}

function fmtDiscStat(v) {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n)) return String(v);
    if (n !== 0 && Math.abs(n) < 2) {
        const pct = n * 100;
        return `${Math.abs(pct) < 10 ? +pct.toFixed(2) : +pct.toFixed(1)}%`;
    }
    return String(n);
}

function recStatLabel(k) {
    const idx = RECORD_SKEY_TO_ATTR[k];
    return idx != null ? attrName(idx) : k;
}

function recFmtStatValue(rec, k, v) {
    const ifp = rec?.ifp || 1e-4;
    const isPct = !!(rec?.pct || {})[k];
    const n = isPct && Math.abs(v) > 2 ? v * ifp : v;
    return typeof n === 'number' && !Number.isInteger(n) ? +n.toPrecision(8) : n;
}

function recDiscStatsHtml(d, index) {
    const rec = recView.rec || getOriginRecord();
    const parts = Object.entries(d?.attrs || {}).map(([k, v]) => {
        const eff = dcDiscEffectiveStatValue(ctx, index, k, v);
        const val = fmtDiscStat(recFmtStatValue(rec, k, eff.value));
        return `<span class="rec-disc-stat${eff.changed ? ' is-changed' : ''}"><span>${esc(recStatLabel(k))}</span><b>${esc(val)}</b></span>`;
    });
    const comp = dcDiscEffectiveCompositeStat(ctx, index);
    if (comp) {
        parts.push(`<span class="rec-disc-stat${comp.changed ? ' is-changed' : ''}"><span>${esc(comp.label)}</span><b>${esc(fmtDiscStat(comp.value))}</b></span>`);
    }
    return parts.join('');
}

function recDiscLevelLine(row) {
    const reset = row.change !== 0
        ? `<button type="button" class="rec-row-reset" data-act="reset" data-row="${row.key}" title="Back to the logged level" aria-label="Reset ${esc(row.name)}">↺</button>`
        : '<span class="rec-row-reset is-empty" aria-hidden="true"></span>';
    const body = row.editable === false ? `<span class="rec-disc-lvl-off">off</span>` : reset + recStepper(row);
    return `<span class="rec-disc-lvl" data-row="${row.key}" title="${esc(recRowTitle(row))}"><span class="rec-disc-lvl-name">${esc(row.label)}</span>${body}</span>`;
}

function recDiscCard(d, index) {
    const name = resolveRecordDiscName(d.id);
    const stats = recDiscStatsHtml(d, index);
    const notes = [];
    if (index >= 3) {
        const info = dcDiscLevelInfo(ctx, index);
        for (const n of discBonusNotesFor(d.id, info?.level ?? d.level ?? 90)) {
            notes.push(`<span class="rec-disc-note" title="${esc(subNoteName(n.noteId))}"><img src="${recNoteUrl(n.noteId)}" alt="" width="16" height="16"><b>${n.count}</b></span>`);
        }
    }
    const levelLines = recDiscLevelRows(index).map(recDiscLevelLine).join('');
    return `<article class="rec-disc"><span class="rec-disc-art"><img src="${recDiscUrl(d.id)}" alt="" width="56" height="56"><span class="rec-disc-art-fb" aria-hidden="true">${esc(recDiscTag(d.id))}</span></span>`
        + `<span class="rec-disc-info"><span class="rec-disc-head"><span class="rec-disc-name">${esc(name)}</span>${notes.length ? `<span class="rec-disc-notes">${notes.join('')}</span>` : ''}</span>`
        + (stats ? `<span class="rec-disc-stats">${stats}</span>` : '')
        + (levelLines ? `<span class="rec-disc-levels">${levelLines}</span>` : '')
        + `</span></article>`;
}

function recDiscsBlock(rec) {
    const all = rec.discStats || [];
    if (!all.length) return '';
    const main = all.slice(0, 3);
    const support = all.slice(3);
    return `<section class="rec-block"><h3 class="rec-block-title">Discs</h3>`
        + (main.length ? `<div class="rec-block-sub">Main</div><div class="rec-disc-grid">${main.map((d, i) => recDiscCard(d, i)).join('')}</div>` : '')
        + (support.length ? `<div class="rec-block-sub">Support</div><div class="rec-disc-grid">${support.map((d, i) => recDiscCard(d, i + 3)).join('')}</div>` : '')
        + `</section>`;
}

function recNotesBlock(rec) {
    const rows = recNoteRows(rec);
    if (!rows.length) return '';
    return `<section class="rec-block"><h3 class="rec-block-title">Notes</h3><div class="rec-sec-body rec-notes-body">${rows.map(recRow).join('')}</div></section>`;
}

function recBuildItemsHtml(rec, items) {
    const info = dcRecordBuildLevelInfo(ctx);
    const deltaAtk = (info && info.editable && info.change !== 0 && info.recStats && info.effStats)
        ? (info.effStats.atk - info.recStats.atk) : 0;
    const deltaHp = (info && info.editable && info.change !== 0 && info.recStats && info.effStats)
        ? (info.effStats.hp - info.recStats.hp) : 0;
    return items.map(([k, label, raw]) => {
        const delta = k === 'Atk' ? deltaAtk : (k === 'Hp' ? deltaHp : 0);
        const val = recFmtStatValue(rec, k, Number(raw) + delta);
        const changed = delta !== 0;
        return `<div class="rec-build-row${changed ? ' is-changed' : ''}"><span>${esc(label)}</span><b>${esc(val)}</b></div>`;
    }).join('');
}

function recBuildLevelLine(row) {
    if (!row) return '';
    const reset = row.change !== 0
        ? `<button type="button" class="rec-row-reset" data-act="reset" data-row="${row.key}" title="Back to the logged level" aria-label="Reset ${esc(row.name)}">↺</button>`
        : '<span class="rec-row-reset is-empty" aria-hidden="true"></span>';
    const body = row.editable === false ? `<span class="rec-disc-lvl-off">off</span>` : reset + recStepper(row);
    return `<div class="rec-build-lvl${row.change !== 0 ? ' is-changed' : ''}" data-row="${row.key}" title="${esc(recRowTitle(row))}"><span class="rec-build-lvl-name">${esc(row.label)}</span>${body}</div>`;
}

function recBuildBlock(builds, rec) {
    const uniq = [];
    for (const [nm, items] of builds) {
        const sig = items.map(([k, , v]) => `${k}=${v}`).join('|');
        if (!uniq.some(x => x.sig === sig)) uniq.push({ nm, sig, items });
    }
    if (!uniq.length) return '';
    const lvlLine = recBuildLevelLine(recBuildLevelRow());
    return `<section class="rec-block rec-build-block"><h3 class="rec-block-title">Build</h3>`
        + lvlLine
        + uniq.map((b, idx) => (uniq.length > 1 ? `<div class="rec-block-sub">${esc(b.nm)}</div>` : '')
            + `<div class="rec-build-grid" data-build-idx="${idx}">${recBuildItemsHtml(rec, b.items)}</div>`
        ).join('') + `</section>`;
}

function recEmblemLinesForCard(rec, ch, slot, rows) {
    const out = emblemLinesForChar(ch.charId, slot, rec).slice();
    const have = new Set(out.map(l => l.key));
    const byKey = emblemLinesBySlot.get(slot);
    for (const r of rows) {
        if (!r.lineKey || have.has(r.lineKey)) continue;
        const line = byKey && byKey.get(r.lineKey);
        if (line) { out.push(line); have.add(line.key); }
    }
    return out;
}

function recEmblemStatOptions(rec, ch, slot, rows, selectedKey) {
    let html = `<option value="">- stat -</option>`;
    for (const line of recEmblemLinesForCard(rec, ch, slot, rows)) {
        const nm = emblemLineName(line, ch.charId);
        html += `<option value="${esc(line.key)}"${line.key === selectedKey ? ' selected' : ''}>${esc(nm)}</option>`;
    }
    return html;
}

function recEmblemLevelOptions(line, selectedId) {
    let html = `<option value="">- lv -</option>`;
    if (!line) return html;
    for (const e of line.entries) {
        html += `<option value="${e.id}"${String(e.id) === String(selectedId) ? ' selected' : ''}>${esc(emblemEntryLabel(line, e))}</option>`;
    }
    return html;
}

function recEmblemBestEntry(line) {
    if (!line) return null;
    const rollable = line.entries.filter(e => !EC_UNROLLABLE_IDS.has(Number(e.id)));
    const pool = rollable.length ? rollable : line.entries;
    return pool.length ? pool[pool.length - 1] : null;
}

function recEmblemStatOptionsLazy(ch, line, selectedKey) {
    let html = `<option value="">- stat -</option>`;
    if (selectedKey && line) {
        const nm = emblemLineName(line, ch.charId);
        html += `<option value="${esc(line.key)}" selected>${esc(nm)}</option>`;
    }
    return html;
}

function recEmblemLevelOptionsLazy(line, selectedId) {
    let html = `<option value="">- lv -</option>`;
    if (line && selectedId) {
        const entry = line.entries.find(e => String(e.id) === String(selectedId));
        if (entry) {
            html += `<option value="${entry.id}" selected>${esc(emblemEntryLabel(line, entry))}</option>`;
        }
    }
    return html;
}

function ensureEmblemSelectPopulated(sel) {
    if (!sel || sel.dataset.lazy !== '1') return;
    const card = sel.closest('.rec-emb-card');
    if (!card) return;
    const rec = recView.rec || getOriginRecord();
    if (!rec) return;
    const charId = Number(card.dataset.embChar);
    const slot = Number(card.dataset.embSlot);
    const ch = (rec.chars || []).find(c => Number(c.charId) === charId);
    if (!ch) return;
    const curVal = sel.value;
    if (sel.classList.contains('rec-emb-stat')) {
        const rows = recEmblemCardRows(card);
        sel.innerHTML = recEmblemStatOptions(rec, ch, slot, rows, curVal);
        sel.value = curVal;
    } else if (sel.classList.contains('rec-emb-lv')) {
        const rowEl = sel.closest('.rec-emb-row');
        const statSel = rowEl ? rowEl.querySelector('.rec-emb-stat') : null;
        const lineKey = statSel ? statSel.value : '';
        const byKey = emblemLinesBySlot.get(slot);
        const line = (lineKey && byKey) ? byKey.get(lineKey) || null : null;
        sel.innerHTML = recEmblemLevelOptions(line, curVal);
        sel.value = curVal;
    }
    delete sel.dataset.lazy;
}

function recEmblemCard(rec, ch, slot) {
    const rows = recEmblemRows(ch, slot, rec);
    const byKey = emblemLinesBySlot.get(slot);
    const edited = recEmblemIsEdited(rec, ch, slot);
    const logged = recEmblemLoggedRows(rec, ch, slot);
    const rowMask = recEmblemEditedRowMask(logged, rows);
    const empty = !recEmblemGem(ch, slot);
    const label = EMBLEM_SLOT_NAME[slot] || `Emblem ${slot}`;
    const body = rows.map((r, i) => {
        const line = (r.lineKey && byKey) ? byKey.get(r.lineKey) || null : null;
        return `<div class="rec-emb-row${rowMask[i] ? ' is-changed' : ''}" data-emb-row="${i}">`
            + `<select class="rec-emb-stat" data-emb-row="${i}" data-lazy="1" aria-label="${esc(label)} stat ${i + 1}">${recEmblemStatOptionsLazy(ch, line, r.lineKey)}</select>`
            + `<select class="rec-emb-lv" data-emb-row="${i}" data-lazy="1" aria-label="${esc(label)} stat ${i + 1} level">${recEmblemLevelOptionsLazy(line, r.entryId)}</select>`
            + `</div>`;
    }).join('');
    return `<div class="rec-emb-card${empty ? ' is-empty' : ''}" data-emb-char="${esc(ch.charId)}" data-emb-slot="${slot}">`
        + `<div class="rec-emb-card-head"><span class="rec-emb-card-label">${esc(label)}</span>`
        + (edited ? `<button type="button" class="rec-emb-reset" data-act="embreset" data-emb-char="${esc(ch.charId)}" data-emb-slot="${slot}" title="Back to the logged emblem" aria-label="Reset ${esc(label)}">↺</button>` : '')
        + `</div><div class="rec-emb-rows">${body}</div></div>`;
}

function recEmblemsBlock(rec, seq) {
    if (!seq.length || !emblemLinesBySlot.size) return '';
    const heads = seq.map(ch => {
        const cid = String(ch.charId);
        const name = cid === '0' ? 'Unknown' : resolveActorKey('p:' + cid);
        return `<div class="rec-emb-col-head" data-col="${esc(cid)}">${esc(name)}</div>`;
    }).join('');
    const rows = REC_EMB_TIERS.map(slot => seq.map(ch => recEmblemCard(rec, ch, slot)).join('')).join('');
    return `<section class="rec-block rec-emblems"><h3 class="rec-block-title">Emblems</h3><div class="rec-emb-grid">${heads}${rows}</div></section>`;
}

// ─── In-place patch ───────────────────────────────────────────────────────────
function recPatchRowEl(el, row) {
    const changed = row.change !== 0;
    el.classList.toggle('is-changed', changed);
    el.classList.toggle('is-disabled', recRowOff(row));
    el.title = recRowTitle(row);
    const reset = el.querySelector('.rec-row-reset');
    if (changed) {
        if (!reset || reset.classList.contains('is-empty')) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'rec-row-reset';
            btn.dataset.act = 'reset';
            btn.dataset.row = row.key;
            btn.title = 'Back to the logged level';
            btn.setAttribute('aria-label', `Reset ${row.name}`);
            btn.textContent = '↺';
            if (reset) reset.replaceWith(btn);
            else {
                const step = el.querySelector('.rec-step');
                if (step) el.insertBefore(btn, step); else el.appendChild(btn);
            }
        }
    } else if (reset && !reset.classList.contains('is-empty')) {
        const span = document.createElement('span');
        span.className = 'rec-row-reset is-empty';
        span.setAttribute('aria-hidden', 'true');
        reset.replaceWith(span);
    }
}

function recPatchEmblems(panel) {
    const rec = recView.rec;
    if (!rec) return;
    for (const card of panel.querySelectorAll('.rec-emb-card')) {
        const charId = Number(card.dataset.embChar);
        const slot = Number(card.dataset.embSlot);
        const ch = (rec.chars || []).find(c => Number(c.charId) === charId);
        if (!ch) continue;
        const edited = recEmblemIsEdited(rec, ch, slot);
        card.classList.toggle('is-empty', !recEmblemGem(ch, slot));
        const logged = recEmblemLoggedRows(rec, ch, slot);
        const rowEls = card.querySelectorAll('.rec-emb-row');
        const liveRows = [];
        for (let i = 0; i < rowEls.length; i++) {
            const rowEl = rowEls[i];
            const stat = rowEl.querySelector('.rec-emb-stat');
            const lv = rowEl.querySelector('.rec-emb-lv');
            liveRows.push({ lineKey: stat ? stat.value : '', entryId: lv ? lv.value : '' });
        }
        const mask = recEmblemEditedRowMask(logged, liveRows);
        for (let i = 0; i < rowEls.length; i++) {
            rowEls[i].classList.toggle('is-changed', !!mask[i]);
        }
        const btn = card.querySelector('.rec-emb-reset');
        if (edited && !btn) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'rec-emb-reset';
            b.dataset.act = 'embreset';
            b.dataset.embChar = String(charId);
            b.dataset.embSlot = String(slot);
            b.title = 'Back to the logged emblem';
            b.textContent = '↺';
            card.querySelector('.rec-emb-card-head')?.appendChild(b);
        } else if (!edited && btn) {
            btn.remove();
        }
    }
}

function recPatchDiscCards(panel) {
    const rec = recView.rec;
    if (!rec || !(rec.discStats || []).length) return;
    panel.querySelectorAll('.rec-disc').forEach((el, i) => {
        const d = rec.discStats[i];
        if (!d) return;
        const holder = el.querySelector('.rec-disc-stats');
        const html = recDiscStatsHtml(d, i);
        if (holder && holder.innerHTML !== html) holder.innerHTML = html;
    });
}

function recPatchBuildBlock(panel) {
    const rec = recView.rec || getOriginRecord();
    if (!rec) return;
    const grids = panel.querySelectorAll('.rec-build-block .rec-build-grid');
    if (!grids.length) return;
    const uniq = [];
    for (const ch of (rec.chars || [])) {
        const items = Object.entries(ch.build || {}).map(([k, v]) => [k, recStatLabel(k), v]);
        if (!items.length) continue;
        const sig = items.map(([k, , v]) => `${k}=${v}`).join('|');
        if (!uniq.some(x => x.sig === sig)) uniq.push(items);
    }
    grids.forEach((grid, i) => {
        if (!uniq[i]) return;
        const html = recBuildItemsHtml(rec, uniq[i]);
        if (grid.innerHTML !== html) grid.innerHTML = html;
    });
}

function recPatchAll(panel) {
    const rec = recView.rec || getOriginRecord();
    const { map: rowMap, potLevelSum } = recBuildRowMap(rec);
    const findRow = key => rowMap.get(key) || recFindRow(key);

    const countEl = panel.querySelector('.rec-top-count');
    if (countEl) countEl.innerHTML = `<strong>${potLevelSum}</strong> potentials`;

    let edited = 0;
    const countedKeys = new Set();
    for (const inp of panel.querySelectorAll('.rec-step-val')) {
        const row = findRow(inp.dataset.row);
        if (!row) continue;
        countedKeys.add(row.key);
        if (row.change !== 0) edited++;
        inp.dataset.edit = row.edit;
        if (inp !== document.activeElement) inp.value = recShown(row);
        const step = inp.closest('.rec-step');
        if (step) {
            step.classList.toggle('is-changed', row.change !== 0);
            const min = recRowMin(row);
            step.querySelector('[data-act="dec"]')?.classList.toggle('is-limit', row.edit <= min);
            step.querySelector('[data-act="inc"]')?.classList.toggle('is-limit', row.edit >= row.max);
        }
        const holder = inp.closest('.rec-row, .rec-disc-lvl, .rec-build-lvl');
        if (holder) recPatchRowEl(holder, row);
    }
    // Fixed bug: also count fixed-level potentials with change !== 0
    for (const holder of panel.querySelectorAll('.rec-row[data-row]')) {
        const row = findRow(holder.dataset.row);
        if (!row) continue;
        if (!countedKeys.has(row.key) && row.change !== 0) edited++;
        recPatchRowEl(holder, row);
    }
    if (rec && (rec.chars || []).some(ch =>
        recEmblemIsEdited(rec, ch, 1) || recEmblemIsEdited(rec, ch, 2) || recEmblemIsEdited(rec, ch, 3))) {
        edited++;
    }
    if ([...uiState.groupEffectKeys.keys()].some(k => k === 'talents' || k.startsWith('talent:'))) edited++;

    const all = panel.querySelector('[data-act="resetall"]');
    if (all) {
        all.classList.toggle('is-empty', !edited);
        all.disabled = !edited;
        if (!edited) {
            all.classList.remove('is-armed');
            all.textContent = 'Reset all';
        }
    }
    recPatchEmblems(panel);
    recPatchDiscCards(panel);
    recPatchBuildBlock(panel);
}

// ─── Render & Refresh ─────────────────────────────────────────────────────────
function synRecordSig(syn) {
    if (!syn || !syn.chars) return '';
    return syn.chars.map(c => `${c.charId}:${(c.pots || []).length}:${(c.skills || []).length}`).join('|');
}

function renderBoard(panel, rec, synthetic) {
    recView.rec = rec;
    recView.synthetic = synthetic;
    recView.synSig = synthetic ? synRecordSig(rec) : '';

    const order = (rec.team && rec.team.length) ? rec.team.map(String) : rec.chars.map(c => String(c.charId));
    const byId = new Map(rec.chars.map(c => [String(c.charId), c]));
    const seq = [];
    for (const id of order) if (byId.has(id)) seq.push(byId.get(id));
    for (const c of rec.chars) if (!order.includes(String(c.charId))) seq.push(c);

    let edited = 0;
    const cols = [];
    for (const ch of seq) {
        const lvl = recCharLevelRow(ch);
        const sks = recSkillRows(ch);
        const pots = recPotRows(ch);
        edited += (lvl.change !== 0 ? 1 : 0) + sks.filter(r => r.change !== 0).length + pots.filter(r => r.change !== 0).length;
        cols.push({ ch, lvl, sks, pots });
        if (recEmblemIsEdited(rec, ch, 1) || recEmblemIsEdited(rec, ch, 2) || recEmblemIsEdited(rec, ch, 3)) edited++;
    }
    for (let i = 0; i < (rec.discStats || []).length; i++) edited += recDiscLevelRows(i).filter(r => r.change !== 0).length;
    edited += recNoteRows(rec).filter(r => r.change !== 0).length;
    const buildLvlRow = recBuildLevelRow();
    if (buildLvlRow && buildLvlRow.change !== 0) edited++;
    if ([...uiState.groupEffectKeys.keys()].some(k => k === 'talents' || k.startsWith('talent:'))) edited++;

    const builds = [];
    for (const ch of seq) {
        const cid = String(ch.charId);
        const nm = cid === '0' ? 'Unknown' : resolveActorKey('p:' + cid);
        const items = Object.entries(ch.build || {}).map(([k, v]) => [k, recStatLabel(k), v]);
        if (items.length) builds.push([nm, items]);
    }

    let potLevelSum = 0;
    for (const c of cols) for (const r of c.pots) potLevelSum += Math.max(r.edit - (r.grant || 0), 0);

    const html = ['<div class="rec-top">'];
    if (synthetic) html.push('<span class="rec-top-note">reconstructed from combat</span>');
    html.push('<span class="rec-top-actions" style="margin-left:auto">');
    html.push(`<span class="rec-top-count"><strong>${potLevelSum}</strong> potentials</span>`);
    html.push(`<button type="button" class="rec-btn${recView.showPotMinus ? ' is-on' : ''}" data-act="pot-value-minus" aria-pressed="${recView.showPotMinus}" title="Show total damage change from removing one potential level">−1 value</button>`);
    html.push(`<button type="button" class="rec-btn${recView.showPotPlus ? ' is-on' : ''}" data-act="pot-value-plus" aria-pressed="${recView.showPotPlus}" title="Show total damage change from adding one potential level">+1 value</button>`);
    html.push('<button type="button" class="rec-btn" data-act="builder" title="Open this build in the Nebula Record Builder">Record builder</button>');
    html.push('</span><span class="rec-top-actions">');
    html.push(`<button type="button" class="rec-btn rec-btn-danger${edited ? '' : ' is-empty'}" data-act="resetall"${edited ? '' : ' disabled'}>Reset all</button>`);
    html.push('</span></div>');

    html.push('<div class="rec-scroll"><div class="rec-board">');
    for (const c of cols) html.push(recColumn(c.ch));
    html.push('</div>');
    const emblems = synthetic ? '' : recEmblemsBlock(rec, seq);
    if (emblems) html.push(emblems);
    const discs = recDiscsBlock(rec);
    if (discs) html.push(discs);
    const notesBlock = recNotesBlock(rec);
    if (notesBlock) html.push(notesBlock);
    const build = recBuildBlock(builds, rec);
    if (build) html.push(build);
    html.push('</div>');

    panel.innerHTML = html.join('');
    recUpdatePotValues(panel);
}

function captureFocus(panel) {
    const el = document.activeElement;
    if (!el || !panel.contains(el)) return null;
    const holder = el.closest('[data-row]');
    if (!holder) return null;
    const part = el.classList.contains('rec-step-val') ? 'val'
        : (el.dataset.act === 'dec' || el.dataset.act === 'inc') ? el.dataset.act : 'row';
    return { row: holder.dataset.row, part, caret: el.selectionStart };
}

function restoreFocus(panel, focus, scrollTop) {
    const sc = panel.querySelector('.rec-scroll');
    if (sc && scrollTop) sc.scrollTop = scrollTop;
    if (!focus) return;
    let target = null;
    if (focus.part === 'val') target = panel.querySelector(`.rec-step-val[data-row="${focus.row}"]`);
    else if (focus.part === 'dec' || focus.part === 'inc') target = panel.querySelector(`.rec-step-btn[data-act="${focus.part}"][data-row="${focus.row}"]`);
    else target = panel.querySelector(`.rec-row[data-row="${focus.row}"]`) || panel.querySelector(`[data-row="${focus.row}"]`);
    if (!target) return;
    target.focus();
    if (focus.part === 'val' && target.setSelectionRange) {
        const pos = focus.caret ?? String(target.value).length;
        try { target.setSelectionRange(pos, pos); } catch {}
    }
}

export function renderRecordTab() {
    const panel = document.getElementById('recordPanel');
    if (!panel) return;
    bindRecordPanel(panel);

    const prevScroll = panel.querySelector('.rec-scroll');
    const scrollTop = prevScroll ? prevScroll.scrollTop : 0;
    const focus = captureFocus(panel);

    const rec = getOriginRecord();
    if (!rec || !rec.chars || !rec.chars.length) {
        const hits = getFilteredHits();
        if (hits.length && !isCollectCacheValid()) {
            // Worker is still computing collectedEffects for synthetic record reconstruction
            if (!panel.querySelector('.rec-board')) {
                panel.innerHTML = `<div class="ei-loading">Reconstructing record…</div>`;
            }
            return;
        }
        const syn = dcSyntheticRecord(ctx, getCollectedEffects(), hits);
        if (syn && syn.chars && syn.chars.length) {
            renderBoard(panel, syn, true);
            restoreFocus(panel, focus, scrollTop);
            return;
        }
        // Fixed bug: clear stale recView.rec when showing empty state
        recView.rec = null;
        recView.synthetic = false;
        recView.synSig = '';
        panel.innerHTML = `<div class="rec-empty"><div class="rec-empty-inner">`
            + `<div class="rec-empty-title">No record data yet</div>`
            + `<div class="rec-empty-body">Enter a Boss Blitz room - the logger writes one record entry per room, right after the Reset.</div></div></div>`;
        return;
    }
    renderBoard(panel, rec, false);
    restoreFocus(panel, focus, scrollTop);
}

function recUpdatePotValues(panel) {
    const request = ++recView.valueRequest;
    clearTimeout(recView.valueTimer);
    const directions = [recView.showPotMinus ? -1 : 0, recView.showPotPlus ? 1 : 0].filter(Boolean);
    if (!directions.length || !recView.rec) return;
    const pots = (recView.rec.chars || []).flatMap(ch => recPotRows(ch))
        .filter(row => row.editable !== false)
        .map(row => ({ id: row.potId, level: row.edit, max: row.max }));
    panel.querySelectorAll('.rec-pot-value').forEach(el => { el.textContent = '…'; el.style.color = ''; });
    recView.valueTimer = setTimeout(() => calcClient.computePotStepValues(pots, directions).then(values => {
        if (!values || request !== recView.valueRequest) return;
        const ranks = new Map();
        for (const dir of directions) {
            const magnitudes = [...new Set(Object.values(values)
                .map(value => value[dir])
                .filter(Number.isFinite)
                .map(n => Math.abs(Number(n.toFixed(2)))))].sort((a, b) => b - a);
            ranks.set(String(dir), magnitudes);
        }
        panel.querySelectorAll('.rec-pot-value').forEach(el => {
            const n = values[el.dataset.potId]?.[el.dataset.potValue];
            el.textContent = Number.isFinite(n) ? `${n >= 0 ? '+' : ''}${n.toFixed(2)}%` : '—';
            if (!Number.isFinite(n)) return;
            const magnitudes = ranks.get(el.dataset.potValue);
            const rank = magnitudes.indexOf(Math.abs(Number(n.toFixed(2))));
            const shade = Math.round(255 - 125 * rank / Math.max(magnitudes.length - 1, 1));
            el.style.color = `rgb(${shade}, ${shade}, ${shade})`;
        });
    }).catch(err => {
        if (request !== recView.valueRequest) return;
        console.error('[record] potential values:', err);
        panel.querySelectorAll('.rec-pot-value').forEach(el => { el.textContent = '—'; });
    }), 100);
}

export function refreshRecordTab() {
    const panel = document.getElementById('recordPanel');
    if (!panel || !panel.classList.contains('visible')) return;
    const curRec = getOriginRecord();
    if (curRec && recView.rec === curRec && panel.querySelector('.rec-board')) {
        recPatchAll(panel);
        recUpdatePotValues(panel);
        return;
    }
    if (!curRec && recView.synthetic && recView.rec && panel.querySelector('.rec-board')) {
        // Check if streaming hits added new characters/pots/skills to synthetic record
        const freshSyn = dcSyntheticRecord(ctx, getCollectedEffects(), getFilteredHits());
        if (freshSyn && synRecordSig(freshSyn) === recView.synSig) {
            recPatchAll(panel);
            recUpdatePotValues(panel);
            return;
        }
    }
    renderRecordTab();
}

export function resetRecordTab() {
    clearTimeout(recView.resetTimer);
    recView.rec = null;
    recView.synthetic = false;
    recView.synSig = '';
    recView.showPotMinus = false;
    recView.showPotPlus = false;
    recView.valueRequest++;
    clearTimeout(recView.valueTimer);
    calcClient.cancelChannel('potStepValues');
}

// ─── Interaction ──────────────────────────────────────────────────────────────
function recFindRow(key) {
    if (key === 'build-level') return recBuildLevelRow();
    const dm = /^disc-(\d+)-(level|copies|h1|h2)$/.exec(String(key));
    if (dm) {
        const rows = recDiscLevelRows(Number(dm[1]));
        if (dm[2] === 'level') return rows.find(r => r.kind === 'discLevel') || null;
        if (dm[2] === 'copies') return rows.find(r => r.kind === 'copies') || null;
        return rows.find(r => r.kind === 'harmony' && r.slot === (dm[2] === 'h1' ? 1 : 2)) || null;
    }
    const nm = /^note-(\d+)$/.exec(String(key));
    if (nm) {
        const rec = recView.rec || getOriginRecord();
        return rec ? (recNoteRows(rec).find(r => r.noteId === Number(nm[1])) || null) : null;
    }
    const rec = recView.rec || getOriginRecord() || dcSyntheticRecord(ctx, getCollectedEffects(), getFilteredHits());
    if (!rec || !rec.chars) return null;
    const m = /^(pot|skill|talent|char)-(\d+)-?(\d+)?$/.exec(key);
    if (!m) return null;
    const ch = rec.chars.find(c => Number(c.charId) === Number(m[2]));
    if (!ch) return null;
    if (m[1] === 'pot') return recPotRows(ch).find(r => String(r.potId) === m[3]) || null;
    if (m[1] === 'skill') return recSkillRows(ch).find(r => String(r.slot) === m[3]) || null;
    if (m[1] === 'talent') return recTalentRows(ch).find(r => String(r.index) === m[3]) || null;
    return recCharLevelRow(ch);
}

function recSetLevel(row, targetLevel) {
    let t = Math.round(Number(targetLevel));
    if (!Number.isFinite(t)) return;
    t = Math.max(t, recRowMin(row));
    if (row.kind === 'pot') setPotLevel(row.potId, t);
    else if (row.kind === 'skill') setSkillLevel(row.charId, row.slot, t);
    else if (row.kind === 'char') setCharLevel(row.charId, t);
    else if (row.kind === 'discLevel') setDiscLevel(row.discIdx, t);
    else if (row.kind === 'copies') setDiscCopies(row.discIdx, t);
    else if (row.kind === 'harmony') setDiscHarmony(row.discIdx, row.slot, t);
    else if (row.kind === 'note') setNoteLevel(row.noteId, t);
    else if (row.kind === 'buildLevel') setRecordBuildLevel(t);
}

function recApply(row, offset) {
    if (!row || row.editable === false) return;
    const next = Math.min(Math.max(row.edit + offset * recRowStep(row), recRowMin(row)), row.max);
    if (next !== row.edit) recSetLevel(row, next);
}

function recResetRow(row) {
    if (!row) return;
    if (row.kind === 'pot') resetPotLevelChange(row.potId);
    else if (row.kind === 'skill') resetSkillLevelChange(row.charId, row.slot);
    else if (row.kind === 'char') resetCharLevelChange(row.charId);
    else if (row.kind === 'discLevel') resetDiscLevel(row.discIdx);
    // Fixed bug: reset ONLY copies or ONLY the clicked harmony slot
    else if (row.kind === 'copies') resetDiscCopies(row.discIdx);
    else if (row.kind === 'harmony') resetDiscHarmony(row.discIdx, row.slot);
    else if (row.kind === 'note') resetNoteLevelChange(row.noteId);
    else if (row.kind === 'buildLevel') resetRecordBuildLevel();
}

function recEmblemCardRows(cardEl) {
    const rows = [];
    for (const rowEl of cardEl.querySelectorAll('.rec-emb-row')) {
        const stat = rowEl.querySelector('.rec-emb-stat');
        const lv = rowEl.querySelector('.rec-emb-lv');
        rows.push({ lineKey: stat ? stat.value : '', entryId: lv ? lv.value : '' });
    }
    return rows;
}

function recEmblemSelect(sel) {
    const card = sel.closest('.rec-emb-card');
    if (!card) return;
    const rec = recView.rec || getOriginRecord();
    if (!rec) return;
    const ch = (rec.chars || []).find(c => Number(c.charId) === Number(card.dataset.embChar));
    if (!ch) return;
    const slot = Number(card.dataset.embSlot);
    const rowEl = sel.closest('.rec-emb-row');
    const lvSel = rowEl ? rowEl.querySelector('.rec-emb-lv') : null;
    if (sel.classList.contains('rec-emb-stat') && lvSel) {
        const byKey = emblemLinesBySlot.get(slot);
        const line = (byKey && sel.value) ? byKey.get(sel.value) || null : null;
        lvSel.innerHTML = recEmblemLevelOptions(line, '');
        delete lvSel.dataset.lazy;
        const best = recEmblemBestEntry(line);
        if (best) lvSel.value = String(best.id);
    }
    recApplyGemChange(ch, slot, recEmblemCardRows(card));
    commitRecordEmblemEdit(rec);
}

function recResetEmblem(rec, charId, slot) {
    if (!rec) return;
    const ch = (rec.chars || []).find(c => Number(c.charId) === Number(charId));
    if (!ch) return;
    const orig = recEmblemOrigMap(rec).get(`${charId}:${slot}`);
    const target = orig ? JSON.parse(orig) : null;
    const rows = target ? recEmblemRowsOfGem(ch, slot, target, rec) : [];
    recApplyGemChange(ch, slot, rows);
    commitRecordEmblemEdit(rec);
    renderRecordTab();
}

// ─── Nebula Record Builder handoff ────────────────────────────────────────────
export function recOpenBuilder(targetWindow = null) {
    const rec = recView.rec || getOriginRecord();
    if (!rec) return false;
    const levels = {};
    for (const ch of (rec.chars || [])) {
        for (const row of recPotRows(ch)) levels[row.potId] = Math.min(Math.max(row.edit - (row.grant || 0), 0), 6);
    }
    const bits = [];
    const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    const order = (rec.team && rec.team.length) ? rec.team.map(String) : (rec.chars || []).map(c => String(c.charId));
    const ids = [Number(order[0]) || 0, Number(order[1]) || 0, Number(order[2]) || 0];
    for (const id of ids) push(id, 32);
    ids.forEach((id, slot) => {
        const cfg = charMeta.get(id)?.potLayout;
        if (!cfg) return;
        const main = slot === 0;
        for (const pid of (main ? cfg.m : cfg.s) || []) push((levels[pid] || 0) > 0 ? 1 : 0, 1);
        for (const pid of (main ? cfg.mn : cfg.sn) || []) push(Math.min(7, levels[pid] || 0), 3);
        for (const pid of cfg.c || []) push(Math.min(7, levels[pid] || 0), 3);
    });
    let bin = '';
    for (let i = 0; i < bits.length; i += 8) {
        let b = 0;
        for (let j = 0; j < 8; j++) b = (b << 1) | (bits[i + j] || 0);
        bin += String.fromCharCode(b & 0xff);
    }
    let url = REC_BUILDER_URL + '?r=' + encodeURIComponent(btoa(bin));

    const byId = new Map((rec.chars || []).map(c => [String(c.charId), c]));
    const embParts = [];
    for (const id of order.slice(0, 3)) {
        const ch = byId.get(id);
        if (!ch) continue;
        const emblems = [];
        for (let slot = 1; slot <= 3; slot++) {
            emblems.push(recEmblemRows(ch, slot, rec).map(r => r.entryId || '').join('.'));
        }
        embParts.push(`${id}:${emblems.join('/')}`);
    }
    if (embParts.length) url += '&e=' + encodeURIComponent(embParts.join(';'));

    const noteRows = recNoteRows(rec);
    const notePairs = noteRows.length
        ? noteRows.filter(r => r.noteId).map(r => `${r.noteId}:${Math.max(0, Math.round(Number(r.edit) || 0))}`)
        : [];
    if (notePairs.length) url += '&m=' + encodeURIComponent(notePairs.join(';'));
    if (targetWindow) targetWindow.location.replace(url);
    else window.open(url, '_blank', 'noopener');
    return true;
}

function bindRecordPanel(panel) {
    if (recView.bound) return;
    recView.bound = true;

    panel.addEventListener('change', e => {
        const sel = e.target.closest('.rec-emb-stat, .rec-emb-lv');
        if (sel) { recEmblemSelect(sel); return; }
        const inp = e.target.closest('.rec-step-val');
        if (!inp) return;
        const row = recFindRow(inp.dataset.row);
        if (!row || row.editable === false) return;
        const v = parseRecLevel(inp.value);
        if (v != null && v !== row.edit) {
            recSetLevel(row, v);
            const fresh = recFindRow(row.key) || row;
            inp.dataset.edit = fresh.edit;
            inp.value = recShown(fresh);
        } else {
            inp.value = recShown(row);
        }
    });

    const populateIfLazy = e => {
        const sel = e.target.closest?.('.rec-emb-stat[data-lazy="1"], .rec-emb-lv[data-lazy="1"]');
        if (sel) ensureEmblemSelectPopulated(sel);
    };
    panel.addEventListener('pointerdown', populateIfLazy);
    panel.addEventListener('mousedown', populateIfLazy);

    panel.addEventListener('keydown', e => {
        populateIfLazy(e);
        const inp = e.target.closest('.rec-step-val');
        if (!inp) return;
        if (e.key === 'Enter') { e.preventDefault(); inp.blur(); }
        else if (e.key === 'Escape') {
            const row = recFindRow(inp.dataset.row);
            if (row) inp.value = recShown(row);
            inp.blur();
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const row = recFindRow(inp.dataset.row);
            if (!row) return;
            recApply(row, e.key === 'ArrowUp' ? 1 : -1);
            const fresh = recFindRow(row.key) || row;
            inp.dataset.edit = fresh.edit;
            inp.value = fresh.edit;
        }
    });

    panel.addEventListener('focusin', e => {
        populateIfLazy(e);
        const inp = e.target.closest('.rec-step-val');
        if (!inp) return;
        inp.value = inp.dataset.edit;
        inp.select();
    });

    panel.addEventListener('focusout', e => {
        const inp = e.target.closest('.rec-step-val');
        if (!inp) return;
        const row = recFindRow(inp.dataset.row);
        if (row) inp.value = recShown(row);
    });

    panel.addEventListener('click', e => {
        const btn = e.target.closest('[data-act]');
        if (!btn) {
            if (e.target.closest('.rec-step, .rec-step-val, .rec-row-reset, .rec-pot-value')) return;
            const holder = e.target.closest('.rec-row[data-row]');
            if (!holder) return;
            const row = recFindRow(holder.dataset.row);
            if (!row) return;
            if (row.kind === 'pot') togglePotOff(row.potId);
            else if (row.kind === 'talent') setTalentOff(row.unit, row.index, !talentIsOffNow(row.unit, row.index));
            return;
        }
        const act = btn.dataset.act;
        if (act === 'dec' || act === 'inc') {
            const row = recFindRow(btn.dataset.row);
            if (row) recApply(row, act === 'inc' ? 1 : -1);
        } else if (act === 'reset') {
            const row = recFindRow(btn.dataset.row);
            if (row) recResetRow(row);
        } else if (act === 'embreset') {
            recResetEmblem(recView.rec || getOriginRecord(), btn.dataset.embChar, btn.dataset.embSlot);
        } else if (act === 'pot-value-minus' || act === 'pot-value-plus') {
            const key = act === 'pot-value-minus' ? 'showPotMinus' : 'showPotPlus';
            recView[key] = !recView[key];
            renderRecordTab();
        } else if (act === 'builder') {
            recOpenBuilder();
        } else if (act === 'resetall') {
            if (!btn.classList.contains('is-armed')) {
                btn.classList.add('is-armed');
                btn.textContent = 'Confirm reset';
                clearTimeout(recView.resetTimer);
                recView.resetTimer = setTimeout(() => {
                    const again = document.querySelector('#recordPanel [data-act="resetall"]');
                    if (again) { again.classList.remove('is-armed'); again.textContent = 'Reset all'; }
                }, 4000);
                return;
            }
            clearTimeout(recView.resetTimer);
            const rec = recView.rec || getOriginRecord();
            resetAllRecordEdits(rec, restoreAllGemsOnly, resetTalentGroupsOnly);
            renderRecordTab();
        }
    });

    panel.addEventListener('error', e => {
        const img = e.target;
        if (!img || img.tagName !== 'IMG') return;
        const fb = img.dataset.fb;
        if (fb) { delete img.dataset.fb; img.src = fb; return; }
        img.classList.add('is-failed');
    }, true);
}
