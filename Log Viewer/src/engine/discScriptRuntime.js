// ─── engine/discScriptRuntime.js ──────────────────────────────────────────────
// Lightweight offline runtime matching the C# DiscScriptBase / BuffComponent /
// AdventureActor / CoroutineScheduler APIs used by AIScript.Disc.Disc_* classes.
// Pure JS (runs identically in Web Worker and Node; zero DOM).

export const HotfixEnum = {
    elementType: {
        NONE: 0,
        WE: 1, // Aqua (Water)
        FE: 2, // Ignis (Fire)
        SE: 3, // Terra (Soil/Earth)
        AE: 4, // Ventus (Air/Wind)
        LE: 5, // Lux (Light)
        DE: 6, // Umbra (Dark)
    },
    damageType: {
        NONE: 0,
        NORMAL: 1,
        SKILL: 2,
        ULTIMATE: 3,
        OTHER: 4,
        MARK: 5,
        PROJECTILE: 6,
        SUMMON: 7,
    },
    skillSlotType: {
        NONE: 0,
        A: 1,
        B: 2,
        C: 3,
        D: 4,
        NORMAL: 5,
    },
    characterJobClass: {
        NONE: 0,
        Vanguard: 1,
        Balance: 2,
        Support: 3,
    },
    monsterEpicType: {
        NORMAL: 5,
        ELITE: 4,
        LEADER: 3,
        LORD: 2,
        BOSSRUSH: 7,
        JOINTDRILLBOSS: 8,
    },
    AdventureActorElementTriggerType: {
        NONE: 0,
        FireElementTriggerType1: 11,
        FireElementTriggerType2: 12,
        FireElementTriggerType3: 13,
        WaterElementTriggerType1: 21,
        WaterElementTriggerType2: 22,
        LightElementTriggerType1: 31,
        LightElementTriggerType2: 32,
        DarkElementTriggerType1: 41,
        DarkElementTriggerType2: 42,
        EarthElementTriggerType: 51,
        EarthElementTriggerType2: 52,
        WindElementTriggerType1: 61,
        WindElementTriggerType2: 62,
    },
};

// CommonHelper.StringToHash delegates to Animator.StringToHash. Buff.json's
// exported tag hashes match CRC-32 (for example "Buff" is -719983267).
function stringToHash(str) {
    if (!str || !str.trim()) return 0;
    let crc = 0xffffffff;
    for (const byte of new TextEncoder().encode(str)) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
        }
    }
    return (crc ^ 0xffffffff) | 0;
}

export const CommonHelper = {
    StringToHash: stringToHash,
};

export const CommonDefine = {
    Fire: stringToHash('Fire'),
    FireMark1: stringToHash('FireMark1'),
    FireMark2: stringToHash('FireMark2'),
    Water: stringToHash('Water'),
    WaterMark1: stringToHash('WaterMark1'),
    WaterMark2: stringToHash('WaterMark2'),
    Soil: stringToHash('Soil'),
    SoilMark1: stringToHash('SoilMark1'),
    SoilMark2: stringToHash('SoilMark2'),
    Wind: stringToHash('Wind'),
    WindMark1: stringToHash('WindMark1'),
    WindMark2: stringToHash('WindMark2'),
    Light: stringToHash('Light'),
    LightMark1: stringToHash('LightMark1'),
    LightMark2: stringToHash('LightMark2'),
    Dark: stringToHash('Dark'),
    DarkMark1: stringToHash('DarkMark1'),
    DarkMark2: stringToHash('DarkMark2'),
};

export const ELEMENT_NAME_TO_ENUM = {
    Aqua: 1, Water: 1, WE: 1,
    Ignis: 2, Fire: 2, FE: 2,
    Terra: 3, Soil: 3, SE: 3,
    Ventus: 4, Wind: 4, AE: 4,
    Lux: 5, Light: 5, LE: 5,
    Umbra: 6, Dark: 6, DE: 6,
};

export const CLASS_NAME_TO_ENUM = {
    Vanguard: 1,
    Versatile: 2,
    Balance: 2,
    Support: 3,
};

