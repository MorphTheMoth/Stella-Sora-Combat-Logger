// ─── engine/discSimulator.js ──────────────────────────────────────────────────
// Offline hypothetical-disc simulator:
//   Layer 1: Generic Effect.json / EffectValue.json / BuffValue.json evaluator
//            (covers all 63 table-driven discs + table-driven secondary skills)
//   Layer 2: Transpiled AIScript.Disc.Disc_* runner via discScriptRuntime.js
//            (covers all 53+ C#-scripted discs)
//   Static : Disc base + star ATK + composite stats + support bonus notes
//   Gain   : Shadow-injects simulated effects into filteredHits and evaluates
//            exact delta via calcHitFields / calcDamage (zero mutation of logs).

import {
    DiscRuntime,
    VirtualActor,
    HotfixEnum,
    CommonHelper,
    ELEMENT_NAME_TO_ENUM,
    CLASS_NAME_TO_ENUM,
} from './discScriptRuntime.js';
import { DISC_SCRIPT_CLASSES, DISC_SCRIPT_META } from './discScripts.generated.js';
import {
    RECORD_SKEY_TO_ATTR,
    charMeta,
    discLangNames,
    discBonusNotesFor,
    discPartByEffectId,
    subNoteEffectIdByNote,
    effectValueTable,
    effectTypeHasAttr,
    dcDiscLadder,
    dcDiscCompositeStat,
    dcDiscStarAtk,
    resolveRecordDiscName,
    resolveActorKey,
    subNoteName,
} from '../data/tables.js';
import {
    calcHitFields,
    calcDamage,
    dcApplyEffectOverrides,
    applyEffectToBuf,
    dcHitCharName,
} from './damage.js';
import { dcDiscLevelInfo } from './levelTables.js';
import { dcDiscNameOf } from './simulations.js';
import { isPlayerHit } from '../core/utils.js';

// Parse "MM:SS.mmm" or numeric seconds to seconds
function parseLogTimeSec(t) {
    if (typeof t === 'number') return t;
    if (typeof t !== 'string' || !t) return 0;
    const parts = t.split(':');
    if (parts.length === 2) {
        return (parseFloat(parts[0]) || 0) * 60 + (parseFloat(parts[1]) || 0);
    }
    if (parts.length === 3) {
        return (parseFloat(parts[0]) || 0) * 3600 + (parseFloat(parts[1]) || 0) * 60 + (parseFloat(parts[2]) || 0);
    }
    return parseFloat(t) || 0;
}

// Prefer the highest ascension at the selected level. When a level is absent,
// retain the existing fallback to the next available level, or the maximum.
export function discLadderRowAtLevel(ladder, level) {
    let next = null;
    let last = null;
    for (const row of ladder || []) {
        if (!last || row.lvl > last.lvl || (row.lvl === last.lvl && row.break > last.break)) last = row;
        if (row.lvl >= level && (!next || row.lvl < next.lvl || (row.lvl === next.lvl && row.break > next.break))) next = row;
    }
    return next || last;
}

// ─── Static stat builder for any hypothetical disc ────────────────────────────
export function buildHypotheticalDiscStaticEffects(discId, { level = 90, copies = 1, slot = 'main' } = {}) {
    const did = Number(discId);
    const discName = resolveRecordDiscName(did) || `Disc ${did}`;
    const rows = [];
    let idx = 0;

    // 1. Base stats from DiscBaseAttr ladder at `level`
    const ladder = dcDiscLadder(did);
    if (ladder && ladder.length) {
        const pick = discLadderRowAtLevel(ladder, level);
        const addStat = (attrType, subType, value, label, isRecord = true, isPercentStat = false) => {
            if (attrType == null || !Number.isFinite(value) || !value) return;
            idx++;
            rows.push({
                configId: 980000000 + idx,
                valueConfigId: 0,
                name: `${discName} : ${label}`,
                shortName: label,
                attrType,
                subType,
                value,
                source: 'Discs',
                effectType: 12,
                isRecord,
                isPercentStat,
                count: 1,
                isHypotheticalDisc: true,
            });
        };
        const starAtk = dcDiscStarAtk(did, copies - 1) || 0;
        const attrs = pick.row || {};
        const flatKeys = new Set(['Atk', 'Hp', 'Def']);
        let statNum = 0;
        let hadAtk = false;
        for (const [sKey, rawVal] of Object.entries(attrs)) {
            const attrType = RECORD_SKEY_TO_ATTR[sKey] ?? null;
            if (attrType == null) continue;
            let val = Number(rawVal) || 0;
            if (sKey === 'Atk') {
                val += starAtk;
                hadAtk = true;
            } else if (!flatKeys.has(sKey) && Math.abs(val) > 2) {
                val = val * 1e-4;
            }
            if (!val) continue;
            statNum++;
            addStat(attrType, 1, val, `Stat ${statNum}`, true, !flatKeys.has(sKey));
        }
        const composite = dcDiscCompositeStat(pick.compositeEffectId);
        if (composite && Number.isFinite(composite.value) && composite.value) {
            rows.push({ ...composite, configId: 982000000 + (++idx), name: `${discName} : Stat ${++statNum}`, shortName: `Stat ${statNum}`, source: 'Discs', count: 1, isPercentStat: true, isHypotheticalDisc: true });
        }
        if (!hadAtk && starAtk) {
            statNum++;
            addStat(1, 1, starAtk, `Stat ${statNum}`, true, false);
        }
    }

    // 2. Support slot bonus notes (when placed in support slot)
    if (slot === 'support') {
        const grants = discBonusNotesFor(did, level);
        for (const n of grants) {
            const effId = subNoteEffectIdByNote.get(n.noteId);
            const per = effId != null ? effectValueTable.get(effId + 10) : null;
            if (per && per.attrType != null && per.value) {
                idx++;
                rows.push({
                    configId: 981000000 + idx,
                    valueConfigId: 0,
                    name: `${discName} : ${subNoteName(n.noteId)} (+${n.count})`,
                    shortName: `${subNoteName(n.noteId)} (+${n.count})`,
                    attrType: per.attrType,
                    subType: per.subType || 1,
                    value: per.value * n.count,
                    source: 'Discs',
                    effectType: 12,
                    isRecord: false,
                    isPercentStat: true,
                    count: 1,
                    isHypotheticalDisc: true,
                });
            }
        }
    }
    return rows;
}

// ─── Layer 1: Table-driven Effect.json / EffectValue.json runner ──────────────
function parseBuffTagParam(param) {
    if (param == null || param === '') return 0;
    const n = Number(param);
    if (Number.isFinite(n) && n !== 0 && String(param).trim() === String(n)) return n;
    return CommonHelper.StringToHash(String(param));
}

function parseConditionIntList(param) {
    if (param == null || param === '') return [];
    if (Array.isArray(param)) return param.map(Number).filter(Number.isFinite);
    return String(param).split(',').map(s => Number(s.trim())).filter(Number.isFinite);
}

function checkCondition(cond, param, actor, ctx) {
    const c = Number(cond) || 1;
    if (c === 1 || c === 0) return true; // DEFAULT / NONE
    const rawParam = param;
    const p = Number(param) || 0;
    switch (c) {
        case 2: // HEALTHUP (hp% >= p)
            return (actor?._hpPct ?? 100) >= p;
        case 3: // HEALTHDOWN (hp% <= p)
            return (actor?._hpPct ?? 100) <= p;
        case 4: // CARRYBUFFID
            return !!actor?.buffComponent?.CheckBuffByBuffID(p);
        case 6: // CARRYBUFFIDENTIFYING / TAG (string tags are hashed)
            return !!actor?.buffComponent?.CheckBuffByBuffTag(parseBuffTagParam(rawParam));
        case 7: // SKILLSLOTTYPE
            return (ctx.skillSlotType || 0) === p;
        case 8: // HITELEMENTTYPE
            return (ctx.hitElementType || 0) === p;
        case 10: // ACTORELEMENTTYPE
            return (actor?.actorElementInfo?.elementType || 0) === p;
        case 11: // CERTAINBUFFID
            return (ctx.buffId || 0) === p;
        case 18: // HAVE_SHIELD
            return !!actor?.actorShield?.HasShield();
        case 28: { // CERTAIN_MONSTER_EPICTYPE (comma-separated list)
            const list = parseConditionIntList(rawParam);
            if (!list.length) return false;
            const epic = ctx.target?.monsterInfo?.epicType ?? HotfixEnum.monsterEpicType.LORD;
            return list.includes(Number(epic));
        }
        case 29: // TIME_INTERVAL (handled by trigger-19 scheduler)
            return true;
        case 30: // CHARACTER_JOBCLASS
            return (actor?.actorInfo?.jobClass || 0) === p;
        case 41: // SELF_BE_MIANCONTROL
            return !!actor && actor.isPlayer && !actor.isAssist;
        case 42: // SELF_BE_ASSISTANT
            return !!actor && actor.isPlayer && actor.isAssist;
        case 43: // CERTAIN_TYPE_ASSISTANT_IN_BATTLE
            return ctx.rt.players.some(a => a.isAssist && a.actorElementInfo.elementType === p);
        case 44: // CERTAIN_MARK_ELMENT_TYPE
            return (ctx.markElement || 0) === p;
        case 49: // DAMAGE_NOT_NORMAL
            return ctx.damageType != null && Number(ctx.damageType) !== HotfixEnum.damageType.NORMAL;
        case 50: // WEAKELEMENTTYPE — assume target is weak to the disc's element.
            return true;
        case 54: // CERTAIN_DAMAGETYPE
            return (ctx.damageType || 0) === p;
        case 55: // ASSISTANT_IN_BATTLE
            return ctx.rt.players.some(a => a.isAssist && a.isResident);
        default:
            ctx.rt?._noteApprox?.(`Unsupported condition ${c}`);
            return true;
    }
}

function playerSummons(rt) {
    return rt.monsters.filter(a => a._isPlayerSummon && !a._dead);
}

