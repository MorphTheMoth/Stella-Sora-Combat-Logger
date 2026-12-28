// ─── data/recordEffects.js ────────────────────────────────────────────────────
// Origin Record state, emblem line catalog, emblem stat delta math, synthetic
// record-effect builders (discs, bonus notes, build stats, emblems), and hit
// restamping. Pure enough to run identically on main thread and in Web Worker.

import {
    ATTR_NAMES,
    RECORD_SKEY_TO_ATTR,
    EMBLEM_SLOT_NAMES,
    EMBLEM_SKILL_LINE_NAME,
    GEM_SKILL_SLOT_NAMES,
    discLangNames,
    effectValueTable,
    subNoteEffectIdByNote,
    gemAttrValueById,
    emblemLinesBySlot,
    potentialNameById,
    charMeta,
    attrName,
    resolveActorKey,
    emblemSlotOfTypeId,
    emblemLineKeyOf,
    dcPotLevelable,
    resolveRecordDiscName,
    discBonusNotesFor,
    dcDiscInferBuild,
    subNoteName,
} from './tables.js';

let originRecord = null;
let recordStampVersion = 1;

export function getOriginRecord() { return originRecord; }
export function setOriginRecord(rec) { originRecord = rec || null; }
export function getRecordStampVersion() { return recordStampVersion; }
export function bumpRecordStampVersion() { return ++recordStampVersion; }

// ─── Emblem line catalog ──────────────────────────────────────────────────────
export function buildEmblemLineCatalog() {
    emblemLinesBySlot.clear();
    for (const slot of [1, 2, 3]) emblemLinesBySlot.set(slot, new Map());
    for (const [, gv] of gemAttrValueById) {
        const slot = emblemSlotOfTypeId(gv.typeId);
        if (!slot) continue;
        const key = emblemLineKeyOf(gv);
        if (!key) continue;
        const byKey = emblemLinesBySlot.get(slot);
        let line = byKey.get(key);
        if (!line) {
            line = { key, slot, kinds: gv.attrType, entries: [], potId: null, potIdx: null, name: '' };
            byKey.set(key, line);
        }
        line.entries.push(gv);
    }
    const slot1 = emblemLinesBySlot.get(1);
    const slot2 = emblemLinesBySlot.get(2);
    const slot3 = emblemLinesBySlot.get(3);
    for (const line of [...slot1.values(), ...slot2.values(), ...slot3.values()]) {
        line.entries.sort((a, b) => (a.level ?? 0) - (b.level ?? 0));
        line.gradeMax = line.entries.reduce((m, e) => Math.max(m, e.rarity ?? 0), 0);
        if (line.kinds === 12) {
            const el = line.entries[0]?.first;
            line.attrType = el;
            line.subType = line.entries[0]?.second || 1;
            const nm = attrName(el);
            line.name = line.subType === 2 ? `${nm} %` : nm;
        } else if (line.kinds === 37) {
            const charge = line.entries[0]?.first;
            line.name = `Charge Eff (${charge === 1 ? 'Main' : 'Supp'})`;
        } else if (line.kinds === 7) {
            const action = line.entries[0]?.first;
            line.actionSlot = action;
            line.name = EMBLEM_SKILL_LINE_NAME[action] || `Skill ${action} Levelup`;
        } else if (line.kinds === 99) {
            const idx = line.entries[0]?.first;
            line.potIdx = idx;
            line.name = `Potential ${String(idx).padStart(2, '0')}`;
        }
    }
}

export function emblemLineOfEntry(gv) {
    if (!gv) return null;
    const slot = emblemSlotOfTypeId(gv.typeId);
    const key = emblemLineKeyOf(gv);
    if (!slot || !key) return null;
    return emblemLinesBySlot.get(slot)?.get(key) || null;
}