// Proxy-backed C# Dictionary<K,V> supporting both `d[k]` and `.Add/.ContainsKey/.Remove/.Clear/.Values/.Keys/.Count`
export function createCSDict(entries) {
    const map = new Map();
    if (Array.isArray(entries)) {
        for (const pair of entries) {
            if (Array.isArray(pair) && pair.length >= 2) map.set(pair[0], pair[1]);
        }
    }
    const api = {
        Add(k, v) { map.set(k, v); },
        get(k) { return map.get(k); },
        set(k, v) { map.set(k, v); },
        ContainsKey(k) { return map.has(k); },
        Remove(k) { return map.delete(k); },
        Clear() { map.clear(); },
        get Count() { return map.size; },
        get Values() { return [...map.values()]; },
        get Keys() { return [...map.keys()]; },
        [Symbol.iterator]() { return map[Symbol.iterator](); },
    };
    return new Proxy(api, {
        get(target, prop, receiver) {
            if (prop in target) return Reflect.get(target, prop, receiver);
            const numKey = typeof prop === 'string' && /^-?\d+$/.test(prop) ? Number(prop) : prop;
            if (map.has(numKey)) return map.get(numKey);
            return map.get(prop);
        },
        set(target, prop, value) {
            const numKey = typeof prop === 'string' && /^-?\d+$/.test(prop) ? Number(prop) : prop;
            map.set(numKey, value);
            return true;
        },
    });
}

// ─── Virtual Buff Component ───────────────────────────────────────────────────
export class VirtualBuffComponent {
    constructor(actor, rt) {
        this.actor = actor;
        this.rt = rt;
        // buffId -> { buffId, stacks, expireAt, maxStacks, from, tags }
        this.buffs = new Map();
        this.externalBuffs = new Map();
    }

    expireAt(nowSec) {
        for (const [bid, b] of this.buffs) {
            if (b.expireAt != null && nowSec >= b.expireAt - 1e-6) {
                this.buffs.delete(bid);
                this.rt._emitBuffEvent('ACTOR_REMOVE_BUFF', this.actor, b, this.rt.buffRemoveType.TimeFinish);
            }
        }
    }

    _buffMeta(buffId) {
        const bv = this.rt.tables.buffValue?.[String(buffId)] || null;
        const b = this.rt.tables.buff?.[String(buffId)] || null;
        // BuffValue.Time is in 1e-4 seconds (10000 = 1s); <=0 or missing means permanent.
        const rawTime = bv?.Time != null ? Number(bv.Time) : 0;
        const durationSec = rawTime > 0 ? rawTime / 10000 : null;
        const maxStacks = Math.max(1, Number(bv?.LaminatedNum) || 1);
        const timeSuper = Number(bv?.TimeSuperposition) || 2; // 2 = refresh duration
        const tags = [];
        if (b?.BuffTag1 != null) tags.push(Number(b.BuffTag1));
        if (b?.BuffTag2 != null) tags.push(Number(b.BuffTag2));
        if (b?.BuffTag3 != null) tags.push(Number(b.BuffTag3));
        if (b?.BuffTag4 != null) tags.push(Number(b.BuffTag4));
        if (b?.BuffTag5 != null) tags.push(Number(b.BuffTag5));
        return { bv, b, durationSec, maxStacks, timeSuper, tags };
    }

    AddBuff(buffId, fromActor = null, num = 1) {
        const bid = Number(buffId);
        if (!bid || num <= 0) return null;
        const { durationSec, maxStacks, timeSuper, tags } = this._buffMeta(bid);
        const now = this.rt.nowSec;
        const exp = durationSec != null ? now + durationSec : null;
        const cur = this.buffs.get(bid);
        if (cur) {
            cur.stacks = Math.min(maxStacks, cur.stacks + (Number(num) || 1));
            if (exp != null) {
                if (timeSuper === 2 || cur.expireAt == null) cur.expireAt = exp;
                else if (timeSuper === 3) cur.expireAt = cur.expireAt + durationSec;
            }
            cur.from = fromActor || cur.from;
            this.rt._emitBuffEvent('ACTOR_GET_BUFF', this.actor, cur);
            return cur;
        }
        const entry = {
            buffId: bid,
            stacks: Math.min(maxStacks, Number(num) || 1),
            expireAt: exp,
            maxStacks,
            from: fromActor || this.actor,
            tags,
        };
        this.buffs.set(bid, entry);
        this.rt._emitBuffEvent('ACTOR_GET_BUFF', this.actor, entry);
        return entry;
    }

