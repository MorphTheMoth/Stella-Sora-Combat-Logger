// tableResolver.js
// Call initTables(dataRoot) once on startup (or after a data reload).
// Then use the resolver functions below to enrich raw log events.
//
// dataRoot is the base URL (or path prefix) where the game data files live:
//   <dataRoot>/character.json
//   <dataRoot>/item.json
//   <dataRoot>/disc.json
//   <dataRoot>/EN/bin/HitDamage.json  (etc.)
//   <dataRoot>/EN/language/en_US/Skill.json  (etc.)


// ─── tables ─────────────────────────────────────────────────────────

// int id -> string name  (players keyed by dataId, enemies by skinId)
const actorNameMap  = new Map();

// int hitDamageId -> { charName, skillTitle, hitNum }
const hitTable      = new Map();

// int configId -> { charName, label, levelTypeData }
const effectTable   = new Map();

// int configId -> { effectType, attrType, subType, value }  (from EffectValue.json)
const effectValueTable = new Map();

// int valueConfigId -> [{ attrType, subType, value }, ...]  (from OnceAdditionalAttributeValue.json)
const onceAttrValueTable = new Map();

// int buffId -> primary attrType the buff modifies (BuffValue.json Effects →
// EffectValue.json, first entry whose effect type carries an attr). Surfaced by
// the Analytics "Buff / Effect Presence" pick list as the [stat] tag
// (atk / skill dmg / …). Best-effort: buffs whose stat is only reachable through
// an EffectType-6 ADDBUFF chain have no direct attr effect and stay absent — the
// pick list then shows no tag. The id space is BuffEntity.buffConfig.id
// (Logger Dll/logging.cpp BuildBuffListJson), i.e. the Buff.json / BuffValue.json keys.
const buffAttrTypeTable = new Map();

// ─── EffectType enum ──────────────────────────────────────────────────────────
const EFFECT_TYPE_NAMES = {
    1:'STATE_CHANGE', 2:'CURRENTCD', 3:'CD', 6:'ADDBUFF', 7:'ADD_SKILL_LV',
    8:'SET_SKILL_LV', 9:'IMM_BUFF', 10:'ADDSKILLAMOUNT', 11:'RESUMSKILLAMOUNT',
    12:'ATTR_FIX', 13:'REMOVE_BUFF', 14:'EFFECT_CD_FIX', 15:'EFFECT_MAX_CD_FIX',
    16:'AMEND_NO_COST', 17:'DAMAGE_IMM_ACC', 18:'EFFECT_MUL', 19:'EFFECT_HP_RECOVRY',
    21:'KILL_IMMEDIATELY', 22:'ADD_BUFF_DURATION_EXISTING', 23:'HIT_ELEMENT_TYPE_EXTEND',
    24:'CHANGE_EFFECT_RATE', 25:'ADD_TAG', 27:'EFFECT_HP_REVERTTO', 28:'EFFECT_HP_ABSORB',
    29:'CHANGE_BUFF_LAMINATEDNUM', 30:'CHANGE_BUFF_TIME', 34:'SPECIAL_ATTR_FIX',
    35:'AMMO_FIX', 36:'MONSTER_ATTR_FIX', 37:'PLAYER_ATTR_FIX', 38:'IMMUNE_DEAD',
    39:'ENTER_TRANSPARENT', 40:'UNABLE_RECOVER_ENERGY', 41:'CLEAR_MONSTER_AI_BRANCH_CD',
    42:'ADD_SHIELD', 43:'REDUCE_HP_BY_CURRENTHP', 44:'REDUCE_HP_BY_MAXHP',
    45:'HITTED_ADDITIONAL_ATTR_FIX', 46:'ATTR_ASSIGNMENT', 47:'CAST_AREAEFFECT',
    48:'PASSIVE_SKILL', 49:'IMM_CERTAIN_HITDAMAGEID', 50:'STATE_AMOUNT',
    51:'DROP_ITEM_PICKUP_RANGE_FIX', 52:'ELEMENTTYPE_ATTR_FIX', 53:'DAMAGETYPE_ATTR_FIX',
    54:'HITTED_ADDITIONAL_ELEMENTTYPE_ATTR_FIX', 55:'HITTED_ADDITIONAL_DAMAGETYPE_ATTR_FIX',
    56:'ELEMENTTYPE_ATTR_PERCENT_FIX', 57:'DAMAGETYPE_ATTR_PERCENT_FIX',
    58:'HITTED_ADDITIONAL_ELEMENTTYPE_ATTR_PERCENT_FIX',
    59:'HITTED_ADDITIONAL_DAMAGETYPE_ATTR_PERCENT_FIX',
    60:'ELEMENTTYPE_ATTR_ASSIGNMENT', 61:'DAMAGETYPE_ATTR_ASSIGNMENT',
    62:'ELEMENTTYPE_ATTR_PERCENT_ASSIGNMENT', 63:'DAMAGETYPE_ATTR_PERCENT_ASSIGNMENT',
};
const EFFECT_SUBTYPE_NAMES = { 1:'Base', 2:'Pct', 3:'Abs' };

function effectTypeName(v) { return v != null ? (EFFECT_TYPE_NAMES[v] || v + ' (?)') : ''; }
function effectSubTypeName(v, mainType = 12) {
  if (mainType == 52) return 'Base';
  if (mainType == 54) return 'Pct';
  return v != null ? (EFFECT_SUBTYPE_NAMES[v] || v + ' (?)') : '';
}

function effectTypeHasAttr(et) {
    const name = EFFECT_TYPE_NAMES[et] || '';
    return name.includes('ATTR');
}

// ─── Level map resolution ─────────────────────────────────────────────────────
// Looks up a configId in the levelMap (populated from /api/levelmap).
// Returns { levelTypeData, levelData, allValueConfigIds } or defaults.
// Fallback level metadata straight from the datamine (Effect.json /
// OnceAdditionalAttribute.json): configId -> { lt, ld, mos }. Consulted when
// the DLL's levelMap.txt has no entry for a config (old saved logs captured
// before the level map existed, or effects never seen live) so skill-scaled
// rows still resolve their slot. The value ladder itself is derived on demand
// via deriveLevelCandidates (dmgCalc.calc.js).
const effectLevelMetaFallback = new Map();
// Effect.json MainOrSupport flag: 1 = MAINCONTROL (authored under the main
// skill), 2 = SUPPORT (authored under the support skill — e.g. Tilia's
// 10795002 belongs to support skill 10732000 while 10793005 belongs to main
// skill 10731000). Used to pin support-authored effects to the support-skill
// level row when the owner's deployment role is unknown (no record log).
const effectMainOrSupport = new Map();

// Memoized per configId: resolveLevelMap is called ~330x per hit during the
// engine's preanalysis (127 unique ids on a typical log). Pure table lookup,
// no state dependencies; clear on levelMap rebuilds (fetchLevelMap).
const _rlmCache = new Map();
function __resetResolveLevelMapCache() { _rlmCache.clear(); }

// Retrocompat: entries from an older log/data shape carry their level ladder
// inline (`allValueConfigIds`) instead of in levelMap — fold it in once.
function seedLevelMapFrom(entry, id) {
    if (id == null || !entry.allValueConfigIds || levelMap.has(id)) return;
    levelMap.set(id, {
        lt: entry.levelTypeData || 0,
        ld: entry.levelData || 0,
        vc: entry.allValueConfigIds.map(v => ({ l: v.level, v: v.valueConfigId }))
    });
}

function resolveLevelMap(configId) {
    let r = _rlmCache.get(configId);
    if (r !== undefined) return r;
    const entry = levelMap.get(configId);
    if (entry && entry.t !== 'hit') {
        r = {
            levelTypeData: entry.lt,
            levelData: entry.ld,
            allValueConfigIds: (entry.vc || []).map(v => ({ level: v.l, valueConfigId: v.v }))
        };
    } else {
        const fb = effectLevelMetaFallback.get(configId);
        r = fb ? { levelTypeData: fb.lt, levelData: fb.ld, allValueConfigIds: [] }
            : { levelTypeData: 0, levelData: 0, allValueConfigIds: [] };
    }
    _rlmCache.set(configId, r);
    return r;
}

// Datamine hit ladder fallback — hitDamageId -> levelMap-style "hit" entry
// built from the served HitDamage.json (SkillPercentAmend & co. are the same
// per-level arrays the DLL captures live). Used when the levelMap has no hit
// entry: saved logs captured by DLL builds older than the hit-level capture
// (pre Sep 2025) never got one, so without this fallback their hits can
// never rescale. NOTE: the levelMap entries are version-accurate for the
// log they were captured with; the datamine fallback reflects the CURRENT
// game tables (acceptable for old logs — the logged value itself stays).
const hitLadderFallback = new Map();

// Looks up a hit config ("t":"hit" levelMap entry, keyed by hitDamageId).
// Returns the entry ({ lt, ld, sp, sa, tp, ta, ap, pi }) or null.
// The per-level arrays are indexed by the level the game resolved MINUS 1 for
// levelTypeData 1/2/3 (decompiled.c:3853176) — the logged DamageParams.skillLevel
// is that level + 1, so sp[skillLevel - 1] reproduces the game's pick.
function resolveHitLevelMap(hitDamageId) {
    const entry = levelMap.get(Number(hitDamageId));
    if (entry && entry.t === 'hit') return entry;
    return hitLadderFallback.get(Number(hitDamageId)) || null;
}

// Skill slot (ActionKey) display names — the slots whose levels scale hits
// (levelTypeData 3, levelData = ActionKey) and skill-scaled effects.
const SKILL_SLOT_NAMES = { 2: 'Main Skill', 3: 'Support Skill', 4: 'Ultimate', 5: 'Normal Attack' };
const SKILL_SLOT_ORDER = [5, 2, 3, 4];   // display order: Normal, Main, Support, Ultimate

// int skillId -> { ownerName, skillType, skillName, fcPath }
const skillTable    = new Map();

// Attribute index -> name string
const ATTR_NAMES = [
    "None", "Atk", "Def", "Max Hp", "Hit Rate", "Evd", "Crit Rate", "Crit Resist",
    "Crit Damage", "Penetrate", "Def Ignore", "Aqua RES", "Ignis RES", "Terra RES",
    "Ventus RES", "Lux RES", "Umbra RES", "Aqua Dmg", "Ignis Dmg", "Terra Dmg", "Ventus Dmg", "Lux Dmg",
    "Umbra Dmg", "Aqua Pen", "Ignis Pen", "Terra Pen", "Ventus Pen", "Lux Pen", "Umbra Pen", "Wei",
    "Fei", "Sei", "Aei", "Lei", "Dei", "Rcd Aqua Dmg", "Rcd Ignis Dmg",
    "Rcd Terra Dmg", "Rcd Ventus Dmg", "Rcd Lux Dmg", "Rcd Umbra Dmg", "Weight",
    "Toughness Max", "Toughness Damage Adjust", "Shield Max", "",
    "Move Speed", "Atk Spd P", "Intensity", "Gen Dmg", "Dmg Plus",
    "Final Dmg", "Final Dmg Plus", "Gen Dmg Rcd", "Dmg Plus Rcd",
    "Suppress", "Auto Attack Dmg", "Skill Dmg", "Ult Dmg", "Other Dmg",
    "Rcd Auto Attack Dmg", "Rcd Skill Dmg", "Rcd Ult Dmg", "Rcd Other Dmg",
    "Mark Dmg", "Rcd Mark Dmg", "Minion Dmg", "Rcd Minion Dmg",
    "Derivative Dmg", "Rcd Derivative Dmg", "Auto Attack Crit Rate",
    "Skill Crit Rate", "Ult Crit Rate", "Mark Crit Rate", "Minion Crit Rate",
    "Derivative Crit Rate", "Other Crit Rate", "Auto Attack Crit Damage",
    "Skill Crit Damage", "Ult Crit Damage", "Mark Crit Damage",
    "Minion Crit Damage", "Derivative Crit Damage", "Other Crit Damage",
    "Energy Max", "Skill Intensity", "Toughness Broken Dmg",
    "Add Shield Strengthen", "Be Add Shield Strengthen", "Auto Attack Suppress",
    "Skill Suppress", "Ult Suppress", "Mark Suppress", "Minion Suppress",
    "Derivative Suppress", "Other Suppress", "Env Amend",
];

function attrName(i) {
    return ATTR_NAMES[i] ?? '?';
}

// The stat an ATTR-family effect writes, for effects none of the name passes
// resolved (label would stay '?' and every surface then reads "<unit> / ?").
// `<configId>` is an EffectValue id — the effect's own id at table-build time,
// the row's valueConfigId in enrichEffectList, because some of these effects
// carry the attribute only on their value config. '?' when the id names no
// attr, so callers keep their own fallback.
function attrEffectLabel(configId) {
    const ev = effectValueTable.get(Number(configId));
    if (!ev || !ev.attrType) return '?';
    const name = attrName(ev.attrType);
    return (name && name !== '?') ? name : '?';
}

// ─── Actor key resolution ────────────────────────────────────────────────────
// C++ now emits "p:<dataId>" for players and "e:<skinId>" for enemies.

function resolveActorKey(key) {
    if (!key || key === 'null') return '?';
    const colon = key.indexOf(':');
    if (colon === -1) return key;          // old format fallback
    const id = parseInt(key.slice(colon + 1), 10);
    return actorNameMap.get(id) ?? String(id);
}

// ─── Name helpers ─────────────────────────────────────────────────────────────

function buffIdToName(configId) {
    const ei = effectTable.get(configId);
    if (!ei) return `configId=${configId} (unknown)`;
    return (ei.charName && ei.charName !== '?')
        ? `${ei.charName} / ${ei.label}`
        : ei.label;
}

// ─── Event enrichment (called from dataLoader.js after fetch) ─────────────────
// Mutates the event object in place, adding display-friendly fields.