function resolveEffectTargets(ef, triggerActor, rt, hitTarget, condCtx = null) {
    const t = Number(ef.Target1) || 1;
    let cands = [];
    if (t === 1) cands = triggerActor ? [triggerActor] : [];
    else if (t === 2) cands = hitTarget ? [hitTarget] : [];
    else if (t === 3) cands = rt.players.slice();
    else if (t === 4) cands = rt.players.filter(a => a !== triggerActor);
    else if (t === 5) cands = rt.monsters.filter(a => !a._dead && !a._isPlayerSummon);
    else if (t === 6) cands = rt.mainActor ? [rt.mainActor] : [];
    else if (t === 7) cands = rt.players.filter(a => a.isAssist);
    else if (t === 8) cands = playerSummons(rt);
    else if (t === 9) cands = [...rt.players, ...playerSummons(rt)];
    else if (t === 10) {
        cands = triggerActor ? [triggerActor] : [];
        if (triggerActor) {
            for (const s of rt.monsters) {
                if (!s._dead && s._isPlayerSummon && s._summoner === triggerActor) cands.push(s);
            }
        }
    } else if (t === 11) { // FRIEND_FACTION
        cands = [...rt.players, ...playerSummons(rt)];
    } else if (t === 12) { // FRIEND_AND_ENEMY_FACTION
        cands = [...rt.players, ...rt.monsters.filter(a => !a._dead)];
    } else if (t === 13) { // FROM_ACTOR_SUMMONED
        cands = triggerActor ? playerSummons(rt).filter(s => s._summoner === triggerActor) : [];
    } else if (t === 14) { // TEAMMATE_SUMMONED
        cands = playerSummons(rt).filter(s => s._summoner !== triggerActor);
    } else if (t === 15) { // ENEMY_SUMMONED
        cands = rt.monsters.filter(a => !a._dead && !a._isPlayerSummon && a._isEnemySummon);
    } else if (t === 16) { // FRIEND_AND_ENEMY_SUMMONED
        cands = [...playerSummons(rt), ...rt.monsters.filter(a => !a._dead && !a._isPlayerSummon && a._isEnemySummon)];
    } else if (t === 17) { // TEAMMATE_AND_SUMMONED
        cands = [
            ...rt.players.filter(a => a !== triggerActor),
            ...playerSummons(rt).filter(s => s._summoner !== triggerActor),
        ];
    } else {
        rt._noteApprox?.(`Unknown target type ${t}`);
        cands = triggerActor ? [triggerActor] : [];
    }
    const seen = new Set();
    return cands.filter(a => {
        if (!a || seen.has(a)) return false;
        seen.add(a);
        const ctx = { ...(condCtx || {}), rt, target: hitTarget };
        return checkCondition(ef.TargetCondition1, ef.TargetParam1, a, ctx);
    });
}

function collectTableEffectIds(discId, copies, h1, h2, tables) {
    const dRow = tables.disc?.[String(discId)];
    if (!dRow) return [];
    const out = [];
    const pushFrom = (tableObj, gid, lv) => {
        if (!gid || !lv || !tableObj) return;
        for (const row of Object.values(tableObj)) {
            if (Number(row.GroupId) === gid && Number(row.Level) === lv) {
                for (const eid of (row.EffectId || [])) {
                    const n = Number(eid);
                    if (n) out.push(n);
                }
                break;
            }
        }
    };
    pushFrom(tables.mainSkill, Number(dRow.MainSkillGroupId) || 0, copies);
    pushFrom(tables.secondarySkill, Number(dRow.SecondarySkillGroupId1) || 0, h1);
    pushFrom(tables.secondarySkill, Number(dRow.SecondarySkillGroupId2) || 0, h2);
    return out;
}

class TableEffectRunner {
    constructor(rt, effectIds, discName) {
        this.rt = rt;
        this.discName = discName;
        this.entries = [];
        this.passiveActorEffects = new Map(); // actorKey -> Array<ef>
        this._inShieldTrigger = false;
        for (const eid of effectIds) {
            const ef = rt.tables.effect?.[String(eid)];
            const ev = rt.tables.effectValue?.[String(eid)];
            if (!ef || !ev) {
                if (ef || ev) rt._noteApprox(`Missing effect data ${eid}`);
                continue;
            }
            const cdSec = Number(ev.CD) > 0 ? Number(ev.CD) / 10000 : 0;
            const trig = Number(ef.Trigger) || 0;
            const intervalSec = trig === 19 ? Math.max(0, Number(ef.TriggerParam1) || Number(ef.TriggerCondition1Param1) || 0) : 0;
            const delayFirst = Number(ef.TriggerParam2) === 1;
            this.entries.push({ eid, ef, ev, cdSec, lastTriggerAt: -1e9, nextAt: null, intervalSec, delayFirst });
        }
    }

    initPassives() {
        // Trigger == 1 (NOTHING -> always active) and Trigger == 40 (IN_BATTLE_STATE)
        for (const ent of this.entries) {
            const tr = Number(ent.ef.Trigger) || 0;
            if (tr !== 1 && tr !== 40) continue;
            for (const p of this.rt.players) {
                const ctx = { rt: this.rt, passive: true };
                if (!this._matchesTrigger(ent, p, ctx)) continue;
                const res = this._execute(ent, p, null, ctx);
                if (res?.length) {
                    if (!this.passiveActorEffects.has(p.key)) this.passiveActorEffects.set(p.key, []);
                    this.passiveActorEffects.get(p.key).push(...res);
                }
            }
        }
    }

    tick(nowSec) {
        // Trigger 19 CERTAIN_TIME_INTERVAL: periodic effects (e.g. recurring shields).
        for (const ent of this.entries) {
            if ((Number(ent.ef.Trigger) || 0) !== 19) continue;
            const interval = ent.intervalSec;
            if (!(interval > 0)) continue;
            if (ent.nextAt == null) ent.nextAt = ent.delayFirst ? interval : 0;
            let guard = 0;
            while (nowSec >= ent.nextAt - 1e-6 && guard++ < 10000) {
                ent.nextAt += interval;
                const actor = this.rt.mainActor || this.rt.players[0] || null;
                const ctx = { rt: this.rt, target: null, interval: true };
                if (!actor || !this._matchesTrigger(ent, actor, ctx)) continue;
                this._execute(ent, actor, null, ctx);
            }
        }
    }

    onTrigger(triggerCode, actor, ctx) {
        const fullCtx = { ...ctx, rt: this.rt };
        const hitOnceOut = [];
        for (const ent of this.entries) {
            if ((Number(ent.ef.Trigger) || 0) !== triggerCode) continue;
            if (ent.cdSec > 0 && this.rt.nowSec - ent.lastTriggerAt < ent.cdSec - 1e-6) continue;
            if (!this._matchesTrigger(ent, actor, fullCtx)) continue;
            ent.lastTriggerAt = this.rt.nowSec;
            const res = this._execute(ent, actor, ctx.target || null, fullCtx);
            if (res) hitOnceOut.push(...res);
        }
        return hitOnceOut;
    }

    _matchesTrigger(ent, actor, ctx) {
        const ef = ent.ef;
        const c1 = checkCondition(ef.TriggerCondition1, ef.TriggerParam1, actor, ctx);
        const c2 = ef.TriggerCondition2 ? checkCondition(ef.TriggerCondition2, ef.Trigger2Param1, actor, ctx) : true;
        const trigOk = Number(ef.TriggerLogicType) === 2 ? (c1 || c2) : (c1 && c2);
        if (!trigOk) return false;
        const t1 = checkCondition(ef.TakeEffectCondition1, ef.TakeEffectParam1, actor, ctx);
        const t2 = ef.TakeEffectCondition2 ? checkCondition(ef.TakeEffectCondition2, ef.TakeEffect2Param1, actor, ctx) : true;
        return Number(ef.TakeEffectLogicType) === 2 ? (t1 || t2) : (t1 && t2);
    }

    _execute(ent, triggerActor, hitTarget, ctx) {
        const et = Number(ent.ev.EffectType) || 0;
        const targets = resolveEffectTargets(ent.ef, triggerActor, this.rt, hitTarget, ctx);
        if (et === 6) {
            const bid = Number(ent.ev.EffectTypeParam1) || 0;
            if (bid) {
                for (const t of targets) t.buffComponent.AddBuff(bid, triggerActor, 1);
            }
            return null;
        }
        if (et === 42) { // ADD_SHIELD
            const sid = Number(ent.ev.EffectTypeParam1) || ent.eid;
            for (const t of targets) t.actorShield.AddShield(sid, triggerActor);
            if (!this._inShieldTrigger) {
                this._inShieldTrigger = true;
                try {
                    for (const t of targets) this.onTrigger(39, t, {});
                } finally { this._inShieldTrigger = false; }
            }
            return null;
        }
        if (et === 34) { // SPECIAL_ATTR_FIX — current disc data uses subtype 4 = restore Energy
            const sub = Number(ent.ev.EffectTypeFirstSubtype) || 0;
            const val = parseFloat(ent.ev.EffectTypeParam1) || 0;
            if (sub === 4) {
                for (const t of targets) t.AddEnergy(val);
            } else {
                this.rt._noteApprox(`Special attr subtype ${sub}`);
            }
            return null;
        }
        if (et === 45 || et === 54 || et === 55 || et === 58 || et === 59) {
            // HITTED_ADDITIONAL_ATTR_FIX: applies only when the triggering actor is a valid target
            const row = effectValueToSimRow(ent.eid, ent.ev, this.discName, 1);
            if (!row) return null;
            return targets.some(t => t === triggerActor) ? [row] : null;
        }
        if (effectTypeHasAttr(et)) {
            const row = effectValueToSimRow(ent.eid, ent.ev, this.discName, 1);
            if (row) {
                for (const t of targets) {
                    if (!this.passiveActorEffects.has(t.key)) this.passiveActorEffects.set(t.key, []);
                    this.passiveActorEffects.get(t.key).push(row);
                }
            }
        }
        return null;
    }
}

function discEffectPartLabel(eid, fallback) {
    const id = Number(eid) || 0;
    const part = discPartByEffectId.get(id);
    if (part) {
        const k = part.kind || part.part;
        if (k === 'melody' || k === 'copies') return 'Melody';
        if (k === 'h1' || (k === 'harmony' && part.slot === 1)) return 'Harmony 1';
        if (k === 'h2' || (k === 'harmony' && part.slot === 2)) return 'Harmony 2';
    }
    const p = Math.floor((id % 1000) / 100);
    if (p === 0) return 'Melody';
    if (p === 1) return 'Harmony 1';
    if (p === 2) return 'Harmony 2';
    return fallback;
}

// Convert an EffectValue row (or OnceAdditionalAttributeValue row) to the Log Viewer's effect row format
function effectValueToSimRow(eid, ev, discName, stacks = 1) {
    if (!ev) return null;
    const et = Number(ev.EffectType) || 0;
    if (!effectTypeHasAttr(et)) return null;
    const attrType = ev.EffectTypeFirstSubtype != null ? Number(ev.EffectTypeFirstSubtype) : null;
    if (attrType == null) return null;
    const subType = ev.EffectTypeSecondSubtype != null ? Number(ev.EffectTypeSecondSubtype) : 1;
    const val = ev.EffectTypeParam1 != null && ev.EffectTypeParam1 !== '' ? parseFloat(ev.EffectTypeParam1) : 0;
    if (!Number.isFinite(val) || !val) return null;
    const partLabel = discEffectPartLabel(eid, `Effect ${eid}`);
    return {
        configId: Number(eid),
        valueConfigId: Number(eid),
        name: `${discName} : ${partLabel}`,
        attrType,
        subType,
        value: val,
        count: stacks,
        source: 'Discs',
        effectType: et,
        isHypotheticalDisc: true,
    };
}