    AddBuffNum(buffId, num = 1, fromActor = null) {
        return this.AddBuff(buffId, fromActor, num);
    }

    RemoveBuffByBuffId(buffId, num = 0) {
        const bid = Number(buffId);
        const cur = this.buffs.get(bid);
        if (!cur) return;
        if (num > 0 && cur.stacks > num) {
            cur.stacks -= num;
            this.rt._emitBuffEvent('ACTOR_REMOVE_BUFF', this.actor, cur, this.rt.buffRemoveType.BuffNum);
            return;
        }
        this.buffs.delete(bid);
        this.rt._emitBuffEvent('ACTOR_REMOVE_BUFF', this.actor, cur);
    }

    RemoveBuffByBuffGroup(groupId) {
        const gid = Number(groupId);
        for (const [bid, cur] of this.buffs) {
            const b = this.rt.tables.buff?.[String(bid)];
            if (bid === gid || Number(b?.GroupId) === gid) {
                this.buffs.delete(bid);
                this.rt._emitBuffEvent('ACTOR_REMOVE_BUFF', this.actor, cur);
            }
        }
    }

    CheckBuffByBuffID(buffId) {
        const id = Number(buffId);
        return this.buffs.has(id) || this.externalBuffs.has(id);
    }

    *allBuffs() {
        yield* this.buffs.values();
        for (const [id, buff] of this.externalBuffs) {
            if (!this.buffs.has(id)) yield buff;
        }
    }

    setExternalBuff(buffId, stacks, from = null) {
        const id = Number(buffId);
        if (!id || !(stacks > 0)) { this.externalBuffs.delete(id); return null; }
        const { maxStacks, tags } = this._buffMeta(id);
        const entry = { buffId: id, stacks, maxStacks, tags, from };
        this.externalBuffs.set(id, entry);
        return entry;
    }

    _matchesBuff(buff, buffId = 0, groupId = 0, tag = 0) {
        const config = this.rt.tables.buff?.[String(buff.buffId)];
        return (!buffId || buff.buffId === Number(buffId)) &&
            (!groupId || Number(config?.GroupId) === Number(groupId)) &&
            (!tag || buff.tags.includes(Number(tag)));
    }

    GetBuffNum(buffId = 0, groupId = 0, tag = 0) {
        let total = 0;
        for (const buff of this.allBuffs()) {
            if (this._matchesBuff(buff, buffId, groupId, tag)) total += buff.stacks;
        }
        return total;
    }

    HaveBuffNumMax(buffId = 0, groupId = 0, tag = 0) {
        for (const buff of this.allBuffs()) {
            if (this._matchesBuff(buff, buffId, groupId, tag) && buff.stacks >= buff.maxStacks) return true;
        }
        return false;
    }

    GetBuffNumByID(buffId) {
        return this.GetBuffNum(buffId);
    }

    GetBuffCount(buffId) {
        return this.GetBuffNumByID(buffId);
    }

    CheckBuffByBuffTag(tag) {
        const t = Number(tag);
        for (const b of this.allBuffs()) {
            if (b.tags.includes(t)) return true;
        }
        return false;
    }

    GetBuffNumByTag(tag) {
        const t = Number(tag);
        let n = 0;
        for (const b of this.allBuffs()) {
            if (b.tags.includes(t)) n += b.stacks;
        }
        return n;
    }
}