// ─── Origin record (Boss Blitz record: discs/build → pseudo-effect rows) ─────
// The DLL emits one Type:"Origin" event per room (right after the Reset). It
// carries the record's team, per-disc stats (discStats), per-char base/build
// sums and equipped-gem rolls (CharGemAttrValue ids). The disc stats are
// surfaced as effect-like rows (source 'Discs') so they reuse the effects UI:
// the "Attacker Record" hit section, the effects panel and the effect-impact
// tab — all grouped under the existing Discs source.
const RECORD_SKEY_TO_ATTR = {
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

let originRecord = null;   // latest Origin event — carries across rooms until replaced
// Disc id -> display name, filled from the Item lang map inside initTables
// (jItemLangRoot is a local there). Disc ids appear in two forms:
// "Item.<discId>.1" (raw disc-table id, e.g. Item.214024.1) and
// "Item.21<discId>.1" (item-tid style, as used by the disc-buff decoder).
const discLangNames = new Map();
// Support-disc bonus notes (Boss Blitz): discId -> [{ noteId, count }] from
// Disc.json's SubNoteSkillGroupId + the SubNoteSkillPromoteGroup entry with
// the highest Phase (the DLL logs only the disc id — the phase ladder isn't
// logged, so the max-phase grant is used). The granted notes are part of the
// record's `notes` counts (the logged note levels equal them), so they are
// surfaced as display-only rows (buildRecordDiscNoteEffects) whose disable
// drops the grant from the note level (dcNoteLevels, dmgCalc.calc.js).
const discBonusNotesById = new Map();

// ─── Disc editor tables (melody / harmony / Crescendo star) ─────────────────
// The three things the Record tab's disc editor steps independently, all read
// off the game's own tables (buildDiscEditorTables):
//   copies       — Crescendo star 0..5. Melody level = star + 1
//                  (DiscData.lua:287: mapGroup[nStar + 1]), and every star adds
//                  the DiscExtraAttribute flat Atk (DiscData.lua:191).
//   Harmony 1/2  — the SecondarySkill layer 0..5 the build runs. In game the
//                  layer is the highest one whose NeedSubNoteSkills the squad's
//                  note totals satisfy (DiscData.lua:407 GetSubSkillLevel); the
//                  editor sets it directly and keeps the note requirement on
//                  the layer so a later note↔harmony link has the numbers.
// Id shapes, all straight from the tables: melody effect = MainSkill.EffectId,
// harmony effect = SecondarySkill[<groupId*100 + layer>].EffectId.
const discMelodyById = new Map();      // discId -> { groupId, levels: [{ level, skillId, effectIds, name, params }] }
const discHarmonyById = new Map();     // discId -> [groupId|null, groupId|null]
const harmonyLayerByGroup = new Map(); // groupId -> [{ level, id, effectIds, need:{noteId:count}, name }]
const discStarAtkByGroup = new Map();  // AttrExtraGroupId -> { star: atk }
const discBaseStatByGroup = new Map(); // AttrBaseGroupId -> [{ break, lvl, row }]  (disc stat ladder)
const discInfoById = new Map();        // discId -> { attrBaseGroupId, attrExtraGroupId, mainSkillGroupId, subNoteSkillGroupId }
const discPartByEffectId = new Map();  // effectId -> { discId, part: 'copies'|'harmony', slot }  (reverse index for the UIs)
// SubNoteSkill id -> display name ("Melody of Burst"), from SubNoteSkill lang
const subNoteNamesById = new Map();
// SubNoteSkill id -> first EffectId (e.g. 90013 → 90013001; the per-level
// ladder in EffectValue is configId + level*10)
const subNoteEffectIdByNote = new Map();
// Emblem (gem) parse tables — filled inside initTables:
//   gemAttrValueById: CharGemAttrValue id -> {attrType, first, second, value}
//   potentialById:    potential id  -> Potential.json row (MaxLevel/EffectGroupId/Build)
const gemAttrValueById = new Map();

const GEM_EFFECT_IDS = [
    81011, 81012, 81013, 81014,   // Emblem 70, line 1, rolls +1..+4
    81021, 81022, 81023, 81024,   // Emblem 70, line 2
    81031, 81032, 81033, 81034,   // Emblem 70, line 3
    82011, 82012, 82013, 82014,   // Emblem 80, line 1
    82021, 82022, 82023, 82024,   // Emblem 80, line 2
    82031, 82032, 82033, 82034,   // Emblem 80, line 3
    83011, 83012, 83013, 83014,   // Emblem 90, line 1
    83021, 83022, 83023, 83024,   // Emblem 90, line 2
    83031, 83032, 83033, 83034,   // Emblem 90, line 3
];
const gemEffectIds = new Set(GEM_EFFECT_IDS);
// Emblem-roll catalog for the Record tab's emblem editor, built from
// CharGemAttrValue (same source the Emblems Comparison tab lists):
//   slot (1 Emblem 70 / 2 Emblem 80 / 3 Emblem 90) -> Map<"slot|line", line>
// A LINE is what an emblem slot offers: stat rolls (attrType 12, and the
// energy family 37), skill-levelup affixes (7) and potential-levelup affixes
// (99). Each line holds every roll tier entry (`entries`: CharGemAttrValue
// rows sorted by Level) so the editor can offer "— lv —" plus one option per
// tier, exactly like Nebula's emblem cards.
//   key    — stable identity of the line ("12:1:2", "7:2", "99:25", "37:1")
//   name   — display name (attr name / "<slot> Levelup" / potential name)
//   potId  — potential id for attrType 99 lines (null otherwise)
//   potIdx — potential index (the "01".."43" suffix) for 99 lines
const emblemLinesBySlot = new Map();   // slot -> Map<lineKey, line>
const EMBLEM_SLOT_NAME = { 1: 'Lvl 70', 2: 'Lvl 80', 3: 'Lvl 90' };
// CharGemAttrValue id -> the entry itself (percent rolls are logged as Effect
// ids, so the record page needs the reverse lookup to show which line a gem
// actually rolled).
const gemAttrValueByEffectId = new Map();
// Skill-levelup affix slot names (AttrType 7 first subtype = ActionKey)
const EMBLEM_SKILL_LINE_NAME = { 1: 'AA Levelup', 2: 'Skill Levelup', 3: 'Support Skill Levelup', 4: 'Ultimate Levelup' };
// Emblem tier that can roll a CharGemAttrValue TypeId (same mapping the
// Emblems Comparison tab uses — groups 1-4/5-8+11/9+10+12).
function emblemSlotOfTypeId(typeId) {
    if (typeId == null) return null;
    if (typeId <= 34) return 1;
    if (typeId <= 38) return 2;
    if (typeId <= 59) return 3;
    if (typeId <= 93) return 2;
    return 3;
}
function emblemLineKeyOf(gv) {
    if (!gv) return null;
    if (gv.attrType === 12 && gv.first != null) return `12:${gv.first}:${gv.second || 1}`;
    if (gv.attrType === 37) return `37:${gv.first ?? 0}`;
    if (gv.attrType === 7 && gv.first != null) return `7:${gv.first}`;
    if (gv.attrType === 99 && gv.first != null) return `99:${gv.first}`;
    return null;
}
// Potential ids 500000 + charId*100 + idx; the two single-level families
// (idx 1-4 core, 21-24 support core) are fixed at level 1 — they can't be
// levelled by the player or broadened by an emblem affix.
function emblemPotIndex(potId) { return Number(potId) % 100; }
function dcPotLevelable(potId) {
    const idx = emblemPotIndex(potId);
    if (!(idx >= 1 && idx <= 43)) return false;
    if (idx <= 4 || (idx >= 21 && idx <= 24)) return false;
    return true;
}
const potentialById = new Map();
// potential id -> effect-id family base (Effect.json LevelData link; the
// effect-id family is NOT always <EffectGroupId> — e.g. Nazuka's potentials
// use families 13352xxx while EffectGroupId is 13329).
const potentialEffectFamily = new Map();   // potential id -> effect-id family base (hint)
const effectIdPot = new Map();             // effect configId -> potential id (exact "level source")
const potEffectIds = new Map();            // potential id -> Set of effect configIds
// potential id -> display name (from item.json root, same source buildHitTable uses)
const potentialNameById = new Map();
// character id -> base-stat ladder from character.json `stat`
// ([{ l, atk }], 99 entries: upgrade tiers 0..8 = index segments
// [10,11,11,11,11,11,11,11,12]). Only Atk varies meaningfully for the
// calc (Hp rides along unused, Def/etc. are constant) — the Dmg Calc's
// character-level table (dmgCalc.calc.js) resolves deltas through this.
const charStatLadder = new Map();   // charId -> [{ l, atk }]
// Character display metadata from the same character.json (element / star /
// class) — the Record tab's column headers read it. Filled by
// buildCharStatLadder so no extra fetch is needed.
const charMeta = new Map();         // charId -> { name, element, star, klass }
window.charMeta = charMeta;
const EMBLEM_SLOT_NAMES = { 1: 'Emblem 70', 2: 'Emblem 80', 3: 'Emblem 90' };
const GEM_SKILL_SLOT_NAMES = { 1: 'Auto Attack', 2: 'Main Skill', 3: 'Support Skill', 4: 'Ultimate' };

function getOriginRecord() { return originRecord; }

// Full reset of record-derived viewer state — called on log swap / clear /
// cut: the Origin event and everything built from it must not leak into
// another log (Record tab, level tables, disabled rows, level overrides).
// The new log's Origin event repopulates everything it carries on reparse.
window.resetRecordState = function () {
    originRecord = null;
    if (typeof dcResetSimState === 'function') dcResetSimState();
    if (typeof eiInvalidateCache === 'function') eiInvalidateCache();
    if (typeof ecResetState === 'function') ecResetState();
    const panel = document.getElementById('recordPanel');
    if (panel && panel.classList.contains('visible') && window.Record) window.Record.render();
};

function resolveRecordDiscName(discId) {
    const id = String(discId);
    return discLangNames.get(id) || discLangNames.get('21' + id) || `Disc ${id}`;
}

// Support-disc bonus-note grants (max Phase), discId -> [{ noteId, count }].
function discBonusNotesFor(discId) {
    return discBonusNotesById.get(Number(discId)) || [];
}

// Display name of a note (SubNoteSkill lang), e.g. 90013 → "Melody of Burst".
function subNoteName(noteId) {
    return subNoteNamesById.get(Number(noteId)) || `Note ${noteId}`;
}

// Stat label of a disc bonus-note row: the note effect's per-level stat value
// (EffectValue at the ladder's level 1 — every SubNoteSkill ladder is linear,
// verified across the datamine) × the granted notes, plus the attr/subType it
// applies to. Returns null when the note's effect has no numeric attr — the
// display then falls back to "+N notes".
function discNoteStatOf(ef) {
    if (ef._noteAdd == null || ef._notePerVal == null) return null;
    const total = ef._notePerVal * ef._noteAdd;
    const isSmall = Math.abs(total) < 15;
    const val = isSmall ? (total * 100).toFixed(2) + '%' : String(+total.toPrecision(8));
    const attr = (ef._noteAttrType != null && attrName(ef._noteAttrType) !== '?') ? attrName(ef._noteAttrType) : null;
    return { attr, val, subType: ef._noteSubType ?? 1 };
}

// Convert the origin's discStats into effect-like rows, one per changed stat:
// "[disc name] : Stat [n]". Cached on the origin event itself.
function buildRecordDiscEffects(origin) {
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
            // Percent CfgValues arrive in the game's ×1e-4 domain (700 = 7%);
            // true fractions (≤ ~2) pass through. Flat values stay as-is —
            // matching the standard effect-value display formatter.
            const val = isPct ? (Math.abs(cfg) > 2 ? cfg * ifp : cfg) : cfg;
            rows.push({
                configId: 920000000 + di * 1000 + statIdx,   // synthetic, collision-free
                valueConfigId: 0,
                name: `${discName} : Stat ${statIdx}`,
                attrType,
                subType: 1,               // BASE_VALUE
                value: val,
                source: 'Discs',
                effectType: 12,           // ATTR_FIX — in allowedEffectTypes
                count: 1,
                isRecordEffect: true,
                allValueConfigIds: [],
            });
        }
    });
    origin._discRows = rows;
    return rows;
}