export function onceAttrToSimRows(onceId, count, tables, discName, hitElementType, rt = null, actor = null) {
    const config = tables.onceAttr?.[String(onceId)];
    const type = Number(config?.LevelTypeData ?? config?.levelTypeData) || 0;
    // Monster actors resolve level type 0 in C# (GetValueConfigIdByLevelType);
    // player actors and player summons resolve via the disc skill level.
    const skillLevel = (!actor || (actor.isMonster && !actor._isPlayerSummon))
        ? 0
        : (type === 6 && rt ? rt._getDiscSkillLevel(rt.discId, config.LevelData) : 0);
    const baseId = Number(onceId);
    const valueId = baseId + skillLevel * 10;
    const oav = tables.onceAttrValue?.[String(valueId)]
        || (skillLevel !== 0 ? tables.onceAttrValue?.[String(baseId)] : null);
    if (!oav) return [];
    const out = [];
    const partLabel = discEffectPartLabel(onceId, `Effect ${onceId}`);
    const hitElem = Number(hitElementType) || 0;
    for (let s = 1; s <= 3; s++) {
        const at = Number(oav[`AttributeType${s}`]) || 0;
        // OnceAdditionalAttributeValue stores values in 1/10000 units.
        const val = Number(oav[`Value${s}`]) / 10000;
        if (!at || !Number.isFinite(val) || !val) continue;
        const et = Number(oav[`ElementType${s}`]) || 0;
        if (et && et !== hitElem) continue;
        const subType = Number(oav[`ParameterType${s}`]) || 1;
        out.push({
            configId: Number(onceId),
            valueConfigId: valueId,
            name: `${discName} : ${partLabel}`,
            attrType: at,
            subType,
            value: val,
            count: count || 1,
            source: 'Discs',
            effectType: 45,
            isHypotheticalDisc: true,
        });
    }
    return out;
}

function snapshotActorBuffEffects(actor, tables, discName) {
    const out = [];
    for (const b of actor.buffComponent.buffs.values()) {
        const bv = tables.buffValue?.[String(b.buffId)];
        if (!bv || !Array.isArray(bv.Effects)) continue;
        for (const eid of bv.Effects) {
            const ev = tables.effectValue?.[String(eid)];
            const row = effectValueToSimRow(eid, ev, discName, b.stacks);
            if (row) out.push(row);
        }
    }
    return out;
}