// ─── Virtual Actor ────────────────────────────────────────────────────────────
export class VirtualActor {
    constructor(rt, { key, id, dataID, isPlayer, isMonster, isAssist, elementType, jobClass, epicType, summoner = null }) {
        this.rt = rt;
        this.key = key;
        this.Id = id;
        this.dataID = dataID;
        this.isPlayer = !!isPlayer;
        this.isMonster = !!isMonster;
        this.isAssist = !!isAssist;
        this.isResident = !isAssist;
        this.$type = isPlayer ? 'PlayerAdventureActor' : 'MonsterAdventureActor';
        this.actorElementInfo = { elementType: elementType || 0 };
        this.actorInfo = { jobClass: jobClass || 0 };
        this.monsterInfo = { epicType: epicType || HotfixEnum.monsterEpicType.LORD };
        this.buffComponent = new VirtualBuffComponent(this, rt);
        this.actorShield = {
            _hasShield: false,
            AddShield: () => { this.actorShield._hasShield = true; },
            RemoveShieldByShieldID: () => {},
            HasShield: () => this.actorShield._hasShield,
        };
        this.playerSkillCd = {
            AddEnergy: () => {},
        };
        this._summoner = summoner;
        this._hpPct = 100;
        const self = this;
        this.actorHealthInfo = { get hpPercentage() { return self._hpPct / 100; } };
    }

    get LogicTime() { return this.rt.nowSec; }
    get CurrentHpPercent() { return this._hpPct; }
    GetSummoner() { return this._summoner; }
    IsBossMonster() {
        return this.isMonster && [2, 3, 7, 8].includes(this.monsterInfo.epicType);
    }
    HasCharacterDescTag(tag) {
        return (this.rt.tables.characterDes?.[String(this.dataID)]?.Tag || []).includes(Number(tag));
    }
    AddEnergy() {}

    WaitTime(sec) {
        return { __waitSec: Math.max(0.01, Number(sec) || 0.05) };
    }

    StartLogicCoroutine(gen) {
        return this.rt.startCoroutine(gen);
    }

    StopLogicCoroutine(node) {
        this.rt.stopCoroutine(node);
    }
}

// ─── Disc Runtime (event bus + virtual clock + coroutine scheduler) ───────────
export class DiscRuntime {
    constructor(tables, { discId, copies = 1, h1 = 0, h2 = 0, fateCardCount = 0 } = {}) {
        this.tables = tables;
        this.discId = Number(discId);
        this.copies = copies;
        this.h1 = h1;
        this.h2 = h2;
        this.fateCardCount = fateCardCount;
        this.nowSec = 0;
        this.tickSec = 0.1;

        this.actors = new Map();       // key ('p:103', 'm:...') -> VirtualActor
        this.players = [];             // VirtualActor[]
        this.monsters = [];            // VirtualActor[]
        this.mainActor = null;

        this.scriptErrors = new Set();
        this.buffRemoveType = { Normal: 0, BuffNum: 2, TimeFinish: 3 };
        this._listeners = new Map();   // eventName -> Array<{ fn, key }>
        this._coroutines = new Set();  // { gen, nextAt, active }
        this._nextCorId = 1;
        this._activeHitFromAttrs = []; // { id, actor, count } collected in OnBeforeHit
        this._activeHitToAttrs = [];

        this.module = {
            AddEventListener: (evName, fn, key) => {
                if (!this._listeners.has(evName)) this._listeners.set(evName, []);
                this._listeners.get(evName).push({ fn, key });
            },
            RemoveEventListener: (evName, key) => {
                const arr = this._listeners.get(evName);
                if (!arr) return;
                this._listeners.set(evName, arr.filter(x => x.key !== key && x.fn !== key));
            },
            GetAllFateCardCount: () => this.fateCardCount,
            GetDiscSkillLevel: (did, sid) => this._getDiscSkillLevel(did, sid),
        };

        const self = this;
        this.playerCtrl = {
            get ActorLs() { return self.players; },
            get ActivedPlayerActor() { return self.mainActor || self.players[0] || null; },
        };

        this.buffMgr = {
            AddBufftoGroup: (buffId, fromActor = null, num = 1) => {
                for (const p of this.players) p.buffComponent.AddBuff(buffId, fromActor || this.mainActor, num);
            },
            RemoveBufftoGroup: (buffId) => {
                for (const p of this.players) p.buffComponent.RemoveBuffByBuffId(buffId);
            },
            AddBuff: (buffId, target, fromActor = null, num = 1) => {
                if (target?.buffComponent) target.buffComponent.AddBuff(buffId, fromActor, num);
            },
        };

        this.api = {
            SearchByRange: (_actor, _radius, cb) => {
                if (typeof cb === 'function') cb(this.monsters.slice());
            },
        };
    }