// Support-disc bonus notes as display-only rows (one per granted note type):
// "<disc name> : <note name>". The note's own SubNoteSkill title already reads
// "Melody of …", so no "Note" prefix is put in front of it. The rows carry no
// stat — disabling one
// drops the disc's grant from the granted note's level (dcNoteLevels in
// dmgCalc.calc.js keys the row by configId, same pattern as the emblem skill
// rows). Only discs from index 3 on (the support discs) grant notes; the
// main discs' contributions are the logged Melody/Harmony buffs instead.
// The grant size comes from the max Phase SubNoteSkillPromoteGroup entry —
// the DLL logs only the disc id, so the phase ladder isn't recoverable and
// a lower-phase disc's disable over-subtracts (see discBonusNotesById).
function buildRecordDiscNoteEffects(origin) {
    if (origin._discNoteRows) return origin._discNoteRows;
    const rows = [];
    (origin.discStats || []).forEach((d, di) => {
        if (di < 3) return;   // main discs don't grant notes
        const discName = resolveRecordDiscName(d.id);
        const grants = discBonusNotesFor(d.id);
        grants.forEach((n, ni) => {
            // Stat the note's effect changes (per-level value from EffectValue's
            // level-1 ladder entry) — the row's display shows it × the grant
            // (e.g. "Ult Dmg 3.22% | +7 notes") without applying anything.
            const effId = subNoteEffectIdByNote.get(n.noteId);
            const per = effId != null ? effectValueTable.get(effId + 10) : null;
            rows.push({
                configId: 960000000 + di * 1000 + ni,   // synthetic, collision-free (dcDiscNoteRowKey)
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

// Convert the record's build stats (GetBuildAttrBase, e.g. Atk 3136 /
// Hp 29270) into effect-like rows. The build is identical for every unit,
// so ONE shared set of rows is attached to everyone's record (a single
// toggle applies to all chars). Origin-domain flat values; attr ids come
// from the ATTR_NAMES index table ("Atk"→1, "Hp"→"Max Hp"→3).
function buildRecordBuildEffects(origin) {
    if (origin._buildRows) return origin._buildRows;
    const rows = [];
    const builds = (origin.chars || []).map(c => c.build || {}).filter(b => Object.keys(b).length);
    const build = builds[0] || {};
    // build keys are display names ("Atk", "Hp") — map to ATTR_NAMES indices
    const nameIdx = new Map(ATTR_NAMES.map((n, i) => [n.toLowerCase(), i]));
    const attrIdFor = (statName) => {
        const k = statName.toLowerCase();
        if (nameIdx.has(k)) return nameIdx.get(k);
        if (k === 'hp') return nameIdx.get('max hp');   // build key "Hp" = Max Hp
        return null;
    };
    let statIdx = 0;
    for (const [statName, val] of Object.entries(build)) {
        if (!val) continue;
        statIdx++;
        rows.push({
            configId: 910000000 + statIdx,   // synthetic, collision-free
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

// ─── Emblem stat totals (Record tab's emblem editor) ────────────────────────
// The hit's logged stat snapshot ALREADY contains the emblems the game had
// equipped, so changing an emblem cannot work by "adding the new row" — the
// Record tab compares the edited gems against the ones the record logged and
// the calc applies the difference (origin domain for flat rolls, pct for the
// percent ones). Pot / skill affixes are not part of this: they drive the
// potential / skill level tables instead (the record's folded `pots`/`skills`).
//
// Returns Map<charId, Map<"attr|sub", {attrType, subType, value}>> for one gem
// list configuration.
function emblemStatTotals(chars) {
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
            // flat rolls: [CharGemAttrValueId, CfgValue, Value]
            for (const roll of (g.attrs || [])) {
                const gv = gemAttrValueById.get(Number(roll && roll[0]));
                if (!gv || gv.attrType !== 12) continue;   // Type 37 has no numeric attr id
                add(gv.first, gv.second || 1, gv.value ?? (Number(roll && roll[2]) || 0));
            }
            // percent rolls, logged as Effect ids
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

// Snapshot the gems a Record event carries, so the editor can tell an edited
// emblem from the logged one (and revert it).
function snapshotRecordGems(rec) {
    if (!rec) return;
    rec._gemsOrig = (rec.chars || []).map(c => ({
        charId: c.charId,
        gems: JSON.parse(JSON.stringify(c.gems || [])),
    }));
    rec._emblemStatDelta = null;
}
window.dcSnapshotRecordGems = snapshotRecordGems;

// Recompute the per-character stat delta of the record's emblem edits. Called
// by the Record tab after every emblem change; dcApplyEffectOverrides adds it
// on top of the logged stats.
function recomputeRecordEmblemDelta(rec) {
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
window.dcRecomputeRecordEmblemDelta = recomputeRecordEmblemDelta;

// Convert a record char's gems (emblems) into effect-like rows:
//   flat rolls  — resolved via CharGemAttrValue (Type 12; Type 37 player-attrs
//                 have no numeric attr id → attrType null)
//   percent rolls — the gem's Effect ids, resolved via effectValueTable
//   pots       — levellable rows linked to the potential's own level ladder
//                (<EffectGroupId><level><buildVariant> ids in EffectValue);
//                the ladder segment is the gem's marginal levels:
//                potBase+1 .. potBase+addLv (capped at MaxLevel). Disabling
//                the row drops the whole segment; the level buttons step it.
//   skills     — display-only rows (no numeric effect → excluded from calc)
function buildRecordEmblemEffects(origin, charId) {
    origin._emblemRows = origin._emblemRows || {};
    if (origin._emblemRows[charId]) return origin._emblemRows[charId];
    const rows = [];
    // Team index — mixed into synthetic configIds so rows from different
    // units never collide in the collector's dedupe map.
    const ci = (origin.team || []).indexOf(Number(charId));
    const ch = (origin.chars || []).find(c => String(c.charId) === String(charId));
    if (ch) {
        // Per-unit source group → the dmgcalc sidebar renders one section per
        // unit ("<char name> Emblems"), and the effect-impact chips match.
        const emblemSource = `${resolveActorKey('p:' + charId)} Emblems`;
        // Stat rolls are named after the attribute they affect ("Ventus Pen",
        // "Skill Dmg", …) via the shared ATTR_NAMES table; rolls without a
        // numeric attr id (Type 37 PLAYER_ATTR_FIX / unknown) keep "Stat N".
        const rollName = (attrType, idx) =>
            attrType != null && attrName(attrType) !== '?' ? attrName(attrType) : `Stat ${idx}`;
        const potBase = ch.potBase || {};
        // Stat rolls describe the emblem contribution the LOGGED stat snapshot
        // already contains, so they must iterate the gems the record logged
        // (`_gemsOrig`) — NOT the live `ch.gems`. When the Record tab clears an
        // entire emblem slot, `recWriteGem` removes that slot from `ch.gems`;
        // iterating `ch.gems` dropped its logged stat rows, so disabling all
        // emblem rows (e.g. Emblems Comparison's blank baseline) disabled the
        // negative `(edited)` delta without subtracting the cleared slot's
        // logged rolls from the snapshot. Edits to stat rolls are applied as an
        // explicit delta (recomputeRecordEmblemDelta) instead. Pot / skill
        // affixes come from the LIVE gems: they only drive the level tables.
        const origCh = (origin._gemsOrig || []).find(c => String(c.charId) === String(charId));
        const loggedGems = origCh ? (origCh.gems || []) : (ch.gems || []);
        loggedGems.forEach((gLogged, gi) => {
            const slot = gLogged.slot || (gi + 1);
            const emblemName = EMBLEM_SLOT_NAMES[slot] || `Emblem Slot ${slot}`;
            let statIdx = 0;
            // flat rolls: [CharGemAttrValueId, CfgValue, rawValue]
            (gLogged?.attrs || []).forEach(roll => {
                statIdx++;
                const id = roll[0], raw = roll[2];
                const gv = gemAttrValueById.get(Number(id));
                let attrType = null, subType = 1, value = raw;
                if (gv) {
                    if (gv.attrType === 12) attrType = gv.first;   // ATTR_FIX → attr id
                    // Type 37 (PLAYER_ATTR_FIX, energy family) — no numeric attr id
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
                    _gemLevel: gv?.Level ?? null,   // roll tier: +1/+2/+3
                    _charId: Number(charId),
                    _charName: resolveActorKey('p:' + charId),
                });
            });
            // percent rolls: Effect ids → EffectValue (Second=2 PERCENT).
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
                    _charName: resolveActorKey('p:' + charId),
                });
            });
        });
        (ch.gems || []).forEach((g, gi) => {
            const slot = g.slot || (gi + 1);
            const emblemName = EMBLEM_SLOT_NAMES[slot] || `Emblem Slot ${slot}`;
            // pots: [potIdx, +levels] — levellable, linked to the potential ladder
            (g.pots || []).forEach(pot => {
                const potIdx = pot[0], addLv = pot[1] || 0;
                const potId = 500000 + Number(charId) * 100 + Number(potIdx);
                const potEntry = potentialById.get(potId);
                const potName = discLangNames.get(String(potId)) || `Potential ${potIdx}`;
                // Effect-id family from the Effect.json LevelData link
                // (falls back to EffectGroupId for potentials without one).
                const gid = potentialEffectFamily.get(potId) ?? (potEntry?.EffectGroupId ? potEntry.EffectGroupId * 1000 : undefined);
                const maxLv = potEntry?.MaxLevel || 0;
                const build = potEntry?.Build || 1;
                const base = Number(potBase[String(potId)] ?? potBase[potId] ?? 0);
                // ladder variant: the potential's Build column picks the column
                // of per-level values (…<level><variant> in EffectValue). Builds
                // >2 fall back to the variant whose level-1 value is nonzero.
                let variant = 1;
                // ladder ids: <EffectGroupId>0<level><variant> (e.g. 16009012)
                const v1 = gid ? effectValueTable.get(Number(`${gid}011`)) : null;
                const v2 = gid ? effectValueTable.get(Number(`${gid}012`)) : null;
                if (v2 && v2.value && (!v1 || !v1.value || build === 2)) variant = 2;
                const ladder = [];
                for (let L = base + 1; L <= Math.min(base + addLv, maxLv); L++) {
                    const vcId = Number(`${gid}0${L}${variant}`);
                    if (effectValueTable.get(vcId)) ladder.push({ level: L - base, valueConfigId: vcId });
                }
                // Shortcut row: no stat of its own — disabling it lowers ALL
                // of the potential's effect entries by the granted levels
                // (handled in dcApplyEffectOverrides via linkPotential).
                rows.push({
                    configId: 940000000 + ci * 100000 + gi * 100 + Number(potIdx),
                    valueConfigId: 0,
                    name: `${emblemName} : ${potName}`,
                    attrType: null, subType: null, value: null,
                    count: 1, source: emblemSource, effectType: 12,
                    isRecordEffect: true, isPotRow: true,
                    linkPotential: { potId, gid, base, addLv, maxLv, variant, charId: Number(charId) },
                    allValueConfigIds: [],
                    _charId: Number(charId),
                    _charName: resolveActorKey('p:' + charId),
                });
            });
            // skills: [slot, +levels] — display-only (excluded from calc by
            // the allowedEffectTypes gate; effectType left null). The +lv lives
            // in _skillAddLv (shown as the green stat cell, like the pot rows);
            // the level table keys the row by configId (dcEmblemSkillRowKey).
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
                    _charName: resolveActorKey('p:' + charId),
                });
            });
        });
        // ── Edited stat rolls (Record tab emblem editor) ──────────────────
        // The logged stat snapshot already contains the emblems the game had
        // equipped, so an edited roll cannot simply replace its row. Emit one
        // extra row per changed (attr, subType) carrying the DIFFERENCE
        // between the edited gems and the logged ones: it applies on top of
        // the logged stats, and disabling it removes exactly the edit — so
        // the toggles / Effect Impact / Emblems Comparison baselines keep
        // working (their "no emblems" state really has no emblem stats).
        const statDelta = origin._emblemStatDelta?.get(String(charId));
        if (statDelta && statDelta.size) {
            let di = 0;
            for (const d of [...statDelta.values()].sort((a, b) =>
                a.attrType - b.attrType || a.subType - b.subType)) {
                di++;
                const nm = attrName(d.attrType);
                // The calc applies the delta on top of the logged stats; this
                // row is what makes it toggleable (a disabled row drops its
                // entry from that add — see dcApplyEffectOverrides).
                d.rowKey = `attacker:${960000000 + ci * 100000 + di}:0`;
                rows.push({
                    configId: 960000000 + ci * 100000 + di,
                    valueConfigId: 0,
                    name: `${resolveActorKey('p:' + charId)} Emblems : ${
                        nm !== '?' ? nm : `Stat ${d.attrType}`}${d.subType === 2 ? ' %' : ''} (edited)`,
                    attrType: d.attrType, subType: d.subType, value: d.value,
                    source: emblemSource, effectType: 12, count: 1,
                    isRecordEffect: true, allValueConfigIds: [],
                    // The delta is NOT part of the logged stat snapshot: the
                    // calc adds it separately (dcApplyEffectOverrides). This row
                    // is only the toggle handle for it, so disabling the row must
                    // not subtract the value the way a logged emblem roll's row
                    // does — that removed a contribution that was never there.
                    isEmblemDelta: true,
                    _charId: Number(charId),
                    _charName: resolveActorKey('p:' + charId),
                });
            }
        }
    }
    origin._emblemRows[charId] = rows;
    return rows;
}

function enrichEvent(ev) {
    switch (ev.Type) {
        case 'Hit':        enrichHit(ev);       break;
        case 'Buff':       enrichBuff(ev);      break;
        case 'Skill Cast': enrichSkillCast(ev); break;
        case 'Record':          // current name (DLL)
        case 'Origin':          // legacy name in older logs
            originRecord = ev;
            // Snapshot the gems right away: the Record tab's emblem editor
            // measures every edit against them (diff applied by the calc).
            snapshotRecordGems(ev);
            ev._emblemRows = null;
            break;
    }
}

function attachRecordEffects(ev, originRecord) {
    delete ev.AttackerRecord;
    if (!originRecord?.team?.length) return;
    const attackerId = parseInt((ev.Attacker || '').split(':')[1], 10);
    // Team members may be numbers or strings depending on the DLL build.
    const team = originRecord.team;
    const onTeam = (id) => id > 0 && (team.includes(id) || team.includes(String(id)));
    if (onTeam(attackerId)) {
        // effects: discs + the attacker's OWN build stats and emblems
        // (calc path — per-hit correct; toggles only touch the attacker's
        // own contributions).
        ev.AttackerRecord = { effects: [
            ...buildRecordDiscEffects(originRecord),
            ...buildRecordDiscNoteEffects(originRecord),
            ...buildRecordBuildEffects(originRecord),
            ...buildRecordEmblemEffects(originRecord, String(attackerId)),
        ] };
        return;
    }
    // Snapshot-inheriting units (minions etc., SummonAttrType 1/2):
    // their stat snapshot was taken from the owning player, and the
    // owner's emblems / discs / build stat changes are ALWAYS part of
    // that snapshot — baked into the collapsed attrs, never logged as
    // rows. Attach the OWNER's record rows so the dmg calc's toggles
    // (and the Effect Impact / Emblems Comparison pipelines) cover
    // these hits too. Enabled rows are no-ops (the contributions are
    // already inside the snapshot), so this only adds toggleability
    // — never a double count; the removal writes to stat.base, which
    // the product formula (origin+base)·(1+pct)+abs honors even
    // though the snapshot collapsed everything into origin.
    const ownerStr = (ev.AttackerEffects?.effects || [])
        .find(e => e.fromOwnerSnapshot && e.owner)?.owner;
    const ownerId = ownerStr ? parseInt(ownerStr.split(':')[1], 10) : NaN;
    if (onTeam(ownerId)) {
        ev.AttackerRecord = { effects: [
            ...buildRecordDiscEffects(originRecord),
            ...buildRecordDiscNoteEffects(originRecord),
            ...buildRecordBuildEffects(originRecord),
            ...buildRecordEmblemEffects(originRecord, String(ownerId)),
        ] };
    }
}

// Re-stamp every already-parsed hit of a record after its gems were edited:
// hits carry their own copy of the record rows (built in enrichHit), so the
// emblem editor has to rebuild them — relying on the cache alone would keep
// every parsed hit on the old emblems.
window.dcRestampRecordEffects = function (rec) {
    if (!rec || typeof allEvents === 'undefined') return 0;
    let n = 0;
    for (const ev of allEvents) {
        if (ev.Type !== 'Hit') continue;
        if (ev._recordRef !== rec) continue;
        attachRecordEffects(ev, rec);
        // The record's level signature covers its gems, so an emblem edit must
        // also re-read each hit's own signature — otherwise the hit looks like
        // it came from a different build and keeps its logged levels.
        delete ev._levelSig;
        n++;
    }
    return n;
};

function enrichHit(ev) {
    // Record scoping: remember which Record event was active when this hit was
    // parsed. A log can span several battles, each with its own Record; the
    // dmg-calc level tables are rebuilt from the LATEST record, so a hit from
    // an earlier battle must keep its LOGGED levels instead of the newest
    // record's (its build/level data belonged to a different fight) — see
    // dcLevelRecordMismatch in dmgCalc.calc.js.
    ev._recordRef = originRecord;
    // Actor display names
    if (ev.Attacker)       ev.AttackerDisplay = resolveActorKey(ev.Attacker);
    if (ev.Defender)       ev.DefenderDisplay = resolveActorKey(ev.Defender);

    // HitConfig resolution
    const hc = ev.HitConfig;
    if (hc) {
        const h = hitTable.get(hc.hitDamageId);
        if (h) {
            hc.charName   = h.charName;
            hc.skillTitle = h.skillTitle;
            hc.hitNum     = h.hitNum;
            ev.source     = h.source;
        }
        if (hc.energyCharge != null) hc.energyCharge /= 10000;
    }

    // Buff/effect lists — resolve names
    enrichBuffList(ev.AttackerBuffs);
    enrichBuffList(ev.DefenderBuffs);
    enrichEffectList(ev.AttackerEffects);
    enrichEffectList(ev.DefenderEffects);
    enrichAttrDictList(ev.AttackerAttrDict);
    enrichAttrDictList(ev.DefenderAttrDict);

    // Record disc stats: if the attacker is one of the record's characters,
    // attach the record's disc effects for the "Attacker Record" section and
    // the effects/effect-impact pipelines.
    attachRecordEffects(ev, originRecord);

    // Attr name injection
    padStats(ev.AttackerStats?.attrs);
    padStats(ev.DefenderStats?.attrs);
    enrichAttrList(ev.AttackerStats?.attrs);
    enrichAttrList(ev.DefenderStats?.attrs);
    enrichAttrList(ev.AttackerSpecial?.specialAttrs);
    enrichAttrList(ev.DefenderSpecial?.specialAttrs);
}

// Pads an attr list so index i aligns with attr id i (fill gaps with defaults).
// Faithful to the previous splice-based loop, but O(n) instead of O(n^2):
// the splice loop kept the element at position i if it was present and its id
// was <= i, otherwise it inserted a default at i (shifting later entries right).
function padStats(attrList) {
  if (!attrList) return;
  const out = [];
  let s = 0;
  for (let i = 0; i <= 97; i++) {
    const cur = attrList[s];
    if (cur !== undefined && cur !== null && !(cur.id != null && cur.id > i)) {
      out.push(cur);
      s++;
    } else {
      out.push({origin: 0, base: 0, pct: 0, abs: 0, limPct: 0});
    }
  }
  for (; s < attrList.length; s++) out.push(attrList[s]);
  if (out.length !== attrList.length) {
    attrList.length = 0;
    for (const e of out) attrList.push(e);
  }
}

function enrichBuff(ev) {
    if (ev.Owner)  ev.OwnerDisplay  = resolveActorKey(ev.Owner);
    if (ev.Source) ev.SourceDisplay = resolveActorKey(ev.Source);

    const ei = effectTable.get(ev.ConfigId);
    if (ei) {
        ev.Name = ei.label;
        if (ei.charName && ei.charName !== '?') ev.CharName = ei.charName;
    } else {
        ev.Name = 'Unknown';
    }
}

function enrichSkillCast(ev) {
    const s = skillTable.get(ev.SkillId);
    if (s) {
        ev.Name      = s.skillName || 'Unknown';
        ev.Owner     = s.ownerName;
        ev.SkillType = s.skillType;
        ev.FCPath    = s.fcPath;
    } else {
        ev.Name = 'Unknown';
    }
}

function enrichBuffList(buffList) {
    if (!buffList?.buffs) return;
    for (const b of buffList.buffs) {
        b.name = buffIdToName(b.configId);
    }
}

function enrichEffectList(effectList) {
    if (!effectList?.effects) return;

    const effects = effectList.effects;
    let kept = 0;
    for (let i = 0; i < effects.length; i++) {
        const e = effects[i];
        if (gemEffectIds.has(Number(e.configId))) continue;
        effects[kept++] = e;
        const ei = effectTable.get(e.configId);
        const ev = effectValueTable.get(e.valueConfigId);
        if (ei) {
            let label = ei.label;
            // An attr effect can carry its attribute only on the row's value
            // config (no EffectValue for the effect id itself), so the build-time
            // label is still '?' — resolve it here, where that id is known.
            if (label === '?' && ev) label = attrEffectLabel(e.valueConfigId);
            e.name = (ei.charName && ei.charName !== '?')
                ? `${ei.charName} / ${label}`
                : label;
            e.source = ei.source ?? 'Unknown';
        } else {
            e.name = `configId=${e.configId} (unknown)`;
        }
        if (ev) {
            if (ev.attrType != null) e.effectType  = ev.effectType;
            if (ev.attrType != null) e.attrType    = ev.attrType;
            if (ev.subType  != null) e.subType     = ev.subType;
            if (ev.value    != null) e.value       = ev.value;
        }
        seedLevelMapFrom(e, e.configId);
    }
    effects.length = kept;
}

function enrichAttrList(attrs) {
    if (!Array.isArray(attrs)) return;
    attrs.forEach((a, i) => {
        if (!a) return;
        a.name = attrName(i);
    });
}

function enrichAttrDictList(attrDictList) {
    if (!Array.isArray(attrDictList)) return;
    // Build a new list with push() instead of splice()-inserting extras,
    // which avoided O(n^2) array shifting on large dict lists.
    const out = [];
    for (const entry of attrDictList) {
        if (entry._dictEnriched) { out.push(entry); continue; }

        if (entry.attrId != null) {
            entry.configId = entry.attrId;
            entry.name = buffIdToName(entry.attrId);
            const ei = effectTable.get(entry.attrId);
            if (ei) entry.source = ei.source ?? 'Unknown';
        }
        const vcId = entry.valueConfigId != null ? parseInt(entry.valueConfigId, 10) : null;
        if (vcId) {
            const slots = onceAttrValueTable.get(vcId);
            if (slots && slots.length > 0) {
                const s1 = slots[0];
                entry.attrType = s1.attrType;
                entry.subType  = s1.subType;
                entry.value    = s1.value;
                entry.slotNum  = s1.slotNum;
                entry._dictEnriched = true;
                out.push(entry);

                for (let sn = 1; sn < slots.length; sn++) {
                    const sx = slots[sn];
                    const extra = Object.assign({}, entry);
                    extra.attrType = sx.attrType;
                    extra.subType  = sx.subType;
                    extra.value    = sx.value;
                    extra.slotNum  = sx.slotNum;
                    extra.name     = (entry.name || String(entry.attrId || '')) + ' #' + (sn + 1);
                    extra._dictEnriched = true;
                    out.push(extra);
                }
                seedLevelMapFrom(entry, entry.configId ?? entry.attrId);
                continue;
            }
        }
        entry._dictEnriched = true;
        seedLevelMapFrom(entry, entry.configId ?? entry.attrId);
        out.push(entry);
    }
    if (out.length !== attrDictList.length) {
        attrDictList.length = 0;
        for (const e of out) attrDictList.push(e);
    }
}

// ─── Table initialisation ─────────────────────────────────────────────────────

let _dataRoot = '/api/stella-data/';

async function parseJsonResponse(res, path, tag) {
    if (!res) {
        console.warn(`[${tag}] ${path} fetch failed`);
        return null;
    }
    if (!res.ok) {
        console.warn(`[${tag}] ${path} HTTP ${res.status}`);
        return null;
    }
    try {
        return await res.json();
    } catch (e) {
        console.warn(`[${tag}] failed to parse ${path}:`, e);
        return null;
    }
}

// ─── Prefix helpers ──────────────────────────────────────

const BUFF_PREFIXES = [
    'Buff,LevelUp,',
    'BuffValue,NoLevel,',
    'Effect,LevelUp,',
    'EffectValue,NoLevel,',
];
const ATTR_DICT_PREFIXES = [
    'OnceAdditionalAttributeValue,NoLevel,',
    'OnceAdditionalAttribute,LevelUp,',
];
const HIT_DAMAGE_PREFIX = 'HitDamage,DamageNum,';

function extractPrefixedId(param, prefix) {
    if (typeof param !== 'string' || !param.startsWith(prefix)) return 0;
    const rest  = param.slice(prefix.length);
    const comma = rest.indexOf(',');
    const idStr = comma === -1 ? rest : rest.slice(0, comma);
    const id    = parseInt(idStr, 10);
    return isNaN(id) ? 0 : id;
}

// Any-flavor HitDamage reference: 'HitDamage,<field>,<id>' — Skill.json uses
// DamageNum, but potentials also use other flavors (Allie 513922 Repeat Sweep
// references its hit via HiddenParam 'HitDamage,Skill,139522001'). Returns the
// numeric id, or 0 when the param is not a HitDamage reference.
function extractHitDamageId(param) {
    if (typeof param !== 'string') return 0;
    const m = /^HitDamage,[A-Za-z]+,(\d+)/.exec(param);
    if (!m) return 0;
    const id = parseInt(m[1], 10);
    return isNaN(id) ? 0 : id;
}

const PARAM_KEYS = Array.from({ length: 16 }, (_, i) => 'Param' + (i + 1));

function forEachParam(obj, visitor) {
    for (let i = 0; i < PARAM_KEYS.length; ++i) {
        const key = PARAM_KEYS[i];
        if (!(key in obj)) continue;
        if (visitor(obj[key]) === true) break;
    }
}

function forEachBuffParam(obj, onMatch) {
    forEachParam(obj, param => {
        for (const prefix of BUFF_PREFIXES) {
            const id = extractPrefixedId(param, prefix);
            if (id) { onMatch(prefix, id); break; }
        }
    });
}

function forEachOnceAdditionalParam(obj, onMatch) {
    forEachParam(obj, param => {
        for (const prefix of ATTR_DICT_PREFIXES) {
            const id = extractPrefixedId(param, prefix);
            if (id) { onMatch(prefix, id); break; }
        }
    });
}

function resolveLocKey(obj, field, langMap) {
    if (!(field in obj)) return '?';
    const key = obj[field];
    return langMap[key] ?? '?';
}

function charNameFromMap(charMap, charId) {
    return charMap[charId]?.name ?? '?';
}

function insertEffect(configId, charName, label, ldt, overwriteUnresolved = false, source = 'Unknown') {
    const existing = effectTable.get(configId);
    if (!existing) {
        effectTable.set(configId, { charName, label, levelTypeData: ldt, source });
    } else if (overwriteUnresolved && existing.label === '?') {
        effectTable.set(configId, { charName, label, levelTypeData: ldt, source });
    }
}

// ─── buildActorNameMap ────────────────────────────────────────────────────────

function buildActorNameMap(jChar, jMonsterSkin, jMonsterManual, jMonsterManualLang) {
    actorNameMap.clear();
    // Players: dataId -> name
    for (const [ckey, cval] of Object.entries(jChar)) {
        if (!cval.name) continue;
        const id = parseInt(ckey, 10);
        if (!isNaN(id)) actorNameMap.set(id, cval.name);
    }
    // Enemies: skinId -> MonsterManual lang name
    // (MonsterSkin.MonsterManual -> MonsterManual.Name lang key, e.g.
    // skin 5025111 -> manual 5025156 -> "Flashstrike Hunter"). Boss Blitz
    // bosses resolve through the same chain: Monster.FAId (= logged skinId)
    // -> MonsterSkin -> MonsterManual, whose lang name matches blitz.json
    // (skin 1651001 -> "Lithe Beauty"). Falls back to the model basename
    // for skins without a manual entry (boss adds, empty placeholders).
    if (jMonsterSkin) {
        for (const [, sval] of Object.entries(jMonsterSkin)) {
            if (!sval.Id) continue;
            const skinId = sval.Id;
            let name = null;
            const manualId = sval.MonsterManual != null ? String(sval.MonsterManual) : null;
            const manual = manualId && jMonsterManual ? jMonsterManual[manualId] : null;
            const langKey = manual?.Name;
            if (langKey && jMonsterManualLang && typeof jMonsterManualLang[langKey] === 'string')
                name = jMonsterManualLang[langKey];
            if (!name && sval.Model) {
                const slash = sval.Model.lastIndexOf('/');
                name = slash !== -1 ? sval.Model.slice(slash + 1) : sval.Model;
            }
            if (name) actorNameMap.set(skinId, name);
        }
    }
}

// ─── buildHitTable ────────────────────────────────────────────────────────────

function buildHitTable(jHit, jSkill, jLang, jChar, jPotential, jItemRoot, jWord, jWordLang) {
    hitTable.clear();
    hitLadderFallback.clear();

    // Build char map from character.json
    const charMap = {};
    for (const [ckey, cval] of Object.entries(jChar)) {
        if (cval.name) charMap[parseInt(ckey, 10)] = cval;
    }

    // Main HitDamage loop
    for (const [key, hitEntry] of Object.entries(jHit)) {
        const hitId  = parseInt(key, 10);
        const charId = Math.trunc(hitId / 1000000);
        const charName   = charNameFromMap(charMap, charId);
        let   skillTitle = '?';
        let   hitNum     = 0;

        // Per-level ladder fallback (same shape the DLL writes into the
        // levelMap "t":"hit" entries via WriteHitDamageLevelMapEntry).
        if (hitEntry.levelTypeData != null) {
            hitLadderFallback.set(hitId, {
                t: 'hit',
                lt: hitEntry.levelTypeData || 0,
                ld: hitEntry.LevelData || 0,
                // DamageBonusType = the hit's base effectAttributeType
                // (1 Atk / 2 Def / 3 Max Hp). Logs written before the DLL
                // recorded HitConfig.damageBonusType resolve it from here.
                db: Number(hitEntry.DamageBonusType) || 0,
                sp: (hitEntry.SkillPercentAmend || []).map(v => parseInt(v, 10) || 0),
                sa: (hitEntry.SkillAbsAmend || []).map(v => parseInt(v, 10) || 0),
                tp: (hitEntry.TalentPercentAmend || []).map(v => parseInt(v, 10) || 0),
                ta: (hitEntry.TalentAbsAmend || []).map(v => parseInt(v, 10) || 0),
                ap: [], pi: [],
            });
        }

        const needle = HIT_DAMAGE_PREFIX + hitId;
        for (const [, sval] of Object.entries(jSkill)) {
            let found = false;
            forEachParam(sval, val => {
                if (extractPrefixedId(val, HIT_DAMAGE_PREFIX) === hitId) { found = true; return true; }
            });
            if (found) {
                skillTitle = resolveLocKey(sval, 'Title', jLang);
                let idx = 0;
                forEachParam(sval, val => {
                    if (val.startsWith(HIT_DAMAGE_PREFIX)) {
                        ++idx;
                        if (parseInt(val.slice(HIT_DAMAGE_PREFIX.length), 10) === hitId) hitNum = idx;
                    }
                });
                break;
            }
        }
        const src = charName && charName !== '?' ? `${charName} Skills` : 'Skills';
        // Mark hits: xxx000001 pattern => "<Element> Mark" (e.g. Ignis Mark) - only for DamageType 5
        if (hitEntry.DamageType === 5 && hitId % 1000000 === 1) {
            const derivedCharId = Math.trunc(hitId / 1000000);
            if (derivedCharId === charId && charName !== '?') {
                const elemMap = {1:'Aqua',2:'Ignis',3:'Terra',4:'Ventus',5:'Lux',6:'Umbra'};
                const elemName = elemMap[hitEntry.ElementType] ?? charMap[charId]?.element ?? '?';
                if (elemName !== '?') {
                    skillTitle = `${elemName} Mark`;
                    if (!hitNum) hitNum = 1;
                }
            }
        }
        hitTable.set(hitId, { charName, skillTitle, hitNum, source: src  });
    }

    // Potential.json pass
    if (jPotential && jItemRoot) {
        for (const [potKey, potVal] of Object.entries(jPotential)) {
            const itemEntry = jItemRoot[potKey];
            const itemName  = itemEntry?.name ?? '?';
            if (itemName === '?') continue;

            const charName = potVal.CharId
                ? charNameFromMap(charMap, potVal.CharId) : '?';

            forEachParam(potVal, param => {
                const hitId = extractHitDamageId(param);
                if (!hitId) return;
                const existing = hitTable.get(hitId);
                if (existing && existing.skillTitle !== '?') return;

                let hitNum = 0, hitIdx = 0;
                forEachParam(potVal, mv => {
                    const mvId = extractHitDamageId(mv);
                    if (mvId) { ++hitIdx; if (mvId === hitId) hitNum = hitIdx; }
                });
                const src = charName && charName !== '?' ? `${charName} Potentials` : 'Potentials';
                hitTable.set(hitId, { charName, skillTitle: itemName, hitNum, source: src });
            });
        }
    }

    // Word.json pass — mark/ebb hits referenced from Words (Allie Tide 4053:
    // Param3=139000002 Ebb AoE, Param4=139000001 Aqua Mark trigger; Karin Dark
    // Burn 157000002 via Word 4051). The Word lang Title names the hit; char
    // and source come from the hit id prefix, same convention as the main
    // loop. Accepts any HitDamage flavor and skips hits already resolved
    // above (so 139000001 keeps 'Aqua Mark', and '!NONEED!' words never leak).
    if (jWord && jWordLang) {
        for (const [, wval] of Object.entries(jWord)) {
            const wordName = resolveLocKey(wval, 'Title', jWordLang);
            if (!wordName || wordName === '?' || wordName.startsWith('!')) continue;
            forEachParam(wval, param => {
                const hitId = extractHitDamageId(param);
                if (!hitId) return;
                const existing = hitTable.get(hitId);
                if (existing && existing.skillTitle !== '?') return;
                const charId = Math.trunc(hitId / 1000000);
                const cname = charNameFromMap(charMap, charId);
                let hitNum = 0, hitIdx = 0;
                forEachParam(wval, mv => {
                    const mvId = extractHitDamageId(mv);
                    if (mvId) { ++hitIdx; if (mvId === hitId) hitNum = hitIdx; }
                });
                const src = cname && cname !== '?' ? `${cname} Skills` : 'Skills';
                hitTable.set(hitId, { charName: cname, skillTitle: wordName, hitNum, source: src });
            });
        }
    }

    // HitDamage.SkillId fallback — the row itself names its skill (Skill.json
    // Title via the row's SkillId). Guarded by char-prefix match: HitDamage
    // 139522001 wrongly carries SkillId 16032000, so mismatched rows fall
    // through instead of mislabeling (the Potential pass above already names
    // it Repeat Sweep via the HiddenParam). hitNum is inherited from the
    // ladder-identical resolved sibling when titles agree (Allie 139100101 →
    // Housework Slash #1), else ranked by id among same-SkillId siblings
    // (Allie 139100009 → #9; Canace 120100002 → #2, matching the hardcoded
    // rows below). Hits whose ladder matches a resolved hit with a DIFFERENT
    // title stay '?': Allie Mirror Blade variants 139543102/302 share
    // 139543002's ladder but carry SkillId 13940000, and labeling them Deep
    // Sweep would be wrong. Hardcoded rows below still win (they run last).
    if (jSkill && jLang) {
        const ladderKey = (h) => JSON.stringify([(h && h.SkillPercentAmend) || [], (h && h.SkillAbsAmend) || []]);
        const bySkill = new Map();
        for (const [hid, h] of hitTable) {
            if (h.skillTitle !== '?') continue;
            const he = jHit[String(hid)];
            const sid = he ? he.SkillId : 0;
            if (!sid) continue;
            if (Math.trunc(sid / 100000) !== Math.trunc(hid / 1000000)) continue;
            const sk = jSkill[String(sid)];
            if (!sk) continue;
            const title = resolveLocKey(sk, 'Title', jLang);
            if (!title || title === '?') continue;
            if (!bySkill.has(sid)) bySkill.set(sid, []);
            bySkill.get(sid).push(hid);
        }
        // Single ascending-id pass with an incrementally updated ladder map:
        // resolving a unique-ladder hit unblocks ladder-inherit for its
        // larger-id alias siblings later in the same pass (Allie 139100009 →
        // #9 first, then 139100109/209 inherit #9).
        const resolvedByLadder = new Map();
        for (const [hid, h] of hitTable) {
            if (h.skillTitle === '?') continue;
            const k = ladderKey(jHit[String(hid)]);
            if (!resolvedByLadder.has(k)) resolvedByLadder.set(k, { skillTitle: h.skillTitle, hitNum: h.hitNum });
        }
        const pending = [...bySkill].flatMap(([sid, hids]) => hids.map((hid) => [sid, hid]))
            .sort((a, b) => a[1] - b[1]);
        for (const [sid, hid] of pending) {
            if (hitTable.get(hid).skillTitle !== '?') continue;
            const title = resolveLocKey(jSkill[String(sid)], 'Title', jLang);
            const sib = resolvedByLadder.get(ladderKey(jHit[String(hid)]));
            if (sib && sib.skillTitle !== title) continue;   // different-title ladder match → stay '?'
            let hitNum;
            if (sib) {
                hitNum = sib.hitNum;
            } else {
                const allSibs = Object.keys(jHit)
                    .map(Number)
                    .filter((id) => {
                        const he = jHit[String(id)];
                        return he && he.SkillId === sid && Math.trunc(id / 1000000) === Math.trunc(sid / 100000);
                    })
                    .sort((a, b) => a - b);
                hitNum = allSibs.indexOf(hid) + 1;
            }
            const charId = Math.trunc(hid / 1000000);
            const cname = charNameFromMap(charMap, charId);
            const src = cname && cname !== '?' ? `${cname} Skills` : 'Skills';
            hitTable.set(hid, { charName: cname, skillTitle: title, hitNum, source: src });
            const k = ladderKey(jHit[String(hid)]);
            if (!resolvedByLadder.has(k)) resolvedByLadder.set(k, { skillTitle: title, hitNum });
        }
    }

    // Hardcoded Hits
    const hardcoded = [
        [155310101, 'Shia', 'Electro Music', 1, 'Potentials'],
        [159322101, 'Springseek Coronis', 'Rose Rapid Bloom', 1, 'Potentials'],
        [114310002, 'Chaton', 'Dark Mark', 1, 'Skills'],
        [114504001, 'Chaton', 'Dark Mark', 2, 'Skills'],
        [114504002, 'Chaton', 'Dark Mark', 3, 'Skills'],
        [114504003, 'Chaton', 'Dark Mark', 4, 'Skills'],
        // Marks that don't follow xxx000001 pattern or where xxx000001 is not the Mark (game calls it Dark Burn)
        // Firenze: Param3=Umbra Mark (110000000), Param4=Dark Burn (110000001) - Skill.json 11031000/11032000/11040000, character.json 110 skill/supportSkill/ultimate
        [110000000, 'Firenze', 'Umbra Mark', 1, 'Skills'],
        [110000001, 'Firenze', 'Dark Burn', 1, 'Skills'],
        // Mistique: Param3=Umbra Mark (135000000), Param4=Dark Burn (135000001) - Skill.json 13531000
        [135000000, 'Mistique', 'Umbra Mark', 1, 'Skills'],
        [135000001, 'Mistique', 'Dark Burn', 1, 'Skills'],
        // Caramel: Param5=Umbra Mark (147100000), Param6=Dark Burn (147000001) - Skill.json 14731000/14732000/14740000
        [147100000, 'Caramel', 'Umbra Mark', 1, 'Skills'],
        [147000001, 'Caramel', 'Dark Burn', 1, 'Skills'],
        // Noya: Ventus Mark is 112100000 (no 112000001 in HitDamage.json) - Skill.json 11231001/11232000/11240000
        [112100000, 'Noya', 'Ventus Mark', 1, 'Skills'],
        // Karin: Umbra Mark 157000001 via pattern, Dark Burn 157000002 via Word 4051 / BuffEffect
        [157000002, 'Karin', 'Dark Burn', 1, 'Skills'],
        // Suntide Willow: Prismatic Bubbles variants (SkillSlotType 2, PerkId 516030)
        [160530001, 'Suntide Willow', 'Prismatic Bubbles (blue)', 1, 'Potentials'],
        [160530002, 'Suntide Willow', 'Prismatic Bubbles (red)', 2, 'Potentials'],
        // Eleanor: extra jump-slam explosion from exclusive perk 513721 "Chain Detonation" (Item.json 513721, Potential.json 513721 - no HitDamage Param, only 13721011 OnceAdditionalAttributeValue)
        [137300012, 'Eleanor', 'Chain Detonation', 1, 'Potentials'],
        // Canace: Most Admired Potential
        [120501001, 'Canace', 'Most Admired', 1, 'Potentials'],
                // hits not mentioned
        [120100002, 'Canace', 'Gush Shots', 2, 'Skills'],
        [120100003, 'Canace', 'Gush Shots', 3, 'Skills'],
        [120100004, 'Canace', 'Gush Shots', 4, 'Skills'],
        [120100005, 'Canace', 'Gush Shots', 5, 'Skills'],
                // p04 Positive Score replaces the hits
        [120100011, 'Canace', 'Positive Score', 1, 'Potentials'],
        [120100012, 'Canace', 'Positive Score', 2, 'Potentials'],
        [120100013, 'Canace', 'Positive Score', 3, 'Potentials'],
        [120100014, 'Canace', 'Positive Score', 4, 'Potentials'],
        [120100015, 'Canace', 'Positive Score', 5, 'Potentials'],
        // Snowish Laru: Special Ammo changes every hit id for the range/sfx change
        [158322001, 'Snowish Laru', 'Courtesy Before Aggression', 1, 'Skills'],
        [158322002, 'Snowish Laru', 'Courtesy Before Aggression', 2, 'Skills'],
        [158322003, 'Snowish Laru', 'Fire Downpour', 1, 'Potentials'],
        // Snowish Laru: Ultra "Sweet Dream Waltz" Dame Laru assist variants
        // (isAssist attack tags, _Support prefabs share the Main ladders)
        [158400004, 'Snowish Laru', 'Sweet Dream Waltz', 2, 'Skills'],
        [158400005, 'Snowish Laru', 'Sweet Dream Waltz', 3, 'Skills'],
        // Chistose : P2 "Mirror Image" (perk 514402)
        [144310201, 'Chitose', 'Mirror Blade - Aeroflow', 1, 'Potentials'],
        [144310202, 'Chitose', 'Mirror Blade - Aeroflow', 2, 'Potentials'],
        [144310203, 'Chitose', 'Mirror Blade - Aeroflow', 3, 'Potentials'],
        [144310204, 'Chitose', 'Mirror Blade - Aeroflow', 4, 'Potentials'],
        [144310205, 'Chitose', 'Mirror Blade - Aeroflow', 5, 'Potentials'],
        [144310206, 'Chitose', 'Mirror Blade - Aeroflow', 6, 'Potentials'],
        [144310207, 'Chitose', 'Mirror Blade - Aeroflow', 7, 'Potentials'],
        [144310208, 'Chitose', 'Mirror Blade - Aeroflow', 8, 'Potentials'],
        [144310209, 'Chitose', 'Mirror Blade - Aeroflow', 9, 'Potentials'],
        [144310101, 'Chitose', 'Mirror Blade - Serpent\'s Glide', 1, 'Potentials'],
        [144310102, 'Chitose', 'Mirror Blade - Serpent\'s Glide', 2, 'Potentials'],
        // Freesia: Berserk normal attack "Power of Reason", same hits have different ids
        [125100062, 'Freesia', 'Power of Reason', 6, 'Skills'],
        [125100084, 'Freesia', 'Power of Reason', 9, 'Skills'],
        [125200001, 'Freesia', 'Dash', 1, 'Skills'],
        // Nazuna: support "Bingo Crush" mixed-raffle sweep (Param4 x6) —
        // penguin-majority shots use 001, same ladder as heart shots (007)
        [156320001, 'Nazuna', 'Bingo Crush', 3, 'Skills'],
        // Allie: hits with no raw-table Param link (verified by grep over
        // EN+CN bin/*.json — only HitDamage.json contains them).
        // 139522001 Repeat Sweep (support potential 513922): the link lives
        // only in the aggregated character.json desc (HiddenParam1:
        // HitDamage,Skill,139522001) + Hotfix Config_Support comboTag
        // 139_Skill_Sup_P22 (perkId_22=513922). HitDamage.SkillId 16032000 is
        // a datamine misattribution, so the SkillId fallback skips it.
        [139522001, 'Allie', 'Repeat Sweep', 1, 'Potentials'],
        // 139543102/302 Mirror Blade variants (perk 513943): ladder-identical
        // to 139543002 but carry SkillId 13940000, so the SkillId fallback
        // leaves them '?' rather than mislabeling them Deep Sweep.
        // 102 = Ult instance (base hitDamageIdMapping), 302 = Skill-DMG
        // instance (hitDamageIdMapping_P5, Clothesline Stance 513905).
        [139543102, 'Allie', 'Mirror Blade', 1, 'Potentials'],
        [139543302, 'Allie', 'Mirror Blade', 1, 'Potentials'],
        // Firefly: P26 "Stellar Crash" (perk 511526) Avalanche: Flying Blade
        // boom. The base bullet (Bullet_11501_Support_Skill_P26_Boom) fires
        // 115322601, which Potential.json 511526 Param2
        // ("HitDamage,DamageNum,115322601") already resolves to Stellar Crash
        // #1. When the P22 perk 511522 "Radiance Blade: Firefly" is active,
        // Hotfix Config_Support.OnPlayerDamaged swaps the bullet to
        // Bullet_11501_Support_Skill_P26P21_Boom_Strengthen
        [115322602, 'Firefly', 'Stellar Crash', 2, 'Potentials'],
    ];
    for (const [hitId, charName, skillTitle, hitNum, src] of hardcoded)
        hitTable.set(hitId, { charName, skillTitle, hitNum, source: `${charName} ${src}` });
}

// ─── buildEffectTable ─────────────────────────────────────────────────────────

function buildEffectTable(dataFiles) {
    effectTable.clear();

    const {
        jEffect, jItem, jItemLang, jSubNote, jSubNoteLang,
        jAffinityLevel, jAffix, jAffixLang,
        jBuff, jBuffValue, jWord, jWordLang, jTalent, jTalentLang,
        jScoreBoss, jScoreBossLang, jItemLangRoot, jItemRoot,
        jOnceAttr, jSecSkillLang, jChar, jSkill,
        jSkillLang, jPotential, jBlitz, jDiscIP
    } = dataFiles;

    const charMap = {};
    for (const [ckey, cval] of Object.entries(jChar)) {
        if (cval.name) charMap[parseInt(ckey, 10)] = cval;
    }
    const charName = (id) => charNameFromMap(charMap, id);

    // SubNoteSkill: load language file and insert named effects
    const subNoteEffectIds  = new Set();
    if (jSubNote) {
        const jSubNoteLang = dataFiles.jSubNoteLang;
        for (const [, val] of Object.entries(jSubNote)) {
            const nameKey  = val.Name;                         // e.g. "SubNoteSkill.90020.1"
            const noteName = jSubNoteLang?.[nameKey] ?? nameKey ?? '?';
            // The SubNoteSkill title is the note's whole name ("Melody of Burst"),
            // so the row is labelled with it as-is — no "Note:" prefix.
            const label    = noteName;
            for (const id of (val.EffectId ?? [])) {
                subNoteEffectIds.add(id);
                insertEffect(id, '?', label, -1, false, 'Notes');
            }
        }
    }

    // AffinityLevel: insert named effects
    const affinityEffectIds = new Set();
    if (jAffinityLevel) {
        for (const [, val] of Object.entries(jAffinityLevel)) {
            // The table field is `AffinityLevel` (C# class is also named
            // AffinityLevel, so protobuf calls the column `AffinityLevel_`;
            // accept either spelling). Levels 2000/3000 are the "stage 0"
            // headers — they carry no Effect array.
            const level = val.AffinityLevel ?? val.AffinityLevel_ ?? '?';
            const label = `Affinity lvl ${level}`;
            for (const id of (val.Effect ?? [])) {
                affinityEffectIds.add(id);
                insertEffect(id, '?', label, -1, false, 'Affinity');
            }
        }
    }

    // buffId -> skill title (from Skill.json ParamN)
    const buffIdToSkillTitle = new Map();
    for (const [, sval] of Object.entries(jSkill)) {
        forEachBuffParam(sval, (_prefix, buffId) => {
            if (!buffIdToSkillTitle.has(buffId))
                buffIdToSkillTitle.set(buffId, resolveLocKey(sval, 'Title', jSkillLang));
        });
    }

    // Skill.json first pass
    for (const [skey, sval] of Object.entries(jSkill)) {
        const skillTitle = resolveLocKey(sval, 'Title', jSkillLang);
        const charId     = Math.trunc(parseInt(skey, 10) / 100000);
        const cname      = charName(charId);
        forEachBuffParam(sval, (_prefix, effId) => {
            if (!effId || effectTable.has(effId)) return;
            const src = cname && cname !== '?' ? `${cname} Skills` : 'Skills';
            effectTable.set(effId, { charName: cname, label: skillTitle, levelTypeData: 3, source: src });
        });
    }

    // Main Effect.json loop
    if (jEffect) {
        for (const [key, effEntry] of Object.entries(jEffect)) {
            if (!('levelTypeData' in effEntry)) continue;
            const configId = parseInt(key, 10);
            const ldt      = effEntry.levelTypeData;
            // Level metadata + MainOrSupport fallback (used when the DLL's
            // levelMap lacks the entry — see resolveLevelMap).
            effectLevelMetaFallback.set(configId, {
                lt: ldt || 0,
                ld: effEntry.LevelData || 0,
            });
            if (effEntry.MainOrSupport) effectMainOrSupport.set(configId, effEntry.MainOrSupport);
            // Potential linkage: LevelData points at the potential id whose
            // levels drive this effect. Mapping is by EXACT effect id — two
            // potentials can share a ÷1000 id bucket (e.g. Nazuka's pots 31/33
            // both live in 13353xxx, told apart by the hundreds digit).
            if (effEntry.LevelData >= 500000 && effEntry.LevelData < 600000) {
                const potId = Number(effEntry.LevelData);
                potentialEffectFamily.set(potId, Math.floor(configId / 1000) * 1000);
                effectIdPot.set(configId, potId);
                if (!potEffectIds.has(potId)) potEffectIds.set(potId, new Set());
                potEffectIds.get(potId).add(configId);
            }
            if (ldt === 5 && subNoteEffectIds.has(configId)) continue;
            if (affinityEffectIds.has(configId)) continue;

            const cname = charName(Math.trunc(configId / 100000));
            let label   = '?';

            // levelTypeData enum (see docs/Enums.md):
            //   Exclusive=1  -> LevelData points at an exclusive item (Potential / skill-strengthen)
            //   SkillSlot=3  -> a character skill buff
            let src;
            if (ldt === 1 && effEntry.LevelData) {
                const iit = jItem?.[String(effEntry.LevelData)];
                if (iit) label = resolveLocKey(iit, 'Title', jItemLang ?? {});
                // The Exclusive LevelData item type decides whether this effect is a Potential
                // or a skill: root item.json entries are typed 'Potential'/'SpecificPotential'.
                const rootItem = jItemRoot?.[String(effEntry.LevelData)];
                const isPotential = rootItem &&
                    (rootItem.type === 'Potential' || rootItem.type === 'SpecificPotential');
                src = isPotential
                    ? (cname && cname !== '?' ? `${cname} Potentials` : 'Potentials')
                    : (cname && cname !== '?' ? `${cname} Skills` : 'Skills');
            } else if (ldt === 3) {
                label = buffIdToSkillTitle.get(configId) ?? '?';
                src   = cname && cname !== '?' ? `${cname} Skills` : 'Skills';
            } else {
                src = cname && cname !== '?' ? `${cname} Skills` : 'Skills';
            }
            // Nothing named it — an ATTR-family effect IS its attribute (the
            // row's stat cell shows that stat anyway). The ids this catches are
            // the ones whose LevelData names no Item (`LevelData` = their own id)
            // and that no Skill lists as a buff param; without it they read
            // "<unit> / ?" on every surface.
            if (label === '?') label = attrEffectLabel(configId);
            effectTable.set(configId, { charName: cname, label, levelTypeData: ldt, source: src });
        }
    }

    // TravelerDuelChallengeAffix pass
    if (jAffix && jAffixLang) {
        for (const [, val] of Object.entries(jAffix)) {
            const name = resolveLocKey(val, 'Name', jAffixLang);
            if (name === '?') continue;
            forEachBuffParam(val, (_prefix, effId) => {
                if (!effId || effectTable.has(effId)) return;
                effectTable.set(effId, { charName: '?', label: 'Affix: ' + name, levelTypeData: 0, source: 'Unknown' });
            });
        }
    }

    // Buff.json pass
    if (jBuff) {
        // Reverse map: buffId -> { potKey, charId } from Potential.json
        const buffIdToPotRef = new Map();
        if (jPotential) {
            const kBVPrefix = 'BuffValue,NoLevel,';
            for (const [potKey, potVal] of Object.entries(jPotential)) {
                const charId = potVal.CharId ?? 0;
                forEachParam(potVal, param => {
                    const buffId = extractPrefixedId(param, kBVPrefix);
                    if (buffId && !buffIdToPotRef.has(buffId))
                        buffIdToPotRef.set(buffId, { potKey, charId });
                });
            }
        }

        const jItemRoot = dataFiles.jItemRoot;
        for (const [bkey, bval] of Object.entries(jBuff)) {
            const buffId = parseInt(bkey, 10);
            if (!buffId || effectTable.has(buffId)) continue;

            // Path 1: Potential reverse-map
            const potRef = buffIdToPotRef.get(buffId);
            if (potRef && jItemRoot) {
                const iit = jItemRoot[potRef.potKey];
                const label = iit?.name ?? '?';
                if (label !== '?') {
                    const cname = potRef.charId ? charName(potRef.charId) : '?';
                    const src   = cname && cname !== '?' ? `${cname} Potentials` : 'Potentials';
                    effectTable.set(buffId, { charName: cname, label, levelTypeData: -1, source: src });
                    continue;
                }
            }
        }
    }

    // BuffValue.json pass (via Potential kBuffPrefixes)
    if (jBuffValue && jPotential) {
        const effectIdToPotRef = new Map();
        for (const [potKey, potVal] of Object.entries(jPotential)) {
            const charId = potVal.CharId ?? 0;
            forEachBuffParam(potVal, (_prefix, effId) => {
                if (effId && !effectIdToPotRef.has(effId))
                    effectIdToPotRef.set(effId, { potKey, charId });
            });
        }
        const jItemRoot = dataFiles.jItemRoot;
        for (const [bvKey, bvVal] of Object.entries(jBuffValue)) {
            const bvId = parseInt(bvKey, 10);
            if (!bvId || effectTable.has(bvId) || !bvVal.Effects) continue;
            for (const effId of bvVal.Effects) {
                const potRef = effectIdToPotRef.get(effId);
                if (!potRef || !jItemRoot) continue;
                const label = jItemRoot[potRef.potKey]?.name ?? '?';
                if (label === '?') continue;
                const cname = potRef.charId ? charName(potRef.charId) : '?';
                const src   = cname && cname !== '?' ? `${cname} Potentials` : 'Potentials';
                effectTable.set(bvId, { charName: cname, label, levelTypeData: -1, source: src });
                break;
            }
        }
    }

    // Potential.json pass (effect IDs in ParamN)
    if (jPotential && dataFiles.jItemRoot) {
        const jItemRoot = dataFiles.jItemRoot;
        for (const [potKey, potVal] of Object.entries(jPotential)) {
            const cname = potVal.CharId ? charName(potVal.CharId) : '?';
            forEachBuffParam(potVal, (_prefix, effId) => {
                if (!effId || effectTable.has(effId)) return;
                const label = jItemRoot[potKey]?.name ?? '?';
                const src   = cname && cname !== '?' ? `${cname} Potentials` : 'Potentials';
                effectTable.set(effId, { charName: cname, label, levelTypeData: -1, source: src });
            });
        }
    }

    // Word.json pass
    if (jWord && jWordLang) {
        for (const [, val] of Object.entries(jWord)) {
            const name = resolveLocKey(val, 'Title', jWordLang);
            if (name === '?') continue;
            forEachBuffParam(val, (_prefix, effId) => {
                if (!effId || effectTable.has(effId)) return;
                effectTable.set(effId, { charName: '?', label: 'Word: ' + name, levelTypeData: 0, source: 'Unknown' });
            });
        }
    }

    // Talent.json pass
    // One character has five talents. Talent.json stores each of them as a
    // GroupId = <charId><talentIndex>:
    //   Type 1 — the named passive: Title is the talent's name, ParamN the
    //            EffectValue/BuffValue/OnceAdditionalAttribute ids it grants.
    //   Type 2 — the ten upgrade nodes of that same talent (Sort 1..10, the
    //            ATK/DEF/HP/CritDMG rows the talent hands out), each with its
    //            own generic title ("ATK Enhancement", "Crit DMG Boost").
    // Both kinds are talent rows, so every effect id either kind references is
    // labelled "Talent <N>: <its own title>" and carries the group's index and
    // title. The Effect Impact tab folds the rows back together by that index
    // into one "Talent N: <group title>" entry per talent.
    if (jTalent && jTalentLang) {
        const talentGroups = new Map();   // GroupId -> { index, title }
        for (const tval of Object.values(jTalent)) {
            if (Number(tval.Type) !== 1) continue;   // the named entry owns the group title
            const gid = Number(tval.GroupId) || Math.floor((Number(tval.Id) || 0) / 100);
            const title = resolveLocKey(tval, 'Title', jTalentLang);
            if (title === '?') continue;
            talentGroups.set(gid, { index: gid % 100, title });
        }
        for (const tval of Object.values(jTalent)) {
            const ownTitle = resolveLocKey(tval, 'Title', jTalentLang);
            if (ownTitle === '?') continue;
            const gid = Number(tval.GroupId) || Math.floor((Number(tval.Id) || 0) / 100);
            const grp = talentGroups.get(gid);
            const charId = Math.trunc(gid / 100);
            const cname  = charName(charId);
            const index  = grp ? grp.index : gid % 100;
            const talentTitle = grp ? grp.title : ownTitle;
            const label  = `Talent ${index}: ${ownTitle}`;
            const addTalentTable = (_prefix, effId) => {
                if (!effId || effectTable.has(effId)) return;
                const src = cname && cname !== '?' ? `${cname} Talents` : 'Talents';
                effectTable.set(effId, {
                    charName: cname, label, levelTypeData: 0, source: src,
                    talentIndex: index, talentTitle,
                });
            };
            // EffectId holds the same ids EffectValue/Effect params do; some
            // groups carry them only here (no ParamN at all).
            for (const effId of (Array.isArray(tval.EffectId) ? tval.EffectId : [])) {
                addTalentTable(null, parseInt(effId, 10) || 0);
            }
            forEachBuffParam(tval, addTalentTable);
            forEachOnceAdditionalParam(tval, addTalentTable);
        }
    }

    // OnceAdditionalAttribute.json pass
    if (jOnceAttr) {
        for (const [oaKey, oaVal] of Object.entries(jOnceAttr)) {
            const configId = parseInt(oaKey, 10);
            // Level metadata fallback (no MainOrSupport on once-attr rows).
            if (configId && oaVal.levelTypeData != null) {
                effectLevelMetaFallback.set(configId, {
                    lt: oaVal.levelTypeData || 0,
                    ld: oaVal.LevelData || 0,
                });
            }
            // Potential linkage: same contract as the Effect.json loop —
            // LevelData points at the potential id whose levels drive this
            // once-attr row (e.g. Field Pull 13725001 → 513725, Shattering
            // Blow 13727001/2 → 513727). Must run before the
            // effectTable.has() skip: some rows (13353201) exist in BOTH
            // files, and without this their collected rows get no level
            // source → the ± buttons and pot-level changes never move them.
            if (configId && oaVal.levelTypeData != null
                && oaVal.LevelData >= 500000 && oaVal.LevelData < 600000) {
                const potId = Number(oaVal.LevelData);
                potentialEffectFamily.set(potId, Math.floor(configId / 1000) * 1000);
                effectIdPot.set(configId, potId);
                if (!potEffectIds.has(potId)) potEffectIds.set(potId, new Set());
                potEffectIds.get(potId).add(configId);
            }
            if (!configId || effectTable.has(configId)) continue;
            const charId = Math.trunc(configId / 100000);
            const cname  = charName(charId);
            let label = '?';
            for (let p = 1; ; ++p) {
                const paramKey = 'Param' + p;
                if (!(paramKey in oaVal)) break;
                const param = oaVal[paramKey];
                for (const prefix of ATTR_DICT_PREFIXES) {
                    const attrId = extractPrefixedId(param, prefix);
                    if (attrId) { label = 'AttrDict:' + attrId; break; }
                }
                if (label !== '?') break;
            }
            effectTable.set(configId, { charName: cname, label, levelTypeData: 0, source: 'Unknown' });
        }
    }

    // ScoreBossAbility.json pass
    if (jScoreBoss && jScoreBossLang) {
        const kSbaPrefixes = ['EffectValue,NoLevel,', 'BuffValue,NoLevel,'];
        for (const [, ability] of Object.entries(jScoreBoss)) {
            const abilityName = resolveLocKey(ability, 'Name', jScoreBossLang);
            if (abilityName === '?') continue;
            const label = 'Boss / ' + abilityName;
            for (let p = 1; p <= 10; ++p) {
                const paramKey = 'Param' + p;
                if (!(paramKey in ability)) continue;
                for (const prefix of kSbaPrefixes) {
                    const buffId = extractPrefixedId(ability[paramKey], prefix);
                    if (buffId && !effectTable.has(buffId))
                        effectTable.set(buffId, { charName: '?', label, levelTypeData: 0, source: 'Unknown' });
                }
            }
        }
    }

    // BossBlitz: effects from Effect.json starting with "63" → map to blitz.json names
    if (jBlitz && jEffect) {
        const blitzNameMap = new Map();
        for (const [, blitzEntry] of Object.entries(jBlitz)) {
            const id = parseInt(blitzEntry.id, 10);
            if (id) blitzNameMap.set(id, blitzEntry.name || '?');
        }
        for (const key of Object.keys(jEffect)) {
            if (!key.startsWith('63')) continue;
            const configId = parseInt(key, 10);
            const prefix = Math.floor(configId / 100) + 10;
            const name = blitzNameMap.get(prefix);
            effectTable.set(configId, { label: `Boss Blitz \\ ${name}`, source: 'Boss Blitz' });
        }
    }

    // Last-resort: 7-digit disc buff ID decode
    //   Digits 1-4: discId
    //   Digit 5:    0 = Melody, 1 = Harmony 1, 2 = Harmony 2
    //   Digits 6-7: ignored for naming
    // Label format: "<disc name>: Melody|Harmony N - <melody/harmony name>"
    //   Melody name comes from DiscIP.21<discId>.2, harmony name from
    //   SecondarySkill.<discId><N>01.1
    if (jItemLangRoot) {
        const tryDecodeDisc = (buffId) => {
            if (buffId < 1000000 || buffId > 9999999) return false;
            const discId   = Math.trunc(buffId / 1000);
            const digit5   = Math.trunc(buffId / 100) % 10;
            if (digit5 > 2) return false;
            const discName = jItemLangRoot[`Item.21${discId}.1`];
            if (!discName) return false;
            let label;
            if (digit5 === 0) {
                const melodyName = jDiscIP?.[`DiscIP.21${discId}.2`];
                label = melodyName
                    ? `${discName}: Melody - ${melodyName}`
                    : `${discName}: Melody`;
            } else {
                const harmonyNum  = digit5;
                const secSkillKey = `SecondarySkill.${discId}${digit5}01.1`;
                let harmonyName = jSecSkillLang?.[secSkillKey];
                if (harmonyName === 'None' || harmonyName === '?') harmonyName = undefined;
                label = harmonyName
                    ? `${discName}: Harmony ${harmonyNum} - ${harmonyName}`
                    : `${discName}: Harmony ${harmonyNum}`;
            }
            effectTable.set(buffId, { charName: '?', label, levelTypeData: -1, source: 'Discs' });
            return true;
        };
        // Pass A: patch unresolved
        for (const [id, val] of effectTable) { if (val.label === '?') tryDecodeDisc(id); }
        // Pass B: Effect.json IDs not yet in table
        if (jEffect) {
            for (const key of Object.keys(jEffect)) {
                const configId = parseInt(key, 10);
                if (!effectTable.has(configId)) tryDecodeDisc(configId);
            }
        }
        // Pass C: Buff.json IDs not yet in table
        if (jBuff) {
            for (const key of Object.keys(jBuff)) {
                const buffId = parseInt(key, 10);
                if (!effectTable.has(buffId)) tryDecodeDisc(buffId);
            }
        }
    }

    // Last-resort: 8-digit buff ID potential decode
    if (jItemLangRoot) {
        const tryDecode = (buffId) => {
            if (buffId < 10000000 || buffId > 99999999) return false;
            const charId = Math.trunc(buffId / 100000);
            const b      = Math.trunc(buffId / 10000) % 10;
            if (b > 5) return false;
            const potNumber = b !== 5
                ? Math.trunc(buffId / 1000) % 100
                : Math.trunc(buffId / 100)  % 100;
            const potNumStr = String(potNumber).padStart(2, '0');
            const langKey   = `Item.5${charId}${potNumStr}.1`;
            const potName   = jItemLangRoot[langKey];
            if (!potName) return false;
            const cname = charName(charId);
            const src   = cname && cname !== '?' ? `${cname} Potentials` : 'Potentials';
            effectTable.set(buffId, { charName: cname, label: potName, levelTypeData: -1, source: src });
            return true;
        };
        // Pass A: patch unresolved
        for (const [id, val] of effectTable) { if (val.label === '?') tryDecode(id); }
        // Pass B: Effect.json IDs not yet in table
        if (jEffect) {
            for (const key of Object.keys(jEffect)) {
                const configId = parseInt(key, 10);
                if (!effectTable.has(configId)) tryDecode(configId);
            }
        }
        // Pass C: Buff.json IDs not yet in table
        if (jBuff) {
            for (const key of Object.keys(jBuff)) {
                const buffId = parseInt(key, 10);
                if (!effectTable.has(buffId)) tryDecode(buffId);
            }
        }
    }

    // Hardcoded effects
    const hardcoded = [
        [990050010, 'Enemy', 'Defense Broken'],
        [990050011, 'Enemy', 'Defense Broken'],
        [990050012, 'Enemy', 'Defense Broken'],
        [13295011,  'Minova', 'Astral Hex'],
        [15503011,  'Shia', 'Moongaze Stacks'],
        [13900003,  'Allie', 'Quick Sweep'],
        // Firstlight Noya (162) normal-attack additional attribute. Source is
        // the skill that grants it (Skill.json 16210000 Param6/7), so the
        // Effect Impact groups it under Noya's skill rows instead of
        // 'Unknown' (enrichAttrDictList / dcCollectAttrFixEffects copy the
        // effectTable source onto the Attr Dict row).
        [16290001,  'Firstlight Noya', 'Honed Sword Art', 3, 'Firstlight Noya Skills'],
        // Kaede (121) shared Support Potential stacking buff (Word.json 4061).
        [12121001,  'Kaede', 'Whirlblade', -1, 'Kaede Potentials'],
    ];
    for (const [id, cname, label, ldt, src] of hardcoded)
        effectTable.set(id, { charName: cname, label, levelTypeData: ldt ?? -1, source: src ?? 'Unknown' });

    // BuffValue.json fallback: for any buff still unnamed, inherit the label
    // and source of its first already-resolved child Effect (e.g. Flora's
    // Support Skill Flutter Flare buff 12693015 -> Effect 12693005, where
    // Skill.json references the Effect ID rather than the Buff ID).
    if (jBuffValue) {
        for (const [bvKey, bvVal] of Object.entries(jBuffValue)) {
            const bvId = parseInt(bvKey, 10);
            if (!bvId || effectTable.has(bvId) || !bvVal?.Effects) continue;
            for (const effId of bvVal.Effects) {
                const ei = effectTable.get(effId);
                if (!ei || !ei.label || ei.label === '?') continue;
                const entry = {
                    charName: ei.charName ?? '?',
                    label: ei.label,
                    levelTypeData: -1,
                    source: ei.source ?? 'Unknown',
                };
                if (ei.talentIndex != null) entry.talentIndex = ei.talentIndex;
                if (ei.talentTitle != null) entry.talentTitle = ei.talentTitle;
                effectTable.set(bvId, entry);
                break;
            }
        }
    }

    // Buff → primary stat: BuffValue.json lists the effect configIds a buff
    // applies; take the first one whose EffectValue entry carries an attr
    // (effectTypeHasAttr). Runs after buildEffectValueTable (initTables), so the
    // value table is already populated. Used by the Analytics pick list only.
    buffAttrTypeTable.clear();
    if (jBuffValue) {
        for (const [bvKey, bvVal] of Object.entries(jBuffValue)) {
            const bvId = parseInt(bvKey, 10);
            if (!bvId || !bvVal) continue;
            for (const effId of (bvVal.Effects || [])) {
                const ev = effectValueTable.get(Number(effId));
                if (ev && ev.attrType != null) { buffAttrTypeTable.set(bvId, ev.attrType); break; }
            }
        }
    }
}

// ─── buildEffectValueTable ────────────────────────────────────────────────────

function buildEffectValueTable(jEffectValue) {
    effectValueTable.clear();
    if (!jEffectValue) return;
    for (const [key, ev] of Object.entries(jEffectValue)) {
        const configId = parseInt(key, 10);
        if (!configId) continue;
        const et = ev.EffectType != null ? parseInt(ev.EffectType, 10) : null;
        const entry = { effectType: et };
        if (et != null && effectTypeHasAttr(et)) {
            entry.attrType = ev.EffectTypeFirstSubtype != null ? parseInt(ev.EffectTypeFirstSubtype, 10) : null;
            entry.subType  = ev.EffectTypeSecondSubtype != null ? parseInt(ev.EffectTypeSecondSubtype, 10) : null;
            entry.value    = ev.EffectTypeParam1 != null && ev.EffectTypeParam1 !== '' ? parseFloat(ev.EffectTypeParam1) : null;
            // Conversion params (only present on conversion-type effects, e.g.
            // Allie 513908 Wide Blade Arc 139080x1): Param4 = the source-attr
            // step, Param5 = the value threshold subtracted before scaling,
            // Param6 = the converted-stat cap. Plain numbers, null when
            // absent — structured-clone-safe for the table cache.
            entry.step     = ev.EffectTypeParam4 != null && ev.EffectTypeParam4 !== '' ? parseFloat(ev.EffectTypeParam4) : null;
            entry.threshold = ev.EffectTypeParam5 != null && ev.EffectTypeParam5 !== '' ? parseFloat(ev.EffectTypeParam5) : null;
            entry.cap      = ev.EffectTypeParam6 != null && ev.EffectTypeParam6 !== '' ? parseFloat(ev.EffectTypeParam6) : null;
        }
        effectValueTable.set(configId, entry);
    }
}

// ─── buildOnceAttrValueTable ──────────────────────────────────────────────────

function buildOnceAttrValueTable(jOnceAttrValue) {
    onceAttrValueTable.clear();
    if (!jOnceAttrValue) return;
    for (const [key, oa] of Object.entries(jOnceAttrValue)) {
        const vcId = parseInt(key, 10);
        if (!vcId) continue;
        const slots = [];
        for (let n = 1; n <= 3; n++) {
            const attrType = oa[`AttributeType${n}`];
            const paramType = oa[`ParameterType${n}`];
            const rawVal   = oa[`Value${n}`];
            if (!attrType && !paramType && !rawVal) continue;
            const at = attrType != null ? parseInt(attrType, 10) : null;
            const pt = paramType != null ? parseInt(paramType, 10) : null;
            const vv = rawVal != null ? rawVal / 10000 : null;
            if (!at && !pt) continue;          // truly empty slot
            slots.push({ slotNum: n, attrType: at, subType: pt, value: vv });
        }
        if (slots.length) onceAttrValueTable.set(vcId, slots);
    }
}

// ─── buildSkillTable ──────────────────────────────────────────────────────────

// skillId -> { charId, role } for the character's own skills — the deployment
// role evidence used to resolve the shared ActionKey-B slot when a log has no
// record log (see dcSharedRoleSlot in dmgCalc.calc.js): a cast/hit of the
// char's `skill` (SkillId, e.g. Tilia 10731000) proves MAIN deployment,
// `supportSkill` (AssistSkillId, 10732000) proves SUPPORT deployment — the
// boot binding is PlayerAdventureActor_SetSkillBind (decompiled.c:4320783):
// B←SkillId when !isAssist, B←AssistSkillId when isAssist.
const skillRoleOwner = new Map();

function buildSkillTable(jChar, jSkill, jSkillLang) {
    skillTable.clear();
    skillRoleOwner.clear();

    const kSkillTypes = ['normalAtk', 'skill', 'supportSkill', 'ultimate'];

    // Role evidence map from the character's own skill ids
    for (const [, cval] of Object.entries(jChar)) {
        const cid = parseInt(cval.id, 10);
        if (!cid) continue;
        if (cval.skill?.id)        skillRoleOwner.set(cval.skill.id,        { charId: cid, role: 2 });
        if (cval.supportSkill?.id) skillRoleOwner.set(cval.supportSkill.id, { charId: cid, role: 3 });
    }

    // Case 1: character skills from character.json
    for (const [, cval] of Object.entries(jChar)) {
        if (!cval.name) continue;
        for (const stype of kSkillTypes) {
            const sval = cval[stype];
            if (!sval?.id || !sval.name) continue;
            skillTable.set(sval.id, {
                ownerName: cval.name, skillType: stype,
                skillName: sval.name, fcPath: '',
            });
        }
    }

    // Case 2: fallback from Skill.json
    for (const [skey, sval] of Object.entries(jSkill)) {
        const skillId = parseInt(skey, 10);
        if (skillTable.has(skillId)) continue;
        const fcPath = sval.FCPath ?? '';
        let name = resolveLocKey(sval, 'Title', jSkillLang);
        if (name === '?') name = '';
        if (!name && fcPath) {
            name = (fcPath.split('.').pop() || '').replace(/_/g, ' ').trim();
            name = name.replace(/^SkillScript /, '');
        }
        const ownerId = parseInt(skillId.toString().slice(0,3));
        skillTable.set(skillId, { ownerName: actorNameMap.get(ownerId) ?? String(ownerId), skillType: '', skillName: name, fcPath });
    }
}

// ─── Emblem line catalog (Record tab's emblem editor) ───────────────────────// One line per thing an emblem slot can offer, with every roll tier as an
// entry — the same model Nebula-Record-Builder's buildEmblemGroups produces:
//   * Emblem 70  — 3 stat slots: ATK/DEF/HP flat or %, crit rate/resist/dmg,
//                  element dmg/pen, AA/Skill/Ult dmg, everyday stats …
//   * Emblem 80  — stat slots + a skill-levelup affix (+1/+2/+3 to one slot)
//   * Emblem 90  — stat slots + a potential-levelup affix (+1/+2/+3 to one of
//                  the character's levellable potentials)
// Potential affix lines are per character (the potential must belong to that
// character), so the catalog takes character.json to resolve names.
// `entries` are the CharGemAttrValue rows of that line, sorted by roll tier.
function buildEmblemLineCatalog() {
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
            // "Max Hp" (flat) and "Max Hp %" (the percent roll the game
            // serializes as an Effect id) are two different lines — keep the
            // names distinguishable in the emblem editor's stat select.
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
            // potential ids are per character: 500000 + charId*100 + idx
            line.name = `Potential ${String(idx).padStart(2, '0')}`;
        }
    }
    // Per-character potential names on the Emblem-90 affix lines are resolved
    // lazily by emblemLineName() (the catalog is shared by all characters).
}

// The catalog line a logged CharGemAttrValue row belongs to (null for rows the
// catalog doesn't model). Used to seed the Record tab's emblem editor from the
// gems the record logged.
function emblemLineOfEntry(gv) {
    if (!gv) return null;
    const slot = emblemSlotOfTypeId(gv.typeId);
    const key = emblemLineKeyOf(gv);
    if (!slot || !key) return null;
    return emblemLinesBySlot.get(slot)?.get(key) || null;
}

// Label of one roll tier inside a line: "+2" for the skill / potential levelup
// affixes (they add levels), a percentage for the fractional stat lines (crit
// rate, elem dmg, …) and the plain number for flat ATK / DEF / Max Hp.
function emblemEntryLabel(line, entry) {
    if (!entry) return '';
    if (line && (line.kinds === 7 || line.kinds === 99)) return `+${entry.value}`;
    const v = entry.value;
    if (v == null || !Number.isFinite(v)) return '—';
    if (Math.abs(v) < 1) {
        const pct = v * 100;
        return `${Math.abs(pct) < 10 ? +pct.toFixed(2) : +pct.toFixed(1)}%`;
    }
    return String(v);
}

// Drop the memoized emblem rows of a record after its gems were edited, and
// re-stamp the cached effect lists of hits already parsed with them — hits hold
// their own copy of AttackerRecord.effects (built at enrich time), so clearing
// only the cache would leave every parsed hit on the old emblems.
function invalidateRecordEmblemRows(rec) {
    if (!rec) return;
    delete rec._emblemRows;
    if (typeof window.dcInvalidateRecordSig === 'function') window.dcInvalidateRecordSig(rec);
}
window.dcInvalidateRecordEmblemRows = invalidateRecordEmblemRows;

// Display name of an emblem line for one character (potential affix lines are
// named after the character's potential, e.g. "Emblem 90 : Greed Gunfire").
function emblemLineName(line, charId) {
    if (!line) return '';
    if (line.kinds === 99) {
        const potId = 500000 + Number(charId) * 100 + Number(line.potIdx);
        return potentialNameById.get(potId) || line.name;
    }
    return line.name;
}

// Emblem lines one char's slot offers, ordered like Nebula: potential affix
// lines by potential group (1 → 2 → 3), stat lines after them, levelup lines
// last. Only lines the character can actually use are returned:
//   * element-typed stat lines (17-28) only for the character's own element
//   * Emblem 90's potential affix lines only for the potentials the build
//     carries (the record's own `pots` list)
// `rec` is the record being edited (defaults to the active Origin event) — the
// Record tab can render a record other than the live one (multi-battle logs).
function emblemLinesForChar(charId, slot, rec) {
    const byKey = emblemLinesBySlot.get(slot);
    if (!byKey) return [];
    const meta = charMeta.get(Number(charId));
    const element = meta?.element || null;
    // Element order as the game numbers the attributes: 17-22 = Aqua, Ignis,
    // Terra, Ventus, Lux, Umbra (same order for the 23-28 Pen family), matching
    // ATTR_NAMES / dataLoader's elementTypeNames. Terra is 19 (not 20) — the
    // order here must follow the attribute ids, not character.json's listing.
    const ELEMENTS = ['Aqua', 'Ignis', 'Terra', 'Ventus', 'Lux', 'Umbra'];
    const elIdx = element ? ELEMENTS.indexOf(element) : -1;
    const src = rec || getOriginRecord();
    const ch = (src?.chars || []).find(c => String(c.charId) === String(charId));
    const potIds = new Set((ch?.pots || []).map(p => Number(p[0])));
    const out = [];
    for (const line of byKey.values()) {
        if (line.kinds === 12) {
            // element Dmg / Pen lines only exist for the character's own
            // element (Ignis Dmg, Ignis Pen, …)
            const a = line.attrType;
            if (a >= 17 && a <= 22 && elIdx >= 0 && a - 17 !== elIdx) continue;
            if (a >= 23 && a <= 28 && elIdx >= 0 && a - 23 !== elIdx) continue;
        } else if (line.kinds === 99) {
            const potId = 500000 + Number(charId) * 100 + Number(line.potIdx);
            // Emblem 90's potential affix can only raise a potential the build
            // actually carries — the record's own `pots` list (the same
            // tbPotentials the game rolls from), nothing else is offered.
            if (!potIds.has(potId)) continue;
            if (!dcPotLevelable(potId)) continue;   // level-1 potentials can't take +lv
        }
        out.push(line);
    }
    // Sort: potential affixes by potential index, then name (stat lines),
    // levelup affixes last.
    const kindRank = (l) => (l.kinds === 99 ? 0 : l.kinds === 12 || l.kinds === 37 ? 1 : 2);
    out.sort((a, b) => kindRank(a) - kindRank(b)
        || (a.potIdx ?? 0) - (b.potIdx ?? 0)
        || String(a.name).localeCompare(String(b.name)));
    return out;
}

// ─── Character base-stat ladder (character.json `stat`) ────────────────────
// charId -> [{ l, atk, hp }] in ladder order. The ladder's index IS the upgrade
// axis: segments [10,11,11,11,11,11,11,11,12] = upgrade tiers 0..8 (the
// boundary levels repeat with ~×1.2 stats, e.g. Lv 10: 358 → 430 —
// Attribute.json GroupId <charId>, Id = <charId><UU><LLL>). Atk feeds the
// damage formula for ATK-based hits; HP feeds it for hits whose
// HitDamage.DamageBonusType is MAXHP (3) — currently 162's whole kit.
function buildCharStatLadder(jChar) {
    charStatLadder.clear();
    charMeta.clear();
    if (!jChar) return;
    for (const [, cval] of Object.entries(jChar)) {
        const cid = parseInt(cval.id ?? cval.Id, 10);
        if (cid) {
            const p = cval.potential;
            const potIds = key => (p && Array.isArray(p[key]))
                ? p[key].map(x => Number(x && x.id)).filter(Boolean) : [];
            const potLayout = p ? {
                m:  potIds('mainCore'),
                mn: potIds('mainNormal'),
                s:  potIds('supportCore'),
                sn: potIds('supportNormal'),
                c:  potIds('common'),
            } : null;
            charMeta.set(cid, {
                name: cval.name || null,
                element: cval.element || null,
                star: Number(cval.star) || 0,
                klass: cval.class || null,
                potLayout,
            });
        }
        const stats = cval.stat;
        if (!cid || !Array.isArray(stats) || !stats.length) continue;
        const ladder = [];
        for (const s of stats) {
            const atk = Number(s.ATK);
            if (!Number.isFinite(atk)) continue;
            ladder.push({ l: Number(s.Level) || 0, atk, hp: Number(s.HP) });
        }
        if (ladder.length > 1) charStatLadder.set(cid, ladder);
    }
}

// The attr row an effect resolves to, as the damage calc sees it:
//   ATTR_FIX / HITTED_ADDITIONAL_ATTR_FIX (and the rest of the ATTR family)
//   carry attrType/subType/value themselves;
//   ADDBUFF (6) applies a BuffValue whose first ATTR effect is the real row —
//   that inner effect id is what the calc keys on, so return it as `id`.
// Returns null when the chain carries no attr at all (nothing to override).
function discEffectStat(effId, jEffectValue, jBuffValue) {
    if (!effId) return null;
    const ev = jEffectValue?.[String(effId)];
    if (!ev) return null;
    const et = parseInt(ev.EffectType, 10) || 0;
    if (effectTypeHasAttr(et)) {
        const attrType = ev.EffectTypeFirstSubtype != null ? parseInt(ev.EffectTypeFirstSubtype, 10) : null;
        if (attrType == null) return null;
        return {
            id: Number(effId),
            attrType,
            subType: ev.EffectTypeSecondSubtype != null ? parseInt(ev.EffectTypeSecondSubtype, 10) : 1,
            value: ev.EffectTypeParam1 != null && ev.EffectTypeParam1 !== '' ? parseFloat(ev.EffectTypeParam1) : null,
        };
    }
    if (et === 6) {
        const bv = jBuffValue?.[String(ev.EffectTypeParam1)];
        for (const inner of (bv?.Effects || [])) {
            const s = discEffectStat(inner, jEffectValue, jBuffValue);
            if (s) return s;
        }
    }
    return null;
}

function buildDiscEditorTables(jDisc, jMainSkill, jSecondarySkill, jDiscExtraAttr, jAttribute, jSecSkillLang, jMainSkillLang, jEffectValue, jBuffValue) {
    discMelodyById.clear();
    discHarmonyById.clear();
    harmonyLayerByGroup.clear();
    discStarAtkByGroup.clear();
    discBaseStatByGroup.clear();
    discInfoById.clear();
    discPartByEffectId.clear();

    const melodyByGroup = new Map();
    if (jMainSkill) {
        for (const [, row] of Object.entries(jMainSkill)) {
            const gid = parseInt(row.GroupId, 10);
            const lvl = Number(row.Level) || 0;
            if (!gid || !lvl) continue;
            if (!melodyByGroup.has(gid)) melodyByGroup.set(gid, []);
            const nParam = [1, 2, 3, 4, 5, 6, 7]
                .filter(k => row[`Param${k}`] != null && row[`Param${k}`] !== '').length;
            // The melody's effects are keyed <groupId*1000 + 10*k + level> — one
            // per Param (e.g. 4061001 Skill Dmg / 4061011 / 4061021 for level 1).
            // Most rows carry no EffectId at all, so the ids are built from that
            // layout and resolved; the row's own EffectId list is folded in too.
            const effIds = [];
            for (let k = 0; k < Math.max(1, nParam); k++) {
                const id = gid * 1000 + k * 10 + lvl;
                if (!effIds.includes(id)) effIds.push(id);
            }
            for (const id of (row.EffectId || []).map(Number)) if (id && !effIds.includes(id)) effIds.push(id);
            const stats = effIds.map(id => discEffectStat(id, jEffectValue, jBuffValue)).filter(Boolean);
            melodyByGroup.get(gid).push({
                level: lvl,
                skillId: parseInt(row.Id, 10) || null,
                effectIds: effIds,
                stats,
                params: ['Param1', 'Param2', 'Param3', 'Param4', 'Param5', 'Param6', 'Param7']
                    .map(k => row[k]).filter(v => v != null && v !== ''),
                name: jMainSkillLang?.[row.Name] || null,
                stat: stats[0] || null,
            });
        }
        for (const levels of melodyByGroup.values()) levels.sort((a, b) => a.level - b.level);
    }

    if (jSecondarySkill) {
        for (const [, row] of Object.entries(jSecondarySkill)) {
            const gid = parseInt(row.GroupId, 10);
            const lvl = Number(row.Level) || 0;
            if (!gid || !lvl) continue;
            let need = {};
            try { need = JSON.parse(row.NeedSubNoteSkills || '{}') || {}; } catch (e) { need = {}; }
            const needById = {};
            for (const [k, v] of Object.entries(need)) {
                const nid = parseInt(k, 10);
                if (nid) needById[nid] = parseInt(v, 10) || 0;
            }
            if (!harmonyLayerByGroup.has(gid)) harmonyLayerByGroup.set(gid, []);
            // A harmony layer applies one effect per Param: the layer id itself
            // (Param1) and `<id>+10` for each further Param — e.g. 4061102
            // "Skill Dmg 8%" plus 4061112 "Mark DMG 6%" (Param2). All of them
            // move with the layer, so all of them are tracked.
            const nParam = [1, 2, 3, 4, 5, 6, 7]
                .filter(k => row[`Param${k}`] != null && row[`Param${k}`] !== '').length;
            const layerId = parseInt(row.Id, 10) || null;
            const cand = layerId ? Array.from({ length: Math.max(1, nParam) }, (_, k) => layerId + k * 10) : [];
            for (const id of (row.EffectId || []).map(Number)) if (id && !cand.includes(id)) cand.push(id);
            const stats = cand.map(id => discEffectStat(id, jEffectValue, jBuffValue)).filter(Boolean);
            harmonyLayerByGroup.get(gid).push({
                level: lvl,
                id: layerId,
                effectIds: (row.EffectId || []).map(Number).filter(Boolean),
                need: needById,
                name: jSecSkillLang?.[row.Name] || null,
                stats,
                stat: stats[0] || null,
            });
        }
        for (const layers of harmonyLayerByGroup.values()) layers.sort((a, b) => a.level - b.level);
    }

    if (jDisc) {
        for (const [, d] of Object.entries(jDisc)) {
            const discId = parseInt(d.Id, 10);
            if (!discId) continue;
            const melodyGroup = parseInt(d.MainSkillGroupId, 10);
            const levels = melodyGroup ? (melodyByGroup.get(melodyGroup) || []) : [];
            if (levels.length) discMelodyById.set(discId, { groupId: melodyGroup, levels });
            const groups = [parseInt(d.SecondarySkillGroupId1, 10) || null,
                parseInt(d.SecondarySkillGroupId2, 10) || null];
            if (groups[0] || groups[1]) discHarmonyById.set(discId, groups);
            discInfoById.set(discId, {
                mainSkillGroupId: melodyGroup || null,
                secondaryGroupIds: groups,
                subNoteSkillGroupId: parseInt(d.SubNoteSkillGroupId, 10) || null,
                attrBaseGroupId: parseInt(d.AttrBaseGroupId, 10) || null,
                attrExtraGroupId: parseInt(d.AttrExtraGroupId, 10) || null,
            });
            // Reverse index for the UIs: every effect id a disc's melody level or
            // harmony layer resolves to says which disc/part it belongs to, so the
            // sidebar and Effect Impact can label it and step the same state the
            // Record tab's steppers drive.
            for (const lv of levels) {
                const ids = [...(lv.effectIds || []), ...((lv.stats || []).map(s => s.id))];
                for (const effId of ids) {
                    if (effId && !discPartByEffectId.has(effId)) discPartByEffectId.set(effId, { discId, part: 'copies', slot: 0 });
                }
            }
            groups.forEach((gid, gi) => {
                if (!gid) return;
                for (const layer of (harmonyLayerByGroup.get(gid) || [])) {
                    const ids = [layer.id, ...(layer.effectIds || []), ...((layer.stats || []).map(s => s.id))].filter(Boolean);
                    for (const effId of ids) {
                        if (!discPartByEffectId.has(effId)) discPartByEffectId.set(effId, { discId, part: 'harmony', slot: gi + 1 });
                    }
                }
            });
        }
    }

    if (jDiscExtraAttr) {
        for (const [, row] of Object.entries(jDiscExtraAttr)) {
            const gid = parseInt(row.GroupId, 10);
            const star = Number(row.Break) || 0;
            if (!gid || !star) continue;
            if (!discStarAtkByGroup.has(gid)) discStarAtkByGroup.set(gid, {});
            discStarAtkByGroup.get(gid)[star] = Number(row.Atk) || 0;
        }
    }

    if (jAttribute) {
        for (const [, row] of Object.entries(jAttribute)) {
            const gid = parseInt(row.GroupId, 10);
            if (!gid) continue;
            if (!discBaseStatByGroup.has(gid)) discBaseStatByGroup.set(gid, []);
            discBaseStatByGroup.get(gid).push({
                break: Number(row.Break) || 0,
                lvl: Number(row.lvl) || 0,
                row,
            });
        }
    }
}

// Melody effect id for a Crescendo star (level = star + 1), or null when the
// disc's melody ladder has no such level.
function discMelodyEffectFor(discId, copies) {
    const m = discMelodyById.get(Number(discId));
    if (!m) return null;
    const level = Math.max(1, Math.min(Number(copies) || 1, m.levels.length));
    const row = m.levels[level - 1];
    return (row && row.effectIds.length) ? row.effectIds[0] : null;
}

// Flat Atk a disc's Crescendo star adds (DiscExtraAttribute).
function discStarAtkFor(discId, star) {
    const d = (typeof discInfoById !== 'undefined') && discInfoById.get(Number(discId));
    const gid = d && d.attrExtraGroupId;
    if (!gid) return 0;
    const tbl = discStarAtkByGroup.get(gid);
    return (tbl && tbl[Number(star) || 0]) || 0;
}

// Which (Crescendo star, tier-up phase, level) a logged disc was at, from the
// stat row the record carries: Attribute[baseGroup, Break=phase, lvl] +
// DiscExtraAttribute[extraGroup, star]. Atk is the only stat the star moves, so
// a candidate must match every other logged stat exactly and its base Atk plus
// the star's flat Atk must equal the logged Atk. Returns null when the disc is
// not in the tables or nothing matches.
function discInferBuild(discId, attrs) {
    const d = (typeof discInfoById !== 'undefined') && discInfoById.get(Number(discId));
    if (!d || !attrs) return null;
    const rows = discBaseStatByGroup.get(d.attrBaseGroupId) || [];
    const starTbl = discStarAtkByGroup.get(d.attrExtraGroupId) || {};
    const loggedAtk = attrs.Atk;
    for (const cand of rows) {
        let ok = true;
        for (const [k, v] of Object.entries(attrs)) {
            if (k === 'Atk') continue;
            if ((cand.row[k] || 0) !== v) { ok = false; break; }
        }
        if (!ok) continue;
        const baseAtk = cand.row.Atk || 0;
        if (loggedAtk == null || baseAtk === loggedAtk) {
            return { phase: cand.break, level: cand.lvl, star: 0, baseAtk, row: cand.row };
        }
        for (const [star, extra] of Object.entries(starTbl)) {
            if (baseAtk + extra === loggedAtk) {
                return { phase: cand.break, level: cand.lvl, star: Number(star), baseAtk, row: cand.row };
            }
        }
    }
    return null;
}


// ─── Built-table cache (IndexedDB) ───────────────────────────────────────
// All module-level Maps initTables populates. Values are plain objects /
// strings / Sets — structured-clone-safe, and no map references another.
// (potEffectIds holds Sets; structured clone preserves them.)
// The snapshot is keyed on BOTH inputs the tables derive from, so it can
// never go stale — no manual version to bump:
//   - datamine side: the per-file ETags the server sends (content hashes —
//     log_viewer.cpp ComputeETag). initTables revalidates every file on every
//     load, but `Cache-Control: no-cache` makes unchanged files answer 304
//     with no body, so the check is cheap; bodies are only parsed when
//     something actually changed.
//   - code side: a hash over the table-building functions' source — any edit
//     to the build logic or the hardcoded entries changes the key and forces
//     one rebuild + re-snapshot.
const EC_DATA_IDB = 'stella-table-cache';
const EC_DATA_TABLES = [
    actorNameMap, hitTable, effectTable, effectValueTable, onceAttrValueTable,
    buffAttrTypeTable,
    effectLevelMetaFallback, effectMainOrSupport, hitLadderFallback, skillTable,
    discLangNames, discBonusNotesById, subNoteNamesById, subNoteEffectIdByNote,
    discInfoById, discMelodyById, discHarmonyById, harmonyLayerByGroup,
    discStarAtkByGroup, discBaseStatByGroup, discPartByEffectId,
    gemAttrValueById, gemAttrValueByEffectId, potentialById, potentialEffectFamily, effectIdPot,
    potEffectIds, potentialNameById, skillRoleOwner, charStatLadder, charMeta,
];

function ecHashStr(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16);
}

function ecCodeHash() {
    return ecHashStr([
        forEachParam, buildEffectValueTable, buildOnceAttrValueTable, buildActorNameMap,
        buildHitTable, buildEffectTable, buildSkillTable, buildCharStatLadder,
        buildEmblemLineCatalog, ecSnapshotRestore, initTables, buildDiscEditorTables,
    ].map(f => f.toString()).join('\n'));
}

function ecIdbOpen() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(EC_DATA_IDB, 1);
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv'); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function ecSnapshotGet() {
    const db = await ecIdbOpen();
    const data = await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readonly');
        const req = tx.objectStore('kv').get('snapshot');
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
    });
    db.close();
    return data;
}

