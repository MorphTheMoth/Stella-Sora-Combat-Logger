// ─── data/tables.js ───────────────────────────────────────────────────────────
// Central store for all datamine lookup tables, enum names, and pure
// lookup helpers. Shared identically by the main thread and the calc Web Worker.

export const DATA_ROOT = '/api/stella-data/';

// ─── Enum & attribute tables ──────────────────────────────────────────────────
export const EFFECT_TYPE_NAMES = {
    1: 'STATE_CHANGE', 2: 'CURRENTCD', 3: 'CD', 6: 'ADDBUFF', 7: 'ADD_SKILL_LV',
    8: 'SET_SKILL_LV', 9: 'IMM_BUFF', 10: 'ADDSKILLAMOUNT', 11: 'RESUMSKILLAMOUNT',
    12: 'ATTR_FIX', 13: 'REMOVE_BUFF', 14: 'EFFECT_CD_FIX', 15: 'EFFECT_MAX_CD_FIX',
    16: 'AMEND_NO_COST', 17: 'DAMAGE_IMM_ACC', 18: 'EFFECT_MUL', 19: 'EFFECT_HP_RECOVRY',
    21: 'KILL_IMMEDIATELY', 22: 'ADD_BUFF_DURATION_EXISTING', 23: 'HIT_ELEMENT_TYPE_EXTEND',
    24: 'CHANGE_EFFECT_RATE', 25: 'ADD_TAG', 27: 'EFFECT_HP_REVERTTO', 28: 'EFFECT_HP_ABSORB',
    29: 'CHANGE_BUFF_LAMINATEDNUM', 30: 'CHANGE_BUFF_TIME', 34: 'SPECIAL_ATTR_FIX',
    35: 'AMMO_FIX', 36: 'MONSTER_ATTR_FIX', 37: 'PLAYER_ATTR_FIX', 38: 'IMMUNE_DEAD',
    39: 'ENTER_TRANSPARENT', 40: 'UNABLE_RECOVER_ENERGY', 41: 'CLEAR_MONSTER_AI_BRANCH_CD',
    42: 'ADD_SHIELD', 43: 'REDUCE_HP_BY_CURRENTHP', 44: 'REDUCE_HP_BY_MAXHP',
    45: 'HITTED_ADDITIONAL_ATTR_FIX', 46: 'ATTR_ASSIGNMENT', 47: 'CAST_AREAEFFECT',
    48: 'PASSIVE_SKILL', 49: 'IMM_CERTAIN_HITDAMAGEID', 50: 'STATE_AMOUNT',
    51: 'DROP_ITEM_PICKUP_RANGE_FIX', 52: 'ELEMENTTYPE_ATTR_FIX', 53: 'DAMAGETYPE_ATTR_FIX',
    54: 'HITTED_ADDITIONAL_ELEMENTTYPE_ATTR_FIX', 55: 'HITTED_ADDITIONAL_DAMAGETYPE_ATTR_FIX',
    56: 'ELEMENTTYPE_ATTR_PERCENT_FIX', 57: 'DAMAGETYPE_ATTR_PERCENT_FIX',
    58: 'HITTED_ADDITIONAL_ELEMENTTYPE_ATTR_PERCENT_FIX',
    59: 'HITTED_ADDITIONAL_DAMAGETYPE_ATTR_PERCENT_FIX',
    60: 'ELEMENTTYPE_ATTR_ASSIGNMENT', 61: 'DAMAGETYPE_ATTR_ASSIGNMENT',
    62: 'ELEMENTTYPE_ATTR_PERCENT_ASSIGNMENT', 63: 'DAMAGETYPE_ATTR_PERCENT_ASSIGNMENT',
};
export const EFFECT_SUBTYPE_NAMES = { 1: 'Base', 2: 'Pct', 3: 'Abs' };
export const SKILL_SLOT_NAMES = { 2: 'Main Skill', 3: 'Support Skill', 4: 'Ultimate', 5: 'Normal Attack' };
export const SKILL_SLOT_ORDER = [5, 2, 3, 4];
export const GEM_SKILL_SLOT_NAMES = { 1: 'Auto Attack', 2: 'Main Skill', 3: 'Support Skill', 4: 'Ultimate' };
export const GEM_SLOT_TO_ACTION = { 1: 5, 2: 2, 3: 3, 4: 4 };
export const EMBLEM_SLOT_NAME = { 1: 'Lvl 70', 2: 'Lvl 80', 3: 'Lvl 90' };
export const EMBLEM_SLOT_NAMES = { 1: 'Emblem 70', 2: 'Emblem 80', 3: 'Emblem 90' };
export const EMBLEM_SKILL_LINE_NAME = {
    1: 'AA Levelup', 2: 'Skill Levelup', 3: 'Support Skill Levelup', 4: 'Ultimate Levelup',
};

