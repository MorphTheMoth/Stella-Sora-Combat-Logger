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
        const addStat = (attrType, subType, value, label, isRecord = true) => {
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
            addStat(attrType, 1, val, `Stat ${statNum}`, true);
        }
        const composite = dcDiscCompositeStat(pick.compositeEffectId);
        if (composite && Number.isFinite(composite.value) && composite.value) {
            rows.push({ ...composite, configId: 982000000 + (++idx), name: `${discName} : Stat ${++statNum}`, shortName: `Stat ${statNum}`, source: 'Discs', count: 1, isHypotheticalDisc: true });
        }
        if (!hadAtk && starAtk) {
            statNum++;
            addStat(1, 1, starAtk, `Stat ${statNum}`, true);
        }
    }

    // 2. Support slot bonus notes (when placed in support slot)
    if (slot === 'support') {
        const grants = discBonusNotesFor(did);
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
                    count: 1,
                    isHypotheticalDisc: true,
                });
            }
        }
    }
    return rows;
}

// ─── Layer 1: Table-driven Effect.json / EffectValue.json runner ──────────────
function checkCondition(cond, param, actor, ctx) {
    const c = Number(cond) || 1;
    if (c === 1 || c === 0) return true; // DEFAULT / NONE
    const p = Number(param) || 0;
    switch (c) {
        case 2: // HEALTHUP (hp% >= p)
            return (actor?._hpPct ?? 100) >= p;
        case 3: // HEALTHDOWN (hp% <= p)
            return (actor?._hpPct ?? 100) <= p;
        case 4: // CARRYBUFFID
            return !!actor?.buffComponent?.CheckBuffByBuffID(p);
        case 6: // CARRYBUFFIDENTIFYING / TAG
            return !!actor?.buffComponent?.CheckBuffByBuffTag(p);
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
        case 28: // CERTAIN_MONSTER_EPICTYPE
            return (ctx.target?.monsterInfo?.epicType || HotfixEnum.monsterEpicType.LORD) === p;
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
            return (ctx.damageType || 0) !== HotfixEnum.damageType.NORMAL;
        case 50: // WEAKELEMENTTYPE (assume boss weak to team element if matching)
            return true;
        case 54: // CERTAIN_DAMAGETYPE
            return (ctx.damageType || 0) === p;
        case 55: // ASSISTANT_IN_BATTLE
            return ctx.rt.players.some(a => a.isAssist && a.isResident);
        default:
            return true;
    }
}