// ─── Main Replay Entry Point ──────────────────────────────────────────────────
export function simulateDiscOnLog(allEvents, originRecord, discSpec, tables) {
    const discId = Number(discSpec.discId);
    const copies = Math.max(1, Math.min(6, Number(discSpec.copies) || 1));
    const h1 = Math.max(0, Math.min(5, Number(discSpec.h1) || 0));
    const h2 = Math.max(0, Math.min(5, Number(discSpec.h2) || 0));
    const level = Math.max(1, Math.min(90, Number(discSpec.level) || 90));
    const slot = discSpec.slot === 'support' ? 'support' : 'main';
    const fateCardCount = Math.max(0, Number(discSpec.fateCardCount) || 0);
    const manualFateCards = fateCardCount > 0;
    const discName = resolveRecordDiscName(discId) || discLangNames.get(String(discId)) || `Disc ${discId}`;

    const staticEffects = buildHypotheticalDiscStaticEffects(discId, { level, copies, slot });

    // Support-slot discs ONLY contribute static stats + bonus notes (no Main/Secondary skill triggers)
    if (slot === 'support') {
        return {
            discId,
            discName,
            staticEffects,
            perHitAttackerEffects: new Map(),
            perHitDefenderEffects: new Map(),
            approxReasons: [],
            hasExactEvents: true,
            activeHits: 0,
            totalHits: 0,
        };
    }

    const rt = new DiscRuntime(tables, { discId, copies, h1, h2, fateCardCount });

    // Populate team players from originRecord (slot 0 = Main, slots 1..2 = Assist)
    const teamIds = (originRecord?.team || []).map(Number).filter(Boolean);
    let nextId = 1;
    const ensurePlayer = (charId, idx) => {
        const key = `p:${charId}`;
        if (rt.actors.has(key)) return rt.actors.get(key);
        const meta = charMeta.get(charId) || {};
        const actor = new VirtualActor(rt, {
            key,
            id: nextId++,
            dataID: charId,
            isPlayer: true,
            isMonster: false,
            isAssist: idx > 0,
            elementType: ELEMENT_NAME_TO_ENUM[meta.element] || 0,
            jobClass: CLASS_NAME_TO_ENUM[meta.klass] || 0,
        });
        rt.actors.set(key, actor);
        rt.players.push(actor);
        if (idx === 0) { actor.isMain = true; rt.mainActor = actor; }
        return actor;
    };
    teamIds.forEach((cid, i) => ensurePlayer(cid, i));

    const getOrCreateActor = (actorKey) => {
        if (!actorKey) return null;
        if (rt.actors.has(actorKey)) return rt.actors.get(actorKey);
        const isP = String(actorKey).startsWith('p:');
        const idNum = parseInt(String(actorKey).split(':')[1], 10) || 0;
        if (isP) return ensurePlayer(idNum, rt.players.length);
        const mActor = new VirtualActor(rt, {
            key: actorKey,
            id: nextId++,
            dataID: idNum,
            isPlayer: false,
            isMonster: true,
            isAssist: false,
            epicType: HotfixEnum.monsterEpicType.LORD,
        });
        rt.actors.set(actorKey, mActor);
        rt.monsters.push(mActor);
        return mActor;
    };

    // Keep recorded character/enemy buffs separate from the hypothetical disc.
    // Buff IDs for equipped disc skills conventionally share their main group
    // prefix; replaying them would leak the original disc into every candidate.
    const equippedGroups = new Set((originRecord?.discStats || []).slice(0, 3)
        .map(row => Number(tables.disc?.[String(row.id ?? row.discId)]?.MainSkillGroupId))
        .filter(Boolean));
    if (!(originRecord?.discStats || []).length) {
        for (const row of Object.values(tables.disc || {})) {
            const group = Number(row.MainSkillGroupId);
            if (group) equippedGroups.add(group);
        }
    }
    const isEquippedDiscBuff = id => equippedGroups.has(Math.trunc(Number(id) / 1000));
    const extBuffSources = new Map(); // actorKey -> Map<buffId, VirtualActor>
    const extBuffLeftTime = new Map(); // actorKey -> Map<buffId, number>
    const rememberExtSource = (actor, id, srcActor) => {
        if (!actor || !srcActor) return;
        let m = extBuffSources.get(actor.key);
        if (!m) { m = new Map(); extBuffSources.set(actor.key, m); }
        m.set(id, srcActor);
    };
    const readExternalSnapshot = (actor, snapshot, fallbackSource = null) => {
        if (!actor || !snapshot || !Array.isArray(snapshot.buffs)) return;
        const prevMap = actor.buffComponent.externalBuffs;
        let leftMap = extBuffLeftTime.get(actor.key);
        if (!leftMap) { leftMap = new Map(); extBuffLeftTime.set(actor.key, leftMap); }
        const srcMap = extBuffSources.get(actor.key);
        const nextBuffs = new Map();
        const refreshed = [];
        const seenIds = new Set();
        for (const row of snapshot.buffs) {
            const id = Number(row.configId);
            if (!id || isEquippedDiscBuff(id)) continue;
            seenIds.add(id);
            const prevEntry = prevMap.get(id);
            const fromActor = prevEntry?.from || srcMap?.get(id) || fallbackSource || null;
            const stacks = Number(row.stacks) || 1;
            const meta = actor.buffComponent._buffMeta(id);
            const entry = { buffId: id, stacks, expireAt: null, maxStacks: meta.maxStacks, from: fromActor, tags: meta.tags };
            nextBuffs.set(id, entry);
            const lt = row.leftTime != null ? Number(row.leftTime) : null;
            if (lt != null && Number.isFinite(lt)) {
                const prevLt = leftMap.get(id);
                if (prevLt != null && lt > prevLt + 0.05) {
                    refreshed.push(entry);
                }
                leftMap.set(id, lt);
            }
        }
        for (const id of Array.from(leftMap.keys())) {
            if (!seenIds.has(id)) leftMap.delete(id);
        }
        actor.buffComponent.externalBuffs = nextBuffs;
        for (const entry of refreshed) {
            rt._emitBuffEvent('ACTOR_GET_BUFF', actor, entry);
        }
    };

    // The summon attribute hook can run before or after ActorSpawn. Index the
    // ownership records first so the spawn callback has its summoner either way.
    const minionOwners = new Map();
    for (let index = 0; index < allEvents.length; index++) {
        const ev = allEvents[index];
        if (ev?.Type !== 'CombatEvent' || ev.Event !== 'MinionOwner' || !ev.Actor || !ev.Owner) continue;
        const key = String(ev.Actor);
        if (!minionOwners.has(key)) minionOwners.set(key, []);
        minionOwners.get(key).push({ index, owner: String(ev.Owner) });
    }

    // Detect if log contains new CombatEvent records
    let hasCombatEvents = false;
    let hasBuffEvents = false;
    let hasEnterLeave = false;
    let hasMarkEvents = false;
    let hasHpEvents = false;
    let hasFateCardEvents = false;
    let hasSkillSectionEvents = false;
    let hasShootCostEvents = false;
    let missingTargetRank = false;
    for (let i = 0; i < allEvents.length; i++) {
        const ev = allEvents[i];
        if (ev?.Type === 'Buff' && ev?.SubType === 'Buff') hasBuffEvents = true;
        if (ev?.Type === 'CombatEvent') {
            hasCombatEvents = true;
            if (ev.Event === 'ActorEnter' || ev.Event === 'ActorLeave') hasEnterLeave = true;
            if (ev.Event === 'MarkTrigger') hasMarkEvents = true;
            if (ev.Event === 'HpChanged') hasHpEvents = true;
            if (ev.Event === 'FateCardCount') hasFateCardEvents = true;
            if (ev.Event === 'SkillSectionReduced') hasSkillSectionEvents = true;
            if (ev.Event === 'ShootCost') hasShootCostEvents = true;
        }
    }

    // Correlate each ActorDied with the last hit on that actor (logs may omit Killer).
    const killHitEvents = new Set();
    const deathInfoByEvent = new Map();
    {
        const lastHitByDefender = new Map();
        for (let i = 0; i < allEvents.length; i++) {
            const ev = allEvents[i];
            if (ev?.Type === 'Hit' && ev.Defender) {
                lastHitByDefender.set(String(ev.Defender), ev);
            } else if (ev?.Type === 'CombatEvent' && ev.Event === 'ActorDied' && ev.Actor) {
                const lastHit = lastHitByDefender.get(String(ev.Actor)) || null;
                if (lastHit) killHitEvents.add(lastHit);
                deathInfoByEvent.set(ev, {
                    killerKey: ev.Killer || lastHit?.Attacker || null,
                    lastHit,
                });
            }
        }
    }

    // Layer 1: Table-driven effects
    const tableEids = collectTableEffectIds(discId, copies, h1, h2, tables);
    const tableRunner = new TableEffectRunner(rt, tableEids, discName);
    // Trigger 7 GETBUFF (CERTAINBUFFID) fires from every buff-application event.
    rt._onBuffEvent = (evName, actor, entry, _removeType) => {
        if (evName !== 'ACTOR_GET_BUFF' || !actor || !entry) return;
        tableRunner.onTrigger(7, actor, { target: actor, buffId: entry.buffId });
    };

    // Layer 2: Scripted Disc_* class (if present)
    const scriptPath = tables.disc?.[String(discId)]?.SkillScript;
    const ScriptCls = scriptPath === `AIScript.Disc.Disc_${discId}`
        ? DISC_SCRIPT_CLASSES[String(discId)] || null : null;
    let scriptInst = null;
    if (ScriptCls) {
        try { scriptInst = new ScriptCls(rt); } catch (error) { rt._recordScriptError(error); }
    }

    // Enable both layers at t = 0. Scripts register event listeners first so
    // passive buff effects emitted by tableRunner can reach them.
    if (scriptInst) {
        try { scriptInst.OnEnable(); } catch (error) { rt._recordScriptError(error); }
        try { scriptInst.OnFirstEnterBattleState({ $type: 'AdventureFirstEnterBattleStateEvent', actor: rt.mainActor }); } catch (error) { rt._recordScriptError(error); }
    }
    tableRunner.initPassives();

    const perHitAttackerEffects = new Map();
    const perHitDefenderEffects = new Map();
    const attackTargetsByActor = new Map(); // actorKey -> Set<defenderKey> since last skill cast
    let activeHits = 0;
    let totalHits = 0;
    let seenActorEnter = false;
    const approxSupportLeaveAt = new Map(); // actorKey -> scheduled leave time on old logs

    // Per-actor simulated buff timeline for resolving ev.SnapshotAt on delayed/area/mark hits.
    const actorBuffHistory = new Map(); // actorKey -> Array<{ t: number, sig: string, rows: Array }>
    const buffSig = (actor) => {
        const m = actor?.buffComponent?.buffs;
        if (!m || !m.size) return '';
        let s = '';
        for (const [bid, b] of m) s += `${bid}:${b.stacks};`;
        return s;
    };
    const recordActorBuffsAt = (t) => {
        for (let pi = 0; pi < rt.players.length; pi++) {
            const a = rt.players[pi];
            if (!a) continue;
            const sig = buffSig(a);
            let hist = actorBuffHistory.get(a.key);
            if (!hist) {
                hist = [];
                actorBuffHistory.set(a.key, hist);
            }
            const last = hist.length ? hist[hist.length - 1] : null;
            if (last && last.sig === sig) continue;
            const rows = sig ? snapshotActorBuffEffects(a, tables, discName) : [];
            if (last && Math.abs(last.t - t) < 1e-7) {
                last.sig = sig;
                last.rows = rows;
            } else {
                hist.push({ t, sig, rows });
            }
        }
    };
    const lookupActorBuffsAt = (actor, snapSec, strictBefore) => {
        const hist = actorBuffHistory.get(actor.key);
        if (!hist || !hist.length) return [];
        const cutoff = strictBefore ? snapSec - 1e-6 : snapSec + 1e-6;
        let lo = 0, hi = hist.length - 1, ans = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (hist[mid].t <= cutoff) { ans = mid; lo = mid + 1; }
            else hi = mid - 1;
        }
        return ans >= 0 ? hist[ans].rows : [];
    };
    recordActorBuffsAt(0);
    let lastFrameT = 0;

    for (let i = 0; i < allEvents.length; i++) {
        const ev = allEvents[i];
        if (!ev) continue;
        const tSec = parseLogTimeSec(ev.Time);
        if (tSec > lastFrameT + 1e-7) {
            // Finalize buff state from the previous frame before advancing time.
            recordActorBuffsAt(lastFrameT);
            lastFrameT = tSec;
        }
        const prevNow = rt.nowSec;
        rt.advanceTo(tSec);
        tableRunner.tick(rt.nowSec);
        if (tSec > prevNow + 1e-7) {
            // Record any buff expirations/ticks that occurred on entering tSec.
            recordActorBuffsAt(tSec - 1e-5);
        }
        // Periodic script callback uses real elapsed time since the previous event.
        if (scriptInst && rt.nowSec > prevNow) {
            try { scriptInst.OnUpdate(rt.nowSec - prevNow); } catch (error) { rt._recordScriptError(error); }
        }

        // On old logs without ActorEnter/Leave, auto-leave support actors after 3s idle window
        if (!hasEnterLeave && approxSupportLeaveAt.size) {
            for (const [k, leaveT] of approxSupportLeaveAt) {
                if (tSec >= leaveT) {
                    approxSupportLeaveAt.delete(k);
                    const a = rt.actors.get(k);
                    if (a && a.isResident) {
                        a.isResident = false;
                        if (scriptInst) {
                            try { scriptInst.OnActorLeave({ $type: 'AdventurePlayerLeaveEvent', player: a }); } catch (error) { rt._recordScriptError(error); }
                        }
                    }
                }
            }
        }

        if (ev.Type === 'Buff' && ev.SubType === 'Buff' && ev.Owner && ev.ConfigId && !isEquippedDiscBuff(ev.ConfigId)) {
            const owner = getOrCreateActor(ev.Owner);
            const id = Number(ev.ConfigId);
            const component = owner?.buffComponent;
            if (component && ev.Action === 'Add' && Number(ev.Stacks) > 0) {
                const srcActor = getOrCreateActor(ev.Source);
                rememberExtSource(owner, id, srcActor);
                const entry = component.setExternalBuff(id, Number(ev.Stacks), srcActor);
                rt._emitBuffEvent('ACTOR_GET_BUFF', owner, entry);
            } else if (component && ev.Action === 'Remove') {
                const entry = component.externalBuffs.get(id);
                component.externalBuffs.delete(id);
                extBuffLeftTime.get(owner.key)?.delete(id);
                if (entry) rt._emitBuffEvent('ACTOR_REMOVE_BUFF', owner, entry, Number(ev.Reason) || 0);
            }
            continue;
        }

        if (ev.Type === 'CombatEvent') {
            const actor = getOrCreateActor(ev.Actor);
            const target = getOrCreateActor(ev.Target);
            if (ev.Event === 'ActorEnter' && actor) {
                seenActorEnter = true;
                actor.isResident = true;
                if (scriptInst) try { scriptInst.OnActorEnter({ $type: 'AdventurePlayerEnterEvent', player: actor }); } catch (error) { rt._recordScriptError(error); }
            } else if (ev.Event === 'ActorLeave' && actor) {
                actor.isResident = false;
                if (scriptInst) try { scriptInst.OnActorLeave({ $type: 'AdventurePlayerLeaveEvent', player: actor }); } catch (error) { rt._recordScriptError(error); }
            } else if (ev.Event === 'MarkTrigger') {
                const mEvt = {
                    $type: 'AdventureElementMarkTriggerEvent',
                    triggerActor: actor,
                    markActor: target,
                    elementType: Number(ev.Element) || 0,
                    elementTag: Number(ev.ElementTag) || 0,
                    markTriggerType: Number(ev.TriggerType) || 0,
                };
                if (scriptInst) try { scriptInst.OnElementMarkTrigger(mEvt); } catch (error) { rt._recordScriptError(error); }
                tableRunner.onTrigger(32, actor, { markElement: mEvt.elementType, target });
                tableRunner.onTrigger(41, actor, { markElement: mEvt.elementType, target });
            } else if (ev.Event === 'ShieldAdd') {
                const toA = getOrCreateActor(ev.To);
                if (toA) toA.actorShield._hasShield = true;
                rt.emit('ACTOR_ADD_SHIELD', {
                    $type: 'AdventureActorAddShield',
                    from: getOrCreateActor(ev.From),
                    to: toA,
                    shieldId: Number(ev.ShieldId) || 0,
                });
                tableRunner.onTrigger(39, toA, {});
            } else if (ev.Event === 'MinionOwner' && actor) {
                actor._summoner = getOrCreateActor(ev.Owner);
                actor._isPlayerSummon = !!actor._summoner?.isPlayer;
            } else if (ev.Event === 'HpChanged' && actor) {
                const currentHp = Number(ev.CurrentHp);
                const maxHp = Number(ev.MaxHp);
                if (Number.isFinite(currentHp) && Number.isFinite(maxHp) && maxHp > 0) {
                    // Main-control actor is immortal in simulated state; HP% still tracks.
                    actor._hpPct = currentHp / maxHp * 100;
                }
                rt.emit('ACTOR_HP_CHANGED', {
                    $type: 'AdventureActorHpChangedEvent', sender: actor, actor,
                    currentHp, maxHp, isCovery: !!ev.IsRecovery,
                });
            } else if (ev.Event === 'ActorSpawn' && actor) {
                const links = minionOwners.get(String(ev.Actor)) || [];
                const closest = links.reduce((best, link) => !best || Math.abs(link.index - i) < Math.abs(best.index - i) ? link : best, null);
                if (closest) actor._summoner = getOrCreateActor(closest.owner);
                actor._isPlayerSummon = !!actor._summoner?.isPlayer;
                actor._spawned = true;
                actor._dead = false;
                rt.emit('ADVENTURE_ACTOR_SPAWN', { $type: 'AdventurActorSpawned', actor, sender: actor });
                tableRunner.onTrigger(37, actor, {});
            } else if (ev.Event === 'ShootCost' && actor) {
                rt.emit('ACTOR_SHOOT_COST', {
                    $type: 'AdeventrueShootCost',
                    sender: actor,
                    cost: Number(ev.Cost) || 0,
                });
            } else if (ev.Event === 'SkillSectionReduced' && actor) {
                const sid = Number(ev.SkillId) || 0;
                rt.emit('ADVENTURE_ACTOR_PROACTIVE_REDUCESKILLSECTION', {
                    $type: 'AdventureActorProactiveReduceSkillSectionEvent',
                    sender: actor,
                    skillEventInfo: { skillId: sid, skillSlotType: Number(ev.SkillSlotType) || inferSkillSlotType(sid) },
                });
            } else if (ev.Event === 'SkillEnd') {
                const sid = Number(ev.SkillId) || 0;
                const slotType = Number(ev.SkillSlotType) || inferSkillSlotType(sid);
                const cEvt = {
                    $type: 'AdventureActorCastSkillEndEvent',
                    actor, sender: actor,
                    skillEventInfo: { skillId: sid, skillSlotType: slotType },
                };
                if (scriptInst) scriptInst._dispatchCastSkillEnd(cEvt);
            } else if (ev.Event === 'ActorDied' && actor) {
                // Main character is immortal: ignore death state/hooks for the main actor.
                if (actor.isPlayer && actor.isMain) continue;
                actor._dead = true;
                const dInfo = deathInfoByEvent.get(ev) || null;
                const killer = getOrCreateActor(ev.Killer || dInfo?.killerKey);
                const dEvt = { $type: 'AdventureActorDiedEvent', actor, killer };
                if (scriptInst) {
                    try { scriptInst.OnActorDied(dEvt); } catch (error) { rt._recordScriptError(error); }
                    try { scriptInst.OnDied(dEvt); } catch (error) { rt._recordScriptError(error); }
                    if (killer?.isPlayer && actor?.isMonster) {
                        try { scriptInst.OnPlayerActorKill(killer, actor, dEvt); } catch (error) { rt._recordScriptError(error); }
                        if (rt.mainActor && killer === rt.mainActor) {
                            try { scriptInst.OnMainPlayerActorKill(killer, actor, dEvt); } catch (error) { rt._recordScriptError(error); }
                        }
                    }
                }
                tableRunner.onTrigger(4, killer || rt.mainActor, { target: actor });
            } else if (ev.Event === 'Toughness' && actor) {
                const broken = !!ev.Broken;
                actor.monsterToughnessInfo.isToughnessBroken = broken;
                if (scriptInst) try {
                    scriptInst.OnToughnessState({
                        $type: 'MonsterToughnessStateChangeEvent',
                        actor,
                        source: getOrCreateActor(ev.Source),
                        isToughnessBroken: broken,
                    });
                } catch (error) { rt._recordScriptError(error); }
            } else if (ev.Event === 'PerfectDodge' && actor) {
                if (scriptInst) try { scriptInst.OnPerfectDodge({ $type: 'AdventurePerfectDodgeTrigger', actor }); } catch (error) { rt._recordScriptError(error); }
            } else if (ev.Event === 'FateCardCount') {
                if (!manualFateCards) rt.fateCardCount = Number(ev.Count) || 0;
                rt.emit('ACTOR_REFRESH_FATECARD_INFO', { $type: 'ActorRefreshFateCardInfo' });
            }
            continue;
        }

        if (ev.Type === 'Skill Cast') {
            // Skip room-load skill initialization casts at t=0 before ActorEnter,
            // while preserving intentional pre-combat casts after entering the room.
            if (hasEnterLeave && !seenActorEnter && tSec === 0) continue;
            const sid = Number(ev.SkillId) || 0;
            const cid = Math.trunc(sid / 100000);
            // Monster skill IDs are >= 10,000,000 and use a different prefix space;
            // don't synthesize bogus player actors for them.
            if (sid >= 10000000 && !charMeta.has(cid)) continue;
            if (cid > 0 && !charMeta.has(cid) && rt.actors.has(`p:${cid}`) === false && cid > 999) continue;
            const actor = cid > 0 ? getOrCreateActor(`p:${cid}`) : rt.mainActor;
            if (!actor) continue;
            const slotType = inferSkillSlotType(sid);
            attackTargetsByActor.delete(actor.key);
            if (!hasEnterLeave && actor?.isAssist) {
                if (!actor.isResident) {
                    actor.isResident = true;
                    if (scriptInst) try { scriptInst.OnActorEnter({ $type: 'AdventurePlayerEnterEvent', player: actor }); } catch (error) { rt._recordScriptError(error); }
                }
                approxSupportLeaveAt.set(actor.key, tSec + 3.0);
            }
            const cEvt = {
                $type: 'AdventureActorCastSkillEvent',
                actor, sender: actor,
                skillEventInfo: { skillId: sid, skillSlotType: slotType },
            };
            if (scriptInst) scriptInst._dispatchCastSkill(cEvt);
            tableRunner.onTrigger(6, actor, { skillSlotType: slotType });
            continue;
        }

        if (ev.Type === 'Hit') {
            const fromActor = getOrCreateActor(ev.Attacker);
            const toActor = getOrCreateActor(ev.Defender);
            if (toActor?.isMonster) {
                const rank = Number(ev.DefenderEpicType);
                if (rank >= 1 && rank <= 8) toActor.monsterInfo.epicType = rank;
                else missingTargetRank = true;
            }
            readExternalSnapshot(fromActor, ev.AttackerBuffs, fromActor);
            readExternalSnapshot(toActor, ev.DefenderBuffs, fromActor);
            const hc = ev.HitConfig || {};
            const dmgType = Number(hc.damageType) || 0;
            const skillSlotType = Number(hc.skillSlotType) || 0;
            const elemType = Number(hc.elementType) || fromActor?.actorElementInfo?.elementType || 0;

            if (!hasEnterLeave && fromActor?.isPlayer && fromActor.isAssist) {
                if (!fromActor.isResident) {
                    fromActor.isResident = true;
                    if (scriptInst) try { scriptInst.OnActorEnter({ $type: 'AdventurePlayerEnterEvent', player: fromActor }); } catch (error) { rt._recordScriptError(error); }
                }
                approxSupportLeaveAt.set(fromActor.key, tSec + 3.0);
            }

            if (fromActor) {
                if (!attackTargetsByActor.has(fromActor.key)) attackTargetsByActor.set(fromActor.key, new Set());
                if (toActor) attackTargetsByActor.get(fromActor.key).add(toActor.key);
                fromActor.attackTarget = toActor;
            }
            const hitDamageId = Number(hc.hitDamageId ?? hc.id) || 0;
            const isCrit = !!(ev.DamageParams?.isCrit ?? ev.IsCrit);
            const isKill = killHitEvents.has(ev);
            const onceAttackTargetCount = fromActor ? (attackTargetsByActor.get(fromActor.key)?.size || 1) : 1;

            // 0. OnReceiveAttack (approximated from player->monster hits)
            if (scriptInst && fromActor?.isPlayer && toActor?.isMonster) {
                try {
                    scriptInst.OnReceiveAttack({
                        $type: 'AdventureActorReceiveAttackEvent',
                        from: fromActor,
                        to: toActor,
                        sender: fromActor,
                    }, toActor);
                } catch (error) { rt._recordScriptError(error); }
            }

            // 1. OnBeforeHit (collects per-hit OnceAttrs + Layer 1 HITTED_ADDITIONAL_ATTR_FIX)
            rt._activeHitFromAttrs.length = 0;
            rt._activeHitToAttrs.length = 0;
            const beforeEvt = {
                $type: 'AdventureActorReceiveDamageBeforeHitEvent',
                from: fromActor,
                to: toActor,
                damageType: dmgType,
                skillSlotType,
                elementType: elemType,
                hitDamageId,
                skillId: Number(hc.skillId) || 0,
                isCrit,
                isKill,
                onceAttackTargetCount,
            };
            if (scriptInst) scriptInst._dispatchBeforeHit(beforeEvt);
            const tableHitOnce = tableRunner.onTrigger(2, fromActor, {
                target: toActor,
                damageType: dmgType,
                skillSlotType,
                hitElementType: elemType,
            });

            // 2. Snapshot active simulated buffs + passives + once-attrs for this hit
            if (isPlayerHit(ev)) {
                totalHits++;
                const atkRows = [];
                if (fromActor) {
                    const passives = tableRunner.passiveActorEffects.get(fromActor.key);
                    if (passives) atkRows.push(...passives);
                    const snapSec = ev.SnapshotAt ? parseLogTimeSec(ev.SnapshotAt) : tSec;
                    if (ev.SnapshotAt && snapSec < tSec - 1e-4) {
                        // Delayed mark explosions snapshot before MarkTrigger buffs at snapSec;
                        // area/projectile hits snapshot at snapSec (including casts at snapSec).
                        const strictBefore = dmgType === HotfixEnum.damageType.MARK;
                        atkRows.push(...lookupActorBuffsAt(fromActor, snapSec, strictBefore));
                    } else {
                        atkRows.push(...snapshotActorBuffEffects(fromActor, tables, discName));
                    }
                }
                for (const o of rt._activeHitFromAttrs) {
                    atkRows.push(...onceAttrToSimRows(o.id, o.count, tables, discName, elemType, rt, o.actor || fromActor));
                }
                if (tableHitOnce?.length) atkRows.push(...tableHitOnce);

                const defRows = [];
                if (toActor) {
                    defRows.push(...snapshotActorBuffEffects(toActor, tables, discName));
                }
                for (const o of rt._activeHitToAttrs) {
                    defRows.push(...onceAttrToSimRows(o.id, o.count, tables, discName, elemType, rt, o.actor || toActor));
                }

                if (atkRows.length) perHitAttackerEffects.set(ev, atkRows);
                if (defRows.length) perHitDefenderEffects.set(ev, defRows);
                if (atkRows.length || defRows.length) activeHits++;
            }

            // 3. OnReceiveDamage (updates buffs/stacks for subsequent hits)
            const dmgEvt = {
                $type: 'AdventureActorReceiveDamageEvent',
                from: fromActor,
                to: toActor,
                damageType: dmgType,
                skillSlotType,
                elementType: elemType,
                hitDamageId,
                skillId: Number(hc.skillId) || 0,
                isCrit,
                isKill,
                onceAttackTargetCount,
            };
            if (scriptInst) scriptInst._dispatchReceiveDamage(dmgEvt);
            if (!fromActor?.isPlayer && toActor?.isPlayer) {
                tableRunner.onTrigger(3, toActor, { target: fromActor, damageType: dmgType, hitElementType: elemType });
            }

            // On old logs without explicit MarkTrigger events, synthesize from MARK hits
            if (!hasMarkEvents && dmgType === HotfixEnum.damageType.MARK) {
                const mEvt = {
                    $type: 'AdventureElementMarkTriggerEvent',
                    triggerActor: fromActor,
                    markActor: toActor,
                    elementType: elemType,
                    elementTag: 0,
                    markTriggerType: 0,
                };
                if (scriptInst) try { scriptInst.OnElementMarkTrigger(mEvt); } catch (error) { rt._recordScriptError(error); }
                tableRunner.onTrigger(32, fromActor, { markElement: elemType, target: toActor });
                tableRunner.onTrigger(41, fromActor, { markElement: elemType, target: toActor });
            }
        }
    }

    if (scriptInst) {
        try { scriptInst.OnDisable(); } catch (error) { rt._recordScriptError(error); }
    }

    const usesHaveShieldCond = tableRunner.entries.some(ent => {
        const ef = ent.ef;
        return ef && [ef.TriggerCondition1, ef.TriggerCondition2, ef.TakeEffectCondition1, ef.TakeEffectCondition2, ef.TargetCondition1, ef.TargetCondition2].some(c => Number(c) === 18);
    });
    const rawMeta = ScriptCls ? DISC_SCRIPT_META[String(discId)] || [] : [];
    const approxReasons = rawMeta.filter(r => {
        // Any log with CombatEvent records was produced by the modern logger that
        // emits all of these events; 0 occurrences simply means none happened.
        if (hasCombatEvents && (
            r === 'OnField' ||
            r === 'MarkTrigger' ||
            r === 'HpChange' ||
            r === 'FateCardCount' ||
            r === 'ShootCost' ||
            r === 'Skill section changes may be missing' ||
            r === 'ShieldAdd' ||
            r === 'SummonSpawn' ||
            r === 'Toughness' ||
            r === 'PerfectDodge'
        )) return false;
        if (r === 'FateCardCount' && manualFateCards) return false;
        if (r === 'Target rank assumed' && !missingTargetRank) return false;
        if (r === 'External buffs may be missing' && hasBuffEvents) return false;
        if (r === 'ShieldGrant' && !usesHaveShieldCond) return false;
        return true;
    });
    for (const reason of rt.approxReasons) {
        if (!approxReasons.includes(reason)) approxReasons.push(reason);
    }

    for (const error of rt.scriptErrors) approxReasons.push(`Script error: ${error}`);

    return {
        discId,
        discName,
        staticEffects,
        perHitAttackerEffects,
        perHitDefenderEffects,
        approxReasons,
        hasExactEvents: hasCombatEvents,
        activeHits,
        totalHits,
    };
}