export const GEM_EFFECT_IDS = [
    81011, 81012, 81013, 81014, 81021, 81022, 81023, 81024, 81031, 81032, 81033, 81034,
    82011, 82012, 82013, 82014, 82021, 82022, 82023, 82024, 82031, 82032, 82033, 82034,
    83011, 83012, 83013, 83014, 83021, 83022, 83023, 83024, 83031, 83032, 83033, 83034,
];
export const gemEffectIds = new Set(GEM_EFFECT_IDS);

export const ATTR_NAMES = [
    'None', 'Atk', 'Def', 'Max Hp', 'Hit Rate', 'Evd', 'Crit Rate', 'Crit Resist',
    'Crit Damage', 'Penetrate', 'Def Ignore', 'Aqua RES', 'Ignis RES', 'Terra RES',
    'Ventus RES', 'Lux RES', 'Umbra RES', 'Aqua Dmg', 'Ignis Dmg', 'Terra Dmg', 'Ventus Dmg', 'Lux Dmg',
    'Umbra Dmg', 'Aqua Pen', 'Ignis Pen', 'Terra Pen', 'Ventus Pen', 'Lux Pen', 'Umbra Pen', 'Wei',
    'Fei', 'Sei', 'Aei', 'Lei', 'Dei', 'Rcd Aqua Dmg', 'Rcd Ignis Dmg',
    'Rcd Terra Dmg', 'Rcd Ventus Dmg', 'Rcd Lux Dmg', 'Rcd Umbra Dmg', 'Weight',
    'Toughness Max', 'Toughness Damage Adjust', 'Shield Max', '',
    'Move Speed', 'Atk Spd P', 'Intensity', 'Gen Dmg', 'Dmg Plus',
    'Final Dmg', 'Final Dmg Plus', 'Gen Dmg Rcd', 'Dmg Plus Rcd',
    'Suppress', 'Auto Attack Dmg', 'Skill Dmg', 'Ult Dmg', 'Other Dmg',
    'Rcd Auto Attack Dmg', 'Rcd Skill Dmg', 'Rcd Ult Dmg', 'Rcd Other Dmg',
    'Mark Dmg', 'Rcd Mark Dmg', 'Minion Dmg', 'Rcd Minion Dmg',
    'Derivative Dmg', 'Rcd Derivative Dmg', 'Auto Attack Crit Rate',
    'Skill Crit Rate', 'Ult Crit Rate', 'Mark Crit Rate', 'Minion Crit Rate',
    'Derivative Crit Rate', 'Other Crit Rate', 'Auto Attack Crit Damage',
    'Skill Crit Damage', 'Ult Crit Damage', 'Mark Crit Damage',
    'Minion Crit Damage', 'Derivative Crit Damage', 'Other Crit Damage',
    'Energy Max', 'Skill Intensity', 'Toughness Broken Dmg',
    'Add Shield Strengthen', 'Be Add Shield Strengthen', 'Auto Attack Suppress',
    'Skill Suppress', 'Ult Suppress', 'Mark Suppress', 'Minion Suppress',
    'Derivative Suppress', 'Other Suppress', 'Env Amend',
];