export function emblemEntryLabel(line, entry) {
    if (!entry) return '';
    if (line && (line.kinds === 7 || line.kinds === 99)) return `+${entry.value}`;
    const v = entry.value;
    if (v == null || !Number.isFinite(v)) return '-';
    if (Math.abs(v) < 1) {
        const pct = v * 100;
        return `${Math.abs(pct) < 10 ? +pct.toFixed(2) : +pct.toFixed(1)}%`;
    }
    return String(v);
}

export function emblemLineName(line, charId) {
    if (!line) return '';
    if (line.kinds === 99) {
        const potId = 500000 + Number(charId) * 100 + Number(line.potIdx);
        return potentialNameById.get(potId) || line.name;
    }
    return line.name;
}

const ELEMENT_ORDER = ['Aqua', 'Ignis', 'Terra', 'Ventus', 'Lux', 'Umbra'];

export function emblemLinesForChar(charId, slot, rec) {
    const byKey = emblemLinesBySlot.get(slot);
    if (!byKey) return [];
    const meta = charMeta.get(Number(charId));
    const element = meta?.element || null;
    const elIdx = element ? ELEMENT_ORDER.indexOf(element) : -1;
    const src = rec || originRecord;
    const ch = (src?.chars || []).find(c => String(c.charId) === String(charId));
    const potIds = new Set((ch?.pots || []).map(p => Number(p[0])));
    const out = [];
    for (const line of byKey.values()) {
        if (line.kinds === 12) {
            const a = line.attrType;
            if (a >= 17 && a <= 22 && elIdx >= 0 && a - 17 !== elIdx) continue;
            if (a >= 23 && a <= 28 && elIdx >= 0 && a - 23 !== elIdx) continue;
        } else if (line.kinds === 99) {
            const potId = 500000 + Number(charId) * 100 + Number(line.potIdx);
            if (!potIds.has(potId)) continue;
            if (!dcPotLevelable(potId)) continue;
        }
        out.push(line);
    }
    const kindRank = (l) => (l.kinds === 99 ? 0 : l.kinds === 12 || l.kinds === 37 ? 1 : 2);
    out.sort((a, b) => kindRank(a) - kindRank(b)
        || (a.potIdx ?? 0) - (b.potIdx ?? 0)
        || String(a.name).localeCompare(String(b.name)));
    return out;
}

// ─── Emblem stat totals & delta ───────────────────────────────────────────────
export function emblemStatTotals(chars) {
    const out = new Map();
    for (const ch of (chars || [])) {
        const m = new Map();
        const add = (attrType, subType, value) => {
            if (attrType == null || !Number.isFinite(value) || !value) return;
            const key = `${attrType}|${subType}`;
            const cur = m.get(key);
            if (cur) cur.value += value;
            else m.set(key, { attrType: Number(attrType), subType: Number(subType), value });
        };
        for (const g of (ch.gems || [])) {
            for (const roll of (g.attrs || [])) {
                const gv = gemAttrValueById.get(Number(roll && roll[0]));
                if (!gv || gv.attrType !== 12) continue;
                add(gv.first, gv.second || 1, gv.value ?? (Number(roll && roll[2]) || 0));
            }
            for (const eid of (g.effects || [])) {
                const ev = effectValueTable.get(Number(eid));
                if (!ev || ev.attrType == null) continue;
                add(ev.attrType, ev.subType || 2, ev.value ?? 0);
            }
        }
        out.set(String(ch.charId), m);
    }
    return out;
}

export function snapshotRecordGems(rec) {
    if (!rec) return;
    rec._gemsOrig = (rec.chars || []).map(c => ({
        charId: c.charId,
        gems: JSON.parse(JSON.stringify(c.gems || [])),
    }));
    rec._emblemStatDelta = null;
}