function resolveEffectTargets(ef, triggerActor, rt, hitTarget) {
    const t = Number(ef.Target1) || 1;
    let cands = [];
    if (t === 1) cands = triggerActor ? [triggerActor] : [];
    else if (t === 2) cands = hitTarget ? [hitTarget] : [];
    else if (t === 3 || t === 6) cands = rt.players.slice();
    else if (t === 4) cands = rt.monsters.slice();
    else cands = triggerActor ? [triggerActor] : rt.players.slice();

    return cands.filter(a => checkCondition(ef.TargetCondition1, ef.TargetParam1, a, { rt, target: hitTarget }));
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
        for (const eid of effectIds) {
            const ef = rt.tables.effect?.[String(eid)];
            const ev = rt.tables.effectValue?.[String(eid)];
            if (!ef || !ev) continue;
            const cdSec = Number(ev.CD) > 0 ? Number(ev.CD) / 10000 : 0;
            this.entries.push({ eid, ef, ev, cdSec, lastTriggerAt: -1e9 });
        }
    }

    initPassives() {
        // Trigger == 1 (NOTHING -> always active) and Trigger == 40 (IN_BATTLE_STATE)
        for (const ent of this.entries) {
            const tr = Number(ent.ef.Trigger) || 0;
            if (tr !== 1 && tr !== 40) continue;
            for (const p of this.rt.players) {
                if (!this._matchesTrigger(ent, p, { rt: this.rt })) continue;
                this._execute(ent, p, null, { rt: this.rt });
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
        const targets = resolveEffectTargets(ent.ef, triggerActor, this.rt, hitTarget);
        if (et === 6) {
            const bid = Number(ent.ev.EffectTypeParam1) || 0;
            if (bid) {
                for (const t of targets) t.buffComponent.AddBuff(bid, triggerActor, 1);
            }
            return null;
        }
        if (et === 45 || et === 54 || et === 55 || et === 58 || et === 59) {
            // HITTED_ADDITIONAL_ATTR_FIX: applies to current hit
            const row = effectValueToSimRow(ent.eid, ent.ev, this.discName, 1);
            return row ? [row] : null;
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

export function onceAttrToSimRows(onceId, count, tables, discName, hitElementType, rt = null) {
    const config = tables.onceAttr?.[String(onceId)];
    const type = Number(config?.LevelTypeData ?? config?.levelTypeData) || 0;
    const skillLevel = type === 6 && rt ? rt._getDiscSkillLevel(rt.discId, config.LevelData) : 0;
    const valueId = Number(onceId) + skillLevel * 10;
    const oav = tables.onceAttrValue?.[String(valueId)];
    if (!oav) return [];
    const out = [];
    const partLabel = discEffectPartLabel(onceId, `Effect ${onceId}`);
    for (let s = 1; s <= 3; s++) {
        const at = Number(oav[`AttributeType${s}`]) || 0;
        // OnceAdditionalAttributeValue stores values in 1/10000 units.
        const val = Number(oav[`Value${s}`]) / 10000;
        if (!at || !Number.isFinite(val) || !val) continue;
        const et = Number(oav[`ElementType${s}`]) || 0;
        if (et && et !== Number(hitElementType)) continue;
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
        if (idx === 0) rt.mainActor = actor;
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
    const readExternalSnapshot = (actor, snapshot) => {
        if (!actor || !snapshot || !Array.isArray(snapshot.buffs)) return;
        actor.buffComponent.externalBuffs.clear();
        for (const row of snapshot.buffs) {
            const id = Number(row.configId);
            if (!id || isEquippedDiscBuff(id)) continue;
            actor.buffComponent.setExternalBuff(id, Number(row.stacks) || 1);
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
    let hasEnterLeave = false;
    let hasMarkEvents = false;
    let hasHpEvents = false;
    let hasFateCardEvents = false;
    let hasSkillSectionEvents = false;
    let missingTargetRank = false;
    for (let i = 0; i < allEvents.length; i++) {
        const ev = allEvents[i];
        if (ev?.Type === 'CombatEvent') {
            hasCombatEvents = true;
            if (ev.Event === 'ActorEnter' || ev.Event === 'ActorLeave') hasEnterLeave = true;
            if (ev.Event === 'MarkTrigger') hasMarkEvents = true;
            if (ev.Event === 'HpChanged') hasHpEvents = true;
            if (ev.Event === 'FateCardCount') hasFateCardEvents = true;
            if (ev.Event === 'SkillSectionReduced') hasSkillSectionEvents = true;
        }
    }

    // Layer 1: Table-driven effects
    const tableEids = collectTableEffectIds(discId, copies, h1, h2, tables);
    const tableRunner = new TableEffectRunner(rt, tableEids, discName);

    // Layer 2: Scripted Disc_* class (if present)
    const scriptPath = tables.disc?.[String(discId)]?.SkillScript;
    const ScriptCls = scriptPath === `AIScript.Disc.Disc_${discId}`
        ? DISC_SCRIPT_CLASSES[String(discId)] || null : null;
    let scriptInst = null;
    if (ScriptCls) {
        try { scriptInst = new ScriptCls(rt); } catch (error) { rt._recordScriptError(error); }
    }

    // Enable both layers at t = 0
    tableRunner.initPassives();
    if (scriptInst) {
        try { scriptInst.OnEnable(); } catch (error) { rt._recordScriptError(error); }
    }

    const perHitAttackerEffects = new Map();
    const perHitDefenderEffects = new Map();
    let activeHits = 0;
    let totalHits = 0;
    const approxSupportLeaveAt = new Map(); // actorKey -> scheduled leave time on old logs

    for (let i = 0; i < allEvents.length; i++) {
        const ev = allEvents[i];
        if (!ev) continue;
        const tSec = parseLogTimeSec(ev.Time);
        rt.advanceTo(tSec);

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
                const entry = component.setExternalBuff(id, Number(ev.Stacks), getOrCreateActor(ev.Source));
                rt._emitBuffEvent('ACTOR_GET_BUFF', owner, entry);
            } else if (component && ev.Action === 'Remove') {
                const entry = component.externalBuffs.get(id);
                component.externalBuffs.delete(id);
                if (entry) rt._emitBuffEvent('ACTOR_REMOVE_BUFF', owner, entry, Number(ev.Reason) || 0);
            }
            continue;
        }

        if (ev.Type === 'CombatEvent') {
            const actor = getOrCreateActor(ev.Actor);
            const target = getOrCreateActor(ev.Target);
            if (ev.Event === 'ActorEnter' && actor) {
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
            } else if (ev.Event === 'HpChanged' && actor) {
                const currentHp = Number(ev.CurrentHp);
                const maxHp = Number(ev.MaxHp);
                if (Number.isFinite(currentHp) && Number.isFinite(maxHp) && maxHp > 0) {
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
                actor._spawned = true;
                actor._dead = false;
                rt.emit('ADVENTURE_ACTOR_SPAWN', { $type: 'AdventurActorSpawned', actor, sender: actor });
                tableRunner.onTrigger(37, actor, {});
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
                actor._dead = true;
                const dEvt = { $type: 'AdventureActorDiedEvent', actor, killer: getOrCreateActor(ev.Killer) };
                if (scriptInst) try { scriptInst.OnActorDied(dEvt); scriptInst.OnDied(dEvt); } catch (error) { rt._recordScriptError(error); }
                tableRunner.onTrigger(4, dEvt.killer || rt.mainActor, { target: actor });
            } else if (ev.Event === 'Toughness' && actor) {
                if (scriptInst) try {
                    scriptInst.OnToughnessState({
                        $type: 'MonsterToughnessStateChangeEvent',
                        actor,
                        source: getOrCreateActor(ev.Source),
                        isToughnessBroken: !!ev.Broken,
                    });
                } catch (error) { rt._recordScriptError(error); }
            } else if (ev.Event === 'PerfectDodge' && actor) {
                if (scriptInst) try { scriptInst.OnPerfectDodge({ $type: 'AdventurePerfectDodgeTrigger', actor }); } catch (error) { rt._recordScriptError(error); }
            } else if (ev.Event === 'FateCardCount') {
                rt.fateCardCount = Number(ev.Count) || 0;
                rt.emit('ACTOR_REFRESH_FATECARD_INFO', { $type: 'ActorRefreshFateCardInfo' });
            }
            continue;
        }

        if (ev.Type === 'Skill Cast') {
            const sid = Number(ev.SkillId) || 0;
            const cid = Math.trunc(sid / 100000);
            const actor = cid > 0 ? getOrCreateActor(`p:${cid}`) : rt.mainActor;
            const slotType = inferSkillSlotType(sid);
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
            readExternalSnapshot(fromActor, ev.AttackerBuffs);
            readExternalSnapshot(toActor, ev.DefenderBuffs);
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
                hitDamageId: Number(hc.id) || 0,
                isCrit: !!ev.IsCrit,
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
                    atkRows.push(...snapshotActorBuffEffects(fromActor, tables, discName));
                }
                for (const o of rt._activeHitFromAttrs) {
                    atkRows.push(...onceAttrToSimRows(o.id, o.count, tables, discName, elemType, rt));
                }
                if (tableHitOnce?.length) atkRows.push(...tableHitOnce);

                const defRows = [];
                if (toActor) {
                    defRows.push(...snapshotActorBuffEffects(toActor, tables, discName));
                }
                for (const o of rt._activeHitToAttrs) {
                    defRows.push(...onceAttrToSimRows(o.id, o.count, tables, discName, elemType, rt));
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
                hitDamageId: Number(hc.id) || 0,
                isCrit: !!ev.IsCrit,
                isKill: false,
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

    const rawMeta = ScriptCls ? DISC_SCRIPT_META[String(discId)] || [] : [];
    const approxReasons = rawMeta.filter(r => {
        if (r === 'OnField' && hasEnterLeave) return false;
        if (r === 'MarkTrigger' && hasMarkEvents) return false;
        if (r === 'HpChange' && hasHpEvents) return false;
        if (r === 'FateCardCount' && hasFateCardEvents) return false;
        if (r === 'Target rank assumed' && !missingTargetRank) return false;
        if (r === 'Skill section changes may be missing' && hasSkillSectionEvents) return false;
        return true;
    });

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
    const rem = skillId % 100000;
    if (rem >= 10000 && rem <= 19999) return HotfixEnum.skillSlotType.NORMAL;
    if (rem >= 31000 && rem <= 33999) return HotfixEnum.skillSlotType.B;
    if (rem >= 40000 && rem <= 49999) return HotfixEnum.skillSlotType.D;
    if (rem >= 20000 && rem <= 29999) return HotfixEnum.skillSlotType.C;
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

// ─── Compute hypothetical disc damage gain over filteredHits ──────────────────
export function computeHypotheticalDiscGain(filteredHits, allEvents, originRecord, discSpec, ctx, tables) {
    const sim = simulateDiscOnLog(allEvents, originRecord, discSpec, tables);
    const baseHits = [];
    let baseDmg = 0;
    for (let i = 0; i < filteredHits.length; i++) {
        const ev = filteredHits[i];
        if (!isPlayerHit(ev)) continue;
        const res = dcApplyEffectOverrides(ctx, ev, ctx.effectsDisabled);
        if (res._potentialsDisabled) continue;
        const f = calcHitFields(ctx, ev, res, ctx.effectsDisabled);
        const d = calcDamage(f, ctx.bonus, ctx.disabled);
        baseHits.push({ ev, baseA: res.aStats, baseD: res.dStats, elemType: ev.HitConfig?.elementType ?? null, baseDmg: d });
        baseDmg += d;
    }

    const staticDmg = evalSimOnBaseHits(baseHits, ctx, ctx.effectsDisabled, sim.staticEffects, null, null);
    const fullDmg = evalSimOnBaseHits(baseHits, ctx, ctx.effectsDisabled, sim.staticEffects, sim.perHitAttackerEffects, sim.perHitDefenderEffects);

    const deltaDmg = fullDmg - baseDmg;
    const deltaPct = baseDmg > 0 ? (deltaDmg / baseDmg) * 100 : 0;
    const staticPct = baseDmg > 0 ? ((staticDmg - baseDmg) / baseDmg) * 100 : 0;
    const dynamicPct = baseDmg > 0 ? ((fullDmg - staticDmg) / baseDmg) * 100 : 0;

    return {
        discId: sim.discId,
        discName: sim.discName,
        baseDmg,
        simDmg: fullDmg,
        deltaDmg,
        deltaPct,
        staticPct,
        dynamicPct,
        activeHits: sim.activeHits,
        totalHits: sim.totalHits,
        approxReasons: sim.approxReasons,
        hasExactEvents: sim.hasExactEvents,
    };
}

const ENUM_TO_ELEMENT_NAME = {
    1: 'Aqua',
    2: 'Ignis',
    3: 'Terra',
    4: 'Ventus',
    5: 'Lux',
    6: 'Umbra',
};

// Element-specific composite stats must cover at least 30% of the baseline
// with both the matching damage type and element, not merely the damage type.
export function discCompositeMatchesDamageShare(stat, attrDamage, attrElementDamage, totalDamage) {
    if (!stat || !totalDamage) return false;
    if (stat.effectType === 52 || stat.effectType === 56) {
        return (attrElementDamage.get(`${stat.attrType}:${stat.subType}`) || 0) / totalDamage >= 0.3;
    }
    return (attrDamage.get(stat.attrType) || 0) / totalDamage >= 0.3;
}

// ─── Batch Discs Tab: strip ALL equipped discs, evaluate every disc of main DPS element ─
export function computeAllDiscsComparison(filteredHits, allEvents, originRecord, opts, ctx, tables, collectedEffects) {
    const slot = opts?.slot === 'support' ? 'support' : 'main';
    const level = Math.max(1, Math.min(90, Number(opts?.level) || 90));
    const copies = Math.max(1, Math.min(6, Number(opts?.copies) || 1));
    const h1 = Math.max(0, Math.min(5, opts?.h1 != null ? Number(opts.h1) : 1));
    const h2 = Math.max(0, Math.min(5, opts?.h2 != null ? Number(opts.h2) : 1));
    const fateCardCount = Math.max(0, Number(opts?.fateCardCount) || 0);

    // 1. Identify main damage dealer across filteredHits (using current ctx)
    const charDmg = new Map();
    for (let i = 0; i < filteredHits.length; i++) {
        const ev = filteredHits[i];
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
    let mainDealerId = null;
    const recChars = originRecord?.chars || [];
    for (const c of recChars) {
        const nm = resolveActorKey('p:' + c.charId);
        if (nm && String(nm).toLowerCase() === mainDealerName.toLowerCase()) {
            mainDealerId = Number(c.charId);
            break;
        }
    }
    if (mainDealerId == null && Array.isArray(originRecord?.team) && originRecord.team.length) {
        mainDealerId = Number(originRecord.team[0]);
        if (!mainDealerName) mainDealerName = resolveActorKey('p:' + mainDealerId) || `Char ${mainDealerId}`;
    }
    const meta = mainDealerId != null ? (charMeta.get(mainDealerId) || null) : null;
    const mainDealerElem = meta?.element || '';
    const targetEET = ELEMENT_NAME_TO_ENUM[mainDealerElem] || 0;

    // 2. Strip ALL currently equipped discs via noDiscDisabled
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
    const baseHits = [];
    let noDiscBaseDmg = 0;
    for (let i = 0; i < filteredHits.length; i++) {
        const ev = filteredHits[i];
        if (!isPlayerHit(ev)) continue;
        const res = dcApplyEffectOverrides(ctx, ev, noDiscDisabled);
        if (res._potentialsDisabled) continue;
        const f = calcHitFields(ctx, ev, res, noDiscDisabled);
        const d = calcDamage(f, ctx.bonus, ctx.disabled);
        baseHits.push({ ev, baseA: res.aStats, baseD: res.dStats, elemType: ev.HitConfig?.elementType ?? null, baseDmg: d });
        noDiscBaseDmg += d;
    }

    const totalHits = baseHits.length;
    if (!totalHits || !noDiscBaseDmg) {
        return {
            mainDealer: { name: mainDealerName, id: mainDealerId, element: mainDealerElem, eet: targetEET },
            noDiscBaseDmg,
            totalHits,
            discs: [],
        };
    }

    // Nebula Record Builder classifies ActivityGoods as Event + Shop, and
    // ResidentGoods as Shop. Event takes precedence for the separate toggles.
    const eventIds = new Set([214003, 214024, 214039, 214040, 214041, 214042, 214043, 214046, 214047, 214050, 214052, 214053, 214056, 214058, 214060, 214062, 214067, 214069, 214071, 214073]);
    const shopIds = new Set([213001, 213002, 213021, 213022, 213023, 213024, 213025, 213026, 214009, 214010, 214011, 214012, 214013, 214014, 214018, 214019, 214020, 214021, 214022, 214023]);
    const typeAttrs = { 1: 56, 2: 57, 3: 58, 4: 59, 5: 64, 6: 68, 7: 66 };
    const attrDamage = new Map();
    const attrElementDamage = new Map();
    for (const hit of baseHits) {
        const attr = typeAttrs[Number(hit.ev.HitConfig?.damageType)];
        if (!attr) continue;
        const element = Number(hit.ev.HitConfig?.elementType);
        attrDamage.set(attr, (attrDamage.get(attr) || 0) + hit.baseDmg);
        const key = `${attr}:${element}`;
        attrElementDamage.set(key, (attrElementDamage.get(key) || 0) + hit.baseDmg);
    }
    const relevantAttrs = new Set([...attrDamage].filter(([, damage]) => damage / noDiscBaseDmg >= 0.3).map(([attr]) => attr));
    const candidates = [];
    for (const d of Object.values(tables.disc || {})) {
        if (!d?.Id || d.Available === false || d.Visible === false) continue;
        const id = Number(d.Id);
        const ladder = dcDiscLadder(id) || [];
        const row = discLadderRowAtLevel(ladder, level);
        const comp = dcDiscCompositeStat(row?.compositeEffectId);
        const relevant = discCompositeMatchesDamageShare(comp, attrDamage, attrElementDamage, noDiscBaseDmg) || Object.entries(row?.row || {}).some(([key, val]) => Number(val) && relevantAttrs.has(RECORD_SKEY_TO_ATTR[key]));
        if (targetEET && Number(d.EET) !== targetEET && !relevant) continue;
        const name = resolveRecordDiscName(id);
        if (!name || name === String(d.Id)) continue;
        const forced = (opts?.eventC6 && eventIds.has(id)) || (opts?.shopC6 && shopIds.has(id));
        const variants = forced ? [6] : opts?.duplicateC6 ? [1, 6] : [copies];
        for (const variant of variants) {
            const key = `${id}:${opts?.duplicateC6 && !forced ? variant : 'single'}`;
            const override = opts?.overrides?.[key] || {};
            candidates.push({ id, name, eet: Number(d.EET) || 0, key,
                copies: Math.max(1, Math.min(6, Number(override.copies ?? variant))),
                h1: Math.max(0, Math.min(5, Number(override.h1 ?? h1))),
                h2: Math.max(0, Math.min(5, Number(override.h2 ?? h2))) });
        }
    }

    // 4. Simulate and evaluate each candidate disc on top of no-disc baseline
    const discs = [];
    for (let ci = 0; ci < candidates.length; ci++) {
        const cand = candidates[ci];
        const sim = simulateDiscOnLog(allEvents, originRecord, {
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

        const deltaDmg = fullDmg - noDiscBaseDmg;
        const deltaPct = (deltaDmg / noDiscBaseDmg) * 100;
        const staticPct = ((staticDmg - noDiscBaseDmg) / noDiscBaseDmg) * 100;
        const dynamicPct = ((fullDmg - staticDmg) / noDiscBaseDmg) * 100;

        // Build Effect Impact-style breakdown rows
        const rows = [];

        // Static stat rows (each evaluated individually over noDiscBaseDmg)
        for (let si = 0; si < sim.staticEffects.length; si++) {
            const st = sim.staticEffects[si];
            const oneDmg = evalSimOnBaseHits(baseHits, ctx, noDiscDisabled, [st], null, null);
            const pctImpact = ((oneDmg - noDiscBaseDmg) / noDiscBaseDmg) * 100;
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
            const pctImpact = ((oneDmg - noDiscBaseDmg) / noDiscBaseDmg) * 100;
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
            partPcts[label] = (damage - noDiscBaseDmg) / noDiscBaseDmg * 100;
        }

        discs.push({
            partPcts,
            discId: cand.id,
            discName: cand.name,
            eet: cand.eet,
            element: ENUM_TO_ELEMENT_NAME[cand.eet] || '',
            key: cand.key, copies: cand.copies, h1: cand.h1, h2: cand.h2,
            deltaDmg,
            deltaPct,
            staticPct,
            dynamicPct,
            activeHits: sim.activeHits,
            totalHits,
            approxReasons: sim.approxReasons,
            hasExactEvents: sim.hasExactEvents,
            rows,
        });
    }

    discs.sort((a, b) => b.deltaPct - a.deltaPct || a.discName.localeCompare(b.discName));

    return {
        mainDealer: {
            name: mainDealerName,
            id: mainDealerId,
            element: mainDealerElem,
            eet: targetEET,
        },
        noDiscBaseDmg,
        totalHits,
        slot,
        level,
        copies,
        h1,
        h2,
        fateCardCount,
        discs,
    };
}