export const RECORD_SKEY_TO_ATTR = {
    Hp: 3, Atk: 1, Def: 2, CritRate: 6, CritResistance: 7, CritPower: 8,
    HitRate: 4, Evd: 5, DefPierce: 9, DefIgnore: 10,
    WEE: 17, WEP: 23, WEI: 29, WER: 11,
    FEE: 18, FEP: 24, FEI: 30, FER: 12,
    SEE: 19, SEP: 25, SEI: 31, SER: 13,
    AEE: 20, AEP: 26, AEI: 32, AER: 14,
    LEE: 21, LEP: 27, LEI: 33, LER: 15,
    DEE: 22, DEP: 28, DEI: 34, DER: 16,
    Toughness: 42, ToughnessDamageAdjust: 43, Suppress: 55,
    NORMALDMG: 56, SKILLDMG: 57, ULTRADMG: 58, OTHERDMG: 59,
    RCDNORMALDMG: 60, RCDSKILLDMG: 61, RCDULTRADMG: 62, RCDOTHERDMG: 63,
    MARKDMG: 64, SUMMONDMG: 66, PROJECTILEDMG: 68,
    GENDMG: 49, DMGPLUS: 50, FINALDMG: 51, FINALDMGPLUS: 52,
    GENDMGRCD: 53, DMGPLUSRCD: 54,
    WEERCD: 35, FEERCD: 36, SEERCD: 37, AEERCD: 38, LEERCD: 39, DEERCD: 40,
    NormalCritRate: 70, SkillCritRate: 71, UltraCritRate: 72, MarkCritRate: 73,
    SummonCritRate: 74, ProjectileCritRate: 75, OtherCritRate: 76,
    NormalCritPower: 77, SkillCritPower: 78, UltraCritPower: 79,
    MarkCritPower: 80, SummonCritPower: 81, ProjectileCritPower: 82,
    OtherCritPower: 83,
};

// ─── Module-level datamine table Maps ─────────────────────────────────────────
export const actorNameMap = new Map();
export const monsterIconMap = new Map();
export const hitTable = new Map();
export const effectTable = new Map();
export const effectValueTable = new Map();
export const onceAttrValueTable = new Map();
export const buffAttrTypeTable = new Map();
export const effectLevelMetaFallback = new Map();
export const effectMainOrSupport = new Map();
export const hitLadderFallback = new Map();
export const skillTable = new Map();
export const skillRoleOwner = new Map();
export const discLangNames = new Map();
export const discBonusNotesById = new Map();
export const discMelodyById = new Map();
export const discHarmonyById = new Map();
export const harmonyLayerByGroup = new Map();
export const discStarAtkByGroup = new Map();
export const discBaseStatByGroup = new Map();
export const discInfoById = new Map();
export const discPartByEffectId = new Map();
export const discSimRawTables = new Map();
export const subNoteNamesById = new Map();
export const subNoteEffectIdByNote = new Map();
export const gemAttrValueById = new Map();
export const gemAttrValueByEffectId = new Map();
export const emblemLinesBySlot = new Map();
export const effectIdPot = new Map();
export const potentialNameById = new Map();
export const charStatLadder = new Map();
export const charMeta = new Map();
export const recordBuildLevelStats = new Map();
export const discF2pMap = new Map();

// Ordered list of persisted datamine tables (IndexedDB snapshot & Worker transfer).
export const DATA_TABLE_ENTRIES = [
    ['actorNameMap', actorNameMap],
    ['monsterIconMap', monsterIconMap],
    ['hitTable', hitTable],
    ['effectTable', effectTable],
    ['effectValueTable', effectValueTable],
    ['onceAttrValueTable', onceAttrValueTable],
    ['buffAttrTypeTable', buffAttrTypeTable],
    ['effectLevelMetaFallback', effectLevelMetaFallback],
    ['effectMainOrSupport', effectMainOrSupport],
    ['hitLadderFallback', hitLadderFallback],
    ['skillTable', skillTable],
    ['discLangNames', discLangNames],
    ['discBonusNotesById', discBonusNotesById],
    ['subNoteNamesById', subNoteNamesById],
    ['subNoteEffectIdByNote', subNoteEffectIdByNote],
    ['discInfoById', discInfoById],
    ['discMelodyById', discMelodyById],
    ['discHarmonyById', discHarmonyById],
    ['harmonyLayerByGroup', harmonyLayerByGroup],
    ['discStarAtkByGroup', discStarAtkByGroup],
    ['discBaseStatByGroup', discBaseStatByGroup],
    ['discPartByEffectId', discPartByEffectId],
    ['discSimRawTables', discSimRawTables],
    ['gemAttrValueById', gemAttrValueById],
    ['gemAttrValueByEffectId', gemAttrValueByEffectId],
    ['effectIdPot', effectIdPot],
    ['potentialNameById', potentialNameById],
    ['skillRoleOwner', skillRoleOwner],
    ['charStatLadder', charStatLadder],
    ['charMeta', charMeta],
    ['recordBuildLevelStats', recordBuildLevelStats],
    ['discF2pMap', discF2pMap],
];

let _activeLogSnapshotRestore = null;

