// ─── data/tableBuilders.js ────────────────────────────────────────────────────
// Fetches the datamine JSON files, builds all lookup tables (with IndexedDB
// snapshot caching), and populates the maps in `data/tables.js`.

import {
    DATA_ROOT,
    ATTR_NAMES,
    EFFECT_TYPE_NAMES,
    actorNameMap,
    monsterIconMap,
    hitTable,
    effectTable,
    effectValueTable,
    onceAttrValueTable,
    buffAttrTypeTable,
    effectLevelMetaFallback,
    effectMainOrSupport,
    hitLadderFallback,
    skillTable,
    skillRoleOwner,
    discLangNames,
    discBonusNotesById,
    discMelodyById,
    discHarmonyById,
    harmonyLayerByGroup,
    discStarAtkByGroup,
    discBaseStatByGroup,
    discInfoById,
    discPartByEffectId,
    discSimRawTables,
    subNoteNamesById,
    subNoteEffectIdByNote,
    gemAttrValueById,
    gemAttrValueByEffectId,
    effectIdPot,
    potentialNameById,
    charStatLadder,
    charMeta,
    recordBuildLevelStats,
    discF2pMap,
    effectTypeHasAttr,
    attrEffectLabel,
    emblemSlotOfTypeId,
    emblemLineKeyOf,
} from './tables.js';

import { buildEmblemLineCatalog } from './recordEffects.js';
import { computeCodeHash, snapshotGet, snapshotValid, snapshotRestore, snapshotPut } from './tableCache.js';

// ─── Fetch & param helpers ────────────────────────────────────────────────────
async function parseJsonResponse(res, path, tag) {
    if (!res) { console.warn(`[${tag}] ${path} fetch failed`); return null; }
    if (!res.ok) { console.warn(`[${tag}] ${path} HTTP ${res.status}`); return null; }
    try { return await res.json(); }
    catch (e) { console.warn(`[${tag}] failed to parse ${path}:`, e); return null; }
}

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
const PARAM_KEYS = Array.from({ length: 16 }, (_, i) => 'Param' + (i + 1));

function extractPrefixedId(param, prefix) {
    if (typeof param !== 'string' || !param.startsWith(prefix)) return 0;
    const rest = param.slice(prefix.length);
    const comma = rest.indexOf(',');
    const id = parseInt(comma === -1 ? rest : rest.slice(0, comma), 10);
    return isNaN(id) ? 0 : id;
}

function extractHitDamageId(param) {
    if (typeof param !== 'string') return 0;
    const m = /^HitDamage,[A-Za-z]+,(\d+)/.exec(param);
    if (!m) return 0;
    const id = parseInt(m[1], 10);
    return isNaN(id) ? 0 : id;
}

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
    return langMap[obj[field]] ?? '?';
}

function charNameFromMap(charMap, charId) {
    return charMap[charId]?.name ?? '?';
}

function insertEffect(configId, charName, label, ldt, source = 'Unknown') {
    if (!effectTable.has(configId)) {
        effectTable.set(configId, { charName, label, levelTypeData: ldt, source });
    }
}

// ─── Builders ─────────────────────────────────────────────────────────────────
function buildActorNameMap(jChar, jMonsterSkin, jMonsterManual, jMonsterManualLang) {
    actorNameMap.clear();
    monsterIconMap.clear();
    for (const [ckey, cval] of Object.entries(jChar)) {
        if (!cval.name) continue;
        const id = parseInt(ckey, 10);
        if (!isNaN(id)) actorNameMap.set(id, cval.name);
    }
    if (jMonsterSkin) {
        for (const [, sval] of Object.entries(jMonsterSkin)) {
            if (!sval.Id) continue;
            const skinId = sval.Id;
            let name = null;
            const manualId = sval.MonsterManual != null ? String(sval.MonsterManual) : null;
            const manual = manualId && jMonsterManual ? jMonsterManual[manualId] : null;
            const langKey = manual?.Name;
            if (langKey && jMonsterManualLang && typeof jMonsterManualLang[langKey] === 'string') {
                name = jMonsterManualLang[langKey];
            }
            if (!name && sval.Model) {
                const slash = sval.Model.lastIndexOf('/');
                name = slash !== -1 ? sval.Model.slice(slash + 1) : sval.Model;
            }
            if (name) actorNameMap.set(skinId, name);
            if (manual?.Icon && typeof manual.Icon === 'string') {
                monsterIconMap.set(skinId, manual.Icon);
            }
        }
    }
}

const HARDCODED_HITS = [
    [155310101, 'Shia', 'Electro Music', 1, 'Potentials'],
    [159322101, 'Springseek Coronis', 'Rose Rapid Bloom', 1, 'Potentials'],
    [114310002, 'Chaton', 'Dark Mark', 1, 'Skills'],
    [114504001, 'Chaton', 'Dark Mark', 2, 'Skills'],
    [114504002, 'Chaton', 'Dark Mark', 3, 'Skills'],
    [114504003, 'Chaton', 'Dark Mark', 4, 'Skills'],
    [110000000, 'Firenze', 'Umbra Mark', 1, 'Skills'],
    [110000001, 'Firenze', 'Dark Burn', 1, 'Skills'],
    [135000000, 'Mistique', 'Umbra Mark', 1, 'Skills'],
    [135000001, 'Mistique', 'Dark Burn', 1, 'Skills'],
    [147100000, 'Caramel', 'Umbra Mark', 1, 'Skills'],
    [147000001, 'Caramel', 'Dark Burn', 1, 'Skills'],
    [112100000, 'Noya', 'Ventus Mark', 1, 'Skills'],
    [157000002, 'Karin', 'Dark Burn', 1, 'Skills'],
    [160530001, 'Suntide Willow', 'Prismatic Bubbles (blue)', 1, 'Potentials'],
    [160530002, 'Suntide Willow', 'Prismatic Bubbles (red)', 2, 'Potentials'],
    [137300012, 'Eleanor', 'Chain Detonation', 1, 'Potentials'],
    [120501001, 'Canace', 'Most Admired', 1, 'Potentials'],
    [120100002, 'Canace', 'Gush Shots', 2, 'Skills'],
    [120100003, 'Canace', 'Gush Shots', 3, 'Skills'],
    [120100004, 'Canace', 'Gush Shots', 4, 'Skills'],
    [120100005, 'Canace', 'Gush Shots', 5, 'Skills'],
    [120100011, 'Canace', 'Positive Score', 1, 'Potentials'],
    [120100012, 'Canace', 'Positive Score', 2, 'Potentials'],
    [120100013, 'Canace', 'Positive Score', 3, 'Potentials'],
    [120100014, 'Canace', 'Positive Score', 4, 'Potentials'],
    [120100015, 'Canace', 'Positive Score', 5, 'Potentials'],
    [158322001, 'Snowish Laru', 'Courtesy Before Aggression', 1, 'Skills'],
    [158322002, 'Snowish Laru', 'Courtesy Before Aggression', 2, 'Skills'],
    [158322003, 'Snowish Laru', 'Fire Downpour', 1, 'Potentials'],
    [158400004, 'Snowish Laru', 'Sweet Dream Waltz', 2, 'Skills'],
    [158400005, 'Snowish Laru', 'Sweet Dream Waltz', 3, 'Skills'],
    [144310201, 'Chitose', 'Mirror Blade - Aeroflow', 1, 'Potentials'],
    [144310202, 'Chitose', 'Mirror Blade - Aeroflow', 2, 'Potentials'],
    [144310203, 'Chitose', 'Mirror Blade - Aeroflow', 3, 'Potentials'],
    [144310204, 'Chitose', 'Mirror Blade - Aeroflow', 4, 'Potentials'],
    [144310205, 'Chitose', 'Mirror Blade - Aeroflow', 5, 'Potentials'],
    [144310206, 'Chitose', 'Mirror Blade - Aeroflow', 6, 'Potentials'],
    [144310207, 'Chitose', 'Mirror Blade - Aeroflow', 7, 'Potentials'],
    [144310208, 'Chitose', 'Mirror Blade - Aeroflow', 8, 'Potentials'],
    [144310209, 'Chitose', 'Mirror Blade - Aeroflow', 9, 'Potentials'],
    [144310101, 'Chitose', "Mirror Blade - Serpent's Glide", 1, 'Potentials'],
    [144310102, 'Chitose', "Mirror Blade - Serpent's Glide", 2, 'Potentials'],
    [125100062, 'Freesia', 'Power of Reason', 6, 'Skills'],
    [125100084, 'Freesia', 'Power of Reason', 9, 'Skills'],
    [125200001, 'Freesia', 'Dash', 1, 'Skills'],
    [156320001, 'Nazuna', 'Bingo Crush', 3, 'Skills'],
    [139522001, 'Allie', 'Repeat Sweep', 1, 'Potentials'],
    [139543102, 'Allie', 'Mirror Blade', 1, 'Potentials'],
    [139543302, 'Allie', 'Mirror Blade', 1, 'Potentials'],
    [115322602, 'Firefly', 'Stellar Crash', 2, 'Potentials'],
];