function ecSnapshotValid(snap, codeHash, etags) {
    if (!snap || snap.codeHash !== codeHash) return false;
    if (!Array.isArray(snap.tables) || snap.tables.length !== EC_DATA_TABLES.length) return false;
    if (!Array.isArray(snap.etags) || snap.etags.length !== etags.length) return false;
    return snap.etags.every((e, i) => e != null && e === etags[i]);
}

function ecSnapshotRestore(snap) {
    for (let i = 0; i < EC_DATA_TABLES.length; i++) {
        const map = EC_DATA_TABLES[i];
        map.clear();
        for (const [k, v] of snap.tables[i]) map.set(k, v);
    }
    // Derived catalogs aren't snapshot themselves — rebuild them from the
    // restored tables (the emblem editor's line list).
    buildEmblemLineCatalog();
    console.log('[tableResolver] built tables restored from cache (' +
        snap.tables.reduce((s, m) => s + m.length, 0) + ' entries) — datamine unchanged (ETags match)');
}

async function ecSnapshotPut(codeHash, etags) {
    const data = {
        codeHash,
        etags,
        tables: EC_DATA_TABLES.map(m => Array.from(m.entries())),
    };
    const db = await ecIdbOpen();
    await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readwrite');
        const store = tx.objectStore('kv');
        store.put(data, 'snapshot');
        // Purge snapshots written by the old manual-version scheme.
        try {
            const keyReq = store.getAllKeys();
            keyReq.onsuccess = () => {
                for (const k of (keyReq.result || [])) {
                    if (typeof k === 'string' && k.indexOf('tables-v') === 0) store.delete(k);
                }
            };
        } catch (e) { /* getAllKeys unsupported → skip purge */ }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
    db.close();
}