export function clearLogValueSnapshot() {
    if (!_activeLogSnapshotRestore) return;
    for (const [map, savedEntries] of _activeLogSnapshotRestore) {
        for (const [k, prev] of savedEntries) {
            if (prev === undefined) map.delete(k);
            else map.set(k, prev);
        }
    }
    _activeLogSnapshotRestore = null;
    resetResolveLevelMapCache();
}

export function applyLogValueSnapshot(snap) {
    clearLogValueSnapshot();
    if (!snap || typeof snap !== 'object') return;
    const restore = [];
    const patchMap = (map, pairs) => {
        if (!pairs.length) return;
        const saved = [];
        for (let i = 0; i < pairs.length; i++) {
            const [k, v] = pairs[i];
            saved.push([k, map.has(k) ? map.get(k) : undefined]);
            if (v === undefined) map.delete(k);
            else map.set(k, v);
        }
        restore.push([map, saved]);
    };

    if (snap.ev && typeof snap.ev === 'object') {
        const pairs = [];
        for (const [k, raw] of Object.entries(snap.ev)) {
            const id = parseInt(k, 10);
            if (!id || !Array.isArray(raw)) continue;
            const entry = { effectType: raw[0] ?? null };
            if (raw.length > 1) {
                entry.attrType = raw[1] ?? null;
                entry.subType = raw[2] ?? null;
                entry.value = raw[3] ?? null;
                entry.step = raw.length > 4 ? (raw[4] ?? null) : null;
                entry.threshold = raw.length > 5 ? (raw[5] ?? null) : null;
                entry.cap = raw.length > 6 ? (raw[6] ?? null) : null;
            }
            pairs.push([id, entry]);
        }
        patchMap(effectValueTable, pairs);
    }

    if (snap.oav && typeof snap.oav === 'object') {
        const pairs = [];
        for (const [k, raw] of Object.entries(snap.oav)) {
            const id = parseInt(k, 10);
            if (!id || !Array.isArray(raw) || !raw.length) continue;
            const slots = [];
            for (let i = 0; i < raw.length; i++) {
                const s = raw[i];
                if (!Array.isArray(s) || s.length < 4) continue;
                slots.push({ slotNum: s[0], attrType: s[1], subType: s[2], value: s[3] });
            }
            if (slots.length) pairs.push([id, slots]);
        }
        patchMap(onceAttrValueTable, pairs);
    }

    if (snap.gem && typeof snap.gem === 'object') {
        const pairs = [];
        for (const [k, raw] of Object.entries(snap.gem)) {
            const id = parseInt(k, 10);
            if (!id || !Array.isArray(raw) || raw.length < 4) continue;
            const prev = gemAttrValueById.get(id);
            pairs.push([id, prev
                ? { ...prev, attrType: raw[0], first: raw[1], second: raw[2], value: raw[3] }
                : { id, attrType: raw[0], first: raw[1], second: raw[2], value: raw[3], typeId: null, level: null, rarity: null, effectId: null }
            ]);
        }
        patchMap(gemAttrValueById, pairs);
    }

    if (snap.hit && typeof snap.hit === 'object') {
        const pairs = [];
        for (const [k, raw] of Object.entries(snap.hit)) {
            const id = parseInt(k, 10);
            if (!id || !Array.isArray(raw) || raw.length < 2) continue;
            const prev = hitLadderFallback.get(id);
            const db = Number(raw[0]) || 0;
            const sp = Array.isArray(raw[1]) ? raw[1] : [];
            const hasLt = raw.length >= 4;
            const lt = hasLt ? (Number(raw[2]) || 0) : (prev ? prev.lt : 0);
            const ld = hasLt ? (Number(raw[3]) || 0) : (prev ? prev.ld : 0);
            pairs.push([id, prev
                ? { ...prev, lt, ld, db, sp }
                : { t: 'hit', lt, ld, db, sp, sa: [], tp: [], ta: [], ap: [], pi: [] }
            ]);
        }
        patchMap(hitLadderFallback, pairs);
    }

    if (snap.lm && typeof snap.lm === 'object') {
        const lmPairs = [];
        const potPairs = [];
        const msPairs = [];
        for (const [k, raw] of Object.entries(snap.lm)) {
            const id = parseInt(k, 10);
            if (!id || !Array.isArray(raw) || raw.length < 2) continue;
            const lt = Number(raw[0]) || 0;
            const ld = Number(raw[1]) || 0;
            const ms = raw.length >= 3 && raw[2] != null ? raw[2] : null;
            lmPairs.push([id, { lt, ld }]);
            if (ld >= 500000 && ld < 600000) {
                potPairs.push([id, ld]);
            } else if (effectIdPot.has(id)) {
                potPairs.push([id, undefined]);
            }
            if (ms != null) {
                msPairs.push([id, ms]);
            } else if (effectMainOrSupport.has(id)) {
                msPairs.push([id, undefined]);
            }
        }
        patchMap(effectLevelMetaFallback, lmPairs);
        patchMap(effectIdPot, potPairs);
        patchMap(effectMainOrSupport, msPairs);
    }

    if (restore.length) _activeLogSnapshotRestore = restore;
    resetResolveLevelMapCache();
}