function inferSkillSlotType(skillId) {
    const id = Math.abs(Number(skillId) || 0);
    const rem = id % 100000;
    if (rem >= 10000 && rem <= 19999) return HotfixEnum.skillSlotType.NORMAL;
    if (rem >= 20000 && rem <= 29999) return HotfixEnum.skillSlotType.A; // Dodge
    if (rem >= 31000 && rem <= 33999) return HotfixEnum.skillSlotType.B; // Skill / Assist Skill
    if (rem >= 40000 && rem <= 49999) return HotfixEnum.skillSlotType.D; // Ultimate
    if (rem >= 70000 && rem <= 79999) return HotfixEnum.skillSlotType.C; // Special Skill
    if (rem >= 30000 && rem <= 39999) return HotfixEnum.skillSlotType.B;
    return HotfixEnum.skillSlotType.B;
}

// ─── Stat-buffer injection helper (applies simulated rows onto cloned Float64Array) ─
function applySimRowsToBuf(baseBuf, rows, elemType) {
    if (!rows || !rows.length) return baseBuf;
    let buf = null;
    const getBuf = () => {
        if (!buf) buf = new Float64Array(baseBuf);
        return buf;
    };
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const count = r.count != null ? r.count : 1;
        applyEffectToBuf(
            getBuf,
            r.attrType,
            r.subType,
            r.effectType,
            !!r.isRecord,
            false,
            false,
            r.value * count,
            1,
            elemType
        );
    }
    return buf || baseBuf;
}