// ─── Public init ─────────────────────────────────────────────────────────
async function initTables() {
    // NOTE: the data root is fixed to the DLL server's API prefix (_dataRoot);
    // callers pass no argument (the old dataRoot parameter was never used).
    const bin  = `${_dataRoot}EN/bin/`;
    const lang = `${_dataRoot}EN/language/en_US/`;

    // [url, tag] pairs, in the fixed order the destructuring below expects.
    const URLS = [
        [`${_dataRoot}character.json`,               'char'],
        [`${bin}HitDamage.json`,                     'hit'],
        [`${bin}Skill.json`,                         'skill'],
        [`${lang}Skill.json`,                        'skillLang'],
        [`${_dataRoot}item.json`,                    'itemRoot'],
        [`${bin}Effect.json`,                        'effect'],
        [`${bin}Item.json`,                          'item'],
        [`${lang}Item.json`,                         'itemLang'],
        [`${bin}SubNoteSkill.json`,                  'subNote'],
        [`${lang}SubNoteSkill.json`,                 'subNoteLang'],
        [`${bin}AffinityLevel.json`,                 'affinity'],
        [`${bin}EffectValue.json`,                   'effectValue'],
        [`${bin}TravelerDuelChallengeAffix.json`,    'affix'],
        [`${lang}TravelerDuelChallengeAffix.json`,   'affixLang'],
        [`${bin}Buff.json`,                          'buff'],
        [`${bin}BuffValue.json`,                     'buffValue'],
        [`${bin}Word.json`,                          'word'],
        [`${lang}Word.json`,                         'wordLang'],
        [`${bin}Talent.json`,                        'talent'],
        [`${lang}Talent.json`,                       'talentLang'],
        [`${bin}OnceAdditionalAttribute.json`,       'onceAttr'],
        [`${bin}OnceAdditionalAttributeValue.json`,  'onceAttrValue'],
        [`${bin}ScoreBossAbility.json`,              'scoreBoss'],
        [`${lang}ScoreBossAbility.json`,             'scoreBossLang'],
        [`${bin}Potential.json`,                     'potential'],
        [`${bin}MonsterSkin.json`,                   'monsterSkin'],
        [`${lang}SecondarySkill.json`,               'secSkillLang'],
        [`${bin}SecondarySkill.json`,                'secondarySkill'],
        [`${bin}MainSkill.json`,                     'mainSkill'],
        [`${bin}DiscExtraAttribute.json`,            'discExtraAttr'],
        [`${bin}Attribute.json`,                     'attribute'],
        [`${_dataRoot}blitz.json`,                   'blitz'],
        [`${lang}DiscIP.json`,                       'discIP'],
        [`${bin}CharGemAttrValue.json`,              'gemAttrValue'],
        [`${bin}Disc.json`,                          'disc'],
        [`${bin}SubNoteSkillPromoteGroup.json`,      'subNotePromote'],
        [`${bin}MonsterManual.json`,                 'monsterManual'],
        [`${lang}MonsterManual.json`,                'monsterManualLang'],
    ];

    const codeHash = ecCodeHash();
    let snapshot = null;
    if (typeof indexedDB !== 'undefined' && indexedDB) {
        try { snapshot = await ecSnapshotGet(); }
        catch (e) { /* cache unavailable → fetch + build as before */ }
    }

    // Fetch all files in parallel. Unchanged files answer 304 with no body
    // (server ETags + `Cache-Control: no-cache`), so this is cheap — bodies
    // are only parsed below when the snapshot can't be reused.
    const responses = await Promise.all(URLS.map(([url]) => fetch(url).catch(() => null)));
    const etags = responses.map(r => {
        try { return r ? r.headers.get('ETag') : null; }
        catch (e) { return null; }
    });

    if (ecSnapshotValid(snapshot, codeHash, etags)) {
        ecSnapshotRestore(snapshot);
        return;
    }

    // Load all files in parallel
    const [
        jChar, jHit, jSkill, jSkillLang, jItemRoot,
        jEffect, jItem, jItemLang, jSubNote, jSubNoteLang,
        jAffinityLevel, jEffectValue, jAffix, jAffixLang,
        jBuff, jBuffValue, jWord, jWordLang, jTalent, jTalentLang,
        jOnceAttr, jOnceAttrValue, jScoreBoss, jScoreBossLang,
        jPotential, jMonsterSkin, jSecSkillLang, jSecondarySkill, jMainSkill,
        jDiscExtraAttr, jAttribute, jBlitz, jDiscIP,
        jGemAttrValue, jDisc, jSubNotePromote, jMonsterManual, jMonsterManualLang,
    ] = await Promise.all(responses.map((res, i) => parseJsonResponse(res, URLS[i][0], URLS[i][1])));

    // lang/Item.json doubles as the item-language map used by disc/potential decoding
    const jItemLangRoot = jItemLang;

    // Cache disc display names for the origin-record rows. Both key styles:
    // "Item.<discId>.1" (raw ids from the record) and "Item.21<discId>.1".
    discLangNames.clear();
    if (jItemLangRoot) {
        for (const k in jItemLangRoot) {
            const m = /^Item\.(\d+)\.1$/.exec(k);
            if (!m || typeof jItemLangRoot[k] !== 'string') continue;
            const digits = m[1];
            if (!discLangNames.has(digits)) discLangNames.set(digits, jItemLangRoot[k]);
            // 8-digit item tids carry the "21" disc prefix — also index the raw id
            if (digits.length === 8 && digits.startsWith('21') && !discLangNames.has(digits.slice(2)))
                discLangNames.set(digits.slice(2), jItemLangRoot[k]);
        }
    }

    // Support-disc bonus notes: Disc.json SubNoteSkillGroupId → the
    // SubNoteSkillPromoteGroup entry with the highest Phase → its
    // SubNoteSkills JSON ("{"90013":7,...}" — note id → granted count).
    discBonusNotesById.clear();
    if (jDisc && jSubNotePromote) {
        const maxPhaseByGroup = new Map();   // GroupId -> { phase, val }
        for (const [, val] of Object.entries(jSubNotePromote)) {
            const gid = parseInt(val.GroupId, 10);
            if (!gid) continue;
            const phase = Number(val.Phase) || 0;
            const cur = maxPhaseByGroup.get(gid);
            if (!cur || phase > cur.phase) maxPhaseByGroup.set(gid, { phase, val });
        }
        for (const [, d] of Object.entries(jDisc)) {
            const discId = parseInt(d.Id, 10);
            const gid = parseInt(d.SubNoteSkillGroupId, 10);
            if (!discId || !gid) continue;
            const best = maxPhaseByGroup.get(gid);
            if (!best) continue;
            let parsed = null;
            try { parsed = JSON.parse(best.val.SubNoteSkills || '{}'); } catch (e) { /* malformed */ }
            if (!parsed) continue;
            const list = Object.keys(parsed)
                .map(k => ({ noteId: parseInt(k, 10), count: parseInt(parsed[k], 10) || 0 }))
                .filter(n => n.noteId > 0 && n.count > 0)
                .sort((a, b) => a.noteId - b.noteId);
            if (list.length) discBonusNotesById.set(discId, list);
        }
    }
    // Note display names ("Melody of Burst") for the disc bonus-note rows
    subNoteNamesById.clear();
    subNoteEffectIdByNote.clear();
    if (jSubNote) {
        for (const [, val] of Object.entries(jSubNote)) {
            const id = parseInt(val.Id, 10);
            if (!id) continue;
            subNoteNamesById.set(id, jSubNoteLang?.[val.Name] ?? val.Name ?? '?');
            const eid = (val.EffectId ?? [])[0];
            if (eid) subNoteEffectIdByNote.set(id, Number(eid));
        }
    }

    // Disc editor tables: melody ladder (star+1), harmony layers with their
    // note requirement, per-star flat Atk and the disc stat ladder the logged
    // star is inferred from. The Record tab's disc steppers read these.
    buildDiscEditorTables(jDisc, jMainSkill, jSecondarySkill, jDiscExtraAttr, jAttribute,
        jSecSkillLang, null, jEffectValue, jBuffValue);

    // Emblem parse tables
    gemAttrValueById.clear();
    gemAttrValueByEffectId.clear();
    if (jGemAttrValue) {
        for (const [k, v] of Object.entries(jGemAttrValue)) {
            const id = parseInt(k, 10);
            if (!id || !v || v.AttrType == null) continue;
            const row = {
                id,
                attrType: parseInt(v.AttrType, 10),
                first:    v.AttrTypeFirstSubtype != null ? parseInt(v.AttrTypeFirstSubtype, 10) : null,
                second:   v.AttrTypeSecondSubtype != null ? parseInt(v.AttrTypeSecondSubtype, 10) : null,
                value:    v.Value != null && v.Value !== '' ? parseFloat(v.Value) : null,
                // kept for the emblems comparison tab: the emblem tier (70/80/90)
                // the line belongs to + the roll tier (+1/+2/+3/+4)
                typeId:   v.TypeId != null ? parseInt(v.TypeId, 10) : null,
                level:    v.Level != null ? parseInt(v.Level, 10) : null,
                rarity:   v.Rarity != null ? 5 - parseInt(v.Rarity, 10) : null,   // Rarity 1 = rainbow (best, L4) … 4 = green → stored as rank 1 green / 2 blue / 3 gold / 4 rainbow
                // percent stat lines are logged as Effect ids (the record's
                // gems "effects" list); the record page maps one back to this
                // row when it shows which line the emblem actually rolled.
                effectId: v.EffectId != null ? parseInt(v.EffectId, 10) : null,
            };
            gemAttrValueById.set(id, row);
            if (row.effectId) gemAttrValueByEffectId.set(row.effectId, row);
        }
    }
    potentialById.clear();
    if (jPotential) {
        for (const [k, v] of Object.entries(jPotential)) {
            const id = parseInt(k, 10);
            if (!id || !v) continue;
            potentialById.set(id, v);
        }
    }
    potentialNameById.clear();
    if (jPotential && jItemRoot) {
        for (const [k, v] of Object.entries(jPotential)) {
            const id = parseInt(k, 10);
            if (!id) continue;
            const nm = jItemRoot[k]?.name;
            if (nm && nm !== '?') potentialNameById.set(id, nm);
        }
    }
    buildEmblemLineCatalog();

    if (!jChar || !jSkill || !jSkillLang) {
        console.error('[tableResolver] Missing required data files — tables not built');
        return;
    }

    buildEffectValueTable(jEffectValue);
    buildOnceAttrValueTable(jOnceAttrValue);

    buildActorNameMap(jChar, jMonsterSkin, jMonsterManual, jMonsterManualLang);

    if (jHit) {
        buildHitTable(jHit, jSkill, jSkillLang, jChar, jPotential, jItemRoot, jWord, jWordLang);
    }

    buildEffectTable({
        jEffect, jItem, jItemLang, jSubNote, jSubNoteLang,
        jAffinityLevel, jAffix, jAffixLang,
        jBuff, jBuffValue, jWord, jWordLang, jTalent, jTalentLang,
        jOnceAttr, jScoreBoss, jScoreBossLang,
        jItemRoot, jItemLangRoot, jSecSkillLang,
        jChar, jSkill, jSkillLang, jPotential, jBlitz, jDiscIP
    });

    buildSkillTable(jChar, jSkill, jSkillLang);

    buildCharStatLadder(jChar);

    // Snapshot the built tables for the next page load (best effort — on any
    // failure the next load just rebuilds from the datamine). Fire-and-forget
    // so it never delays table-ready; the .catch keeps the floating promise
    // rejection-safe.
    if (typeof indexedDB !== 'undefined' && indexedDB) {
        ecSnapshotPut(codeHash, etags).catch(() => {});
    }
}