// Export all engine-needed tables for Web Worker hydration (structured-clone-safe).
// Always exports the live unpatched tables so new workers don't inherit another log's snapshot.
export function exportTablesForWorker() {
    const restoreMap = _activeLogSnapshotRestore
        ? new Map(_activeLogSnapshotRestore.map(([m, entries]) => [m, entries]))
        : null;
    const out = {};
    for (const [name, map] of DATA_TABLE_ENTRIES) {
        const saved = restoreMap?.get(map);
        if (saved && saved.length) {
            const clean = new Map(map);
            for (const [k, prev] of saved) {
                if (prev === undefined) clean.delete(k);
                else clean.set(k, prev);
            }
            out[name] = clean;
        } else {
            out[name] = map;
        }
    }
    return out;
}

export function hydrateTablesFromWorker(payload) {
    clearLogValueSnapshot();
    if (!payload) return;
    for (const [name, map] of DATA_TABLE_ENTRIES) {
        const src = payload[name];
        if (!src) continue;
        map.clear();
        for (const [k, v] of src) map.set(k, v);
    }
    resetResolveLevelMapCache();
}

// ─── Pure lookup helpers ──────────────────────────────────────────────────────
export function effectTypeName(v) {
    return v != null ? (EFFECT_TYPE_NAMES[v] || v + ' (?)') : '';
}

export function effectSubTypeName(v, mainType = 12) {
    if (mainType == 52) return 'Base';
    if (mainType == 54) return 'Pct';
    return v != null ? (EFFECT_SUBTYPE_NAMES[v] || v + ' (?)') : '';
}

// Explicit set of effect types whose First/Second/Param1 fields describe an
// attribute stat. Substring matching 'ATTR' wrongly accepted SPECIAL_ATTR_FIX
// (34, e.g. energy restore) and ATTR_ASSIGNMENT (46).
const ATTR_EFFECT_TYPE_SET = new Set([
    12, // ATTR_FIX
    36, // MONSTER_ATTR_FIX
    37, // PLAYER_ATTR_FIX
    45, // HITTED_ADDITIONAL_ATTR_FIX
    52, // ELEMENTTYPE_ATTR_FIX
    53, // DAMAGETYPE_ATTR_FIX
    54, // HITTED_ADDITIONAL_ELEMENTTYPE_ATTR_FIX
    55, // HITTED_ADDITIONAL_DAMAGETYPE_ATTR_FIX
    56, // ELEMENTTYPE_ATTR_PERCENT_FIX
    57, // DAMAGETYPE_ATTR_PERCENT_FIX
    58, // HITTED_ADDITIONAL_ELEMENTTYPE_ATTR_PERCENT_FIX
    59, // HITTED_ADDITIONAL_DAMAGETYPE_ATTR_PERCENT_FIX
    60, // ELEMENTTYPE_ATTR_ASSIGNMENT
    61, // DAMAGETYPE_ATTR_ASSIGNMENT
    62, // ELEMENTTYPE_ATTR_PERCENT_ASSIGNMENT
    63, // DAMAGETYPE_ATTR_PERCENT_ASSIGNMENT
]);

export function effectTypeHasAttr(et) {
    return ATTR_EFFECT_TYPE_SET.has(Number(et));
}

const _rlmCache = new Map();
export function resetResolveLevelMapCache() { _rlmCache.clear(); }

export function resolveLevelMap(configId) {
    let r = _rlmCache.get(configId);
    if (r !== undefined) return r;
    const fb = effectLevelMetaFallback.get(configId);
    r = fb
        ? { levelTypeData: fb.lt, levelData: fb.ld, allValueConfigIds: [] }
        : { levelTypeData: 0, levelData: 0, allValueConfigIds: [] };
    _rlmCache.set(configId, r);
    return r;
}