    _recordScriptError(error) {
        this.scriptErrors.add(String(error?.message || error).slice(0, 120));
    }

    dict(entries) { return createCSDict(entries); }
    clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
    noopFx() { return { Play() {}, Stop() {}, Dispose() {} }; }
    singleton(name) {
        if (name === 'BuffManager') return this.buffMgr;
        if (name === 'AdventurePlayerController') return this.playerCtrl;
        if (name === 'AdventureMonsterController') return { MonsterLs: this.monsters, ActorLs: this.monsters };
        return { MonsterLs: this.monsters, ActorLs: this.players };
    }

    GetAllSummons(out) {
        if (!Array.isArray(out)) return;
        out.length = 0;
        out.push(...this.monsters.filter(actor => actor._summoner && actor._spawned && !actor._dead));
    }

    clear(collection) {
        if (Array.isArray(collection)) collection.length = 0;
        else if (collection instanceof Set || collection instanceof Map) collection.clear();
        else collection?.Clear?.();
    }

    GetScriptValue(_actor, parameterId) {
        const row = this.tables.scriptParameter?.[String(parameterId)];
        if (!row) return 0;
        const type = Number(row.LevelTypeData ?? row.levelTypeData) || 0;
        const level = type === 6 ? this._getDiscSkillLevel(this.discId, row.LevelData) : 0;
        return (Number(this.tables.scriptParameterValue?.[String(Number(row.Id) + level * 10)]?.CommonData) || 0) / 10000;
    }

    len(x) {
        if (x == null) return 0;
        if (Array.isArray(x)) return x.length;
        if (x instanceof Set || x instanceof Map) return x.size;
        if (typeof x.Count === 'number') return x.Count;
        if (typeof x.length === 'number') return x.length;
        return 0;
    }

    has(coll, val) {
        if (coll == null) return false;
        if (Array.isArray(coll)) return coll.includes(val);
        if (coll instanceof Set) return coll.has(val);
        if (typeof coll.ContainsKey === 'function') return coll.ContainsKey(val);
        return false;
    }

    AddFromAttr(id, actor, count = 1) {
        if (Array.isArray(id)) {
            for (const x of id) this.AddFromAttr(x, actor, count);
            return;
        }
        const n = Number(id);
        if (n > 0) this._activeHitFromAttrs.push({ id: n, actor, count: Number(count) || 1 });
    }

    AddToAttr(id, actor, count = 1) {
        if (Array.isArray(id)) {
            for (const x of id) this.AddToAttr(x, actor, count);
            return;
        }
        const n = Number(id);
        if (n > 0) this._activeHitToAttrs.push({ id: n, actor, count: Number(count) || 1 });
    }

    _getDiscSkillLevel(did, sid) {
        if (Number(did) !== this.discId) return 0;
        const s = Number(sid);
        if (!s) return 0;
        // Lua supplies the selected table row's exact Id. Main skill level is
        // always 1; its selected row determines the copy stage. Harmony level
        // is the unlocked layer. Do not infer identity from decimal prefixes.
        const dRow = this.tables.disc?.[String(this.discId)];
        if (!dRow) return 0;
        const selected = (table, group, level) => Object.values(table || {}).find(row =>
            Number(row.GroupId) === Number(group) && Number(row.Level) === level);
        const main = selected(this.tables.mainSkill, dRow.MainSkillGroupId, this.copies);
        if (main && Number(main.Id) === s) return 1;
        for (const [group, level] of [[dRow.SecondarySkillGroupId1, this.h1], [dRow.SecondarySkillGroupId2, this.h2]]) {
            if (!group || !level) continue;
            const row = selected(this.tables.secondarySkill, group, level);
            if (row && Number(row.Id) === s) return level;
        }
        return 0;
    }

    startCoroutine(gen) {
        if (!gen || typeof gen.next !== 'function') return null;
        const node = { id: this._nextCorId++, gen, nextAt: this.nowSec, active: true };
        this._coroutines.add(node);
        // Step immediately once (Unity StartCoroutine runs until first yield)
        this._stepCoroutine(node);
        return node;
    }