function evalSimOnBaseHits(baseHits, ctx, disabledEffects, extraStatic, perHitAtk, perHitDef) {
    let total = 0;
    const hasStatic = !!(extraStatic && extraStatic.length);
    for (let i = 0; i < baseHits.length; i++) {
        const bh = baseHits[i];
        const dynAtk = perHitAtk ? perHitAtk.get(bh.ev) : null;
        const dynDef = perHitDef ? perHitDef.get(bh.ev) : null;
        if (!hasStatic && (!dynAtk || !dynAtk.length) && (!dynDef || !dynDef.length)) {
            total += bh.baseDmg;
            continue;
        }
        let aStats = bh.baseA;
        if (hasStatic) aStats = applySimRowsToBuf(aStats, extraStatic, bh.elemType);
        if (dynAtk && dynAtk.length) aStats = applySimRowsToBuf(aStats, dynAtk, bh.elemType);
        let dStats = bh.baseD;
        if (dynDef && dynDef.length) dStats = applySimRowsToBuf(dStats, dynDef, bh.elemType);
        const f = calcHitFields(ctx, bh.ev, { aStats, dStats }, disabledEffects);
        total += calcDamage(f, ctx.bonus, ctx.disabled);
    }
    return total;
}

// Slice the log to the active record/room segment so earlier Origin/Reset
// segments don't mutate simulated buff state.
function sliceReplayEvents(allEvents, originRecord, filteredHits) {
    if (!Array.isArray(allEvents) || !allEvents.length) return allEvents || [];
    const targetRecId = originRecord && originRecord._recordId != null ? originRecord._recordId : null;
    let maxOrig = -Infinity;
    for (const ev of (filteredHits || [])) {
        if (Number.isFinite(ev?._origIndex)) maxOrig = Math.max(maxOrig, ev._origIndex);
    }
    const out = [];
    let currentRecId = null;
    for (let i = 0; i < allEvents.length; i++) {
        const ev = allEvents[i];
        if (!ev) continue;
        if (ev.Type === 'Record' || ev.Type === 'Origin') {
            currentRecId = ev._recordId != null ? ev._recordId : currentRecId;
        }
        if (targetRecId != null && currentRecId !== null && currentRecId !== targetRecId) continue;
        if (Number.isFinite(maxOrig) && Number.isFinite(ev._origIndex) && ev._origIndex > maxOrig) break;
        if (ev.Type === 'Reset') { out.length = 0; continue; }
        out.push(ev);
    }
    return out;
}

const ENUM_TO_ELEMENT_NAME = {
    1: 'Aqua',
    2: 'Ignis',
    3: 'Terra',
    4: 'Ventus',
    5: 'Lux',
    6: 'Umbra',
};

// ResidentShop 2 ("Cataclysm Survivor") — 1 per element, all F2P 5★ 12% Elem DMG curve.
export const CATACLYSM_DISC_BY_EET = {
    1: 214021, // Aqua: United by Fate
    2: 214019, // Ignis: One Shot, One Down
    3: 214023, // Terra: Colors Pierce the Grey
    4: 214018, // Ventus: Lemon & Black Tea
    5: 214020, // Lux: Sparkling Moment
    6: 214022, // Umbra: The Meow
};

// Item 86005 ("Exclusive Melodic Collection") — Battle Pass Series 1 (15% Elem DMG + elem notes).
export const BP1_DISC_BY_EET = {
    1: 214031, // Aqua: The Clash of Blade and Axe
    2: 214001, // Ignis: Meowing Cat God
    3: 214033, // Terra: Dancing with the Bones
    4: 214002, // Ventus: Sky, Flowers, Poem
    5: 214030, // Lux: A Moment in the Afternoon
    6: 214032, // Umbra: Dream Factory of ☆Truth
};

function buildDiscBaselinePreset(mode, { targetEET, level, h1, h2, fateCardCount, replayEvents, originRecord, tables }) {
    const elemName = ENUM_TO_ELEMENT_NAME[targetEET] || '';
    const catId = CATACLYSM_DISC_BY_EET[targetEET] || null;
    const bp1Id = BP1_DISC_BY_EET[targetEET] || null;

    if (mode === 'f2p_bp') {
        const staticEffects = [];
        // Main: 2x Off-Element F2P C1 discs (ATK only so off-element DMG% never leaks to supports)
        const atkRefId = catId || CATACLYSM_DISC_BY_EET[4];
        const offElemAtk = buildHypotheticalDiscStaticEffects(atkRefId, { level, copies: 1, slot: 'main' })
            .filter(r => r.attrType === 1);
        staticEffects.push(...offElemAtk, ...offElemAtk);

        // Support: 1x C6 <Elem> F2P disc + 2x C1 BP Series 1 discs (with Support notes)
        if (catId) {
            staticEffects.push(...buildHypotheticalDiscStaticEffects(catId, { level, copies: 6, slot: 'support' }));
        }
        if (bp1Id) {
            const bpRows = buildHypotheticalDiscStaticEffects(bp1Id, { level, copies: 1, slot: 'support' });
            staticEffects.push(...bpRows, ...bpRows);
        }

        const catName = catId ? resolveRecordDiscName(catId) : 'F2P';
        const bpName = bp1Id ? resolveRecordDiscName(bp1Id) : 'BP';
        const atkVal = offElemAtk[0]?.value ? Math.round(offElemAtk[0].value) : 0;
        return {
            id: 'f2p_bp',
            hasEffects: staticEffects.length > 0,
            staticEffects,
            perHitAttackerEffects: null,
            perHitDefenderEffects: null,
            summary: {
                id: 'f2p_bp',
                label: `2× Off-Elem + C6 ${elemName || 'Elem'} F2P + 2× C1 BP`,
                detail: `Main: 2× Off-Element F2P (Lv${level} C1, ${atkVal} ATK each) · Support: 1× C6 ${catName} + 2× C1 ${bpName} (with notes)`,
            },
        };
    }

    if (mode === 'quad12_cataclysm') {
        const staticEffects = [];
        let perHitAttackerEffects = null;
        let perHitDefenderEffects = null;
        if (catId) {
            // 4x C6 12% Elem DMG disc static stats (ATK + 12% Elem DMG)
            const statStick = buildHypotheticalDiscStaticEffects(catId, { level, copies: 6, slot: 'main' });
            for (let i = 0; i < 4; i++) staticEffects.push(...statStick);

            // 1x C6 Cataclysm disc (Main slot, with Melody + Harmony skills simulated)
            const catSim = simulateDiscOnLog(replayEvents, originRecord, {
                discId: catId,
                slot: 'main',
                level,
                copies: 6,
                h1,
                h2,
                fateCardCount,
            }, tables);
            staticEffects.push(...catSim.staticEffects);
            perHitAttackerEffects = catSim.perHitAttackerEffects;
            perHitDefenderEffects = catSim.perHitDefenderEffects;
        }
        const catName = catId ? resolveRecordDiscName(catId) : 'Cataclysm';
        return {
            id: 'quad12_cataclysm',
            hasEffects: staticEffects.length > 0 || !!(perHitAttackerEffects?.size) || !!(perHitDefenderEffects?.size),
            staticEffects,
            perHitAttackerEffects,
            perHitDefenderEffects,
            summary: {
                id: 'quad12_cataclysm',
                label: `4× C6 12% ${elemName || 'Elem'} + C6 ${catName}`,
                detail: `4× C6 12% ${elemName || 'Elem'} DMG stat-sticks (Lv${level}) + C6 ${catName} (Main, H${h1}/${h2}${fateCardCount ? `, ${fateCardCount} cards` : ''})`,
            },
        };
    }

    return {
        id: 'none',
        hasEffects: false,
        staticEffects: [],
        perHitAttackerEffects: null,
        perHitDefenderEffects: null,
        summary: {
            id: 'none',
            label: 'no-disc baseline',
            detail: 'All equipped discs stripped',
        },
    };
}

// Element-specific composite stats must cover at least 30% of the baseline
// with both the matching damage type and element, not merely the damage type.
export function discCompositeMatchesDamageShare(stat, attrDamage, attrElementDamage, totalDamage) {
    if (!stat || !totalDamage) return false;
    if (stat.effectType === 52 || stat.effectType === 56) {
        return (attrElementDamage.get(`${stat.attrType}:${stat.subType}`) || 0) / totalDamage >= 0.3;
    }
    return (attrDamage.get(stat.attrType) || 0) / totalDamage >= 0.3;
}

const DISC_SANITY_REL_THRESHOLD = 0.03;