export function recomputeRecordEmblemDelta(rec) {
    if (!rec) return null;
    const cur = emblemStatTotals(rec.chars);
    const orig = rec._gemsOrig ? emblemStatTotals(rec._gemsOrig) : null;
    if (!orig) { rec._emblemStatDelta = null; return null; }
    const delta = new Map();
    for (const [cid, m] of cur) {
        const o = orig.get(cid) || new Map();
        const d = new Map();
        const keys = new Set([...m.keys(), ...o.keys()]);
        for (const k of keys) {
            const nv = m.get(k)?.value || 0;
            const ov = o.get(k)?.value || 0;
            const diff = nv - ov;
            if (Math.abs(diff) < 1e-12) continue;
            const base = m.get(k) || o.get(k);
            d.set(k, { attrType: base.attrType, subType: base.subType, value: diff });
        }
        if (d.size) delta.set(cid, d);
    }
    rec._emblemStatDelta = delta.size ? delta : null;
    return rec._emblemStatDelta;
}

export function invalidateRecordEmblemRows(rec) {
    if (!rec) return;
    delete rec._emblemRows;
}

// ─── Synthetic record-effect builders ─────────────────────────────────────────
export function buildRecordDiscEffects(origin) {
    if (origin._discRows) return origin._discRows;
    const rows = [];
    const ifp = origin.ifp || 1e-4;
    (origin.discStats || []).forEach((d, di) => {
        const discName = resolveRecordDiscName(d.id);
        let statIdx = 0;
        const attrs = d.attrs || {};
        for (const sKey of Object.keys(attrs)) {
            statIdx++;
            const cfg = attrs[sKey];
            const attrType = RECORD_SKEY_TO_ATTR[sKey] ?? null;
            const isPct = !!(origin.pct?.[sKey]);
            const val = isPct ? (Math.abs(cfg) > 2 ? cfg * ifp : cfg) : cfg;
            rows.push({
                configId: 920000000 + di * 1000 + statIdx,
                valueConfigId: 0,
                name: `${discName} : Stat ${statIdx}`,
                attrType,
                subType: 1,
                value: val,
                source: 'Discs',
                effectType: 12,
                count: 1,
                isRecordEffect: true,
                allValueConfigIds: [],
            });
        }
    });
    origin._discRows = rows;
    return rows;
}

export function buildRecordDiscNoteEffects(origin) {
    if (origin._discNoteRows) return origin._discNoteRows;
    const rows = [];
    (origin.discStats || []).forEach((d, di) => {
        if (di < 3) return;
        const discName = resolveRecordDiscName(d.id);
        const level = Number(d.level ?? d.lvl)
            || dcDiscInferBuild(d.id, d.attrs || {}, null)?.level
            || 90;
        const grants = discBonusNotesFor(d.id, level);
        grants.forEach((n, ni) => {
            const effId = subNoteEffectIdByNote.get(n.noteId);
            const per = effId != null ? effectValueTable.get(effId + 10) : null;
            rows.push({
                configId: 960000000 + di * 1000 + ni,
                valueConfigId: 0,
                name: `${discName} : ${subNoteName(n.noteId)}`,
                attrType: null, subType: null, value: null,
                source: 'Discs', effectType: null, count: 1,
                isRecordEffect: true, displayOnly: true, allValueConfigIds: [],
                _noteAdd: n.count,
                _noteId: n.noteId,
                _noteAttrType: per?.attrType ?? null,
                _noteSubType: per?.subType ?? 1,
                _notePerVal: per?.value ?? null,
            });
        });
    });
    origin._discNoteRows = rows;
    return rows;
}

const ATTR_NAME_TO_IDX = new Map(ATTR_NAMES.map((n, i) => [n.toLowerCase(), i]));

export function buildRecordBuildEffects(origin) {
    if (origin._buildRows) return origin._buildRows;
    const rows = [];
    const builds = (origin.chars || []).map(c => c.build || {}).filter(b => Object.keys(b).length);
    const build = builds[0] || {};
    const attrIdFor = (statName) => {
        const k = statName.toLowerCase();
        if (ATTR_NAME_TO_IDX.has(k)) return ATTR_NAME_TO_IDX.get(k);
        if (k === 'hp') return ATTR_NAME_TO_IDX.get('max hp');
        return null;
    };
    let statIdx = 0;
    for (const [statName, val] of Object.entries(build)) {
        if (!val) continue;
        statIdx++;
        rows.push({
            configId: 910000000 + statIdx,
            valueConfigId: 0,
            name: `Build : ${statName}`,
            attrType: attrIdFor(statName), subType: 1, value: val,
            source: 'Record Stats', effectType: 12, count: 1,
            isRecordEffect: true, allValueConfigIds: [],
        });
    }
    origin._buildRows = rows;
    return rows;
}