const HARDCODED_EFFECTS = [
    [990050010, 'Enemy', 'Defense Broken'],
    [990050011, 'Enemy', 'Defense Broken'],
    [990050012, 'Enemy', 'Defense Broken'],
    [13295011, 'Minova', 'Astral Hex'],
    [15503011, 'Shia', 'Moongaze Stacks'],
    [13900003, 'Allie', 'Quick Sweep'],
    [16290001, 'Firstlight Noya', 'Honed Sword Art', 3, 'Firstlight Noya Skills'],
    [12121001, 'Kaede', 'Whirlblade', -1, 'Kaede Potentials'],
];

function buildHitTable(jHit, jSkill, jLang, jChar, jPotential, jItemRoot, jWord, jWordLang) {
    hitTable.clear();
    hitLadderFallback.clear();

    const charMap = {};
    for (const [ckey, cval] of Object.entries(jChar)) {
        if (cval.name) charMap[parseInt(ckey, 10)] = cval;
    }

    // Pre-index Skill.json ParamN -> hitId once in O(|jSkill|) instead of O(|jHit|*|jSkill|).
    // Preserves first-skill-wins and last-param-index semantics of the original loop.
    const skillHitRef = new Map();
    for (const [, sval] of Object.entries(jSkill)) {
        let title = null;
        let idx = 0;
        const skillHits = [];
        forEachParam(sval, val => {
            if (typeof val === 'string' && val.startsWith(HIT_DAMAGE_PREFIX)) {
                ++idx;
                const hid = extractPrefixedId(val, HIT_DAMAGE_PREFIX);
                if (hid) skillHits.push([hid, idx]);
            }
        });
        if (!skillHits.length) continue;
        // For each hitId referenced by this skill, record its last matching idx within this skill
        const perSkillIdx = new Map();
        for (const [hid, pos] of skillHits) perSkillIdx.set(hid, pos);
        for (const [hid, pos] of perSkillIdx) {
            if (!skillHitRef.has(hid)) {
                if (title === null) title = resolveLocKey(sval, 'Title', jLang);
                skillHitRef.set(hid, { skillTitle: title, hitNum: pos });
            }
        }
    }

    const elemMap = { 1: 'Aqua', 2: 'Ignis', 3: 'Terra', 4: 'Ventus', 5: 'Lux', 6: 'Umbra' };
    for (const [key, hitEntry] of Object.entries(jHit)) {
        const hitId = parseInt(key, 10);
        const charId = Math.trunc(hitId / 1000000);
        const charName = charNameFromMap(charMap, charId);
        const ref = skillHitRef.get(hitId);
        let skillTitle = ref ? ref.skillTitle : '?';
        let hitNum = ref ? ref.hitNum : 0;

        if (hitEntry.levelTypeData != null) {
            hitLadderFallback.set(hitId, {
                t: 'hit',
                lt: hitEntry.levelTypeData || 0,
                ld: hitEntry.LevelData || 0,
                db: Number(hitEntry.DamageBonusType) || 0,
                sp: (hitEntry.SkillPercentAmend || []).map(v => parseInt(v, 10) || 0),
                sa: (hitEntry.SkillAbsAmend || []).map(v => parseInt(v, 10) || 0),
                tp: (hitEntry.TalentPercentAmend || []).map(v => parseInt(v, 10) || 0),
                ta: (hitEntry.TalentAbsAmend || []).map(v => parseInt(v, 10) || 0),
                ap: [], pi: [],
            });
        }

        const src = charName && charName !== '?' ? `${charName} Skills` : 'Skills';
        if (hitEntry.DamageType === 5 && hitId % 1000000 === 1 && charName !== '?') {
            const elemName = elemMap[hitEntry.ElementType] ?? charMap[charId]?.element ?? '?';
            if (elemName !== '?') {
                skillTitle = `${elemName} Mark`;
                if (!hitNum) hitNum = 1;
            }
        }
        hitTable.set(hitId, { charName, skillTitle, hitNum, source: src });
    }

    // Potential.json pass
    if (jPotential && jItemRoot) {
        for (const [potKey, potVal] of Object.entries(jPotential)) {
            const itemName = jItemRoot[potKey]?.name ?? '?';
            if (itemName === '?') continue;
            const charName = potVal.CharId ? charNameFromMap(charMap, potVal.CharId) : '?';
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

    // Word.json pass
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

    // HitDamage.SkillId fallback (pre-indexed allSibsBySkill for O(n) build)
    if (jSkill && jLang) {
        const ladderKey = (h) => JSON.stringify([(h && h.SkillPercentAmend) || [], (h && h.SkillAbsAmend) || []]);
        const bySkill = new Map();
        const allSibsBySkill = new Map();
        for (const [k, he] of Object.entries(jHit)) {
            const id = parseInt(k, 10);
            const sid = he ? he.SkillId : 0;
            if (!sid || Math.trunc(id / 1000000) !== Math.trunc(sid / 100000)) continue;
            if (!allSibsBySkill.has(sid)) allSibsBySkill.set(sid, []);
            allSibsBySkill.get(sid).push(id);
        }
        for (const arr of allSibsBySkill.values()) arr.sort((a, b) => a - b);

        for (const [hid, h] of hitTable) {
            if (h.skillTitle !== '?') continue;
            const he = jHit[String(hid)];
            const sid = he ? he.SkillId : 0;
            if (!sid || Math.trunc(sid / 100000) !== Math.trunc(hid / 1000000)) continue;
            const sk = jSkill[String(sid)];
            if (!sk) continue;
            const title = resolveLocKey(sk, 'Title', jLang);
            if (!title || title === '?') continue;
            if (!bySkill.has(sid)) bySkill.set(sid, []);
            bySkill.get(sid).push(hid);
        }
        const resolvedByLadder = new Map();
        for (const [hid, h] of hitTable) {
            if (h.skillTitle === '?') continue;
            const k = ladderKey(jHit[String(hid)]);
            if (!resolvedByLadder.has(k)) resolvedByLadder.set(k, { skillTitle: h.skillTitle, hitNum: h.hitNum });
        }
        const pending = [...bySkill].flatMap(([sid, hids]) => hids.map(hid => [sid, hid]))
            .sort((a, b) => a[1] - b[1]);
        for (const [sid, hid] of pending) {
            if (hitTable.get(hid).skillTitle !== '?') continue;
            const title = resolveLocKey(jSkill[String(sid)], 'Title', jLang);
            const sib = resolvedByLadder.get(ladderKey(jHit[String(hid)]));
            if (sib && sib.skillTitle !== title) continue;
            const hitNum = sib ? sib.hitNum : ((allSibsBySkill.get(sid) || []).indexOf(hid) + 1);
            const charId = Math.trunc(hid / 1000000);
            const cname = charNameFromMap(charMap, charId);
            const src = cname && cname !== '?' ? `${cname} Skills` : 'Skills';
            hitTable.set(hid, { charName: cname, skillTitle: title, hitNum, source: src });
            const k = ladderKey(jHit[String(hid)]);
            if (!resolvedByLadder.has(k)) resolvedByLadder.set(k, { skillTitle: title, hitNum });
        }
    }

    for (const [hitId, charName, skillTitle, hitNum, src] of HARDCODED_HITS) {
        hitTable.set(hitId, { charName, skillTitle, hitNum, source: `${charName} ${src}` });
    }
}

function buildEffectTable(dataFiles) {
    effectTable.clear();
    effectLevelMetaFallback.clear();
    effectMainOrSupport.clear();
    effectIdPot.clear();
    buffAttrTypeTable.clear();

    const {
        jEffect, jItem, jItemLang, jSubNote, jSubNoteLang,
        jAffinityLevel, jAffix, jAffixLang,
        jBuff, jBuffValue, jWord, jWordLang, jTalent, jTalentLang,
        jScoreBoss, jScoreBossLang, jItemLangRoot, jItemRoot,
        jOnceAttr, jSecSkillLang, jChar, jSkill,
        jSkillLang, jPotential, jBlitz, jDiscIP,
        jDisc, jDiscCompositeAttr,
    } = dataFiles;

    const charMap = {};
    for (const [ckey, cval] of Object.entries(jChar)) {
        if (cval.name) charMap[parseInt(ckey, 10)] = cval;
    }
    const charName = (id) => charNameFromMap(charMap, id);

    // SubNoteSkill
    const subNoteEffectIds = new Set();
    if (jSubNote) {
        for (const [, val] of Object.entries(jSubNote)) {
            const noteName = jSubNoteLang?.[val.Name] ?? val.Name ?? '?';
            for (const id of (val.EffectId ?? [])) {
                subNoteEffectIds.add(id);
                insertEffect(id, '?', noteName, -1, 'Notes');
            }
        }
    }

    // AffinityLevel
    const affinityEffectIds = new Set();
    if (jAffinityLevel) {
        for (const [, val] of Object.entries(jAffinityLevel)) {
            const level = val.AffinityLevel ?? val.AffinityLevel_ ?? '?';
            const label = `Affinity lvl ${level}`;
            for (const id of (val.Effect ?? [])) {
                affinityEffectIds.add(id);
                insertEffect(id, '?', label, -1, 'Affinity');
            }
        }
    }

    const buffIdToSkillTitle = new Map();
    for (const [, sval] of Object.entries(jSkill)) {
        forEachBuffParam(sval, (_prefix, buffId) => {
            if (!buffIdToSkillTitle.has(buffId)) {
                buffIdToSkillTitle.set(buffId, resolveLocKey(sval, 'Title', jSkillLang));
            }
        });
    }

    // Skill.json first pass
    for (const [skey, sval] of Object.entries(jSkill)) {
        const skillTitle = resolveLocKey(sval, 'Title', jSkillLang);
        const charId = Math.trunc(parseInt(skey, 10) / 100000);
        const cname = charName(charId);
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
            const ldt = effEntry.levelTypeData;
            effectLevelMetaFallback.set(configId, { lt: ldt || 0, ld: effEntry.LevelData || 0 });
            if (effEntry.MainOrSupport) effectMainOrSupport.set(configId, effEntry.MainOrSupport);
            if (effEntry.LevelData >= 500000 && effEntry.LevelData < 600000) {
                effectIdPot.set(configId, Number(effEntry.LevelData));
            }
            if (ldt === 5 && subNoteEffectIds.has(configId)) continue;
            if (affinityEffectIds.has(configId)) continue;

            const cname = charName(Math.trunc(configId / 100000));
            let label = '?';
            let src;
            if (ldt === 1 && effEntry.LevelData) {
                const iit = jItem?.[String(effEntry.LevelData)];
                if (iit) label = resolveLocKey(iit, 'Title', jItemLang ?? {});
                const rootItem = jItemRoot?.[String(effEntry.LevelData)];
                const isPotential = rootItem &&
                    (rootItem.type === 'Potential' || rootItem.type === 'SpecificPotential');
                src = isPotential
                    ? (cname && cname !== '?' ? `${cname} Potentials` : 'Potentials')
                    : (cname && cname !== '?' ? `${cname} Skills` : 'Skills');
            } else if (ldt === 3) {
                label = buffIdToSkillTitle.get(configId) ?? '?';
                src = cname && cname !== '?' ? `${cname} Skills` : 'Skills';
            } else {
                src = cname && cname !== '?' ? `${cname} Skills` : 'Skills';
            }
            if (label === '?') label = attrEffectLabel(configId);
            effectTable.set(configId, { charName: cname, label, levelTypeData: ldt, source: src });
        }
    }

    // TravelerDuelChallengeAffix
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

    // Buff.json
    if (jBuff) {
        const buffIdToPotRef = new Map();
        if (jPotential) {
            const kBVPrefix = 'BuffValue,NoLevel,';
            for (const [potKey, potVal] of Object.entries(jPotential)) {
                const charId = potVal.CharId ?? 0;
                forEachParam(potVal, param => {
                    const buffId = extractPrefixedId(param, kBVPrefix);
                    if (buffId && !buffIdToPotRef.has(buffId)) buffIdToPotRef.set(buffId, { potKey, charId });
                });
            }
        }
        for (const [bkey] of Object.entries(jBuff)) {
            const buffId = parseInt(bkey, 10);
            if (!buffId || effectTable.has(buffId)) continue;
            const potRef = buffIdToPotRef.get(buffId);
            if (potRef && jItemRoot) {
                const label = jItemRoot[potRef.potKey]?.name ?? '?';
                if (label !== '?') {
                    const cname = potRef.charId ? charName(potRef.charId) : '?';
                    const src = cname && cname !== '?' ? `${cname} Potentials` : 'Potentials';
                    effectTable.set(buffId, { charName: cname, label, levelTypeData: -1, source: src });
                }
            }
        }
    }

    // BuffValue.json via Potential
    if (jBuffValue && jPotential) {
        const effectIdToPotRef = new Map();
        for (const [potKey, potVal] of Object.entries(jPotential)) {
            const charId = potVal.CharId ?? 0;
            forEachBuffParam(potVal, (_prefix, effId) => {
                if (effId && !effectIdToPotRef.has(effId)) effectIdToPotRef.set(effId, { potKey, charId });
            });
        }
        for (const [bvKey, bvVal] of Object.entries(jBuffValue)) {
            const bvId = parseInt(bvKey, 10);
            if (!bvId || effectTable.has(bvId) || !bvVal.Effects) continue;
            for (const effId of bvVal.Effects) {
                const potRef = effectIdToPotRef.get(effId);
                if (!potRef || !jItemRoot) continue;
                const label = jItemRoot[potRef.potKey]?.name ?? '?';
                if (label === '?') continue;
                const cname = potRef.charId ? charName(potRef.charId) : '?';
                const src = cname && cname !== '?' ? `${cname} Potentials` : 'Potentials';
                effectTable.set(bvId, { charName: cname, label, levelTypeData: -1, source: src });
                break;
            }
        }
    }

    // Potential.json direct
    if (jPotential && jItemRoot) {
        for (const [potKey, potVal] of Object.entries(jPotential)) {
            const cname = potVal.CharId ? charName(potVal.CharId) : '?';
            forEachBuffParam(potVal, (_prefix, effId) => {
                if (!effId || effectTable.has(effId)) return;
                const label = jItemRoot[potKey]?.name ?? '?';
                const src = cname && cname !== '?' ? `${cname} Potentials` : 'Potentials';
                effectTable.set(effId, { charName: cname, label, levelTypeData: -1, source: src });
            });
        }
    }

    // Word.json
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

    // Talent.json
    if (jTalent && jTalentLang) {
        const talentGroups = new Map();
        for (const tval of Object.values(jTalent)) {
            if (Number(tval.Type) !== 1) continue;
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
            const cname = charName(charId);
            const index = grp ? grp.index : gid % 100;
            const talentTitle = grp ? grp.title : ownTitle;
            const label = `Talent ${index}: ${ownTitle}`;
            const addTalentTable = (_prefix, effId) => {
                if (!effId || effectTable.has(effId)) return;
                const src = cname && cname !== '?' ? `${cname} Talents` : 'Talents';
                effectTable.set(effId, {
                    charName: cname, label, levelTypeData: 0, source: src,
                    talentIndex: index, talentTitle,
                });
            };
            for (const effId of (Array.isArray(tval.EffectId) ? tval.EffectId : [])) {
                addTalentTable(null, parseInt(effId, 10) || 0);
            }
            forEachBuffParam(tval, addTalentTable);
            forEachOnceAdditionalParam(tval, addTalentTable);
        }
    }

    // OnceAdditionalAttribute.json
    if (jOnceAttr) {
        for (const [oaKey, oaVal] of Object.entries(jOnceAttr)) {
            const configId = parseInt(oaKey, 10);
            if (configId && oaVal.levelTypeData != null) {
                effectLevelMetaFallback.set(configId, { lt: oaVal.levelTypeData || 0, ld: oaVal.LevelData || 0 });
            }
            if (configId && oaVal.levelTypeData != null && oaVal.LevelData >= 500000 && oaVal.LevelData < 600000) {
                effectIdPot.set(configId, Number(oaVal.LevelData));
            }
            if (!configId || effectTable.has(configId)) continue;
            const charId = Math.trunc(configId / 100000);
            const cname = charName(charId);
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
            if (label === '?') label = 'Once Attribute';
            const lt = Number(oaVal.levelTypeData ?? oaVal.LevelTypeData) || 0;
            effectTable.set(configId, { charName: cname, label, levelTypeData: lt, source: 'Unknown' });
        }
    }

    // ScoreBossAbility.json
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
                    if (buffId && !effectTable.has(buffId)) {
                        effectTable.set(buffId, { charName: '?', label, levelTypeData: 0, source: 'Unknown' });
                    }
                }
            }
        }
    }

    // BossBlitz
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
            if (!name) continue;
            effectTable.set(configId, { charName: '?', label: `Boss Blitz \\ ${name}`, levelTypeData: -1, source: 'Boss Blitz' });
        }
    }

    // Disc composite main-stat effects (DiscCompositeAttribute.json)
    if (jDiscCompositeAttr && jDisc && jItemLangRoot) {
        const discsByBaseGroup = new Map();
        for (const [, d] of Object.entries(jDisc)) {
            const did = parseInt(d.Id, 10);
            const gid = parseInt(d.AttrBaseGroupId, 10);
            if (!did || !gid) continue;
            if (!discsByBaseGroup.has(gid)) discsByBaseGroup.set(gid, []);
            discsByBaseGroup.get(gid).push(did);
        }
        for (const [, row] of Object.entries(jDiscCompositeAttr)) {
            const effId = parseInt(row.EffectId, 10);
            const gid = parseInt(row.GroupId, 10);
            if (!effId || !gid || effectTable.has(effId)) continue;
            const cands = discsByBaseGroup.get(gid);
            if (!cands || !cands.length) continue;
            const prefix = Math.trunc(effId / 1000);
            const discId = cands.find(id => id % 10000 === prefix) ?? cands[0];
            const discName = jItemLangRoot[`Item.${discId}.1`];
            if (!discName) continue;
            effectTable.set(effId, { charName: '?', label: `${discName} : Stat 2`, levelTypeData: -1, source: 'Discs' });
        }
    }

    // 7-digit disc buff ID decode
    if (jItemLangRoot) {
        const tryDecodeDisc = (buffId) => {
            if (buffId < 1000000 || buffId > 9999999) return false;
            const discId = Math.trunc(buffId / 1000);
            const digit5 = Math.trunc(buffId / 100) % 10;
            if (digit5 > 2 && digit5 !== 9) return false;
            const discName = jItemLangRoot[`Item.21${discId}.1`];
            if (!discName) return false;
            let label;
            if (digit5 === 9) {
                label = `${discName} : Stat 2`;
            } else if (digit5 === 0) {
                const melodyName = jDiscIP?.[`DiscIP.21${discId}.2`];
                label = melodyName ? `${discName}: Melody - ${melodyName}` : `${discName}: Melody`;
            } else {
                const secSkillKey = `SecondarySkill.${discId}${digit5}01.1`;
                let harmonyName = jSecSkillLang?.[secSkillKey];
                if (harmonyName === 'None' || harmonyName === '?') harmonyName = undefined;
                label = harmonyName ? `${discName}: Harmony ${digit5} - ${harmonyName}` : `${discName}: Harmony ${digit5}`;
            }
            effectTable.set(buffId, { charName: '?', label, levelTypeData: -1, source: 'Discs' });
            return true;
        };
        const isUnresolved = (val) => val.label === '?' || (val.source === 'Unknown' && (val.label === 'Once Attribute' || val.label.startsWith('AttrDict:')));
        for (const [id, val] of effectTable) { if (isUnresolved(val)) tryDecodeDisc(id); }
        if (jEffect) for (const key of Object.keys(jEffect)) { const id = parseInt(key, 10); if (!effectTable.has(id)) tryDecodeDisc(id); }
        if (jBuff) for (const key of Object.keys(jBuff)) { const id = parseInt(key, 10); if (!effectTable.has(id)) tryDecodeDisc(id); }
    }

    // 8-digit potential buff ID decode
    if (jItemLangRoot) {
        const tryDecode = (buffId) => {
            if (buffId < 10000000 || buffId > 99999999) return false;
            const charId = Math.trunc(buffId / 100000);
            const b = Math.trunc(buffId / 10000) % 10;
            if (b > 5) return false;
            const potNumber = b !== 5 ? Math.trunc(buffId / 1000) % 100 : Math.trunc(buffId / 100) % 100;
            const potName = jItemLangRoot[`Item.5${charId}${String(potNumber).padStart(2, '0')}.1`];
            if (!potName) return false;
            const cname = charName(charId);
            const src = cname && cname !== '?' ? `${cname} Potentials` : 'Potentials';
            effectTable.set(buffId, { charName: cname, label: potName, levelTypeData: -1, source: src });
            return true;
        };
        const isUnresolved = (val) => val.label === '?' || (val.source === 'Unknown' && (val.label === 'Once Attribute' || val.label.startsWith('AttrDict:')));
        for (const [id, val] of effectTable) { if (isUnresolved(val)) tryDecode(id); }
        if (jEffect) for (const key of Object.keys(jEffect)) { const id = parseInt(key, 10); if (!effectTable.has(id)) tryDecode(id); }
        if (jBuff) for (const key of Object.keys(jBuff)) { const id = parseInt(key, 10); if (!effectTable.has(id)) tryDecode(id); }
    }

    // Hardcoded effects
    for (const [id, cname, label, ldt, src] of HARDCODED_EFFECTS) {
        effectTable.set(id, { charName: cname, label, levelTypeData: ldt ?? -1, source: src ?? 'Unknown' });
    }

    // BuffValue.json child inheritance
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
            entry.subType = ev.EffectTypeSecondSubtype != null ? parseInt(ev.EffectTypeSecondSubtype, 10) : null;
            entry.value = ev.EffectTypeParam1 != null && ev.EffectTypeParam1 !== '' ? parseFloat(ev.EffectTypeParam1) : null;
            entry.step = ev.EffectTypeParam4 != null && ev.EffectTypeParam4 !== '' ? parseFloat(ev.EffectTypeParam4) : null;
            entry.threshold = ev.EffectTypeParam5 != null && ev.EffectTypeParam5 !== '' ? parseFloat(ev.EffectTypeParam5) : null;
            entry.cap = ev.EffectTypeParam6 != null && ev.EffectTypeParam6 !== '' ? parseFloat(ev.EffectTypeParam6) : null;
        }
        effectValueTable.set(configId, entry);
    }
}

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
            const rawVal = oa[`Value${n}`];
            if (!attrType && !paramType && !rawVal) continue;
            const at = attrType != null ? parseInt(attrType, 10) : null;
            const pt = paramType != null ? parseInt(paramType, 10) : null;
            const vv = rawVal != null ? rawVal / 10000 : null;
            const el = oa[`ElementType${n}`] != null ? parseInt(oa[`ElementType${n}`], 10) : 0;
            if (!at && !pt) continue;
            slots.push({ slotNum: n, attrType: at, subType: pt, value: vv, elementType: el || 0 });
        }
        if (slots.length) onceAttrValueTable.set(vcId, slots);
    }
}