export function resolveHitLevelMap(hitDamageId) {
    return hitLadderFallback.get(Number(hitDamageId)) || null;
}

export const ELEMENT_NAMES = { 1: 'Aqua', 2: 'Ignis', 3: 'Terra', 4: 'Ventus', 5: 'Lux', 6: 'Umbra' };

export function attrName(i) {
    return ATTR_NAMES[i] ?? '?';
}

export function effectAttrLabel(attrType, subType, effectType) {
    const base = attrName(attrType);
    if ((effectType === 52 || effectType === 56) && base && base !== '?') {
        const el = ELEMENT_NAMES[subType];
        if (el) return `${el} ${base}`;
    }
    return base;
}

export function dcDiscCompositeStat(effectId) {
    const id = Number(effectId);
    const ev = effectValueTable.get(id);
    if (!ev || ev.attrType == null || ev.value == null) return null;
    return {
        effectId: id,
        effectType: ev.effectType,
        attrType: ev.attrType,
        subType: ev.subType,
        value: ev.value,
        label: effectAttrLabel(ev.attrType, ev.subType, ev.effectType),
    };
}

export function attrEffectLabel(configId) {
    const ev = effectValueTable.get(Number(configId));
    if (!ev || !ev.attrType) return '?';
    const name = attrName(ev.attrType);
    return (name && name !== '?') ? name : '?';
}

export function resolveActorKey(key) {
    if (!key || key === 'null') return '?';
    const colon = key.indexOf(':');
    if (colon === -1) return key;
    const id = parseInt(key.slice(colon + 1), 10);
    return actorNameMap.get(id) ?? String(id);
}

export function buffIdToName(configId) {
    const ei = effectTable.get(configId);
    if (!ei) return `configId=${configId} (unknown)`;
    return (ei.charName && ei.charName !== '?')
        ? `${ei.charName} / ${ei.label}`
        : ei.label;
}

export function emblemSlotOfTypeId(typeId) {
    if (typeId == null) return null;
    if (typeId <= 34) return 1;
    if (typeId <= 38) return 2;
    if (typeId <= 59) return 3;
    if (typeId <= 93) return 2;
    return 3;
}

export function emblemLineKeyOf(gv) {
    if (!gv) return null;
    if (gv.attrType === 12 && gv.first != null) return `12:${gv.first}:${gv.second || 1}`;
    if (gv.attrType === 37) return `37:${gv.first ?? 0}`;
    if (gv.attrType === 7 && gv.first != null) return `7:${gv.first}`;
    if (gv.attrType === 99 && gv.first != null) return `99:${gv.first}`;
    return null;
}

export function emblemPotIndex(potId) { return Number(potId) % 100; }

export function dcPotLevelable(potId) {
    const idx = emblemPotIndex(potId);
    if (!(idx >= 1 && idx <= 43)) return false;
    if (idx <= 4 || (idx >= 21 && idx <= 24)) return false;
    return true;
}

export function resolveRecordDiscName(discId) {
    const id = String(discId);
    return discLangNames.get(id) || discLangNames.get('21' + id) || `Disc ${id}`;
}

export function discNotePhaseForLevel(level) {
    // DiscPromoteLimit: phase 0 covers Lv1-10, phase 1 Lv11-20, ... phase 8 Lv81-90.
    const lv = Math.max(1, Math.min(90, Number(level) || 90));
    return Math.min(8, Math.max(0, Math.ceil(lv / 10) - 1));
}

export function discBonusNotesFor(discId, level = 90) {
    const phases = discBonusNotesById.get(Number(discId));
    if (!phases) return [];
    if (phases instanceof Map) {
        const want = discNotePhaseForLevel(level);
        if (phases.has(want)) return phases.get(want) || [];
        let bestPhase = -1;
        let best = [];
        for (const [phase, list] of phases) {
            if (phase <= want && phase > bestPhase) { bestPhase = phase; best = list || []; }
        }
        if (bestPhase >= 0) return best;
        const first = [...phases.keys()].sort((a, b) => a - b)[0];
        return phases.get(first) || [];
    }
    return phases;
}

export function subNoteName(noteId) {
    return subNoteNamesById.get(Number(noteId)) || `Note ${noteId}`;
}