export function buildRecordEmblemEffects(origin, charId) {
    origin._emblemRows = origin._emblemRows || {};
    if (origin._emblemRows[charId]) return origin._emblemRows[charId];
    const rows = [];
    const teamIdx = (origin.team || []).findIndex(id => String(id) === String(charId));
    const ci = teamIdx >= 0 ? teamIdx : Math.max(0, (origin.chars || []).findIndex(c => String(c.charId) === String(charId)));
    const ch = (origin.chars || []).find(c => String(c.charId) === String(charId));
    if (ch) {
        const charName = resolveActorKey('p:' + charId);
        const emblemSource = `${charName} Emblems`;
        const rollName = (attrType, idx) =>
            attrType != null && attrName(attrType) !== '?' ? attrName(attrType) : `Stat ${idx}`;
        const origCh = (origin._gemsOrig || []).find(c => String(c.charId) === String(charId));
        const loggedGems = origCh ? (origCh.gems || []) : (ch.gems || []);

        loggedGems.forEach((gLogged, gi) => {
            const slot = gLogged.slot || (gi + 1);
            const emblemName = EMBLEM_SLOT_NAMES[slot] || `Emblem Slot ${slot}`;
            let statIdx = 0;
            (gLogged?.attrs || []).forEach(roll => {
                statIdx++;
                const id = roll[0], raw = roll[2];
                const gv = gemAttrValueById.get(Number(id));
                let attrType = null, subType = 1, value = raw;
                if (gv) {
                    if (gv.attrType === 12) attrType = gv.first;
                    subType = gv.second || 1;
                    value = gv.value ?? raw;
                }
                rows.push({
                    configId: 930000000 + ci * 100000 + gi * 1000 + statIdx,
                    valueConfigId: 0,
                    name: `${emblemName} : ${rollName(attrType, statIdx)}`,
                    attrType, subType, value,
                    source: emblemSource, effectType: 12, count: 1,
                    isRecordEffect: true, allValueConfigIds: [],
                    // Stage A: keep null matching legacy typo (`gv?.Level`); Stage B fixes to `gv?.level`.
                    _gemLevel: gv?.level ?? null,
                    _charId: Number(charId),
                    _charName: charName,
                });
            });
            (gLogged?.effects || []).forEach(eid => {
                statIdx++;
                const ev = effectValueTable.get(Number(eid));
                rows.push({
                    configId: 930000000 + ci * 100000 + gi * 1000 + statIdx,
                    valueConfigId: 0,
                    name: `${emblemName} : ${rollName(ev?.attrType ?? null, statIdx)}`,
                    attrType: ev?.attrType ?? null,
                    subType: ev?.subType ?? 2,
                    value: ev?.value ?? null,
                    source: emblemSource, effectType: 12, count: 1,
                    isRecordEffect: true, allValueConfigIds: [],
                    _charId: Number(charId),
                    _charName: charName,
                });
            });
        });

        (ch.gems || []).forEach((g, gi) => {
            const slot = g.slot || (gi + 1);
            const emblemName = EMBLEM_SLOT_NAMES[slot] || `Emblem Slot ${slot}`;
            (g.pots || []).forEach(pot => {
                const potIdx = pot[0], addLv = pot[1] || 0;
                const potId = 500000 + Number(charId) * 100 + Number(potIdx);
                const potName = discLangNames.get(String(potId)) || `Potential ${potIdx}`;
                rows.push({
                    configId: 940000000 + ci * 100000 + gi * 100 + Number(potIdx),
                    valueConfigId: 0,
                    name: `${emblemName} : ${potName}`,
                    attrType: null, subType: null, value: null,
                    count: 1, source: emblemSource, effectType: 12,
                    isRecordEffect: true, isPotRow: true,
                    linkPotential: { potId, addLv, charId: Number(charId) },
                    allValueConfigIds: [],
                    _charId: Number(charId),
                    _charName: charName,
                });
            });
            (g.skills || []).forEach(sk => {
                const slotIdx = sk[0], lv = sk[1] || 0;
                rows.push({
                    configId: 950000000 + ci * 100000 + gi * 100 + Number(slotIdx),
                    valueConfigId: 0,
                    name: `${emblemName} : ${GEM_SKILL_SLOT_NAMES[slotIdx] || ('Skill ' + slotIdx)}`,
                    attrType: null, subType: null, value: null,
                    source: emblemSource, effectType: null, count: 1,
                    isRecordEffect: true, displayOnly: true, allValueConfigIds: [],
                    _skillAddLv: Number(lv) || 0,
                    _charId: Number(charId),
                    _charName: charName,
                });
            });
        });

        const statDelta = origin._emblemStatDelta?.get(String(charId));
        if (statDelta && statDelta.size) {
            let di = 0;
            for (const d of [...statDelta.values()].sort((a, b) =>
                a.attrType - b.attrType || a.subType - b.subType)) {
                di++;
                const nm = attrName(d.attrType);
                d.rowKey = `attacker:${960000000 + ci * 100000 + di}:0`;
                rows.push({
                    configId: 960000000 + ci * 100000 + di,
                    valueConfigId: 0,
                    name: `${charName} Emblems : ${nm !== '?' ? nm : `Stat ${d.attrType}`}${d.subType === 2 ? ' %' : ''} (edited)`,
                    attrType: d.attrType, subType: d.subType, value: d.value,
                    source: emblemSource, effectType: 12, count: 1,
                    isRecordEffect: true, allValueConfigIds: [],
                    isEmblemDelta: true,
                    _charId: Number(charId),
                    _charName: charName,
                });
            }
        }
    }
    origin._emblemRows[charId] = rows;
    return rows;
}