function buildSkillTable(jChar, jSkill, jSkillLang) {
    skillTable.clear();
    skillRoleOwner.clear();

    const kSkillTypes = ['normalAtk', 'skill', 'supportSkill', 'ultimate'];
    for (const [, cval] of Object.entries(jChar)) {
        const cid = parseInt(cval.id, 10);
        if (!cid) continue;
        if (cval.skill?.id) skillRoleOwner.set(cval.skill.id, { charId: cid, role: 2 });
        if (cval.supportSkill?.id) skillRoleOwner.set(cval.supportSkill.id, { charId: cid, role: 3 });
    }
    for (const [, cval] of Object.entries(jChar)) {
        if (!cval.name) continue;
        for (const stype of kSkillTypes) {
            const sval = cval[stype];
            if (!sval?.id || !sval.name) continue;
            skillTable.set(sval.id, { ownerName: cval.name, skillType: stype, skillName: sval.name, fcPath: '' });
        }
    }
    for (const [skey, sval] of Object.entries(jSkill)) {
        const skillId = parseInt(skey, 10);
        if (skillTable.has(skillId)) continue;
        const fcPath = sval.FCPath ?? '';
        let name = resolveLocKey(sval, 'Title', jSkillLang);
        if (name === '?') name = '';
        if (!name && fcPath) {
            name = (fcPath.split('.').pop() || '').replace(/_/g, ' ').trim().replace(/^SkillScript /, '');
        }
        const ownerId = parseInt(skillId.toString().slice(0, 3), 10);
        skillTable.set(skillId, { ownerName: actorNameMap.get(ownerId) ?? String(ownerId), skillType: '', skillName: name, fcPath });
    }
}