export function discNoteStatOf(ef) {
    if (ef._noteAdd == null || ef._notePerVal == null) return null;
    const total = ef._notePerVal * ef._noteAdd;
    const isSmall = Math.abs(total) < 15;
    const val = isSmall ? (total * 100).toFixed(2) + '%' : String(+total.toPrecision(8));
    const attr = (ef._noteAttrType != null && attrName(ef._noteAttrType) !== '?') ? attrName(ef._noteAttrType) : null;
    return { attr, val, subType: ef._noteSubType ?? 1 };
}

export function recCharMeta(charId) {
    return charMeta.get(Number(charId)) || null;
}

export function dcDiscLadder(discId) {
    const d = discInfoById.get(Number(discId));
    return (d && discBaseStatByGroup.get(d.attrBaseGroupId)) || null;
}

export function dcRecordBuildStats(lvl) {
    return recordBuildLevelStats.get(Number(lvl)) || null;
}

export function dcInferRecordBuildLevel(build) {
    if (!build || !recordBuildLevelStats.size) return null;
    const atk = build.Atk;
    const hp = build.Hp;
    if (atk == null && hp == null) return null;
    for (const [lvl, row] of recordBuildLevelStats) {
        if ((atk == null || row.atk === atk) && (hp == null || row.hp === hp)) return lvl;
    }
    return null;
}

export function dcDiscStarAtk(discId, star) {
    const d = discInfoById.get(Number(discId));
    const gid = d && d.attrExtraGroupId;
    if (!gid) return 0;
    const tbl = discStarAtkByGroup.get(gid);
    return (tbl && tbl[Number(star) || 0]) || 0;
}

export function dcDiscInferBuild(discId, attrs, loggedCompositeEffectIds = null) {
    const d = discInfoById.get(Number(discId));
    if (!d || !attrs) return null;
    const rows = discBaseStatByGroup.get(d.attrBaseGroupId) || [];
    const starTbl = discStarAtkByGroup.get(d.attrExtraGroupId) || {};
    const loggedAtk = attrs.Atk;
    let fallback = null;
    for (const cand of rows) {
        let ok = true;
        for (const [k, v] of Object.entries(attrs)) {
            if (k === 'Atk') continue;
            if ((cand.row[k] || 0) !== v) { ok = false; break; }
        }
        if (!ok) continue;
        const compositeEffectId = cand.compositeEffectId ?? null;
        const compMatch = !!(loggedCompositeEffectIds && compositeEffectId && loggedCompositeEffectIds.has(compositeEffectId));
        const baseAtk = cand.row.Atk || 0;
        let match = null;
        if (loggedAtk == null || baseAtk === loggedAtk) {
            match = { phase: cand.break, level: cand.lvl, star: 0, baseAtk, row: cand.row, compositeEffectId };
        } else {
            for (const [star, extra] of Object.entries(starTbl)) {
                if (baseAtk + extra === loggedAtk) {
                    match = { phase: cand.break, level: cand.lvl, star: Number(star), baseAtk, row: cand.row, compositeEffectId };
                    break;
                }
            }
        }
        if (!match) continue;
        if (!loggedCompositeEffectIds || !compositeEffectId || compMatch) return match;
        if (!fallback) fallback = match;
    }
    return fallback;
}

export function dcDiscEditorMeta(discId) {
    const id = Number(discId);
    const info = discInfoById.get(id) || null;
    if (!info) return null;
    const melody = discMelodyById.get(id) || null;
    const harmonyGroups = (discHarmonyById.get(id) || [])
        .map((gid, slot) => {
            if (!gid) return null;
            return {
                slot: slot + 1,
                groupId: gid,
                layers: (harmonyLayerByGroup.get(gid) || []).slice(),
            };
        })
        .filter(Boolean);
    const starTbl = discStarAtkByGroup.get(info.attrExtraGroupId) || {};
    const starAtk = {};
    for (const [star, atk] of Object.entries(starTbl)) starAtk[Number(star)] = atk;
    return {
        discId: id,
        melody: melody ? { groupId: melody.groupId, levels: melody.levels } : null,
        harmonyGroups,
        starAtk,
        starMax: Object.keys(starAtk).length ? Math.max(...Object.keys(starAtk).map(Number)) : 0,
    };
}

export function dcDiscPartForEffect(effectId) {
    const hit = discPartByEffectId.get(Number(effectId));
    return hit ? { ...hit } : null;
}