// ─── Disc editor API (Record tab) ───────────────────────────────────────────
// What the disc editor's steppers step through, read straight off the datamine:
//   copies       — Crescendo star 0..5, melody level = star + 1
//   harmony      — the two SecondarySkill groups and every layer's id + note
//                  requirement (kept so a later note↔harmony link has the
//                  numbers without re-reading the table)
//   starAtk      — the flat Atk each star adds
//   note         — the note's own effect ladder (value = per-level × level)
// The record's numbers never pass through here; these are the table values the
// edits resolve against.
window.dcDiscEditorMeta = function (discId) {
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
        melodyMaxLevel: melody ? melody.levels.length : 0,
        harmonyGroups,
        starAtk,
        starMax: Object.keys(starAtk).length ? Math.max(...Object.keys(starAtk).map(Number)) : 0,
    };
};

// Melody effect id for a Crescendo star (melody level = star + 1).
window.dcMelodyEffectFor = discMelodyEffectFor;
// Flat Atk a disc's Crescendo star adds.
window.dcDiscStarAtk = discStarAtkFor;
// (phase, level, star) a logged disc's stat row corresponds to.
window.dcDiscInferBuild = discInferBuild;

// A note's own effect: attr id + the value one note level is worth. The ladder
// is EffectValue[<effectId> + level*10], so per-level value = entry at +10.
window.dcNoteMeta = function (noteId) {
    const id = Number(noteId);
    const effId = subNoteEffectIdByNote.get(id);
    if (!effId) return { noteId: id, name: subNoteNamesById.get(id) || String(id), effectId: null, attrType: null, subType: null, perLevel: null };
    const per = effectValueTable.get(effId + 10);
    return {
        noteId: id,
        name: subNoteNamesById.get(id) || String(id),
        effectId: effId,
        attrType: per?.attrType ?? null,
        subType: per?.subType ?? 1,
        perLevel: per?.value ?? null,
    };
};

// Which disc part an effect id belongs to (melody level or harmony layer), for
// any UI that shows a disc effect row: { discId, part: 'copies'|'harmony', slot }.
// The Record tab's steppers, the Dmg Calc sidebar rows and Effect Impact all
// step/read the same state through this.
window.dcDiscPartForEffect = function (effectId) {
    const hit = discPartByEffectId.get(Number(effectId));
    return hit ? { ...hit } : null;
};