function runMainDiscsSanityCheck(baseHits, noDiscDisabled, noDiscBaseDmg, replayEvents, originRecord, ctx, tables, collectedEffects) {
    const warnings = {};
    const discStats = originRecord?.discStats;
    if (!Array.isArray(discStats) || !discStats.length || !baseHits.length || !noDiscBaseDmg) return warnings;

    // Group collected disc effect keys by disc display name (matches buildQuickToggleSpecs / dcGroupSourceMatcher).
    const keysByDiscName = new Map();
    if (Array.isArray(collectedEffects)) {
        for (let i = 0; i < collectedEffects.length; i++) {
            const ef = collectedEffects[i];
            if (!ef || ef.source !== 'Discs' || !ef.key) continue;
            const dn = dcDiscNameOf(ef.name);
            if (!dn) continue;
            let list = keysByDiscName.get(dn);
            if (!list) { list = []; keysByDiscName.set(dn, list); }
            list.push(ef.key);
        }
    }

    const mainCount = Math.min(3, discStats.length);
    for (let idx = 0; idx < mainCount; idx++) {
        const entry = discStats[idx];
        const discId = Number(entry?.id ?? entry?.discId ?? 0);
        if (!discId) continue;
        const discName = resolveRecordDiscName(discId);
        if (!discName || discName === String(discId)) continue;

        const info = dcDiscLevelInfo(ctx, idx);
        const level = Math.max(1, Math.min(90, Number(info?.level ?? info?.levelRec ?? 90) || 90));
        const copies = Math.max(1, Math.min(6, Number(info?.copies ?? info?.copiesRec ?? 1) || 1));
        const h1 = Math.max(0, Math.min(5, Number(info?.harmony?.[0]?.level ?? info?.harmony?.[0]?.rec ?? 0) || 0));
        const h2 = Math.max(0, Math.min(5, Number(info?.harmony?.[1]?.level ?? info?.harmony?.[1]?.rec ?? 0) || 0));

        // 1. True disc value: re-enable only this disc's logged effects over noDiscDisabled.
        const discKeys = keysByDiscName.get(discName) || [];
        let withDiscDmg = noDiscBaseDmg;
        if (discKeys.length) {
            const withDiscDisabled = new Set(noDiscDisabled);
            for (let k = 0; k < discKeys.length; k++) withDiscDisabled.delete(discKeys[k]);
            withDiscDmg = 0;
            for (let i = 0; i < baseHits.length; i++) {
                const ev = baseHits[i].ev;
                const res = dcApplyEffectOverrides(ctx, ev, withDiscDisabled);
                if (res._potentialsDisabled) continue;
                const f = calcHitFields(ctx, ev, res, withDiscDisabled);
                withDiscDmg += calcDamage(f, ctx.bonus, ctx.disabled);
            }
        }
        const truePct = ((withDiscDmg - noDiscBaseDmg) / noDiscBaseDmg) * 100;

        // 2. Simulated disc value at the exact logged level / copies / harmonies.
        const sim = simulateDiscOnLog(replayEvents, originRecord, {
            discId,
            slot: 'main',
            level,
            copies,
            h1,
            h2,
            fateCardCount: 0,
        }, tables);
        const simFullDmg = evalSimOnBaseHits(
            baseHits,
            ctx,
            noDiscDisabled,
            sim.staticEffects,
            sim.perHitAttackerEffects,
            sim.perHitDefenderEffects
        );
        const calcPct = ((simFullDmg - noDiscBaseDmg) / noDiscBaseDmg) * 100;

        // 3. Relative difference by division: |calc / true - 1| > 3%.
        let relDiff = 0;
        let isTooFar = false;
        if (Math.abs(truePct) < 1e-4) {
            isTooFar = Math.abs(calcPct) >= 1e-4;
            relDiff = isTooFar ? Infinity : 0;
        } else {
            relDiff = (calcPct / truePct) - 1;
            isTooFar = Math.abs(relDiff) > DISC_SANITY_REL_THRESHOLD;
        }

        if (isTooFar) {
            warnings[discId] = {
                discId,
                discName,
                truePct,
                calcPct,
                relDiffPct: Number.isFinite(relDiff) ? relDiff * 100 : Infinity,
                level,
                copies,
                h1,
                h2,
            };
        }
    }
    return warnings;
}