export function attachRecordEffects(ev, origin) {
    delete ev.AttackerRecord;
    if (!origin?.team?.length) return;
    const attackerId = parseInt((ev.Attacker || '').split(':')[1], 10);
    const team = origin.team;
    const onTeam = (id) => id > 0 && (team.includes(id) || team.includes(String(id)));
    if (onTeam(attackerId)) {
        ev.AttackerRecord = {
            effects: [
                ...buildRecordDiscEffects(origin),
                ...buildRecordDiscNoteEffects(origin),
                ...buildRecordBuildEffects(origin),
                ...buildRecordEmblemEffects(origin, String(attackerId)),
            ],
        };
        return;
    }
    const ownerStr = (ev.AttackerEffects?.effects || [])
        .find(e => e.fromOwnerSnapshot && e.owner)?.owner;
    const ownerId = ownerStr ? parseInt(ownerStr.split(':')[1], 10) : NaN;
    if (onTeam(ownerId)) {
        ev.AttackerRecord = {
            effects: [
                ...buildRecordDiscEffects(origin),
                ...buildRecordDiscNoteEffects(origin),
                ...buildRecordBuildEffects(origin),
                ...buildRecordEmblemEffects(origin, String(ownerId)),
            ],
        };
    }
}

export function restampRecordEffects(events, rec, onHitRestamped) {
    if (!rec || !events) return 0;
    let n = 0;
    for (const ev of events) {
        if (ev.Type !== 'Hit') continue;
        if (ev._recordRef !== rec && ev._recordId !== rec._recordId) continue;
        attachRecordEffects(ev, rec);
        delete ev._levelSig;
        delete ev._eiEffectFamily;
        if (onHitRestamped) onHitRestamped(ev);
        n++;
    }
    recordStampVersion++;
    return n;
}