    stopCoroutine(node) {
        if (!node) return;
        node.active = false;
        this._coroutines.delete(node);
    }

    _stepCoroutine(node) {
        if (!node.active) return;
        try {
            const res = node.gen.next();
            if (res.done) {
                node.active = false;
                this._coroutines.delete(node);
                return;
            }
            const waitSec = res.value && typeof res.value.__waitSec === 'number'
                ? res.value.__waitSec
                : this.tickSec; // yield return null -> 100ms virtual tick cap to avoid infinite loops
            node.nextAt = this.nowSec + waitSec;
        } catch (error) {
            this._recordScriptError(error);
            node.active = false;
            this._coroutines.delete(node);
        }
    }

    advanceTo(targetSec) {
        const end = Math.max(this.nowSec, targetSec);
        let guard = 0;
        while (guard++ < 2000) {
            // Find earliest pending coroutine or buff expiry <= end
            let nextT = end + 1;
            let nextCor = null;
            for (const actor of this.actors.values()) {
                for (const buff of actor.buffComponent.buffs.values()) {
                    if (buff.expireAt != null && buff.expireAt <= end + 1e-6 && buff.expireAt < nextT) {
                        nextT = buff.expireAt;
                    }
                }
            }
            for (const c of this._coroutines) {
                if (c.active && c.nextAt <= end + 1e-6 && c.nextAt < nextT) {
                    nextT = c.nextAt;
                    nextCor = c;
                }
            }
            if (nextT > end + 1e-6) break;
            this.nowSec = nextT;
            this._expireAllBuffs(this.nowSec);
            if (nextCor?.active) this._stepCoroutine(nextCor);
        }
        this.nowSec = end;
        this._expireAllBuffs(this.nowSec);
    }

    _expireAllBuffs(t) {
        for (const a of this.actors.values()) a.buffComponent.expireAt(t);
    }

    emit(evName, evt) {
        const arr = this._listeners.get(evName);
        if (!arr || !arr.length) return;
        for (const item of arr.slice()) {
            try { item.fn(evt); } catch (error) { this._recordScriptError(error); }
        }
    }

    _emitBuffEvent(evName, actor, buffEntry, removeType = this.buffRemoveType.Normal) {
        this.emit(evName, {
            $type: evName === 'ACTOR_GET_BUFF' ? 'AdventureActorGetBuff' : 'AdventureActorRemoveBuff',
            sender: actor,
            actor,
            from: buffEntry.from,
            buffId: buffEntry.buffId,
            eventInfo: {
                buffId: buffEntry.buffId,
                removeType,
                buffTags: buffEntry.tags,
            },
        });
    }
}

// ─── DiscScriptBase (base class for all 72 transpiled Disc_* classes) ─────────
export class DiscScriptBase {
    constructor(rt) {
        this._rt = rt;
        this._actor = rt.mainActor || rt.players[0] || null;
    }

    OnEnable() {
        this.OnDiscEnable();
    }

    OnDisable() {
        this.OnDiscDisable();
    }

    OnDiscEnable() {}
    OnDiscDisable() {}

    GetDiscInfo(discId, skills) {
        if (!Array.isArray(skills)) return [0, 0];
        for (let i = 0; i < skills.length; i++) {
            const lv = this._rt._getDiscSkillLevel(discId, skills[i]);
            if (lv > 0) return [i, lv];
        }
        return [0, 0];
    }

    GetDiscSkillv(discId, skills) {
        return this.GetDiscInfo(discId, skills)[1];
    }

    GetSkillLevel(discId, s1, s2 = 0, s3 = 0) {
        for (const s of [s1, s2, s3]) {
            if (!s) continue;
            const lv = this._rt._getDiscSkillLevel(discId, s);
            if (lv > 0) return lv;
        }
        return 0;
    }

    AddBuffToGroup(buffId) {
        this._rt.buffMgr.AddBufftoGroup(buffId, this._actor, 1);
    }

    AddBuffToMainControl(buffId) {
        const m = this._rt.playerCtrl.ActivedPlayerActor;
        if (m) m.buffComponent.AddBuff(buffId, this._actor, 1);
    }