// ─── Batch Discs Tab: strip ALL equipped discs, evaluate every disc of main DPS element ─
export async function computeAllDiscsComparison(filteredHits, allEvents, originRecord, opts, ctx, tables, collectedEffects, job = null, cachedSanityWarnings = null, onSanityComputed = null) {
    const level = Math.max(1, Math.min(90, Number(opts?.level) || 90));
    const copies = Math.max(1, Math.min(6, Number(opts?.copies) || 1));
    const rawH1 = Number(opts?.h1);
    const rawH2 = Number(opts?.h2);
    const h1 = Math.max(0, Math.min(5, opts?.h1 != null && Number.isFinite(rawH1) ? rawH1 : 1));
    const h2 = Math.max(0, Math.min(5, opts?.h2 != null && Number.isFinite(rawH2) ? rawH2 : 1));
    const fateCardCount = Math.max(0, Number(opts?.fateCardCount) || 0);
    const baselineMode = opts?.baseline === 'f2p_bp' || opts?.baseline === 'quad12_cataclysm' ? opts.baseline : 'none';
    const replayEvents = sliceReplayEvents(allEvents, originRecord, filteredHits);

    // 1. Identify the team's highest damage-share unit across the active record
    // (not the current hit filter) and use that unit's element for the disc list.
    const targetRecId = originRecord && originRecord._recordId != null ? originRecord._recordId : null;
    const teamHits = [];
    if (targetRecId != null && Array.isArray(allEvents)) {
        for (let i = 0; i < allEvents.length; i++) {
            const ev = allEvents[i];
            if (ev && ev.Type === 'Hit' && ev._recordId === targetRecId) teamHits.push(ev);
        }
    }
    const dealerHits = teamHits.length ? teamHits : filteredHits;
    const recChars = originRecord?.chars || [];
    const nameToCharId = new Map();
    for (const c of recChars) {
        const nm = resolveActorKey('p:' + c.charId);
        if (nm) nameToCharId.set(String(nm).toLowerCase(), Number(c.charId));
    }
    const charDmg = new Map();
    for (let i = 0; i < dealerHits.length; i++) {
        const ev = dealerHits[i];
        if (!isPlayerHit(ev)) continue;
        const f = calcHitFields(ctx, ev);
        const d = calcDamage(f, ctx.bonus, ctx.disabled);
        const name = dcHitCharName(ev) || ev.AttackerDisplay || ev.Attacker || '';
        if (!name) continue;
        charDmg.set(name, (charDmg.get(name) || 0) + d);
    }
    let mainDealerName = '';
    let mainDealerDmg = -1;
    for (const [nm, dmg] of charDmg) {
        if (dmg > mainDealerDmg) { mainDealerDmg = dmg; mainDealerName = nm; }
    }

    // Resolve mainDealerId and element
    let mainDealerId = nameToCharId.get(String(mainDealerName).toLowerCase()) ?? null;
    if (mainDealerId == null) {
        for (const c of recChars) {
            const nm = resolveActorKey('p:' + c.charId);
            if (nm && String(nm).toLowerCase() === mainDealerName.toLowerCase()) {
                mainDealerId = Number(c.charId);
                break;
            }
        }
    }
    if (mainDealerId == null && Array.isArray(originRecord?.team) && originRecord.team.length) {
        mainDealerId = Number(originRecord.team[0]);
        if (!mainDealerName) mainDealerName = resolveActorKey('p:' + mainDealerId) || `Char ${mainDealerId}`;
    }
    const meta = mainDealerId != null ? (charMeta.get(mainDealerId) || null) : null;
    const mainDealerElem = meta?.element || '';
    const targetEET = ELEMENT_NAME_TO_ENUM[mainDealerElem] || 0;

    // 2. Strip ALL currently equipped discs via noDiscDisabled.
    // Support-disc bonus notes are already subtracted automatically via dcNoteRowBonus
    // when their source==='Discs' display rows are disabled; keep Star Tower Notes intact.
    const noDiscDisabled = new Set(ctx.effectsDisabled);
    if (Array.isArray(collectedEffects)) {
        for (let i = 0; i < collectedEffects.length; i++) {
            const ef = collectedEffects[i];
            if (ef && ef.source === 'Discs' && ef.key) {
                noDiscDisabled.add(ef.key);
            }
        }
    }

    // Precompute no-disc baseline once for all player hits
    const noDiscBaseHits = [];
    let noDiscBaseDmg = 0;
    for (let i = 0; i < filteredHits.length; i++) {
        const ev = filteredHits[i];
        if (!isPlayerHit(ev)) continue;
        const res = dcApplyEffectOverrides(ctx, ev, noDiscDisabled);
        if (res._potentialsDisabled) continue;
        const elemType = Number(ev.HitConfig?.elementType) || 0;
        const f = calcHitFields(ctx, ev, res, noDiscDisabled);
        const d = calcDamage(f, ctx.bonus, ctx.disabled);
        noDiscBaseHits.push({ ev, baseA: res.aStats, baseD: res.dStats, elemType, baseDmg: d });
        noDiscBaseDmg += d;
    }

    const totalHits = noDiscBaseHits.length;
    if (!totalHits || !noDiscBaseDmg) {
        return {
            mainDealer: { name: mainDealerName, id: mainDealerId, element: mainDealerElem, eet: targetEET },
            noDiscBaseDmg,
            baselineDmg: noDiscBaseDmg,
            baseline: baselineMode,
            baselineSummary: { id: baselineMode, label: 'no-disc baseline', detail: '' },
            totalHits,
            mainDiscs: [],
            supportDiscs: [],
            discs: [],
            sanityWarnings: {},
        };
    }

    // Sanity check always compares against true no-disc baseline.
    let sanityWarnings = cachedSanityWarnings;
    if (!sanityWarnings) {
        sanityWarnings = runMainDiscsSanityCheck(
            noDiscBaseHits, noDiscDisabled, noDiscBaseDmg, replayEvents, originRecord, ctx, tables, collectedEffects
        );
        if (typeof onSanityComputed === 'function') onSanityComputed(sanityWarnings);
    }

    // Bake the selected baseline preset into baseHits / baselineDmg.
    const baselinePreset = buildDiscBaselinePreset(baselineMode, {
        targetEET,
        level,
        h1,
        h2,
        fateCardCount,
        replayEvents,
        originRecord,
        tables,
    });
    let baseHits = noDiscBaseHits;
    let baselineDmg = noDiscBaseDmg;
    if (baselinePreset.hasEffects) {
        baseHits = new Array(noDiscBaseHits.length);
        baselineDmg = 0;
        for (let i = 0; i < noDiscBaseHits.length; i++) {
            const bh = noDiscBaseHits[i];
            let baseA = bh.baseA;
            if (baselinePreset.staticEffects.length) {
                baseA = applySimRowsToBuf(baseA, baselinePreset.staticEffects, bh.elemType);
            }
            const dynAtk = baselinePreset.perHitAttackerEffects?.get(bh.ev);
            if (dynAtk && dynAtk.length) {
                baseA = applySimRowsToBuf(baseA, dynAtk, bh.elemType);
            }
            let baseD = bh.baseD;
            const dynDef = baselinePreset.perHitDefenderEffects?.get(bh.ev);
            if (dynDef && dynDef.length) {
                baseD = applySimRowsToBuf(baseD, dynDef, bh.elemType);
            }
            const f = calcHitFields(ctx, bh.ev, { aStats: baseA, dStats: baseD }, noDiscDisabled);
            const d = calcDamage(f, ctx.bonus, ctx.disabled);
            baseHits[i] = { ev: bh.ev, baseA, baseD, elemType: bh.elemType, baseDmg: d };
            baselineDmg += d;
        }
    }

    // Nebula Record Builder classifies ActivityGoods as Event + Shop, and
    // ResidentGoods as Shop. Event takes precedence for the separate toggles.
    const eventIds = new Set([214003, 214024, 214039, 214040, 214041, 214042, 214043, 214046, 214047, 214050, 214052, 214053, 214056, 214058, 214060, 214062, 214067, 214069, 214071, 214073]);
    const shopIds = new Set([213001, 213002, 213021, 213022, 213023, 213024, 213025, 213026, 214009, 214010, 214011, 214012, 214013, 214014, 214018, 214019, 214020, 214021, 214022, 214023]);

    const discRowsById = new Map();
    for (const d of Object.values(tables.disc || {})) {
        if (d?.Id != null) discRowsById.set(Number(d.Id), d);
    }

    const baseCandidates = [];
    for (const d of Object.values(tables.disc || {})) {
        if (!d?.Id || d.Available === false || d.Visible === false) continue;
        const id = Number(d.Id);
        const discEET = Number(d.EET) || 0;
        // Only discs of the highest-damage-share team unit's element (plus
        // element-less EET 7 neutral discs) belong in the list.
        if (targetEET && discEET !== targetEET && discEET !== 7) continue;
        const name = resolveRecordDiscName(id);
        if (!name || name === String(d.Id)) continue;
        const forced = (opts?.eventC6 && eventIds.has(id)) || (opts?.shopC6 && shopIds.has(id));
        const variants = forced ? [6] : opts?.duplicateC6 ? [1, 6] : [copies];
        for (const variant of variants) {
            const variantTag = forced ? 'c6' : (opts?.duplicateC6 ? String(variant) : 'single');
            baseCandidates.push({ id, name, eet: discEET, forced, variant, variantTag });
        }
    }

    // Extra discs explicitly added by the user in the Discs tab (any element
    // or availability). They are keyed separately and evaluated per slot.
    const addedBySlot = { main: [], support: [] };
    for (const entry of Array.isArray(opts?.addedDiscs) ? opts.addedDiscs : []) {
        const id = Number(entry?.discId ?? entry?.id);
        if (!id) continue;
        const slot = entry?.slot === 'support' ? 'support' : 'main';
        const name = resolveRecordDiscName(id);
        if (!name || name === String(id)) continue;
        if (addedBySlot[slot].some(x => x.id === id)) continue;
        const d = discRowsById.get(id);
        addedBySlot[slot].push({ id, name, eet: Number(d?.EET) || 0 });
    }

    const evalSlot = async (slot) => {
        const candidates = baseCandidates.map(bc => {
            const key = `${slot}:${bc.id}:${bc.variantTag}`;
            const override = opts?.overrides?.[key] || {};
            return {
                id: bc.id,
                name: bc.name,
                eet: bc.eet,
                key,
                forced: bc.forced,
                copies: bc.forced ? 6 : Math.max(1, Math.min(6, Number(override.copies ?? bc.variant))),
                h1: slot === 'support' ? 0 : Math.max(0, Math.min(5, Number(override.h1 ?? h1))),
                h2: slot === 'support' ? 0 : Math.max(0, Math.min(5, Number(override.h2 ?? h2))),
            };
        });
        for (const ad of addedBySlot[slot]) {
            if (candidates.some(c => c.id === ad.id)) continue;
            const key = `added:${slot}:${ad.id}`;
            const override = opts?.overrides?.[key] || {};
            const forced = (opts?.eventC6 && eventIds.has(ad.id)) || (opts?.shopC6 && shopIds.has(ad.id));
            candidates.push({
                id: ad.id,
                name: ad.name,
                eet: ad.eet,
                key,
                forced,
                added: true,
                copies: forced ? 6 : Math.max(1, Math.min(6, Number(override.copies ?? copies))),
                h1: slot === 'support' ? 0 : Math.max(0, Math.min(5, Number(override.h1 ?? h1))),
                h2: slot === 'support' ? 0 : Math.max(0, Math.min(5, Number(override.h2 ?? h2))),
            });
        }

        // 4. Simulate and evaluate each candidate disc on top of no-disc baseline
        const discs = [];
        for (let ci = 0; ci < candidates.length; ci++) {
            if (job?.isCancelled?.()) return null;
            // Yield so a newer request/cancel message can supersede this batch.
            if (ci > 0 && (ci & 1) === 0) await new Promise(resolve => setTimeout(resolve, 0));
            if (job?.isCancelled?.()) return null;
            const cand = candidates[ci];
            const sim = simulateDiscOnLog(replayEvents, originRecord, {
                discId: cand.id,
                slot,
                level,
                copies: cand.copies,
                h1: cand.h1,
                h2: cand.h2,
                fateCardCount,
            }, tables);

            const staticDmg = evalSimOnBaseHits(baseHits, ctx, noDiscDisabled, sim.staticEffects, null, null);
            const fullDmg = evalSimOnBaseHits(baseHits, ctx, noDiscDisabled, sim.staticEffects, sim.perHitAttackerEffects, sim.perHitDefenderEffects);

            const deltaDmg = fullDmg - baselineDmg;
            const deltaPct = (deltaDmg / baselineDmg) * 100;
            const staticPct = ((staticDmg - baselineDmg) / baselineDmg) * 100;
            const dynamicPct = ((fullDmg - staticDmg) / baselineDmg) * 100;

            // Build Effect Impact-style breakdown rows
            const rows = [];

            // Static stat rows (each evaluated individually over baselineDmg)
            for (let si = 0; si < sim.staticEffects.length; si++) {
                const st = sim.staticEffects[si];
                const oneDmg = evalSimOnBaseHits(baseHits, ctx, noDiscDisabled, [st], null, null);
                const pctImpact = ((oneDmg - baselineDmg) / baselineDmg) * 100;
                rows.push({
                    kind: 'static',
                    name: st.shortName || st.name.split(':').slice(1).join(':').trim() || st.name,
                    attrType: st.attrType,
                    subType: st.subType,
                    effectType: st.effectType,
                    isRecord: !!st.isRecord,
                    value: st.value,
                    maxStacks: 1,
                    affectedHits: totalHits,
                    hitCount: totalHits,
                    pctImpact,
                });
            }

            // Dynamic effect rows (aggregate unique simulated effects across baseHits)
            const dynGroups = new Map();
            const collectSide = (perHitMap, side) => {
                if (!perHitMap || !perHitMap.size) return;
                for (let hi = 0; hi < baseHits.length; hi++) {
                    const bh = baseHits[hi];
                    const list = perHitMap.get(bh.ev);
                    if (!list || !list.length) continue;
                    for (let j = 0; j < list.length; j++) {
                        const r = list[j];
                        const gk = `${side}:${r.configId}:${r.attrType}:${r.subType}:${r.effectType}`;
                        let g = dynGroups.get(gk);
                        if (!g) {
                            const shortNm = String(r.name || '').split(':').slice(1).join(':').trim() || `Effect ${r.configId}`;
                            g = {
                                side,
                                name: shortNm,
                                attrType: r.attrType,
                                subType: r.subType,
                                effectType: r.effectType,
                                value: r.value,
                                maxStacks: r.count || 1,
                                perHit: new Map(),
                            };
                            dynGroups.set(gk, g);
                        }
                        if ((r.count || 1) > g.maxStacks) g.maxStacks = r.count || 1;
                        let arr = g.perHit.get(bh.ev);
                        if (!arr) { arr = []; g.perHit.set(bh.ev, arr); }
                        arr.push(r);
                    }
                }
            };
            collectSide(sim.perHitAttackerEffects, 'attacker');
            collectSide(sim.perHitDefenderEffects, 'defender');

            const partMaps = new Map();
            for (const g of dynGroups.values()) {
                const label = /^(Melody|Harmony [12])\b/.exec(g.name)?.[1] || g.name;
                if (!partMaps.has(label)) partMaps.set(label, { attacker: new Map(), defender: new Map() });
                const target = partMaps.get(label)[g.side];
                for (const [ev, effects] of g.perHit) target.set(ev, [...(target.get(ev) || []), ...effects]);
                const oneDmg = evalSimOnBaseHits(
                    baseHits,
                    ctx,
                    noDiscDisabled,
                    null,
                    g.side === 'attacker' ? g.perHit : null,
                    g.side === 'defender' ? g.perHit : null
                );
                const pctImpact = ((oneDmg - baselineDmg) / baselineDmg) * 100;
                rows.push({
                    kind: 'dynamic',
                    side: g.side,
                    name: g.name,
                    attrType: g.attrType,
                    subType: g.subType,
                    effectType: g.effectType,
                    isRecord: false,
                    value: g.value,
                    maxStacks: g.maxStacks,
                    affectedHits: g.perHit.size,
                    hitCount: totalHits,
                    pctImpact,
                });
            }

            const partPcts = {};
            for (const [label, maps] of partMaps) {
                const damage = evalSimOnBaseHits(baseHits, ctx, noDiscDisabled, null, maps.attacker, maps.defender);
                partPcts[label] = (damage - baselineDmg) / baselineDmg * 100;
            }

            discs.push({
                partPcts,
                slot,
                discId: cand.id,
                discName: cand.name,
                eet: cand.eet,
                element: ENUM_TO_ELEMENT_NAME[cand.eet] || '',
                key: cand.key, added: !!cand.added,
                copies: cand.copies, h1: cand.h1, h2: cand.h2,
                deltaDmg,
                deltaPct,
                staticPct,
                dynamicPct,
                activeHits: sim.activeHits,
                totalHits,
                approxReasons: sim.approxReasons,
                sanityWarning: slot === 'main' && sim.hasExactEvents ? (sanityWarnings[cand.id] || null) : null,
                hasExactEvents: sim.hasExactEvents,
                rows,
            });
        }

        discs.sort((a, b) => b.deltaPct - a.deltaPct || a.discName.localeCompare(b.discName));
        return discs;
    };

    const mainDiscs = await evalSlot('main');
    if (mainDiscs === null) return null;
    const supportDiscs = await evalSlot('support');
    if (supportDiscs === null) return null;

    return {
        mainDealer: {
            name: mainDealerName,
            id: mainDealerId,
            element: mainDealerElem,
            eet: targetEET,
        },
        noDiscBaseDmg,
        baselineDmg,
        baseline: baselineMode,
        baselineSummary: baselinePreset.summary,
        totalHits,
        level,
        copies,
        h1,
        h2,
        fateCardCount,
        sanityWarnings,
        mainDiscs,
        supportDiscs,
        discs: mainDiscs,
    };
}