function buildCharStatLadder(jChar, jCharArchiveLang) {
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
                m: potIds('mainCore'),
                mn: potIds('mainNormal'),
                s: potIds('supportCore'),
                sn: potIds('supportNormal'),
                c: potIds('common'),
            } : null;
            const shortName = (jCharArchiveLang && typeof jCharArchiveLang[`CharacterArchiveBaseInfo.${cid}01.2`] === 'string')
                ? jCharArchiveLang[`CharacterArchiveBaseInfo.${cid}01.2`]
                : (cval.name || null);
            charMeta.set(cid, {
                name: cval.name || null,
                shortName,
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

function discEffectStat(effId, jEffectValue, jBuffValue, visited) {
    if (!effId) return null;
    if (visited) {
        if (visited.has(effId)) return null;
        visited.add(effId);
    }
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
        const seen = visited || new Set([effId]);
        for (const inner of (bv?.Effects || [])) {
            const s = discEffectStat(inner, jEffectValue, jBuffValue, seen);
            if (s) return s;
        }
    }
    return null;
}

function buildDiscEditorTables(jDisc, jMainSkill, jSecondarySkill, jDiscExtraAttr, jAttribute, jSecSkillLang, jEffectValue, jBuffValue, jDiscCompositeAttr) {
    discMelodyById.clear();
    discHarmonyById.clear();
    harmonyLayerByGroup.clear();
    discStarAtkByGroup.clear();
    discBaseStatByGroup.clear();
    recordBuildLevelStats.clear();
    discInfoById.clear();
    discPartByEffectId.clear();

    const compByAttrId = new Map();
    const compEffectIdsByGroup = new Map();
    if (jDiscCompositeAttr) {
        for (const [, row] of Object.entries(jDiscCompositeAttr)) {
            const effId = parseInt(row.EffectId, 10);
            const gid = parseInt(row.GroupId, 10);
            if (!effId) continue;
            if (row.Id != null) compByAttrId.set(String(row.Id), effId);
            if (gid) {
                if (!compEffectIdsByGroup.has(gid)) compEffectIdsByGroup.set(gid, new Set());
                compEffectIdsByGroup.get(gid).add(effId);
            }
        }
    }

    const melodyByGroup = new Map();
    if (jMainSkill) {
        for (const [, row] of Object.entries(jMainSkill)) {
            const gid = parseInt(row.GroupId, 10);
            const lvl = Number(row.Level) || 0;
            if (!gid || !lvl) continue;
            if (!melodyByGroup.has(gid)) melodyByGroup.set(gid, []);
            // Trust the explicit EffectId list. Deriving IDs from ParamN produced
            // bogus rows (e.g. buff children at +10 stride instead of real +20 IDs).
            const effIds = (row.EffectId || []).map(Number).filter(Boolean);
            const stats = effIds.map(id => discEffectStat(id, jEffectValue, jBuffValue)).filter(Boolean);
            melodyByGroup.get(gid).push({
                level: lvl,
                effectIds: effIds,
                stats,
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
            try { need = JSON.parse(row.NeedSubNoteSkills || '{}') || {}; } catch { need = {}; }
            const needById = {};
            for (const [k, v] of Object.entries(need)) {
                const nid = parseInt(k, 10);
                if (nid) needById[nid] = parseInt(v, 10) || 0;
            }
            if (!harmonyLayerByGroup.has(gid)) harmonyLayerByGroup.set(gid, []);
            const layerId = parseInt(row.Id, 10) || null;
            const explicitIds = (row.EffectId || []).map(Number).filter(Boolean);
            const stats = explicitIds.map(id => discEffectStat(id, jEffectValue, jBuffValue)).filter(Boolean);
            harmonyLayerByGroup.get(gid).push({
                level: lvl,
                id: layerId,
                effectIds: explicitIds,
                need: needById,
                name: jSecSkillLang?.[row.Name] || null,
                stats,
                stat: stats[0] || null,
            });
        }
        for (const layers of harmonyLayerByGroup.values()) layers.sort((a, b) => a.level - b.level);
    }

    const discBaseGroups = new Set();
    if (jDisc) {
        for (const [, d] of Object.entries(jDisc)) {
            const discId = parseInt(d.Id, 10);
            if (!discId) continue;
            const melodyGroup = parseInt(d.MainSkillGroupId, 10);
            const levels = melodyGroup ? (melodyByGroup.get(melodyGroup) || []) : [];
            if (levels.length) discMelodyById.set(discId, { groupId: melodyGroup, levels });
            const groups = [
                parseInt(d.SecondarySkillGroupId1, 10) || null,
                parseInt(d.SecondarySkillGroupId2, 10) || null,
            ];
            if (groups[0] || groups[1]) discHarmonyById.set(discId, groups);
            const attrBaseGroupId = parseInt(d.AttrBaseGroupId, 10) || null;
            if (attrBaseGroupId) discBaseGroups.add(attrBaseGroupId);
            discInfoById.set(discId, {
                attrBaseGroupId,
                attrExtraGroupId: parseInt(d.AttrExtraGroupId, 10) || null,
            });
            for (const lv of levels) {
                const ids = [...(lv.effectIds || []), ...((lv.stats || []).map(s => s.id))];
                for (const effId of ids) {
                    if (effId && !discPartByEffectId.has(effId)) {
                        discPartByEffectId.set(effId, { discId, part: 'copies', slot: 0 });
                    }
                }
            }
            groups.forEach((gid, gi) => {
                if (!gid) return;
                for (const layer of (harmonyLayerByGroup.get(gid) || [])) {
                    const ids = [layer.id, ...(layer.effectIds || []), ...((layer.stats || []).map(s => s.id))].filter(Boolean);
                    for (const effId of ids) {
                        if (!discPartByEffectId.has(effId)) {
                            discPartByEffectId.set(effId, { discId, part: 'harmony', slot: gi + 1 });
                        }
                    }
                }
            });
            if (attrBaseGroupId) {
                const compIds = compEffectIdsByGroup.get(attrBaseGroupId);
                if (compIds) {
                    const disc4 = discId % 10000;
                    for (const effId of compIds) {
                        if (Math.trunc(effId / 1000) === disc4 || !discPartByEffectId.has(effId)) {
                            discPartByEffectId.set(effId, { discId, part: 'stat', slot: 2 });
                        }
                    }
                }
            }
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

    // Only keep Attribute.json rows belonging to actual discs or record build rank (900)
    // (avoids bloating IDB with unrelated rows).
    if (jAttribute) {
        for (const [, row] of Object.entries(jAttribute)) {
            const gid = parseInt(row.GroupId, 10);
            if (!gid) continue;
            if (gid === 900) {
                const lvl = Number(row.lvl) || 0;
                if (lvl > 0) recordBuildLevelStats.set(lvl, { lvl, atk: Number(row.Atk) || 0, hp: Number(row.Hp) || 0 });
                continue;
            }
            if (discBaseGroups.size && !discBaseGroups.has(gid)) continue;
            if (!discBaseStatByGroup.has(gid)) discBaseStatByGroup.set(gid, []);
            const compEffId = compByAttrId.get(String(row.Id)) || null;
            discBaseStatByGroup.get(gid).push({
                break: Number(row.Break) || 0,
                lvl: Number(row.lvl) || 0,
                row,
                ...(compEffId ? { compositeEffectId: compEffId } : {}),
            });
        }
        for (const list of discBaseStatByGroup.values()) {
            list.sort((a, b) => (a.break - b.break) || (a.lvl - b.lvl));
        }
    }
}

// ─── Lightweight Hub Metadata Seeding ───────────────────────────────────────────
let _hubMetaSeeded = false;
export function isHubMetaSeeded() { return _hubMetaSeeded; }

export function seedHubMeta(meta) {
    if (!meta || typeof meta !== 'object') return;
    _hubMetaSeeded = true;
    if (meta.chars && typeof meta.chars === 'object') {
        for (const [k, v] of Object.entries(meta.chars)) {
            const cid = parseInt(k, 10);
            if (!cid || !v || !v.name) continue;
            if (!actorNameMap.has(cid)) actorNameMap.set(cid, v.name);
            if (!charMeta.has(cid)) {
                charMeta.set(cid, {
                    name: v.name,
                    shortName: v.short_name || v.name,
                    element: v.element || null,
                    star: 0,
                    klass: null,
                    potLayout: null,
                });
            }
        }
    }
    if (meta.monsters && typeof meta.monsters === 'object') {
        for (const [k, v] of Object.entries(meta.monsters)) {
            const sid = parseInt(k, 10);
            if (!sid || !v) continue;
            if (v.name && !actorNameMap.has(sid)) actorNameMap.set(sid, v.name);
            if (v.icon && !monsterIconMap.has(sid)) monsterIconMap.set(sid, v.icon);
        }
    }
    if (Array.isArray(meta.f2p_discs)) {
        for (const did of meta.f2p_discs) {
            const numId = Number(did);
            if (numId && !discF2pMap.has(numId)) discF2pMap.set(numId, true);
        }
    }
}

// ─── Public init ──────────────────────────────────────────────────────────────
export async function initTables() {
    const bin = `${DATA_ROOT}EN/bin/`;
    const lang = `${DATA_ROOT}EN/language/en_US/`;

    const URLS = [
        [`${DATA_ROOT}character.json`, 'char'],
        [`${bin}HitDamage.json`, 'hit'],
        [`${bin}Skill.json`, 'skill'],
        [`${lang}Skill.json`, 'skillLang'],
        [`${DATA_ROOT}item.json`, 'itemRoot'],
        [`${bin}Effect.json`, 'effect'],
        [`${bin}Item.json`, 'item'],
        [`${lang}Item.json`, 'itemLang'],
        [`${bin}SubNoteSkill.json`, 'subNote'],
        [`${lang}SubNoteSkill.json`, 'subNoteLang'],
        [`${bin}AffinityLevel.json`, 'affinity'],
        [`${bin}EffectValue.json`, 'effectValue'],
        [`${bin}TravelerDuelChallengeAffix.json`, 'affix'],
        [`${lang}TravelerDuelChallengeAffix.json`, 'affixLang'],
        [`${bin}Buff.json`, 'buff'],
        [`${bin}BuffValue.json`, 'buffValue'],
        [`${bin}Word.json`, 'word'],
        [`${lang}Word.json`, 'wordLang'],
        [`${bin}Talent.json`, 'talent'],
        [`${lang}Talent.json`, 'talentLang'],
        [`${bin}OnceAdditionalAttribute.json`, 'onceAttr'],
        [`${bin}OnceAdditionalAttributeValue.json`, 'onceAttrValue'],
        [`${bin}ScoreBossAbility.json`, 'scoreBoss'],
        [`${lang}ScoreBossAbility.json`, 'scoreBossLang'],
        [`${bin}Potential.json`, 'potential'],
        [`${bin}MonsterSkin.json`, 'monsterSkin'],
        [`${lang}SecondarySkill.json`, 'secSkillLang'],
        [`${bin}SecondarySkill.json`, 'secondarySkill'],
        [`${bin}MainSkill.json`, 'mainSkill'],
        [`${bin}CharacterDes.json`, 'characterDes'],
        [`${bin}ScriptParameter.json`, 'scriptParameter'],
        [`${bin}ScriptParameterValue.json`, 'scriptParameterValue'],
        [`${bin}DiscExtraAttribute.json`, 'discExtraAttr'],
        [`${bin}DiscCompositeAttribute.json`, 'discCompositeAttr'],
        [`${bin}Attribute.json`, 'attribute'],
        [`${DATA_ROOT}blitz.json`, 'blitz'],
        [`${lang}DiscIP.json`, 'discIP'],
        [`${bin}CharGemAttrValue.json`, 'gemAttrValue'],
        [`${bin}Disc.json`, 'disc'],
        [`${bin}SubNoteSkillPromoteGroup.json`, 'subNotePromote'],
        [`${bin}MonsterManual.json`, 'monsterManual'],
        [`${lang}MonsterManual.json`, 'monsterManualLang'],
        [`${lang}CharacterArchiveBaseInfo.json`, 'charArchiveLang'],
        [`${DATA_ROOT}disc.json`, 'discRoot'],
    ];

    const codeHash = computeCodeHash([
        ATTR_NAMES, EFFECT_TYPE_NAMES, HARDCODED_HITS, HARDCODED_EFFECTS,
        extractPrefixedId, extractHitDamageId, forEachParam, forEachBuffParam,
        forEachOnceAdditionalParam, effectTypeHasAttr, attrEffectLabel,
        emblemSlotOfTypeId, emblemLineKeyOf, discEffectStat,
        buildEffectValueTable, buildOnceAttrValueTable, buildActorNameMap,
        buildHitTable, buildEffectTable, buildSkillTable, buildCharStatLadder,
        buildEmblemLineCatalog, buildDiscEditorTables, snapshotRestore, initTables,
    ]);

    let snapshot = null;
    if (typeof indexedDB !== 'undefined' && indexedDB) {
        try { snapshot = await snapshotGet(); } catch {}
    }

    const responses = await Promise.all(URLS.map(([url]) => fetch(url).catch(() => null)));
    const etags = responses.map(r => {
        try { return r ? r.headers.get('ETag') : null; } catch { return null; }
    });

    if (snapshotValid(snapshot, codeHash, etags)) {
        snapshotRestore(snapshot);
        return;
    }

    const [
        jChar, jHit, jSkill, jSkillLang, jItemRoot,
        jEffect, jItem, jItemLang, jSubNote, jSubNoteLang,
        jAffinityLevel, jEffectValue, jAffix, jAffixLang,
        jBuff, jBuffValue, jWord, jWordLang, jTalent, jTalentLang,
        jOnceAttr, jOnceAttrValue, jScoreBoss, jScoreBossLang,
        jPotential, jMonsterSkin, jSecSkillLang, jSecondarySkill, jMainSkill, jCharacterDes, jScriptParameter, jScriptParameterValue,
        jDiscExtraAttr, jDiscCompositeAttr, jAttribute, jBlitz, jDiscIP,
        jGemAttrValue, jDisc, jSubNotePromote, jMonsterManual, jMonsterManualLang, jCharArchiveLang, jDiscRoot,
    ] = await Promise.all(responses.map((res, i) => parseJsonResponse(res, URLS[i][0], URLS[i][1])));

    if (!jChar || !jSkill || !jSkillLang) {
        console.error('[tableResolver] Missing required data files - tables not built');
        return;
    }

    const jItemLangRoot = jItemLang;

    discLangNames.clear();
    if (jItemLangRoot) {
        for (const k in jItemLangRoot) {
            const m = /^Item\.(\d+)\.1$/.exec(k);
            if (!m || typeof jItemLangRoot[k] !== 'string') continue;
            const digits = m[1];
            if (!discLangNames.has(digits)) discLangNames.set(digits, jItemLangRoot[k]);
            if (digits.length === 8 && digits.startsWith('21') && !discLangNames.has(digits.slice(2))) {
                discLangNames.set(digits.slice(2), jItemLangRoot[k]);
            }
        }
    }

    discBonusNotesById.clear();
    if (jDisc && jSubNotePromote) {
        const phasesByGroup = new Map();
        for (const [, val] of Object.entries(jSubNotePromote)) {
            const gid = parseInt(val.GroupId, 10);
            if (!gid) continue;
            const phase = Number(val.Phase) || 0;
            if (!phasesByGroup.has(gid)) phasesByGroup.set(gid, new Map());
            phasesByGroup.get(gid).set(phase, val);
        }
        for (const [, d] of Object.entries(jDisc)) {
            const discId = parseInt(d.Id, 10);
            const gid = parseInt(d.SubNoteSkillGroupId, 10);
            if (!discId || !gid) continue;
            const byPhase = phasesByGroup.get(gid);
            if (!byPhase) continue;
            const out = new Map();
            for (const [phase, val] of byPhase) {
                let parsed = null;
                try { parsed = JSON.parse(val.SubNoteSkills || '{}'); } catch {}
                if (!parsed) continue;
                const list = Object.keys(parsed)
                    .map(k => ({ noteId: parseInt(k, 10), count: parseInt(parsed[k], 10) || 0 }))
                    .filter(n => n.noteId > 0 && n.count > 0)
                    .sort((a, b) => a.noteId - b.noteId);
                out.set(phase, list);
            }
            if (out.size) discBonusNotesById.set(discId, out);
        }
    }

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

    buildDiscEditorTables(
        jDisc, jMainSkill, jSecondarySkill, jDiscExtraAttr,
        jAttribute, jSecSkillLang, jEffectValue, jBuffValue, jDiscCompositeAttr
    );

    // Build compact raw tables for offline hypothetical-disc simulation
    discSimRawTables.clear();
    if (jDisc) {
        const usedMs = new Set();
        const usedSs = new Set();
        for (const d of Object.values(jDisc)) {
            if (d?.MainSkillGroupId) usedMs.add(Number(d.MainSkillGroupId));
            if (d?.SecondarySkillGroupId1) usedSs.add(Number(d.SecondarySkillGroupId1));
            if (d?.SecondarySkillGroupId2) usedSs.add(Number(d.SecondarySkillGroupId2));
        }
        const simMainSkill = {};
        const simSecSkill = {};
        const simEffect = {};
        const simEffectValue = {};
        const simBuff = {};
        const simBuffValue = {};
        const simOnceAttrValue = {};

        const wantEids = new Set();
        const wantBids = new Set();

        for (const [k, row] of Object.entries(jMainSkill || {})) {
            if (usedMs.has(Number(row?.GroupId))) {
                simMainSkill[k] = row;
                for (const eid of (row.EffectId || [])) wantEids.add(String(eid));
            }
        }
        for (const [k, row] of Object.entries(jSecondarySkill || {})) {
            if (usedSs.has(Number(row?.GroupId))) {
                simSecSkill[k] = row;
                for (const eid of (row.EffectId || [])) wantEids.add(String(eid));
            }
        }
        // Include any buff/effect/onceAttr IDs in disc id ranges (1000000..4999999) used by Disc_* C# scripts
        for (const [k, bv] of Object.entries(jBuffValue || {})) {
            const n = Number(k);
            if (n >= 1000000 && n < 5000000) wantBids.add(k);
        }
        for (const [k, ev] of Object.entries(jEffectValue || {})) {
            const n = Number(k);
            if (n >= 1000000 && n < 5000000) wantEids.add(k);
        }
        // Scripts also reference small OnceAdditionalAttributeValue IDs (e.g. 2019/2008),
        // so include the full table rather than filtering by 7-digit disc IDs.
        for (const [k, oav] of Object.entries(jOnceAttrValue || {})) {
            simOnceAttrValue[k] = oav;
        }
        // Trace Effect -> BuffValue -> nested Effects
        const queue = [...wantEids];
        while (queue.length) {
            const eid = queue.pop();
            if (simEffectValue[eid]) continue;
            if (jEffect?.[eid]) simEffect[eid] = jEffect[eid];
            const ev = jEffectValue?.[eid];
            if (ev) {
                simEffectValue[eid] = ev;
                if (Number(ev.EffectType) === 6 && ev.EffectTypeParam1 != null) {
                    wantBids.add(String(ev.EffectTypeParam1));
                }
            }
        }
        for (const bid of wantBids) {
            if (jBuff?.[bid]) simBuff[bid] = jBuff[bid];
            const bv = jBuffValue?.[bid];
            if (bv) {
                simBuffValue[bid] = bv;
                for (const ne of (bv.Effects || [])) {
                    const s = String(ne);
                    if (jEffect?.[s] && !simEffect[s]) simEffect[s] = jEffect[s];
                    if (jEffectValue?.[s] && !simEffectValue[s]) simEffectValue[s] = jEffectValue[s];
                }
            }
        }
        discSimRawTables.set('characterDes', jCharacterDes || {});
        discSimRawTables.set('scriptParameter', jScriptParameter || {});
        discSimRawTables.set('scriptParameterValue', jScriptParameterValue || {});
        discSimRawTables.set('disc', jDisc);
        discSimRawTables.set('mainSkill', simMainSkill);
        discSimRawTables.set('secondarySkill', simSecSkill);
        discSimRawTables.set('effect', simEffect);
        discSimRawTables.set('effectValue', simEffectValue);
        discSimRawTables.set('buff', jBuff || simBuff);
        discSimRawTables.set('buffValue', jBuffValue || simBuffValue);
        discSimRawTables.set('onceAttr', jOnceAttr || {});
        discSimRawTables.set('onceAttrValue', simOnceAttrValue);
    }

    gemAttrValueById.clear();
    gemAttrValueByEffectId.clear();
    if (jGemAttrValue) {
        for (const [k, v] of Object.entries(jGemAttrValue)) {
            const id = parseInt(k, 10);
            if (!id || !v || v.AttrType == null) continue;
            const row = {
                id,
                attrType: parseInt(v.AttrType, 10),
                first: v.AttrTypeFirstSubtype != null ? parseInt(v.AttrTypeFirstSubtype, 10) : null,
                second: v.AttrTypeSecondSubtype != null ? parseInt(v.AttrTypeSecondSubtype, 10) : null,
                value: v.Value != null && v.Value !== '' ? parseFloat(v.Value) : null,
                typeId: v.TypeId != null ? parseInt(v.TypeId, 10) : null,
                level: v.Level != null ? parseInt(v.Level, 10) : null,
                rarity: v.Rarity != null ? 5 - parseInt(v.Rarity, 10) : null,
                effectId: v.EffectId != null ? parseInt(v.EffectId, 10) : null,
            };
            gemAttrValueById.set(id, row);
            if (row.effectId) gemAttrValueByEffectId.set(row.effectId, row);
        }
    }

    potentialNameById.clear();
    if (jPotential && jItemRoot) {
        for (const [k] of Object.entries(jPotential)) {
            const id = parseInt(k, 10);
            if (!id) continue;
            const nm = jItemRoot[k]?.name;
            if (nm && nm !== '?') potentialNameById.set(id, nm);
        }
    }

    buildEmblemLineCatalog();
    buildEffectValueTable(jEffectValue);
    buildOnceAttrValueTable(jOnceAttrValue);
    buildActorNameMap(jChar, jMonsterSkin, jMonsterManual, jMonsterManualLang);
    if (jHit) buildHitTable(jHit, jSkill, jSkillLang, jChar, jPotential, jItemRoot, jWord, jWordLang);

    buildEffectTable({
        jEffect, jItem, jItemLang, jSubNote, jSubNoteLang,
        jAffinityLevel, jAffix, jAffixLang,
        jBuff, jBuffValue, jWord, jWordLang, jTalent, jTalentLang,
        jOnceAttr, jScoreBoss, jScoreBossLang,
        jItemRoot, jItemLangRoot, jSecSkillLang,
        jChar, jSkill, jSkillLang, jPotential, jBlitz, jDiscIP,
        jDisc, jDiscCompositeAttr,
    });

    buildSkillTable(jChar, jSkill, jSkillLang);
    buildCharStatLadder(jChar, jCharArchiveLang);

    discF2pMap.clear();
    if (jDiscRoot) {
        for (const [did, dval] of Object.entries(jDiscRoot)) {
            const numId = Number(did);
            if (!numId || !Array.isArray(dval?.source)) continue;
            if (dval.source.some(s => String(s).toLowerCase() === 'f2p')) {
                discF2pMap.set(numId, true);
            }
        }
    }

    if (typeof indexedDB !== 'undefined' && indexedDB) {
        snapshotPut(codeHash, etags).catch(() => {});
    }
}