    AddBuffToSupport(buffId) {
        for (const p of this._rt.players) {
            if (p.isAssist) p.buffComponent.AddBuff(buffId, this._actor, 1);
        }
    }

    StartLogicCoroutine(gen) { return this._rt.startCoroutine(gen); }
    StopLogicCoroutine(node) { this._rt.stopCoroutine(node); }

    // Virtual callbacks overridden by Disc_* subclasses
    OnPerfectDodge() {}
    OnCastSkill() {}
    OnCastEndSkill() {}
    OnPlayerActorCastSkill() {}
    OnMainPlayerActorCastSkill() {}
    OnPlayerActorCastSkillEnd() {}
    OnMainPlayerActorCastSkillEnd() {}
    OnReceiveAttack() {}
    OnBeforeHit() {}
    OnBeforePlayerActorHit() {}
    OnBeforeMainPlayerActorHit() {}
    OnReceiveDamage() {}
    OnPlayerActorDamaged() {}
    OnPlayerReceiveDamaged() {}
    OnMainPlayerActorDamaged() {}
    OnMainPlayerActorReceiveDamage() {}
    OnDied() {}
    OnPlayerActorKill() {}
    OnMainPlayerActorKill() {}
    OnLevelSuccess() {}
    OnElementMarkTrigger() {}
    OnFirstEnterBattleState() {}
    OnActorEnter() {}
    OnActorLeave() {}
    OnActorDied() {}
    OnToughnessState() {}

    // Dispatchers invoked by discSimulator.js
    _dispatchBeforeHit(evt) {
        try { this.OnBeforeHit(evt); } catch (error) { this._rt._recordScriptError(error); }
        if (evt.from?.isPlayer && evt.to?.isMonster) {
            try { this.OnBeforePlayerActorHit(evt.from, evt.to, evt); } catch (error) { this._rt._recordScriptError(error); }
            if (!evt.from.isAssist) {
                try { this.OnBeforeMainPlayerActorHit(evt.from, evt.to, evt); } catch (error) { this._rt._recordScriptError(error); }
            }
        }
    }

    _dispatchReceiveDamage(evt) {
        try { this.OnReceiveDamage(evt); } catch (error) { this._rt._recordScriptError(error); }
        if (evt.from?.isPlayer && evt.to?.isMonster) {
            try { this.OnPlayerActorDamaged(evt.from, evt.to, evt); } catch (error) { this._rt._recordScriptError(error); }
            if (!evt.from.isAssist) {
                try { this.OnMainPlayerActorDamaged(evt.from, evt.to, evt); } catch (error) { this._rt._recordScriptError(error); }
            }
        } else if (evt.to?.isPlayer) {
            try { this.OnPlayerReceiveDamaged(evt.from, evt.to, evt); } catch (error) { this._rt._recordScriptError(error); }
            if (!evt.to.isAssist) {
                try { this.OnMainPlayerActorReceiveDamage(evt.from, evt.to, evt); } catch (error) { this._rt._recordScriptError(error); }
            }
        }
    }

    _dispatchCastSkill(evt) {
        try { this.OnCastSkill(evt); } catch (error) { this._rt._recordScriptError(error); }
        if (evt.actor?.isPlayer) {
            try { this.OnPlayerActorCastSkill(evt.actor, evt); } catch (error) { this._rt._recordScriptError(error); }
            if (!evt.actor.isAssist) {
                try { this.OnMainPlayerActorCastSkill(evt.actor, evt); } catch (error) { this._rt._recordScriptError(error); }
            }
        }
    }

    _dispatchCastSkillEnd(evt) {
        try { this.OnCastEndSkill(evt); } catch (error) { this._rt._recordScriptError(error); }
        if (evt.actor?.isPlayer) {
            try { this.OnPlayerActorCastSkillEnd(evt.actor, evt); } catch (error) { this._rt._recordScriptError(error); }
            if (!evt.actor.isAssist) {
                try { this.OnMainPlayerActorCastSkillEnd(evt.actor, evt); } catch (error) { this._rt._recordScriptError(error); }
            }
        }
    }
}
