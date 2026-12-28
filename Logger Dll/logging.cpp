#pragma GCC diagnostic ignored "-Wattributes"

#include "game_structs.h"
#include "logging.h"
#include "hybrid_hooks.h"

#include <windows.h>
#include <cstdio>
#include <cstdarg>
#include <cerrno>
#include <shlobj.h>
#include <knownfolders.h>
#include <combaseapi.h>
#include <cmath>
#include <unordered_map>
#include <vector>
#include <algorithm>
#include <atomic>
#include <memory>
#include <string>
#include <io.h>



// =============================================================================
//  GLOBAL DEFINITIONS
// =============================================================================
FILE*               g_Log     = nullptr;
FILE*               g_JsonLog = nullptr;
static std::mutex   g_Mutex;
LogConfig           g_Cfg;
std::atomic<int64_t>          g_GameTimeFP{0};
static std::atomic<int64_t>   g_CombatStartTimeFP{0};
static std::atomic<int64_t>   g_CombatStartWallMs{0}; // wall-clock fallback baseline (GetTickCount64), 0 = unused
static std::atomic<int64_t>   g_LastLogicTickWallMs{0};

// =============================================================================
//  GAME TIME
// =============================================================================
static constexpr int64_t FP_ONE  = 4294967296LL;  // 2^32
static constexpr int64_t FDP_ONE = 16777216LL;     // 2^24

static int64_t combatTimeMs() {
    int64_t wallBase = g_CombatStartWallMs.load(std::memory_order_relaxed);
    if (wallBase != 0) {
        // Fallback clock: game-time accumulation is not advancing in this mode,
        // so measure elapsed real time since the first combat event.
        return (int64_t)GetTickCount64() - wallBase;
    }
    int64_t lockstepTime = g_GameTimeFP.load(std::memory_order_relaxed);
    int64_t combatStart  = g_CombatStartTimeFP.load(std::memory_order_relaxed);
    int64_t elapsedFP = combatStart != 0 ? lockstepTime - combatStart : 0;
    return (elapsedFP * 1000LL) / FP_ONE;
}

std::string gameTime() {
    int64_t totalMs  = combatTimeMs();
    int     ms       = (int)(totalMs % 1000);
    int64_t totalSec = totalMs / 1000;
    int     sec      = (int)(totalSec % 60);
    int     min      = (int)(totalSec / 60);
    char buf[32];
    snprintf(buf, sizeof(buf), "%02d:%02d.%03d", min, sec, ms);
    return buf;
}

// Called on the first combat event (skill cast / hit) of a battle.  Seeds the
// combat-start baseline when ActorEffectManage$$OnBattleStart never fires -
// some special modes (e.g. Forbidden Echoing) drive the battle through a
// different controller, so the usual BattleStart hook is never reached while
// every other hook (spawn-skill, buff, damage) still fires.
void OnCombatEvent() {
    if (g_CombatStartTimeFP.load(std::memory_order_relaxed) != 0) return;   // already started (game-time mode)
    if (g_CombatStartWallMs.load(std::memory_order_relaxed) != 0) return;    // already on fallback clock

    // Game time counts as live only if UpdateLogic has ticked within the last 2s.
    // (A plain "fired once this session" flag would mis-seed from a stale frozen
    // g_GameTimeFP after switching modes mid-session.)
    int64_t lastTick = g_LastLogicTickWallMs.load(std::memory_order_relaxed);
    if (lastTick != 0 && (int64_t)GetTickCount64() - lastTick < 2000) {
        // Game time IS advancing (UpdateLogic fires) but BattleStart didn't -
        // baseline at the current lockstep time so elapsed counts from here.
        g_CombatStartTimeFP.store(g_GameTimeFP.load(std::memory_order_relaxed), std::memory_order_relaxed);
        log("[time] OnBattleStart never fired; seeded combat start from game time at %s", gameTime().c_str());
    } else {
        // Neither UpdateLogic nor BattleStart is firing - use wall-clock fallback.
        g_CombatStartWallMs.store((int64_t)GetTickCount64(), std::memory_order_relaxed);
        log("[time] no live game-time source (UpdateLogic/BattleStart hooks silent) - using wall clock");
    }
}

// Called from AdventureLevelController$$UpdateLogic every logic tick (before the
// delta is accumulated).  If the wall-clock fallback was seeded earlier in this
// session, hand off to game time seamlessly so timestamps stay continuous.
void OnUpdateLogicTick() {
    int64_t nowMs = (int64_t)GetTickCount64();
    g_LastLogicTickWallMs.store(nowMs, std::memory_order_relaxed);

    int64_t wallBase = g_CombatStartWallMs.load(std::memory_order_relaxed);
    if (wallBase != 0 && g_CombatStartTimeFP.load(std::memory_order_relaxed) == 0) {
        int64_t elapsedMs = nowMs - wallBase;
        int64_t nowFP     = g_GameTimeFP.load(std::memory_order_relaxed);
        g_CombatStartTimeFP.store(nowFP - (elapsedMs * FP_ONE) / 1000LL, std::memory_order_relaxed);
        g_CombatStartWallMs.store(0, std::memory_order_relaxed);
        log("[time] game-time source resumed; switched from wall clock at %s", gameTime().c_str());
    }
}

static void ResetHpChangeThrottleState();

void OnBattleStart() {
    if (LuaClockOwnsResetLog()) {
        // Boss Blitz: the countdown path (LuaClockRunStart) already re-based the
        // meter clock on the run start - don't clobber it with battle-start.
        log("[time] OnBattleStart fired; ignored (Lua clock owns the baseline)");
        return;
    }
    g_CombatStartWallMs.store(0, std::memory_order_relaxed);
    g_CombatStartTimeFP.store(g_GameTimeFP.load(std::memory_order_relaxed), std::memory_order_relaxed);
    ResetHpChangeThrottleState();
    log("[time] OnBattleStart fired; combat start=%s", gameTime().c_str());
}

void OnResetTime() {
    g_CombatStartTimeFP.store(0, std::memory_order_relaxed);
    g_CombatStartWallMs.store(0, std::memory_order_relaxed);
    ResetInputRecorderState();
    log("[time] combat time reset");
}

static inline double Round(double v, int decimals = 6) {
    double mult = std::pow(10.0, decimals);
    return std::round(v * mult) / mult;
}

// =============================================================================
//  LOGGING
// =============================================================================
void log(const char* fmt, ...) {
    if (!g_Log) return;
    std::string ts = gameTime();
    std::lock_guard<std::mutex> lk(g_Mutex);
    fprintf(g_Log, "[%s] ", ts.c_str());
    va_list args;
    va_start(args, fmt);
    vfprintf(g_Log, fmt, args);
    va_end(args);
    fputc('\n', g_Log);
    fflush(g_Log);
}

void logJson(const json& j) {
    if (!g_JsonLog || j.empty()) return;
    std::lock_guard<std::mutex> lk(g_Mutex);
    fprintf(g_JsonLog, "%s\n", j.dump().c_str());
    fflush(g_JsonLog);
}

// =============================================================================
//  CONFIG LOADING
// =============================================================================
// Single source of truth for every log_config.json key: default value + the
// LogConfig field it feeds. Drives the default-file template, the parser and
// the backfill of missing keys, so the three lists can't drift apart.
struct CfgKey { const char* key; bool LogConfig::* field; bool def; };
static const CfgKey kCfgKeys[] = {
    { "buffs",                          &LogConfig::buffs,                          true },
    { "effects",                        &LogConfig::effects,                        true },
    { "damage",                         &LogConfig::damage,                         true },
    { "skill_casts",                    &LogConfig::skill_casts,                    true },
    { "inputs",                         &LogConfig::inputs,                         true },
    { "on_hit_attacker_stats",          &LogConfig::on_hit_attacker_stats,          true },
    { "on_hit_defender_stats",          &LogConfig::on_hit_defender_stats,          true },
    { "on_hit_buff_list",               &LogConfig::on_hit_buff_list,               true },
    { "on_hit_effect_list",             &LogConfig::on_hit_effect_list,             true },
    { "on_hit_attacker_attr_dict",      &LogConfig::on_hit_attacker_attr_dict,      true },
    { "on_hit_defender_attr_dict",      &LogConfig::on_hit_defender_attr_dict,      true },
    { "player_gizmo",                   &LogConfig::player_gizmo,                   false },
    { "monster_gizmo",                  &LogConfig::monster_gizmo,                  false },
    { "bullet_gizmo",                   &LogConfig::bullet_gizmo,                   false },
    { "hitbox_gizmo",                   &LogConfig::hitbox_gizmo,                   false },
    { "hearing_gizmo_for_player",       &LogConfig::hearing_gizmo_for_player,       false },
    { "hearing_gizmo_for_monster",      &LogConfig::hearing_gizmo_for_monster,      false },
    { "vision_gizmo_for_player",        &LogConfig::vision_gizmo_for_player,        false },
    { "vision_gizmo_for_monster",       &LogConfig::vision_gizmo_for_monster,       false },
    { "input_and_vision_gizmo",         &LogConfig::input_and_vision_gizmo,         false },
    { "monster_path_gizmo",             &LogConfig::monster_path_gizmo,             false },
    { "player_path_gizmo",              &LogConfig::player_path_gizmo,              false },
    { "camera_gizmo",                   &LogConfig::camera_gizmo,                   false },
    { "hotfix_hooks",                   &LogConfig::hotfix_hooks,                   true },
    { "hotfix_layout_probe",            &LogConfig::hotfix_layout_probe,            false },
};

static void ApplyConfigDefaults() {
    for (const auto& k : kCfgKeys) g_Cfg.*(k.field) = k.def;
}

void loadConfig(const std::string& dir) {
    std::string path = dir + "\\log_config.json";

    FILE* f = fopen(path.c_str(), "r");
    if (!f) {
        // No config file: write one with the defaults, then apply them.
        ApplyConfigDefaults();
        f = fopen(path.c_str(), "w");
        if (f) {
            json defaults = json::object();
            for (const auto& k : kCfgKeys) defaults[k.key] = k.def;
            fprintf(f, "%s\n", defaults.dump(2).c_str());
            fclose(f);
            log("[config] log_config.json not found - wrote defaults to %s", path.c_str());
        }
        return;
    }

    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    rewind(f);
    std::string buf(sz, '\0');
    fread(&buf[0], 1, sz, f);
    fclose(f);

    try {
        json j = json::parse(buf);
        for (const auto& k : kCfgKeys)
            g_Cfg.*(k.field) = j.contains(k.key) ? j[k.key].get<bool>() : k.def;

        // Backfill keys added by newer DLL versions and rewrite the file once.
        bool changed = false;
        for (const auto& k : kCfgKeys) {
            if (!j.contains(k.key)) { j[k.key] = k.def; changed = true; }
        }
        if (changed) {
            FILE* out = fopen(path.c_str(), "w");
            if (out) {
                fprintf(out, "%s", j.dump(2).c_str());
                fclose(out);
                log("[config] Updated log_config.json with new options");
            }
        }
        log("[config] Loaded log_config.json");
        log("[config] Gizmo flags: player=%d monster=%d bullet=%d hitbox=%d "
            "hearing_p=%d hearing_m=%d vision_p=%d vision_m=%d "
            "input_vision=%d monster_path=%d player_path=%d camera=%d",
            g_Cfg.player_gizmo, g_Cfg.monster_gizmo, g_Cfg.bullet_gizmo, g_Cfg.hitbox_gizmo,
            g_Cfg.hearing_gizmo_for_player, g_Cfg.hearing_gizmo_for_monster,
            g_Cfg.vision_gizmo_for_player, g_Cfg.vision_gizmo_for_monster,
            g_Cfg.input_and_vision_gizmo, g_Cfg.monster_path_gizmo,
            g_Cfg.player_path_gizmo, g_Cfg.camera_gizmo);
    } catch (...) {
        ApplyConfigDefaults();
        log("[config] Failed to parse log_config.json - using defaults");
    }
}

// =============================================================================
//  Il2CppString helper
// =============================================================================
std::string Il2CppStringToStd(System_String_o* strObj) {
    if (!strObj) return "?";
    int32_t len = strObj->fields._stringLength;
    if (len <= 0 || len > (1 << 20)) return "";
    const wchar_t* chars = reinterpret_cast<const wchar_t*>(&strObj->fields._firstChar);
    int sz = WideCharToMultiByte(CP_UTF8, 0, chars, len, nullptr, 0, nullptr, nullptr);
    if (sz <= 0) return "";
    std::string out(sz, '\0');
    WideCharToMultiByte(CP_UTF8, 0, chars, len, out.data(), sz, nullptr, nullptr);
    return out;
}

// =============================================================================
//  Effect activation gate
// =============================================================================
// AdventureEffect._effectStack is the game's own "currently applied" state:
// Execute() pushes the payload and the matching post phase (OnDamage,
// OnCastSkillEnd, OnEffectPostExecute, OnBattleFinish, set_Removed) pops and
// undoes it. Continuous (trigger 1) effects are pushed once at OnInit and stay
// pushed for their lifetime. CalculateNormalDamage runs inside that bracket for
// every damage-relevant trigger, so stack > 0 means the effect's contribution is
// alive for this hit; dormant effects (PreExecute never ran) are never pushed.
static bool EffectStackAlive(const AdventureEffect_o* effect) {
    if (!effect) return false;
    auto* st = effect->fields._effectStack;
    return st && st->fields._size > 0;
}

// =============================================================================
//  Actor logging utilities
// =============================================================================

std::string adventureActorId(AdventureActor_o* actor) {
    if (!actor) return "null";

    int32_t dataId = actor->fields._dataID_k__BackingField;
    int32_t skinId = actor->fields._skinID_k__BackingField;

    bool isBelongToPlayer = false;
    auto* attrList = actor->fields.attributeList;
    if (attrList)
        isBelongToPlayer = attrList->fields.isBelongToPlayer;

    // Return a compact string: "p:<dataId>" for players, "e:<skinId>" for enemies.
    // JS will resolve these to display names using the same game data files.
    char buf[32];
    if (isBelongToPlayer)
        snprintf(buf, sizeof(buf), "p:%d", dataId);
    else
        snprintf(buf, sizeof(buf), "e:%d", skinId);
    return buf;
}

// overlay is optional - when provided, its amendments are added on top of the
// live AttributeList values at serialization time (no mutation of game memory).
json logAdventureActorAttrsJson(AttributeList_o* attrList, const std::vector<ElemDictEntry>* overlay) {
    json j;
    if (!attrList) return j;
    auto* entries = attrList->fields.entries;
    if (!entries) return j;

    int32_t count = (int32_t)entries->max_length;
    json attrs = json::array();

    for (int i = 0; i < count && i < 98; ++i) {
        const auto& e = entries->m_Items[i].fields;
        double origin = (double)e.origin / FDP_ONE;
        double base_  = (double)e.baseAmend / FDP_ONE;
        double pct    = (double)e.percentAmend / FDP_ONE;
        double abs_   = (double)e.absAmend / FDP_ONE;

        if (overlay) {
            for (const auto& ov : *overlay) {
                if (ov.attributeType != i) continue;
                switch (ov.mode) {
                    case 0: base_ += ov.value; break;
                    case 1: abs_  += ov.value; break; // assign treated as abs
                    case 2: pct   += ov.value; break;
                }
            }
        }

        auto nearZero = [](double v) { return v > -1e-7 && v < 1e-7; };
        if (nearZero(origin) &&
            nearZero(base_) && nearZero(pct) && nearZero(abs_)) {
            attrs.push_back(json::object());  // empty object - JS treats as all-zero
            continue;
        }

        json attr;
        attr["id"] = i;
        if (!nearZero(origin)) attr["origin"] = Round(origin, 4);
        if (!nearZero(base_))   attr["base"]   = Round(base_, 4);
        if (!nearZero(pct))     attr["pct"]    = Round(pct, 4);
        if (!nearZero(abs_))    attr["abs"]    = Round(abs_, 4);
        attrs.push_back(std::move(attr));
    }

    j["attrs"] = std::move(attrs);
    return j;
}

json logAdventureActorSpecialAttrsJson(AdventureActor_o* actor) {
    json j;
    if (!actor) return j;

    auto* specialAttrList = actor->fields.specialAttributeList;
    if (!specialAttrList) return j;

    auto* entries = specialAttrList->fields.entries;
    if (!entries) return j;

    int32_t count = entries->max_length;

    json sattrs = json::array();
    for (int i = 0; i < count && i < 64; ++i) {
        const auto& e = entries->m_Items[i].fields;
        double current  = (double)e.current / FDP_ONE;
        int32_t max_type = e.max_type;

        auto nearZero = [](double v) { return v > -1e-7 && v < 1e-7; };
        if (nearZero(current) && max_type == 0) continue;

        json sattr;
        sattr["id"]      = i;
        sattr["current"] = Round(current, 6);
        sattr["maxType"] = max_type;
        sattrs.push_back(std::move(sattr));
    }

    j["specialAttrs"] = std::move(sattrs);
    return j;
}

// =============================================================================
//  Debug Gizmos
// =============================================================================
// AdventureModuleDebugHelper boolean fields, by name. One table feeds both the
// flag writes here and the "any gizmo enabled" guard in GetDebugHelperInstance
// (proxy.cpp).  Offsets are resolved from the runtime class because the helper
// is hotfix code in 2.0.0 and its layout differs from the 1.15 dump
// (Hotfix.decompiled.cs:54145: IndicatorsRoot, then the 12 bools).
const std::vector<GizmoFlag> g_GizmoFlags = {
    { "PlayerGizmo",             &LogConfig::player_gizmo             },
    { "MonsterGizmo",            &LogConfig::monster_gizmo            },
    { "BulletGizmo",             &LogConfig::bullet_gizmo             },
    { "HitboxGizmo",             &LogConfig::hitbox_gizmo             },
    { "HearingGizmoForPlayer",   &LogConfig::hearing_gizmo_for_player },
    { "HearingGizmoForMonster",  &LogConfig::hearing_gizmo_for_monster},
    { "VisionGizmoForPlayer",    &LogConfig::vision_gizmo_for_player  },
    { "VisionGizmoForMonster",   &LogConfig::vision_gizmo_for_monster },
    { "InputAndVisionGizmo",     &LogConfig::input_and_vision_gizmo   },
    { "MonsterPathGizmo",        &LogConfig::monster_path_gizmo       },
    { "PlayerPathGizmo",         &LogConfig::player_path_gizmo        },
    { "CameraGizmo",             &LogConfig::camera_gizmo             },
};

bool EnableAllDebugGizmos()
{
    void* helper = GetDebugHelperInstance();
    if (!helper) return false;

    bool anyWritten = false;
    for (const auto& g : g_GizmoFlags) {
        // Per-object field lookup walks the runtime class chain (hotfix layout).
        int32_t off = hybrid::FieldOffsetInObject(helper, g.field);
        if (off < 0) continue;             // -1 bad object, -2 no such field
        *reinterpret_cast<char*>(reinterpret_cast<uint8_t*>(helper) + off) =
            g_Cfg.*(g.enabled) ? 1 : 0;
        anyWritten = true;
    }
    return anyWritten;
}

// =============================================================================
//  ElementOrDmgDict helpers (used in BuildHitJson to overlay attrs at log time)
// =============================================================================
struct ElementOrDmgAttrKey {
    int32_t attributeType;        // bits [23:16]
    int32_t elementOrDamageType;  // bits [15:8]
    bool    isElementType;        // bits [31:24]
    int32_t mode;                 // bits [1:0]: 0=base, 1=assign, 2=percentAmend
};

static ElementOrDmgAttrKey DecodeElemKey(int32_t key) {
    ElementOrDmgAttrKey k;
    k.isElementType       = (key >> 24) & 0xFF;
    k.attributeType       = (key >> 16) & 0xFF;
    k.elementOrDamageType = (key >>  8) & 0xFF;
    k.mode                = key & 3;
    return k;
}

void* ReadObjectFieldPtr(void* obj, const char* fieldName) {
    if (!obj || !fieldName) return nullptr;
    int32_t off = hybrid::FieldOffsetInObject(obj, fieldName);
    if (off < 0) return nullptr;
    return *reinterpret_cast<void**>(reinterpret_cast<uint8_t*>(obj) + off);
}

// Read all entries from an attributeWithElementOrDamageTypeDict into a flat list
// so we can apply them on top of an AttributeList_o at serialization time
// without touching the live game data.
static std::vector<ElemDictEntry> ReadElemDict(ActorAdditionalAttrInfo_o* info) {
    std::vector<ElemDictEntry> out;
    if (!info) return out;
    // Field offset resolved at runtime: 2.0.0 declares the dictionary before the
    // attributeList property, so the 1.15 struct offset would read a bool here.
    auto* dict = reinterpret_cast<System_Collections_Generic_Dictionary_int__FDP__o*>(
        ReadObjectFieldPtr(info, "attributeWithElementOrDamageTypeDict"));
    if (!dict || !dict->fields._entries) return out;

    auto* arr    = reinterpret_cast<System_Collections_Generic_Dictionary_Entry_int__FDP__array*>(dict->fields._entries);
    int32_t cap  = (int32_t)arr->max_length;
    if (cap <= 0 || cap > 4096) return out;

    for (int32_t i = 0; i < cap; ++i) {
        const auto& e = arr->m_Items[i].fields;
        if (e.hashCode <= 0) continue;
        ElementOrDmgAttrKey k = DecodeElemKey(e.key);
        out.push_back({ k.attributeType, k.elementOrDamageType, k.isElementType, k.mode, (double)e.value / FDP_ONE });
    }
    return out;
}


// Filter element/damage-type overlay entries: only keep entries matching the
// hit's element type (for isElementType=true) or damage type (for isElementType=false).
static std::vector<ElemDictEntry> FilterElemDictForHit(
    const std::vector<ElemDictEntry>& entries,
    int32_t hitElementType, int32_t hitDamageType) {
    if (entries.empty()) return entries;
    std::vector<ElemDictEntry> out;
    out.reserve(entries.size());
    for (const auto& e : entries) {
        if (e.isElementType) {
            if (e.elementOrDamageType == hitElementType)
                out.push_back(e);
        } else {
            if (e.elementOrDamageType == hitDamageType)
                out.push_back(e);
        }
    }
    return out;
}


// BuffManager.BuffAddType / BuffRemoveType, by index. Logged alongside the
// numeric value so a patch that reorders either enum stays detectable.
static const char* BuffAddTypeName(int t) {
    switch (t) {
        case 0: return "Normal";
        case 1: return "BuffNum";
        case 2: return "GroupIdBySort";
        case 3: return "BuffInstanceLimit";
        default: return "?";
    }
}

static const char* BuffRemoveTypeName(int t) {
    switch (t) {
        case 0: return "Normal";
        case 1: return "ReycleClear";
        case 2: return "BuffNum";
        case 3: return "TimeFinish";
        case 4: return "PrimeState";
        case 5: return "GroupIdBySort";
        case 6: return "BuffInstanceLimit";
        default: return "?";
    }
}

void BuildBuffJson(const char* type, int32_t configId, AdventureActor_o* owner, AdventureActor_o* fromActor, int isAdd, int32_t buffNum, int reason) {
    json j;
    j["Type"] = "Buff";
    j["Action"] = isAdd > 0 ? "Add" : "Remove";
    j["Time"] = gameTime();

    if (owner) {
        j["Owner"] = adventureActorId(owner);
    }

    if (fromActor) {
        j["Source"] = adventureActorId(fromActor);
    }

    j["ConfigId"] = configId;

    if (buffNum > 0)
        j["Stacks"] = buffNum;

    j["SubType"] = type;

    // Why the buff was added or removed: BuffAddType on adds, BuffRemoveType on
    // removals. Both are logged as index + name.
    if (reason >= 0) {
        j["Reason"] = reason;
        j["ReasonName"] = (isAdd > 0) ? BuffAddTypeName(reason) : BuffRemoveTypeName(reason);
    }

    logJson(j);
}

// Build a JSON object listing all active Buffs on an actor.
json BuildBuffListJson(AdventureActor_o* fromActor) {
    json j;
    if (!fromActor) return j;
    BuffCom_o* buffCom = fromActor->fields.buffComponent;
    if (!buffCom) return j;
    System_Collections_Generic_List_BuffEntity__o* buffList = buffCom->fields._BuffList_k__BackingField;
    if (!buffList) return j;

    auto* itemsArray = buffList->fields._items;   // BuffEntity_array*
    int32_t count    = buffList->fields._size;

    j["buffCount"] = count;
    json buffs = json::array();

    if (itemsArray && count > 0) {
        for (int i = 0; i < count; ++i) {
            auto* be = itemsArray->m_Items[i];    // BuffEntity_o*
            if (!be) continue;

            int32_t configId = 0;
            if (be->fields.buffConfig)
                configId = be->fields.buffConfig->fields.id_;
            json buff;
            buff["configId"] = configId;
            buff["stacks"]   = be->fields.buffNum;
            buff["totalTime"] = Round((double)be->fields.configBuffTime.fields._serializedValue / FP_ONE, 2);
            buff["leftTime"]  = Round((double)be->fields.buffLeftTime.fields._serializedValue / FP_ONE, 2);
            buffs.push_back(std::move(buff));
        }
    }
    j["buffs"] = std::move(buffs);
    return j;
}

// Emit one JSON row per payload currently pushed on the effect's stack.
// Returns true when at least one row was emitted.
static bool AppendEffectRows(json& out, AdventureEffect_o* effect, int32_t baseConfigId) {
    auto* stack = effect->fields._effectStack;
    if (!stack || !stack->fields._array) return false;
    auto* array = stack->fields._array;
    bool any = false;
    for (int s = 0; s < stack->fields._size; ++s) {
        AdventureEffectBase_o* base = array->m_Items[s];
        if (!base) continue;
        AdventureEffect_o* parent = base->fields._effect;
        auto* valueCfg = parent->fields._effectValueConfig_k__BackingField;
        json row;
        row["configId"] = baseConfigId;
        row["valueConfigId"] = valueCfg ? valueCfg->fields.id_ : 0;
        row["sourceType"] = parent->fields.sourceType;
        row["damage"] = static_cast<int64_t>(parent->fields.Damage);
        if (parent->fields._owner)
            row["owner"] = adventureActorId(parent->fields._owner);
        out.push_back(std::move(row));
        any = true;
    }
    return any;
}

// Build a JSON object listing all active AdventureEffects on an actor.
json BuildEffectListJson(ActorEffectManage_o* effectManage,
                          GameDataController_o* gdc,
                          AdventureActor_o* resolveActor,
                          const EffectSnapshot* effectSnapshot,
                          const std::unordered_set<int32_t>* appliedHittedAttrFix) {
    json j;
    if (!effectManage) return j;

    auto* effectsDict = effectManage->fields.effectsDict;
    if (!effectsDict) return j;

    auto* entriesArr = effectsDict->fields._entries;
    int   slotCount  = effectsDict->fields._count;
    int   freeCount  = effectsDict->fields._freeCount;
    int   liveCount  = slotCount - freeCount;

    j["liveCount"] = liveCount;
    json effects = json::array();

    // ── Inherited effects for minion actor hits ───────────────────────
    // Only for minions mapped in g_MinionToPlayer (damageTypeTemp=1 actor hits).
    // Area/weapon snapshots already capture the correct effects via IsUseHitFromSummon.
    // Effect-inheritance source per path:
    //  - live-inherit (summonAttrType=1): the minion's stats are the player's LIVE
    //    values at summon time, so use the per-minion summonSnapshot captured then.
    //  - snapshot path (summonAttrType=2): the minion's stats come from the player's
    //    battle-start snapshot, so resolve g_PlayerSnapshots via playerId.
    if (resolveActor) {
        std::string actorId = adventureActorId(resolveActor);

        const PlayerEffectSnapshot* src = nullptr;
        {
            std::lock_guard<std::mutex> mlk(g_MinionLinkMutex);
            auto mIt = g_MinionToPlayer.find(actorId);
            if (mIt != g_MinionToPlayer.end()) {
                if (!mIt->second.summonSnapshot.entries.empty())
                    src = &mIt->second.summonSnapshot;
                else if (!mIt->second.playerId.empty()) {
                    std::lock_guard<std::mutex> plk(g_PlayerSnapshotMutex);
                    auto pIt = g_PlayerSnapshots.find(mIt->second.playerId);
                    if (pIt != g_PlayerSnapshots.end())
                        src = &pIt->second;
                }
            }
        }

        if (src) {
            for (auto& e : src->entries) {
                json je;
                je["configId"] = e.configId;
                je["valueConfigId"] = e.valueConfigId;
                je["sourceType"] = e.sourceType;
                je["damage"] = e.damage;
                je["effectType"] = 12;  // ATTR_FIX
                je["attrType"] = e.attributeType;
                je["baseStatOnSnapshot"] = e.baseStatOnSnapshot;
                je["pctStatOnSnapshot"] = e.pctStatOnSnapshot;
                je["attributeType"] = e.attributeType;
                je["parameterType"] = e.parameterType;
                je["fromOwnerSnapshot"] = true;
                if (!e.ownerId.empty())
                    je["owner"] = e.ownerId;
                effects.push_back(std::move(je));
            }
        }
    }
    // ── End inherited effects ─────────────────────────────────────────


    if (effectSnapshot) {
        AdventureActor_o* actor = effectManage->fields._actor;
        std::string actorId = actor ? adventureActorId(actor) : "";
        // Build a quick lookup by effect ID: find live effects still in the dict
        std::unordered_set<int32_t> dictIds;
        if (entriesArr && slotCount > 0) {
            for (int i = 0; i < slotCount; ++i) {
                const auto& e = entriesArr->m_Items[i].fields;
                if (e.hashCode < 0) continue;
                AdventureEffect_o* effect = reinterpret_cast<AdventureEffect_o*>(e.value);
                if (!effect || effect->fields.removed) continue;
                dictIds.insert(effect->fields.id);
            }
        }
        for (auto instId : *effectSnapshot) {
            json je;
            // Try live effect first
            bool usedLive = false;
            if (dictIds.count(instId)) {
                for (int i = 0; i < slotCount; ++i) {
                    const auto& e = entriesArr->m_Items[i].fields;
                    if (e.hashCode < 0) continue;
                    AdventureEffect_o* effect = reinterpret_cast<AdventureEffect_o*>(e.value);
                    if (!effect || effect->fields.removed) continue;
                    if (effect->fields.id != instId) continue;
                    auto* effectCfg = effect->fields._effectConfig_k__BackingField;
                    int32_t baseConfigId = effectCfg ? effectCfg->fields.id_ : 0;
                    // Combined ground-truth gate:
                    //  - stack > 0: the payload is currently pushed - continuous
                    //    (trigger 1, pushed at OnInit) or inside the push bracket
                    //    of this hit's settlement (actor-hit route).
                    //  - executed-since-last-calc record: per-hit Hitted* payloads
                    //    write into the SHARED static overlay, and their pop can
                    //    precede an area/weapon calc that still consumes that
                    //    overlay - the stack alone would wrongly drop those rows.
                    bool alive = EffectStackAlive(effect)
                        || (appliedHittedAttrFix && appliedHittedAttrFix->count(baseConfigId));
                    if (!alive) {
                        // Registered but nothing currently pushed and nothing
                        // executed for this hit - dormant. Skip the entry AND
                        // the instance-snapshot fallback below, which would
                        // otherwise resurrect the row from stored OnInit info.
                        usedLive = true;
                        break;
                    }
                    if (AppendEffectRows(effects, effect, baseConfigId))
                        usedLive = true;
                    break;
                }
            }
            if (!usedLive) {
                InstanceSnapInfo info{};  // value-init: the configId-only fallback leaves the other fields unset
                if (!GetInstanceSnapInfo(instId, actorId, info)) {
                    int32_t cfgId = GetConfigForInstance(instId);
                    if (cfgId <= 0) continue;
                    info.configId = cfgId;
                }
                je["configId"] = info.configId;
                je["valueConfigId"] = info.valueConfigId;
                je["sourceType"] = info.sourceType;
                je["damage"] = info.damage;
                if (!info.ownerId.empty()) je["owner"] = info.ownerId;
                effects.push_back(std::move(je));
            }
        }
        j["effects"] = std::move(effects);
        return j;
    }

    if (entriesArr && slotCount > 0) {
        for (int i = 0; i < slotCount; ++i) {
            const auto& e = entriesArr->m_Items[i].fields;
            if (e.hashCode < 0) continue; // free slot

            AdventureEffect_o* effect = reinterpret_cast<AdventureEffect_o*>(e.value);
            if (!effect) continue;
            if (effect->fields.removed) continue;

            // Pre-compute level config data for this effect (shared by all stack items)
            auto* effectCfg = effect->fields._effectConfig_k__BackingField;
            int32_t baseConfigId = effectCfg ? effectCfg->fields.id_ : 0;

            // Combined gate (same as the snapshot path): the payload must either
            // be currently pushed (continuous / inside this settlement's push
            // bracket) or have executed since the last calc (per-hit Hitted*
            // payloads whose overlay write outlives their pop into the
            // shared static overlay this calc consumes).
            if (!EffectStackAlive(effect) &&
                !(appliedHittedAttrFix && appliedHittedAttrFix->count(baseConfigId)))
                continue; // dormant registered effect
            AppendEffectRows(effects, effect, baseConfigId);
        }
    }

    j["effects"] = std::move(effects);


    auto* timeTrigList = effectManage->fields._timeTriggerEffects;
    json timeTrig = json::array();

    if (timeTrigList) {
        auto* itemsArr = timeTrigList->fields._items; // AdventureEffect_array*
        int   size     = timeTrigList->fields._size;

        if (itemsArr && size > 0) {
            for (int i = 0; i < size; ++i) {
                AdventureEffect_o* effect = itemsArr->m_Items[i];
                if (!effect) continue;
                auto* trigCfg = effect->fields._effectConfig_k__BackingField;
                if (trigCfg && (trigCfg->fields.trigger_ == 3 || trigCfg->fields.trigger_ == 5)) continue;
                if (!EffectStackAlive(effect)) continue; // not currently applied - skip
                json te;
                te["id"]         = effect->fields.id;   // unique effect id (key in effectsDict)
                auto* cfgPtr = effect->fields._effectConfig_k__BackingField;
                te["configId"]   = cfgPtr ? cfgPtr->fields.id_ : 0;
                te["sourceType"] = effect->fields.sourceType;
                te["effectType"] = effect->fields._effectType;
                timeTrig.push_back(std::move(te));
            }
        }
    }
    j["timeTriggerEffects"] = std::move(timeTrig);


    return j;
}

// Build a JSON array from a Dictionary<int,int> (attrId -> stackCount),
// resolving each entry's valueConfigId through GetOnceAttr -> GetValueConfigId
// and skipping entries whose value the damage calc would never consume (see
// the applied check below).
json BuildAdditionalAttrDictJson(
    System_Collections_Generic_Dictionary_int__int__o* dict,
    AdventureActor_o*                    fromActor,
    GameDataController_o*                gdc,
    FnGetOnceAttr                        GetOnceAttr,
    FnGetValueConfigId                   GetValueConfigId,
    FnGetOnceAdditionalAttributeValue    GetAttrValue,
    int32_t                              hitElementType)
{
    json arr = json::array();
    if (!dict || !dict->klass || !dict->fields._entries) return arr;

    auto* entryArr = reinterpret_cast<System_Collections_Generic_Dictionary_Entry_int__int__array*>(dict->fields._entries);
    int32_t capacity = static_cast<int32_t>(entryArr->max_length);
    if (capacity <= 0 || capacity > 4096) return arr;

    for (int32_t i = 0; i < capacity; ++i) {
        const auto& e = entryArr->m_Items[i].fields;
        if (e.hashCode <= 0) continue; // vacant or deleted slot

        json entry;
        entry["attrId"] = e.key;
        entry["stacks"] = e.value;

        // Full GDC resolution - resolve valueConfigId only
        if (gdc && fromActor && GetOnceAttr && GetValueConfigId) {
            Nova_Client_OnceAdditionalAttribute_o* def = GetOnceAttr(gdc, e.key, nullptr);
            if (def && def->klass) {
                int32_t baseId = def->fields.id_;
                int32_t lt = def->fields.levelTypeData_;
                int32_t ld = def->fields.levelData_;
                int32_t currentValueConfigId = GetValueConfigId(
                    fromActor, baseId, lt, ld, nullptr);
                entry["valueConfigId"] = currentValueConfigId;

                // ── Applied check (data-driven, mirrors the game's gating) ──
                // OnceAdditionalAttributeValue rows are element-keyed: a slot
                // with elementType != 0 is routed by ActorAdditionalAttrInfo$$
                // AddAttr_2 into the overlay dict under (attributeType,
                // elementType), and the damage calc reads each attribute keyed
                // by the hit's element.  A slot keyed to another element can
                // therefore never reach this hit's calc - skip the entry.
                bool applied = true;
                if (GetAttrValue && gdc) {
                    auto* oav = GetAttrValue(gdc, currentValueConfigId, nullptr);
                    if (oav && oav->klass) {
                        const int32_t attrTypes[3] = { oav->fields.attributeType1_, oav->fields.attributeType2_, oav->fields.attributeType3_ };
                        const int32_t values[3]    = { oav->fields.value1_, oav->fields.value2_, oav->fields.value3_ };
                        const int32_t elemTypes[3] = { oav->fields.elementType1_, oav->fields.elementType2_, oav->fields.elementType3_ };
                        for (int s = 0; s < 3; ++s) {
                            if (attrTypes[s] == 0 || values[s] == 0) continue;
                            // An element-keyed slot is consumable only by hits of
                            // that same element: the calc reads (attr, hitElement),
                            // so a value keyed to another element can never match
                            // the probe.
                            if (elemTypes[s] != 0 && elemTypes[s] != hitElementType) {
                                applied = false; // element mismatch - never consumable by this hit
                                break;
                            }
                        }
                    }
                }
                if (!applied) continue; // inactive - the game never applied this entry
            }
        }

        arr.push_back(std::move(entry));
    }
    return arr;
}

void BuildHitJson(AdventureActor_o* fromActor, AdventureActor_o* toActor, Nova_Client_HitDamage_o* hitDamageConfig,
                  int32_t skillLevel, bool isCrit, bool isDot, int32_t* hudColorIndex, int64_t* skillPercentAmend,
                  int64_t* talentGroupPercentAmend, int64_t* skillAbsAmend, int64_t* talentGroupAbsAmend, int64_t* perkIntensityRatio,
                  int64_t* slotDmgRatio, int64_t* fromEE, int64_t* erAmend, int64_t* defAmend, int64_t* rcdSlotDmgRatio, int64_t* toEERCD,
                  int64_t* skillIntensityRatio, int64_t* toughnessBrokenDmgRatio, int64_t* critRatio, int64_t* envAmendRatio,
                  int64_t finalDamage,
                  AttributeList_o* attackerInfo, AttributeList_o* defenderInfo,
                  ActorAdditionalAttrInfo_o* fromAdditionalAttrInfo,
                  ActorAdditionalAttrInfo_o* toAdditionalAttrInfo,
                  System_Collections_Generic_Dictionary_int__int__o* fromAttrDict,
                  System_Collections_Generic_Dictionary_int__int__o* toAttrDict,
                  GameDataController_o* gdc,
                  FnGetOnceAttr GetOnceAttr, FnGetValueConfigId GetValueConfigId,
                  FnGetOnceAdditionalAttributeValue GetAttrValue,
                  const EffectSnapshot* effectSnapshot,
                  const std::string* snapshotTime,
                  const std::unordered_set<int32_t>* appliedHittedAttrFix,
                  const HitEnergyInfo* hitEnergy) {
    if (!g_Cfg.damage) return;
    // Build element/dmg dict overlays once - read-only, no game memory mutation
    std::vector<ElemDictEntry> fromOverlay, toOverlay;
    {
        std::vector<ElemDictEntry> fromRawOverlay = ReadElemDict(fromAdditionalAttrInfo);
        std::vector<ElemDictEntry> toRawOverlay   = ReadElemDict(toAdditionalAttrInfo);
        // Filter to only include entries matching this hit's element/damage type
        if (hitDamageConfig) {
            fromOverlay = FilterElemDictForHit(fromRawOverlay, hitDamageConfig->fields.elementType_, hitDamageConfig->fields.damageType_);
            toOverlay   = FilterElemDictForHit(toRawOverlay,   hitDamageConfig->fields.elementType_, hitDamageConfig->fields.damageType_);
        } else {
            fromOverlay = std::move(fromRawOverlay);
            toOverlay   = std::move(toRawOverlay);
        }
    }
    json j;
    j["Type"] = "Hit";
    OnCombatEvent();
    j["Time"] = gameTime();
    if (snapshotTime && !snapshotTime->empty())
        j["SnapshotAt"] = *snapshotTime;

    if (fromActor) {
        j["Attacker"] = adventureActorId(fromActor);
    }
    if (toActor) {
        j["Defender"] = adventureActorId(toActor);
        void* monsterInfo = ReadObjectFieldPtr(toActor, "<monsterInfo>k__BackingField");
        if (monsterInfo) {
            int32_t off = hybrid::FieldOffsetInObject(monsterInfo, "<epicType>k__BackingField");
            if (off >= 0) {
                int32_t rank = 0;
                __builtin_memcpy(&rank, reinterpret_cast<uint8_t*>(monsterInfo) + off, sizeof(rank));
                if (rank >= 1 && rank <= 8) j["DefenderEpicType"] = rank;
            }
        }
    }

    if (hitDamageConfig) {
        const auto& f = hitDamageConfig->fields;

        json hitCfg;
        hitCfg["hitDamageId"]   = f.id_;
        hitCfg["levelTypeData"] = f.levelTypeData_;
        hitCfg["levelData"]     = f.levelData_;
        hitCfg["mainOrSupport"] = f.mainOrSupport_;
        hitCfg["sourceType"]    = f.sourceType_;
        hitCfg["damageType"]    = f.damageType_;
        hitCfg["effectType"]    = f.effectType_;
        hitCfg["elementType"]   = f.elementType_;
        // Base attribute of the hit (HotfixEnum.effectAttributeType). The game
        // reads it straight out of HitDamage:
        //   fromAdditionalAttrInfo.GetAttributeValue((effectAttributeType)DamageBonusType)
        // (CommonHelper.CalculateNormalDamage, Hotfix.decompiled.cs:52810), so
        // ATK (1) is only the common case - 162's whole kit is MAXHP (3).
        hitCfg["damageBonusType"] = f.damageBonusType_;
        hitCfg["skillId"]       = f.skillId_;
        hitCfg["skillSlotType"] = f.skillSlotType_;
        hitCfg["energyCharge"] = f.energyCharge_;

        if (f.hitdamageInfo_)
            hitCfg["info"] = Il2CppStringToStd(f.hitdamageInfo_);

        j["HitConfig"] = std::move(hitCfg);
    }
    if (isDot) {
        if (hitDamageConfig && hitDamageConfig->fields.energyCharge_ > 0) {
            json en;
            en["raw"]    = Round((double)hitDamageConfig->fields.energyCharge_ / 10000.0, 4);
            en["gained"] = 0.0;
            en["reason"] = "dot";
            j["Energy"]  = std::move(en);
        }
    } else if (hitEnergy && hitEnergy->valid && (hitEnergy->rawFP > 0 || hitEnergy->gainedFP > 0)) {
        json en;
        en["raw"]      = Round((double)hitEnergy->rawFP / FP_ONE, 4);
        en["gained"]   = Round((double)hitEnergy->gainedFP / FP_ONE, 4);
        en["reason"]   = hitEnergy->reason ? hitEnergy->reason : "ok";
        if (hitEnergy->hasPool) {
            en["poolCur"] = Round((double)hitEnergy->poolCurAfterFP / FP_ONE, 4);
            en["poolMax"] = Round((double)hitEnergy->poolMaxFP / FP_ONE, 4);
        }
        en["attackId"] = hitEnergy->attackId;
        j["Energy"]    = std::move(en);
    }
    j["HitType"] = g_CurrentDamageTypeTemp;

    // Add summonAttrType + useSummonHit if the attacker is a minion
    if (fromActor) {
        std::lock_guard<std::mutex> mlk(g_MinionLinkMutex);
        auto mIt = g_MinionToPlayer.find(adventureActorId(fromActor));
        if (mIt != g_MinionToPlayer.end()) {
            j["SummonAttrType"] = mIt->second.summonAttrType;
            j["UseSummonHit"]   = mIt->second.useSummonHit;
        }
    }
    json dmgParams;
    dmgParams["skillLevel"]              = skillLevel + 1;
    dmgParams["isCrit"]                  = isCrit;
    dmgParams["isDot"]                   = isDot;
    dmgParams["hudColor"]                = hudColorIndex ? *hudColorIndex : -1;
    auto toDbl = [](int64_t* p) -> double { return p ? (double)(*p) / FDP_ONE : 0.0; };
    dmgParams["skillPercentAmend"]       = Round(toDbl(skillPercentAmend));
    dmgParams["talentGroupPercentAmend"] = Round(toDbl(talentGroupPercentAmend), 4);
    dmgParams["skillAbsAmend"]           = Round(toDbl(skillAbsAmend), 4);
    dmgParams["talentGroupAbsAmend"]     = Round(toDbl(talentGroupAbsAmend), 4);
    dmgParams["perkIntensityRatio"]      = Round(toDbl(perkIntensityRatio), 4);
    dmgParams["slotDmgRatio"]            = Round(toDbl(slotDmgRatio), 4);
    dmgParams["fromEE"]                  = Round(toDbl(fromEE), 4);
    dmgParams["erAmend"]                 = Round(toDbl(erAmend), 4);
    dmgParams["defAmend"]                = Round(toDbl(defAmend), 4);
    dmgParams["rcdSlotDmgRatio"]         = Round(toDbl(rcdSlotDmgRatio), 4);
    dmgParams["toEERCD"]                 = Round(toDbl(toEERCD), 4);
    dmgParams["skillIntensityRatio"]     = Round(toDbl(skillIntensityRatio), 4);
    dmgParams["toughnessBrokenDmgRatio"] = Round(toDbl(toughnessBrokenDmgRatio), 4);
    dmgParams["critRatio"]               = Round(toDbl(critRatio), 4);
    dmgParams["envAmendRatio"]           = Round(toDbl(envAmendRatio), 4);
    dmgParams["finalDamage"]             = finalDamage;
    j["DamageParams"]                    = std::move(dmgParams);




    if (fromActor && g_Cfg.on_hit_attacker_stats) {
        json attackerStats = logAdventureActorAttrsJson(attackerInfo, fromOverlay.empty() ? nullptr : &fromOverlay);
        json attackerSpecial = logAdventureActorSpecialAttrsJson(fromActor);
        j["AttackerStats"] = std::move(attackerStats);
        if (!attackerSpecial.empty())
            j["AttackerSpecial"] = std::move(attackerSpecial);
    }

    if (toActor && g_Cfg.on_hit_defender_stats) {
        json defenderStats = logAdventureActorAttrsJson(defenderInfo, toOverlay.empty() ? nullptr : &toOverlay);
        json defenderSpecial = logAdventureActorSpecialAttrsJson(toActor);
        j["DefenderStats"] = std::move(defenderStats);
        if (!defenderSpecial.empty())
            j["DefenderSpecial"] = std::move(defenderSpecial);
    }

    if (fromActor && g_Cfg.on_hit_buff_list) {
        json attackerBuffs = BuildBuffListJson(fromActor);
        j["AttackerBuffs"] = std::move(attackerBuffs);
    }

    if (toActor && g_Cfg.on_hit_buff_list) {
        json defenderBuffs = BuildBuffListJson(toActor);
        j["DefenderBuffs"] = std::move(defenderBuffs);
    }

    if (fromActor && g_Cfg.on_hit_effect_list) {
        ActorEffectManage_o* effectManage = fromActor->fields.effectManage;
        json effects = BuildEffectListJson(effectManage, gdc, fromActor, effectSnapshot, appliedHittedAttrFix);
        if (!effects.empty())
            j["AttackerEffects"] = std::move(effects);
    }

    if (toActor && g_Cfg.on_hit_effect_list) {
        ActorEffectManage_o* effectManage = toActor->fields.effectManage;
        json effects = BuildEffectListJson(effectManage, gdc, toActor, nullptr, appliedHittedAttrFix);
        if (!effects.empty())
            j["DefenderEffects"] = std::move(effects);
    }

    if (g_Cfg.on_hit_attacker_attr_dict) {
        json attrDict = BuildAdditionalAttrDictJson(fromAttrDict, fromActor, gdc, GetOnceAttr, GetValueConfigId, GetAttrValue,
                                                    hitDamageConfig ? hitDamageConfig->fields.elementType_ : 0);
        if (!attrDict.empty())
            j["AttackerAttrDict"] = std::move(attrDict);
    }

    if (g_Cfg.on_hit_defender_attr_dict) {
        // Level source must be the defender: GetValueConfigIdByLevelType() scales
        // the value id by *that actor's* level / perk / skill level
        // (Hotfix.decompiled.cs:52721).  Passing fromActor (as the 1.15 code did)
        // resolved the defender's rows against the attacker's levels.
        json attrDict = BuildAdditionalAttrDictJson(toAttrDict, toActor, gdc, GetOnceAttr, GetValueConfigId, GetAttrValue,
                                                    hitDamageConfig ? hitDamageConfig->fields.elementType_ : 0);
        if (!attrDict.empty())
            j["DefenderAttrDict"] = std::move(attrDict);
    }

    // Per-room origin catalog (emblems/gems + char base + discs): one entry after
    // each Reset, on the first damage event of the room.
    MaybeEmitOriginCatalog(fromActor, toActor);

    logJson(j);
}

void BuildSkillCastJson(int32_t skillId) {
    json j;
    j["Type"] = "Skill Cast";
    OnCombatEvent();
    j["Time"] = gameTime();
    j["SkillId"] = skillId;

    logJson(j);
}

static std::mutex g_InputStateMutex;
static bool g_HoldLogged[5] = {};
static bool g_LastMoving = false;

static const char* ActionKeyName(int32_t actionKey) {
    switch (actionKey) {
        case 1: return "A";
        case 2: return "B";
        case 3: return "C";
        case 4: return "D";
        default: return nullptr;
    }
}

static const char* ButtonStateName(uint8_t buttonState) {
    switch (buttonState) {
        case 1: return "Press";
        case 2: return "Click";
        case 3: return "Hold";
        case 4: return "Cancel";
        default: return nullptr;
    }
}

void ResetInputRecorderState() {
    std::lock_guard<std::mutex> lk(g_InputStateMutex);
    for (bool& h : g_HoldLogged) h = false;
    g_LastMoving = false;
    ResetHpChangeThrottleState();
}

void BuildButtonInputJson(int32_t actionKey, uint8_t buttonState, bool isSimulative) {
    const char* keyName = ActionKeyName(actionKey);
    const char* stateName = ButtonStateName(buttonState);
    if (!keyName || !stateName) return;

    {
        std::lock_guard<std::mutex> lk(g_InputStateMutex);
        if (buttonState == 3) {
            if (g_HoldLogged[actionKey]) return;
            g_HoldLogged[actionKey] = true;
        } else {
            g_HoldLogged[actionKey] = false;
        }
    }

    json j;
    j["Type"] = "Input";
    OnCombatEvent();
    j["Time"] = gameTime();
    j["Kind"] = "Button";
    j["Key"] = keyName;
    j["State"] = stateName;
    if (isSimulative) j["Sim"] = true;
    logJson(j);
}

void BuildAssistInputJson(AdventureActor_o* actor, int32_t actionKey) {
    if (actionKey != 2 && actionKey != 4) return;
    const char* keyName = ActionKeyName(actionKey);
    if (!keyName) return;

    json j;
    j["Type"] = "Input";
    OnCombatEvent();
    j["Time"] = gameTime();
    j["Kind"] = "Assist";
    j["Actor"] = adventureActorId(actor);
    j["Key"] = keyName;
    logJson(j);
}

void BuildMoveInputJson(bool moving) {
    if (!g_JsonLog) return;
    if (g_CombatStartTimeFP.load(std::memory_order_relaxed) == 0 && !LuaClockOwnsResetLog())
        return;

    {
        std::lock_guard<std::mutex> lk(g_InputStateMutex);
        if (moving == g_LastMoving) return;
        g_LastMoving = moving;
    }

    json j;
    j["Type"] = "Input";
    j["Time"] = gameTime();
    j["Kind"] = "Move";
    j["Moving"] = moving;
    logJson(j);
}

// =============================================================================
//  LUA VM ORIGIN CATALOG
// =============================================================================
// Reads the live game state through the game's own Lua code:
//   LuaManager (MonoSingleton, g_instance @static 0x0) → luaEnv @0x20
//   → xlua.LuaEnv.DoString (found by il2cpp reflection, not by address) running
//   the collector chunk below, which uses the game's own accessors.
// Field offsets from dump.cs:188464 (LuaManager) - static g_instance @0x0,
// luaEnv backing field @0x20.

typedef void*       (*FnIl2CppDomainGet)();
typedef void**      (*FnIl2CppDomainGetAssemblies)(void*, size_t*);
typedef void*       (*FnIl2CppAssemblyGetImage)(void*);
typedef size_t      (*FnIl2CppImageGetClassCount)(void*);
typedef void*       (*FnIl2CppImageGetClass)(void*, size_t);
typedef const char* (*FnIl2CppClassNameGet)(void*);
typedef const char* (*FnIl2CppClassNamespaceGet)(void*);
typedef void*       (*FnIl2CppClassGetMethodFromName)(void*, const char*, int);
typedef void*       (*FnIl2CppRuntimeInvoke)(void*, void*, void**, void**);
typedef void*       (*FnIl2CppStringNew)(const char*);
typedef void*       (*FnIl2CppThreadCurrent)();
typedef void*       (*FnIl2CppThreadAttach)(void*);
typedef void        (*FnIl2CppRuntimeClassInit)(void*);
typedef void*       (*FnIl2CppCppClassGetFieldFromName)(void*, const char*);
typedef void*       (*FnIl2CppCppClassGetParent)(void*);
typedef void        (*FnIl2CppFieldStaticGetValue)(void* field, void* value);
typedef void*       (*FnIl2CppObjectGetClass)(void*);
typedef void*       (*FnIl2CppMethodGetParam)(void* method, uint32_t idx);
typedef void*       (*FnIl2CppClassFromIl2CppType)(void* type);
typedef void*       (*FnIl2CppArrayNew)(void* arrayClass, il2cpp_array_size_t length);
typedef void*       (*FnIl2CppArrayClassGet)(void* elementClass, uint32_t rank);
typedef void        (*FnIl2CppFieldGetValue)(void* obj, void* field, void* outValue);

static FnIl2CppDomainGet              p_domain_get            = nullptr;
static FnIl2CppDomainGetAssemblies    p_domain_get_assemblies = nullptr;
static FnIl2CppAssemblyGetImage       p_assembly_get_image    = nullptr;
static FnIl2CppImageGetClassCount     p_image_get_class_count = nullptr;
static FnIl2CppImageGetClass          p_image_get_class       = nullptr;
static FnIl2CppClassNameGet           p_class_get_name        = nullptr;
static FnIl2CppClassNamespaceGet      p_class_get_namespace   = nullptr;
static FnIl2CppClassGetMethodFromName p_class_get_method      = nullptr;
static FnIl2CppRuntimeInvoke          p_runtime_invoke        = nullptr;
static FnIl2CppStringNew              p_string_new            = nullptr;
static FnIl2CppThreadCurrent          p_thread_current        = nullptr;
static FnIl2CppThreadAttach           p_thread_attach         = nullptr;
static FnIl2CppRuntimeClassInit       p_runtime_class_init    = nullptr;
static FnIl2CppCppClassGetFieldFromName p_class_get_field     = nullptr;
static FnIl2CppCppClassGetParent      p_class_get_parent      = nullptr;
static FnIl2CppFieldStaticGetValue    p_field_static_get      = nullptr;
static FnIl2CppFieldGetValue          p_field_get_value       = nullptr;
static FnIl2CppObjectGetClass         p_object_get_class      = nullptr;
static FnIl2CppMethodGetParam         p_method_get_param      = nullptr;
static FnIl2CppClassFromIl2CppType    p_class_from_type       = nullptr;
static FnIl2CppArrayNew               p_array_new             = nullptr;
static FnIl2CppArrayClassGet          p_array_class_get       = nullptr;


static bool EnsureIl2CppExports() {
    static bool ready = false;
    if (ready) return true;
    HMODULE m = GetModuleHandleA("GameAssembly.dll");
    if (!m) return false;
    auto req = [&](const char* n, void** p) {
        *p = (void*)GetProcAddress(m, n);
        return *p != nullptr;
    };
    ready =
        req("il2cpp_domain_get",              (void**)&p_domain_get)            &&
        req("il2cpp_domain_get_assemblies",   (void**)&p_domain_get_assemblies) &&
        req("il2cpp_assembly_get_image",      (void**)&p_assembly_get_image)    &&
        req("il2cpp_image_get_class_count",   (void**)&p_image_get_class_count) &&
        req("il2cpp_image_get_class",         (void**)&p_image_get_class)       &&
        req("il2cpp_class_get_name",          (void**)&p_class_get_name)        &&
        req("il2cpp_class_get_namespace",      (void**)&p_class_get_namespace)   &&
        req("il2cpp_class_get_method_from_name", (void**)&p_class_get_method)    &&
        req("il2cpp_runtime_invoke",          (void**)&p_runtime_invoke)        &&
        req("il2cpp_string_new",              (void**)&p_string_new)            &&
        req("il2cpp_thread_current",          (void**)&p_thread_current)        &&
        req("il2cpp_thread_attach",           (void**)&p_thread_attach)         &&
        req("il2cpp_runtime_class_init",      (void**)&p_runtime_class_init)    &&
        req("il2cpp_class_get_field_from_name", (void**)&p_class_get_field)     &&
        req("il2cpp_class_get_parent",        (void**)&p_class_get_parent)      &&
        req("il2cpp_field_static_get_value",  (void**)&p_field_static_get)      &&
        req("il2cpp_field_get_value",         (void**)&p_field_get_value)       &&
        req("il2cpp_object_get_class",        (void**)&p_object_get_class)      &&
        req("il2cpp_method_get_param",        (void**)&p_method_get_param)      &&
        req("il2cpp_class_from_il2cpp_type",  (void**)&p_class_from_type)       &&
        req("il2cpp_array_new",               (void**)&p_array_new)             &&
        req("il2cpp_array_class_get",         (void**)&p_array_class_get);
    if (!ready) log("[origin] il2cpp exports missing");
    return ready;
}

// ─── Passive event-bus logger (disc-relevant combat events) ──────────────────
static void* ReadObjField(void* obj, void* klass, const char* name) {
    if (!obj || !klass || !p_class_get_field || !p_field_get_value) return nullptr;
    void* fld = p_class_get_field(klass, name);
    if (!fld) return nullptr;
    void* val = nullptr;
    p_field_get_value(obj, fld, &val);
    return val;
}

static int32_t ReadI32Field(void* obj, void* klass, const char* name, int32_t def = 0) {
    if (!obj || !klass || !p_class_get_field || !p_field_get_value) return def;
    void* fld = p_class_get_field(klass, name);
    if (!fld) return def;
    int32_t val = def;
    p_field_get_value(obj, fld, &val);
    return val;
}

static int64_t ReadI64Field(void* obj, void* klass, const char* name) {
    if (!obj || !klass || !p_class_get_field || !p_field_get_value) return 0;
    void* fld = p_class_get_field(klass, name);
    if (!fld) return 0;
    int64_t value = 0;
    p_field_get_value(obj, fld, &value);
    return value;
}

static bool ReadBoolField(void* obj, void* klass, const char* name, bool def = false) {
    if (!obj || !klass || !p_class_get_field || !p_field_get_value) return def;
    void* fld = p_class_get_field(klass, name);
    if (!fld) return def;
    uint8_t val = def ? 1 : 0;
    p_field_get_value(obj, fld, &val);
    return val != 0;
}

// Cap HpChanged records to at most one per actor per second. HP changes can
// fire per damage/heal tick, and every record is replayed against every
// candidate disc in the Discs tab.
static constexpr int64_t kHpChangeMinIntervalMs = 1000;
static std::mutex g_HpChangeThrottleMutex;
static std::unordered_map<std::string, int64_t> g_LastHpLogMs;

static void ResetHpChangeThrottleState() {
    std::lock_guard<std::mutex> lk(g_HpChangeThrottleMutex);
    g_LastHpLogMs.clear();
}

static std::atomic<int32_t> g_LastLoggedFateCardCount{-1};

static void MaybeLogFateCardCount(void* moduleCtrl, bool force) {
    if (!moduleCtrl || !p_object_get_class || !p_class_get_field || !p_field_get_value) return;
    void* mcKlass = p_object_get_class(moduleCtrl);
    void* dict = ReadObjField(moduleCtrl, mcKlass, "_fateInfoDic");
    if (!dict) return;
    void* dKlass = p_object_get_class(dict);
    int32_t cnt = ReadI32Field(dict, dKlass, "_count", -1);
    if (cnt < 0) cnt = ReadI32Field(dict, dKlass, "count", -1);
    if (cnt < 0) return;
    int32_t prev = g_LastLoggedFateCardCount.load(std::memory_order_relaxed);
    if (!force && cnt == prev) return;
    g_LastLoggedFateCardCount.store(cnt, std::memory_order_relaxed);
    json j;
    j["Type"] = "CombatEvent";
    j["Event"] = "FateCardCount";
    OnCombatEvent();
    j["Time"] = gameTime();
    j["Count"] = cnt;
    logJson(j);
}

void LogMinionOwner(AdventureActor_o* minion, AdventureActor_o* owner) {
    if (!g_JsonLog || !minion || !owner) return;
    OnCombatEvent();
    json j;
    j["Type"] = "CombatEvent";
    j["Event"] = "MinionOwner";
    j["Time"] = gameTime();
    j["Actor"] = adventureActorId(minion);
    j["Owner"] = adventureActorId(owner);
    logJson(j);
}

void LogAdventureEvent(void* moduleCtrl, void* baseEvent) {
    if (!baseEvent || !g_JsonLog) return;
    if (!EnsureIl2CppExports()) return;
    void* klass = p_object_get_class(baseEvent);
    if (!klass) return;
    const char* name = p_class_get_name(klass);
    if (!name) return;

    if (std::strcmp(name, "AdventurePlayerEnterEvent") == 0) {
        auto* actor = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "player"));
        json j;
        j["Type"] = "CombatEvent";
        j["Event"] = "ActorEnter";
        OnCombatEvent();
        j["Time"] = gameTime();
        if (actor) j["Actor"] = adventureActorId(actor);
        logJson(j);
        MaybeLogFateCardCount(moduleCtrl, false);
        return;
    }
    if (std::strcmp(name, "AdventurePlayerLeaveEvent") == 0) {
        auto* actor = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "player"));
        json j;
        j["Type"] = "CombatEvent";
        j["Event"] = "ActorLeave";
        OnCombatEvent();
        j["Time"] = gameTime();
        if (actor) j["Actor"] = adventureActorId(actor);
        logJson(j);
        return;
    }
    if (std::strcmp(name, "AdventureElementMarkTriggerEvent") == 0) {
        auto* trig = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "triggerActor"));
        auto* mark = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "markActor"));
        json j;
        j["Type"] = "CombatEvent";
        j["Event"] = "MarkTrigger";
        OnCombatEvent();
        j["Time"] = gameTime();
        if (trig) j["Actor"] = adventureActorId(trig);
        if (mark) j["Target"] = adventureActorId(mark);
        j["Element"] = ReadI32Field(baseEvent, klass, "elementType", 0);
        j["ElementTag"] = ReadI32Field(baseEvent, klass, "elementTag", 0);
        j["TriggerType"] = ReadI32Field(baseEvent, klass, "markTriggerType", 0);
        logJson(j);
        return;
    }
    if (std::strcmp(name, "AdventureActorAddShield") == 0) {
        auto* from = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "from"));
        auto* to   = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "to"));
        json j;
        j["Type"] = "CombatEvent";
        j["Event"] = "ShieldAdd";
        OnCombatEvent();
        j["Time"] = gameTime();
        if (from) j["From"] = adventureActorId(from);
        if (to)   j["To"]   = adventureActorId(to);
        j["ShieldId"] = ReadI32Field(baseEvent, klass, "shieldId", 0);
        logJson(j);
        return;
    }
    if (std::strcmp(name, "AdventureActorHpChangedEvent") == 0) {
        auto* actor = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "<sender>k__BackingField"));
        if (!actor) return;
        OnCombatEvent();
        std::string actorId = adventureActorId(actor);
        int64_t nowMs = combatTimeMs();
        {
            std::lock_guard<std::mutex> lk(g_HpChangeThrottleMutex);
            auto [it, inserted] = g_LastHpLogMs.emplace(actorId, nowMs);
            if (!inserted) {
                // Also treat a negative delta as a clock reset: log the change
                // and start a new window instead of suppressing until old time.
                if (nowMs >= it->second && nowMs - it->second < kHpChangeMinIntervalMs)
                    return;
                it->second = nowMs;
            }
        }
        json j;
        j["Type"] = "CombatEvent";
        j["Event"] = "HpChanged";
        j["Time"] = gameTime();
        j["Actor"] = std::move(actorId);
        j["IsRecovery"] = ReadBoolField(baseEvent, klass, "isCovery");
        j["CurrentHp"] = (double)ReadI64Field(baseEvent, klass, "currentHp") / FDP_ONE;
        j["MaxHp"] = (double)ReadI64Field(baseEvent, klass, "maxHp") / FDP_ONE;
        logJson(j);
        return;
    }
    if (std::strcmp(name, "AdventurActorSpawned") == 0) {
        auto* actor = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "actor"));
        if (!actor) actor = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "_actor"));
        if (!actor) actor = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "<sender>k__BackingField"));
        json j;
        j["Type"] = "CombatEvent";
        j["Event"] = "ActorSpawn";
        OnCombatEvent();
        j["Time"] = gameTime();
        if (actor) j["Actor"] = adventureActorId(actor);
        logJson(j);
        return;
    }
    if (std::strcmp(name, "AdventureActorProactiveReduceSkillSectionEvent") == 0) {
        auto* actor = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "<sender>k__BackingField"));
        void* info = ReadObjField(baseEvent, klass, "skillEventInfo");
        if (!actor || !info) return;
        void* ik = p_object_get_class(info);
        if (!ik) return;
        json j;
        j["Type"] = "CombatEvent";
        j["Event"] = "SkillSectionReduced";
        OnCombatEvent();
        j["Time"] = gameTime();
        j["Actor"] = adventureActorId(actor);
        j["SkillId"] = ReadI32Field(info, ik, "skillId", 0);
        j["SkillSlotType"] = ReadI32Field(info, ik, "skillSlotType", 0);
        logJson(j);
        return;
    }
    if (std::strcmp(name, "AdventureActorCastSkillEndEvent") == 0) {
        void* info = ReadObjField(baseEvent, klass, "skillEventInfo");
        json j;
        j["Type"] = "CombatEvent";
        j["Event"] = "SkillEnd";
        OnCombatEvent();
        j["Time"] = gameTime();
        auto* actor = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "<sender>k__BackingField"));
        if (actor) j["Actor"] = adventureActorId(actor);
        if (info) {
            void* ik = p_object_get_class(info);
            int32_t sid = ReadI32Field(info, ik, "skillId", 0);
            if (!sid) sid = ReadI32Field(info, ik, "SkillId", 0);
            if (sid) j["SkillId"] = sid;
            j["SkillSlotType"] = ReadI32Field(info, ik, "skillSlotType", 0);
        }
        logJson(j);
        return;
    }
    if (std::strcmp(name, "AdventureActorDiedEvent") == 0) {
        auto* actor = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "actor"));
        json j;
        j["Type"] = "CombatEvent";
        j["Event"] = "ActorDied";
        OnCombatEvent();
        j["Time"] = gameTime();
        if (actor) j["Actor"] = adventureActorId(actor);
        logJson(j);
        return;
    }
    if (std::strcmp(name, "MonsterToughnessStateChangeEvent") == 0) {
        auto* actor  = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "actor"));
        auto* source = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "source"));
        json j;
        j["Type"] = "CombatEvent";
        j["Event"] = "Toughness";
        OnCombatEvent();
        j["Time"] = gameTime();
        if (actor)  j["Actor"]  = adventureActorId(actor);
        if (source) j["Source"] = adventureActorId(source);
        j["Broken"] = ReadBoolField(baseEvent, klass, "isToughnessBroken", false);
        logJson(j);
        return;
    }
    if (std::strcmp(name, "AdventurePerfectDodgeTrigger") == 0) {
        auto* actor = static_cast<AdventureActor_o*>(ReadObjField(baseEvent, klass, "actor"));
        json j;
        j["Type"] = "CombatEvent";
        j["Event"] = "PerfectDodge";
        OnCombatEvent();
        j["Time"] = gameTime();
        if (actor) j["Actor"] = adventureActorId(actor);
        logJson(j);
        return;
    }
    if (std::strcmp(name, "ActorRefreshFateCardInfo") == 0) {
        MaybeLogFateCardCount(moduleCtrl, true);
        return;
    }
}

// Find a class by simple name, validated by a distinctive member so we don't
// grab an unrelated class that happens to share the name. `ns` may be nullptr
// for any namespace. Scans ALL images and returns the first validated match.
static void* FindIl2CppImageClass(const char* name, const char* ns,
                                  const char* mustHaveMethod, int methodArgc,
                                  const char* mustHaveField) {
    if (!EnsureIl2CppExports()) return nullptr;
    void* domain = p_domain_get();
    if (!domain) return nullptr;
    size_t nAsm = 0;
    void** asms = p_domain_get_assemblies(domain, &nAsm);
    if (!asms) return nullptr;
    for (size_t i = 0; i < nAsm; ++i) {
        void* img = p_assembly_get_image(asms[i]);
        if (!img) continue;
        size_t nCls = p_image_get_class_count(img);
        for (size_t c = 0; c < nCls; ++c) {
            void* klass = p_image_get_class(img, c);
            if (!klass) continue;
            const char* n = p_class_get_name(klass);
            if (!n || strcmp(n, name) != 0) continue;
            if (ns) {
                const char* kns = p_class_get_namespace(klass);
                if (!kns || strcmp(kns, ns) != 0) continue;
            }
            if (mustHaveField && !p_class_get_field(klass, mustHaveField)) continue;
            if (mustHaveMethod && !p_class_get_method(klass, mustHaveMethod, methodArgc)) continue;
            return klass;
        }
    }
    return nullptr;
}

struct Il2CppObjectArrayRef {
    Il2CppObject obj;
    Il2CppArrayBounds* bounds;
    il2cpp_array_size_t max_length;
    void* m_Items[65535];
};

// The collector chunk: Boss Blitz team only (returns '' otherwise).  Mirrors
// PlayerCharData.lua:CalCharacterAttrBattle (line 1690); all state is read from
// the live Lua globals (PlayerData is global, utils.lua:30).
static const char* kOriginChunk = R"lua(
local ok, res = pcall(function()
  local CD = require("GameCore.Data.ConfigData")
  local IFP = CD.IntFloatPrecision or 0.0001
  local ATT = AllEnum.AttachAttr
  local function sn(v) return string.format('%.10g', tonumber(v) or 0) end
  local function sq(s) return (tostring(s):gsub('[%c"\\]', '?')) end

  local pct = {}
  for _, a in ipairs(ATT) do if a.bPercent then pct[#pct+1] = '"'..a.sKey..'":true' end end

  -- ── Boss Blitz (ScoreBoss) only ─────────────────────────────────────────
  -- Record = PlayerData.ScoreBoss.curLevel.mapBuildData (team + discs + build)
  -- Guarded by the game's own mode flag (PlayerScoreBossData sets it on entry).
  local SB = nil
  pcall(function() SB = PlayerData.ScoreBoss end)
  local isBlitz = false
  pcall(function()
    isBlitz = SB and SB.curLevel and SB.curLevel.mapBuildData
      and SB.curLevel.tbCharId and #SB.curLevel.tbCharId > 0
      and PlayerData.nCurGameType == AllEnum.WorldMapNodeType.ScoreBoss
  end)
  if not isBlitz then return '' end

  local CL = SB.curLevel
  local bd = nil   -- record detail: tbPotentials / tbSecondarySkill / tbNotes
  pcall(function() bd = PlayerData.Build:GetBuildData(CL.mapBuildData.nBuildId) end)
  local team, charData = {}, {}
  for _, cid in ipairs(CL.tbCharId) do
    team[#team+1] = tostring(cid)
    charData[cid] = { nLevel = 1, nAdvance = 0 }
    pcall(function()
      local mc = PlayerData.Char._mapChar[cid]
      if mc then charData[cid] = { nLevel = mc.nLevel or 1, nAdvance = mc.nAdvance or 0 } end
    end)
    -- record's own (base) potential levels, for computing the gems' marginal
    -- potential ladder segment - mapBuildData.tbPotentials[charId][i].nLevel
    pcall(function()
      local bp = CL.mapBuildData.tbPotentials and CL.mapBuildData.tbPotentials[cid] or nil
      if bp then
        local pb = {}
        for _, pv in ipairs(bp) do
          pb[tostring(pv.nPotentialId)] = tonumber(pv.nLevel) or 0
        end
        charData[cid].potBase = pb
      end
    end)
  end

  -- discs: per-disc stat breakdown + sum (DiscData.mapAttrBase, the same
  -- source CalCharacterAttrBattle uses - PlayerCharData.lua:1700)
  local discIds, discObjs, discSum = {}, {}, {}
  pcall(function()
    for _, d in ipairs(CL.tbDiscId or {}) do
      if d and d > 0 then
        discIds[#discIds+1] = tostring(d)
        local entry = { id = d, attrs = {} }
        local dd = PlayerData.Disc:GetDiscById(d)
        local mb = dd and dd.mapAttrBase or nil
        if mb then
          for _, a in ipairs(ATT) do
            local v = mb[a.sKey]
            if v and v.CfgValue and v.CfgValue ~= 0 then
              entry.attrs[a.sKey] = v.CfgValue
              discSum[a.sKey] = (discSum[a.sKey] or 0) + v.CfgValue
            end
          end
        end
        discObjs[#discObjs+1] = entry
      end
    end
  end)

  -- build (record rank) attrs - PlayerBuildData:GetBuildAttrBase (lua:366)
  local buildSum = {}
  pcall(function()
    local ba = PlayerData.Build:GetBuildAttrBase(CL.mapBuildData.nBuildId)
    if ba then
      for _, a in ipairs(ATT) do
        local v = ba[a.sKey]
        if v and v.CfgValue and v.CfgValue ~= 0 then buildSum[a.sKey] = v.CfgValue end
      end
    end
  end)

  -- equipped gems of a char from the account store, per-gem, resolved through
  -- the in-use preset (mirrors PlayerEquipmentDataEx:GetEquipedGem, lua:135)
  local gemOf = function(cid)
    local out = {}
    local okE = pcall(function()
      local eqList, slotData = PlayerData.Equipment:GetEquipedGem(cid)
      if eqList and #eqList > 0 then
        for gi, eq in ipairs(eqList) do
          local slot = slotData and slotData[gi] and slotData[gi].nSlotId or 0
          local attrs, effects, pots, skills, affixOrder = {}, {}, {}, {}, {}
          -- EquipmentInfoCtrl displays tbAffix in its original positional order.
          -- Resolve upgrades exactly as EquipmentData:UpdateRandomAttr does.
          for i, id in ipairs(eq.tbAffix or {}) do
            if id and id > 0 then
              local cfg = ConfigTable.GetData("CharGemAttrValue", id)
              if cfg then
                local count = eq.tbUpgradeCount and eq.tbUpgradeCount[i]
                local resolved = count and count > 0 and (cfg.TypeId * 100 + count + cfg.Level) or id
                affixOrder[#affixOrder+1] = tostring(resolved)
              end
            end
          end
          for _, ra in ipairs(eq:GetRandomAttr() or {}) do
            attrs[#attrs+1] = '['..tostring(ra.AttrId)..','..sn(ra.CfgValue)..','..sn(ra.Value)..']'
          end
          for _, ef in ipairs(eq:GetEffect() or {}) do
            effects[#effects+1] = tostring(ef)
          end
          for _, p in ipairs(eq.tbPotentialAffix or {}) do
            pots[#pots+1] = '['..tostring(p.AttrTypeFirstSubtype)..','..sn(p.Value)..']'
          end
          for _, s in ipairs(eq.tbSkillAffix or {}) do
            skills[#skills+1] = '['..tostring(s.AttrTypeFirstSubtype)..','..sn(s.Value)..']'
          end
          out[#out+1] = '{'..'"slot":'..tostring(slot)
            ..',"attrs":['..table.concat(attrs, ',')..']'
            ..',"effects":['..table.concat(effects, ',')..']'
            ..',"pots":['..table.concat(pots, ',')..']'
            ..',"skills":['..table.concat(skills, ',')..']'
            ..',"affixOrder":['..table.concat(affixOrder, ',')..']}'
        end
      end
    end)
    if not okE then
      return {}
    end
    return out
  end

  local charArr = {}
  for cid, mc in pairs(charData) do
    local nLevel   = (mc and mc.nLevel)   or 1
    local nAdvance = (mc and mc.nAdvance) or 0

    local baseParts, eBase = {}, nil
    local okA, eA = pcall(function()
      local nAttrId = UTILS.GetCharacterAttributeId(cid, nAdvance, nLevel)
      local attrCfg = nAttrId and ConfigTable.GetData_Attribute(tostring(nAttrId)) or nil
      local charCfg = DataTable.Character[cid]
      if attrCfg then
        for _, a in ipairs(ATT) do
          local v = attrCfg[a.sKey]
          if v == nil then v = 0 end
          if a.bPlayer and charCfg and charCfg[a.sKey] ~= nil then v = charCfg[a.sKey] end
          if v ~= 0 then
            baseParts[#baseParts+1] = '"'..a.sKey..'":'..sn(v)
          end
        end
      end
    end)
    if not okA then eBase = eA end

    local discParts, buildParts = {}, {}
    for _, a in ipairs(ATT) do
      local v = discSum[a.sKey]
      if v and v ~= 0 then discParts[#discParts+1] = '"'..a.sKey..'":'..sn(v) end
      local bv = buildSum[a.sKey]
      if bv and bv ~= 0 then buildParts[#buildParts+1] = '"'..a.sKey..'":'..sn(bv) end
    end

    local gems, eGem = {}, nil
    local okG, eG2 = pcall(function() gems = gemOf(cid) end)
    if not okG then eGem = eG2 end

    -- record potentials: [potentialId, recordLevel, effectiveLevel] where
    -- effective = record + talent/equipment enhancement (PlayerBuildData.lua:292-305)
    local potParts = {}
    pcall(function()
      local addLv = PlayerData.Char:GetCharEnhancedPotential(cid)
      local list = bd and bd.tbPotentials and bd.tbPotentials[cid] or nil
      if list then
        for _, p in ipairs(list) do
          local eff = p.nLevel
          if addLv and addLv[p.nPotentialId] then eff = eff + addLv[p.nPotentialId] end
          potParts[#potParts+1] = '['..tostring(p.nPotentialId)..','..tostring(p.nLevel)..','..tostring(eff)..']'
        end
      end
    end)
    -- record skill levels: [skillSlotType, recordLevel, effectiveLevel, maxLevel]
    -- slot order in the added-level array follows GetSkillIds (PlayerCharData.lua:296):
    --   1=NormalAtk(slot 5) 2=SkillId(slot 2) 3=AssistSkillId(slot 3) 4=UltimateId(slot 4)
    -- record level from GetSkillLevel (PlayerCharData.lua:308, keyed by skillSlotType,
    -- trial chars included); effective from GetCharSkillAddedLevel (lua:423,
    -- base + talent + emblem/equipment enhance); max from GetCharSkillMaxLevel
    -- (lua:411, nSlot is the 1..4 array index, see SkillListCtrl.lua:44-47).
    local skillParts = {}
    pcall(function()
      local baseLv = PlayerData.Char:GetSkillLevel(cid) or {}
      local effLv = PlayerData.Char:GetCharSkillAddedLevel(cid) or {}
      local slotFor = { [1]=5, [2]=2, [3]=3, [4]=4 }
      for i = 1, 4 do
        local slot = slotFor[i]
        local rec = tonumber(baseLv[slot]) or 1
        local eff = tonumber(effLv[i]) or rec
        local maxLv = 0
        pcall(function() maxLv = tonumber(PlayerData.Char:GetCharSkillMaxLevel(cid, i)) or 0 end)
        skillParts[#skillParts+1] = '['..tostring(slot)..','..tostring(rec)..','..tostring(eff)..','..tostring(maxLv)..']'
      end
    end)
    local parts = {
      '"charId":'..tostring(cid),
      '"level":'..tostring(nLevel),
      '"advance":'..tostring(nAdvance),
      '"base":{'..table.concat(baseParts, ',')..'}',
      '"disc":{'..table.concat(discParts, ',')..'}',
      '"build":{'..table.concat(buildParts, ',')..'}',
      '"pots":['..table.concat(potParts, ',')..']',
      '"skills":['..table.concat(skillParts, ',')..']',
      '"gems":['..table.concat(gems, ',')..']',
    }
    if eBase then parts[#parts+1] = '"errBase":"'..sq(eBase)..'"' end
    if eGem then parts[#parts+1] = '"errGems":"'..sq(eGem)..'"' end
    charArr[#charArr+1] = '{'..table.concat(parts, ',')..'}'
  end

  -- record-wide: active secondary skills + sub-note skill counts
  local secArr, noteArr = {}, {}
  pcall(function()
    for _, s in ipairs(bd and bd.tbSecondarySkill or {}) do
      secArr[#secArr+1] = tostring(s)
    end
  end)
  pcall(function()
    for tid, qty in pairs(bd and bd.tbNotes or {}) do
      noteArr[#noteArr+1] = '['..tostring(tid)..','..tostring(qty)..']'
    end
  end)

  local teamArr = table.concat(team, ',')
  local discArr = table.concat(discIds, ',')
  local discObjArr = {}
  for _, e in ipairs(discObjs) do
    local parts = {}
    for k, v in pairs(e.attrs) do
      parts[#parts+1] = '"'..k..'":'..sn(v)
    end
    discObjArr[#discObjArr+1] = '{"id":"'..tostring(e.id)..'"'..(#parts > 0 and ',"attrs":{'..table.concat(parts, ',')..'}' or '')..'}'
  end
  return '{"mode":"bossblitz","ifp":'..sn(IFP)..',"pct":{'..table.concat(pct, ',')..'}'
       ..',"team":['..teamArr..'],"discs":['..discArr..']'
       ..',"secondarySkills":['..table.concat(secArr, ',')..']'
       ..',"notes":['..table.concat(noteArr, ',')..']'
       ..',"discStats":['..table.concat(discObjArr, ',')..']'
       ..',"chars":['..table.concat(charArr, ',')..']}'
end)
if ok then return res end
return 'ERR:' .. (tostring(res):gsub('[%c"\\]', '?'))
)lua";

std::string RunLuaDoString(const char* chunk, const char* label) {
    if (!EnsureIl2CppExports()) return "";

    static void* mgrKlass        = nullptr;
    static void* luaEnvKlass     = nullptr;
    static void* doStringMethod  = nullptr;
    if (!doStringMethod) {
        // The real LuaManager owns the luaEnv auto-property; il2cpp metadata
        // names its backing field "<luaEnv>k__BackingField" (dump.cs:188464).
        mgrKlass = FindIl2CppImageClass("LuaManager", nullptr, nullptr, 0, "<luaEnv>k__BackingField");
        if (!mgrKlass) { log("[origin] LuaManager class not found"); return ""; }
        luaEnvKlass = FindIl2CppImageClass("LuaEnv", nullptr, "DoString", 3, nullptr);
        if (!luaEnvKlass) { log("[origin] LuaEnv class not found"); return ""; }
        doStringMethod = p_class_get_method(luaEnvKlass, "DoString", 3);
        if (!doStringMethod) { log("[origin] DoString method not found"); return ""; }
    }

    // static_fields are allocated lazily - make sure the class is initialized.
    p_runtime_class_init(mgrKlass);

    // g_instance is declared on the generic base MonoSingleton<T> (dump.cs:1109414),
    // NOT on LuaManager - LuaManager has no statics of its own. Resolve it from
    // the inflated parent class (MonoSingleton'1<LuaManager>), preferring the
    // field API (handles generic static offsets) with a raw static_fields fallback.
    void* mgrInstance = nullptr;
    {
        void* holder = mgrKlass;
        if (!reinterpret_cast<Il2CppClass*>(holder)->static_fields) {
            void* parent = p_class_get_parent(mgrKlass);
            if (parent) {
                p_runtime_class_init(parent);
                holder = parent;
            }
        }
        void* sf = reinterpret_cast<Il2CppClass*>(holder)->static_fields;
        if (!sf) { log("[origin] no static_fields on LuaManager or its MonoSingleton base"); return ""; }
        void* fld = p_class_get_field(holder, "g_instance");
        if (fld) {
            p_field_static_get(fld, &mgrInstance);
        } else {
            mgrInstance = *(void**)sf;           // MonoSingleton<T>.g_instance @0x0
        }
    }
    if (!mgrInstance) { log("[origin] LuaManager instance null (Lua not initialised?)"); return ""; }
    void* luaEnv = *(void**)((char*)mgrInstance + 0x20);   // luaEnv backing @0x20
    if (!luaEnv) { log("[origin] luaEnv null"); return ""; }

    // Which DoString overload did class_get_method_from_name pick? Both have
    // argc==3 (dump.cs:207651 byte[], 207654 string). Check the first param type.
    static bool overloadChecked = false;
    static bool wantsBytes = false;
    if (!overloadChecked) {
        overloadChecked = true;
        void* p0 = p_method_get_param(doStringMethod, 0);
        void* p0cls = p0 ? p_class_from_type(p0) : nullptr;
        const char* p0name = p0cls ? p_class_get_name(p0cls) : nullptr;
        wantsBytes = p0name && strcmp(p0name, "Byte[]") == 0;
        log("[origin] DoString first param: %s (%s path)",
            p0name ? p0name : "?", wantsBytes ? "byte[]" : "string");
    }

    // Build the chunk argument for the detected overload. NOTE: allocated fresh
    // on every call - il2cpp arrays are GC-tracked and a raw pointer with no
    // managed reference gets collected between calls (dangling → parse garbage).
    void* chunkArg = nullptr;
    if (wantsBytes) {
        void* byteCls = FindIl2CppImageClass("Byte", "System", nullptr, 0, nullptr);
        if (!byteCls) { log("[origin] System.Byte class not found"); return ""; }
        void* arrCls = p_array_class_get(byteCls, 1);
        if (!arrCls) { log("[origin] byte[] class not found"); return ""; }
        size_t len = strlen(chunk);
        void* arr = p_array_new(arrCls, (il2cpp_array_size_t)len);
        if (!arr) { log("[origin] byte[] alloc failed"); return ""; }
        memcpy(reinterpret_cast<Il2CppObjectArrayRef*>(arr)->m_Items, chunk, len);
        chunkArg = arr;
    } else {
        chunkArg = p_string_new(chunk);
    }

    // The main thread is attached already; attach defensively if somehow not.
    if (!p_thread_current()) p_thread_attach(p_domain_get());

    void* exc = nullptr;
    void* args[3] = { chunkArg, p_string_new(label), nullptr };
    void* ret = p_runtime_invoke(doStringMethod, luaEnv, args, &exc);
    if (exc || !ret) {
        std::string msg;
        if (exc) {
            void* ek = p_object_get_class(exc);
            void* ts = ek ? p_class_get_method(ek, "ToString", 0) : nullptr;
            if (ts) {
                void* texc = nullptr;
                void* tret = p_runtime_invoke(ts, exc, nullptr, &texc);
                if (tret && !texc)
                    msg = Il2CppStringToStd(reinterpret_cast<System_String_o*>(tret));
            }
        }
        log("[origin] DoString failed: %.400s", msg.c_str());
        return "";
    }
    auto* arr = reinterpret_cast<Il2CppObjectArrayRef*>(ret);
    if (arr->max_length < 1 || !arr->m_Items[0]) {
        log("[origin] DoString returned empty");
        return "";
    }
    std::string res = Il2CppStringToStd(reinterpret_cast<System_String_o*>(arr->m_Items[0]));
    if (res.rfind("ERR:", 0) == 0) {
        log("[origin] chunk error: %.200s", res.c_str());
        return "";
    }
    return res;
}

static std::string RunLuaOriginCollector() {
    return RunLuaDoString(kOriginChunk, "SSLOriginCollector");
}

// ── Cache + emission ──
static std::mutex g_OriginMutex;
static json g_OriginCatalog = json::object();                 // {ifp,pct,team,chars[]}
static std::unordered_map<int32_t, json> g_OriginByChar;
static std::unordered_set<int32_t> g_OriginEmitted;
static bool g_OriginPending = false;
static DWORD g_OriginMainThreadId = 0;
static bool  g_OriginRetryAtHit   = false;

void RefreshOriginCatalog() {
    std::lock_guard<std::mutex> lk(g_OriginMutex);
    g_OriginMainThreadId = GetCurrentThreadId();
    g_OriginRetryAtHit = true;         // failed refreshes get one combat-time retry
    g_OriginByChar.clear();
    g_OriginEmitted.clear();
    g_OriginCatalog = json::object();
    g_OriginPending = true;

    std::string res = RunLuaOriginCollector();
    if (res.empty()) { g_OriginPending = false; return; }
    json parsed = json::parse(res, nullptr, false);
    if (parsed.is_discarded() || !parsed.is_object()) {
        log("[origin] chunk output not valid json: %.120s", res.c_str());
        g_OriginPending = false;
        return;
    }
    g_OriginCatalog = parsed;
    for (auto& cj : parsed.value("chars", json::array())) {
        if (!cj.is_object()) continue;
        int32_t cid = cj.value("charId", 0);
        if (cid > 0) g_OriginByChar[cid] = cj;
    }
    g_OriginRetryAtHit = false;        // success - no retry needed
    auto team = parsed.value("team", json::array());
    log("[origin] catalog refreshed: chars=%zu team=%zu",
        g_OriginByChar.size(), (size_t)team.size());

    // Emit immediately when the chunk reported a team (Boss Blitz): one entry
    // right after the Reset - room enter - without waiting for the first damage
    // event (logJson takes g_Mutex; g_OriginMutex is never taken while holding
    // it, so this nesting has no inversion).  In Lua-clock mode the Record
    // belongs at room enter / timer start instead: the poll emits it via
    // EmitOriginCatalogRecord, so leave g_OriginPending set.
    if (!team.empty() && !LuaClockOwnsResetLog()) {
        json out = g_OriginCatalog;
        out["Type"] = "Record";
        out["Time"] = gameTime();
        g_OriginPending = false;
        logJson(out);
    }
}

void MaybeEmitOriginCatalog(AdventureActor_o* fromActor, AdventureActor_o* toActor) {
    // Combat-time retry: if the reset-time refresh failed and the damage hook
    // runs on the same thread it ran on at the reset (same call environment),
    // retry the DoString once here - at room enter / combat start.
    if (!g_OriginPending && g_OriginRetryAtHit && g_OriginByChar.empty()
        && GetCurrentThreadId() == g_OriginMainThreadId) {
        g_OriginRetryAtHit = false;    // single retry per room
        RefreshOriginCatalog();
    }
    if (!g_OriginPending) return;
    json out;
    {
        std::lock_guard<std::mutex> lk(g_OriginMutex);
        if (!g_OriginPending) return;

        auto team = g_OriginCatalog.value("team", json::array());
        if (!team.empty()) {
            // A mode that reported its deployed team: emit the whole batch once,
            // on the first damage event after the reset.
            out = g_OriginCatalog;
            g_OriginPending = false;
        } else {
            // No team info: emit lazily per appearing actor dataId (= char tid,
            // same key the viewer resolves against Character.json).
            json chars = json::array();
            auto addActor = [&](AdventureActor_o* a) {
                if (!a) return;
                int32_t dataId = a->fields._dataID_k__BackingField;
                if (dataId <= 0 || g_OriginEmitted.count(dataId)) return;
                g_OriginEmitted.insert(dataId);          // never retried, even if absent
                auto it = g_OriginByChar.find(dataId);
                if (it != g_OriginByChar.end()) chars.push_back(it->second);
            };
            addActor(fromActor);
            addActor(toActor);
            if (chars.empty()) return;
            out["chars"] = chars;
            out["pct"]  = g_OriginCatalog.value("pct", json::object());
            out["ifp"]  = g_OriginCatalog.value("ifp", 0.0);
            if (g_OriginEmitted.size() >= g_OriginByChar.size() && !g_OriginByChar.empty())
                g_OriginPending = false;   // everything emitted
        }
    }
    out["Type"] = "Record";
    out["Time"] = gameTime();
    logJson(out);
}

// =============================================================================
//  LUA GAME CLOCK (Boss Blitz countdown sync)
// =============================================================================
//  ScoreBossLevelController (HybridCLR hotfix, Hotfix.decompiled.cs:55013)
//  drives the Blitz countdown: LevelStart zeroes totalTime and reads
//  "ScoreBossTimeLimit", UpdateLogic accumulates each tick and fires the Lua
//  event "ScoreBoss_Gameplay_Time" once per second with levelTotalTime -
//  totalTime.
//
//  We attach a persistent Lua listener through xLua DoString (the same plumbing
//  as the origin catalog) that records (seq, remaining) into a global table, and
//  poll it from Hook_UpdateLogic.  Room entry is detected natively by the
//  AdventureModuleHelper$$EnterScoreBossFloor hook, which also runs on the first
//  entry after game start; re-entering the Lua VM from inside that Lua→C# call
//  is not safe, so the catalog refresh is deferred to the poll.
//
//    Room enter: seed the pre-fight clock and emit Reset at 00:00.000; Record #1
//      follows from the poll once the async build data is ready (3 s retry).
//    Timer start (countdown jumped UP, or the first event of a fresh listener):
//      re-base the meter clock onto the run start (elapsed == limit - remaining),
//      emit "Timer Start" with the pre-fight time, then Record #2.
//    ModuleClearData / OnBattleStart are gated off via LuaClockOwnsResetLog
//      while a Blitz session is alive.
static const char* kClockInstallChunk = R"lua(
if __SSL_CLOCK ~= nil then return 'OK' end
if EventManager == nil then return 'ERR:no EventManager' end
__SSL_CLOCK = { seq = 0, remaining = -1, limit = -1 }
pcall(function()
  __SSL_CLOCK.limit = ConfigTable.GetConfigNumber('ScoreBossTimeLimit') or -1
end)
EventManager.Add("ScoreBoss_Gameplay_Time", __SSL_CLOCK, function(l, nTime)
  __SSL_CLOCK.seq = __SSL_CLOCK.seq + 1
  __SSL_CLOCK.remaining = tonumber(nTime) or -1
end)
return 'OK'
)lua";

static const char* kClockPollChunk = R"lua(
if __SSL_CLOCK == nil then return '-1,-1,-1' end
return tostring(__SSL_CLOCK.seq)..','..tostring(__SSL_CLOCK.remaining)
  ..','..tostring(__SSL_CLOCK.limit or -1)
)lua";

static std::atomic<bool>    g_LuaClockInstalled{false};
static std::atomic<int64_t> g_LuaClockNextInstallTryMs{0};
static std::atomic<int64_t> g_LuaClockNextPollMs{0};
static std::atomic<int64_t> g_LuaClockLastSignalWallMs{0};   // last event OR room enter
static std::atomic<int>     g_LuaClockSeq{-1};               // -1 = no successful poll yet
static std::atomic<int>     g_LuaClockRemaining{-1};
static std::atomic<int>     g_LuaClockLimit{-1};             // inferred levelTotalTime
static std::atomic<int64_t> g_LuaClockPrefightBaseline{0};   // clock zero at room enter
static std::atomic<bool>    g_LuaClockPrefightValid{false};
static std::atomic<bool>    g_LuaClockRoomRecordPending{false};

bool LuaClockOwnsResetLog() {
    // While a Boss Blitz session is alive (room entry or countdown event within
    // the last 10 min) the Lua-clock paths own the Reset/Record logs, not
    // Hook_ModuleClearData / OnBattleStart.
    int64_t last = g_LuaClockLastSignalWallMs.load(std::memory_order_relaxed);
    return last != 0 && (int64_t)GetTickCount64() - last < 600000;
}

static std::string FormatMs(int64_t totalMs) {
    if (totalMs < 0) totalMs = 0;
    int ms = (int)(totalMs % 1000);
    int64_t totalSec = totalMs / 1000;
    char buf[32];
    snprintf(buf, sizeof(buf), "%02d:%02d.%03d", (int)(totalSec / 60), (int)(totalSec % 60), ms);
    return buf;
}

static bool EmitOriginCatalogRecord(bool onlyIfPending) {
    // Emit the origin catalog as a Record now.  onlyIfPending=true: skip when
    // already emitted (lazy per-actor path / previous Record) and leave pending
    // when nothing is resolved yet.  onlyIfPending=false: always emit (Record
    // #2 at timer start - the twice-per-run contract).
    bool emitted = false;
    json out;
    {
        std::lock_guard<std::mutex> lk(g_OriginMutex);
        if (onlyIfPending && !g_OriginPending) return false;
        auto team = g_OriginCatalog.value("team", json::array());
        if (!team.empty()) {
            out = g_OriginCatalog;         // team-aware: whole batch
        } else {
            if (onlyIfPending && g_OriginByChar.empty()) return false;
                                                  // nothing resolved - leave pending,
                                                  // the lazy per-actor path may still fill in
            // No team info: emit every char we resolved at the refresh.
            json chars = json::array();
            std::vector<int32_t> ids;
            ids.reserve(g_OriginByChar.size());
            for (auto& [cid, cj] : g_OriginByChar) ids.push_back(cid);
            std::sort(ids.begin(), ids.end());    // stable output order
            for (int32_t cid : ids) chars.push_back(g_OriginByChar[cid]);
            out["chars"] = chars;
            out["pct"]  = g_OriginCatalog.value("pct", json::object());
            out["ifp"]  = g_OriginCatalog.value("ifp", 0.0);
        }
        g_OriginPending = false;
        emitted = true;
    }
    out["Type"] = "Record";
    out["Time"] = gameTime();
    logJson(out);
    return emitted;
}

void LuaClockNotifyRoomEnter() {
    // Called directly from Hook_EnterScoreBossFloor (proxy.cpp, main thread,
    // before the scene load) on every Blitz floor entry - first entry and
    // retry.  Processed immediately so the Reset precedes the actor-spawn
    // effect/buff logs that happen during the load (the deferred poll version
    // ran from the level controller's first UpdateLogic tick, which is after
    // spawn - the Reset landed behind a wall of stale-clock setup events).
    // The origin-catalog DoString is deferred to the poll: we are inside a
    // Lua→C# call here and must not re-enter the Lua VM.
    g_LuaClockLastSignalWallMs.store((int64_t)GetTickCount64(), std::memory_order_relaxed);
    int64_t nowFP = g_GameTimeFP.load(std::memory_order_relaxed);
    g_CombatStartWallMs.store(0, std::memory_order_relaxed);
    g_CombatStartTimeFP.store(nowFP, std::memory_order_relaxed);
    g_LuaClockPrefightBaseline.store(nowFP, std::memory_order_relaxed);
    g_LuaClockPrefightValid.store(true, std::memory_order_relaxed);
    g_LuaClockRoomRecordPending.store(true, std::memory_order_relaxed);
    log("[clock] Blitz room entered; pre-fight clock started");

    ResetHitSnapshots();
    ResetInputRecorderState();
    BuildResetJson();
}

static void LuaClockRunStart(int rem, int d) {
    // rem = countdown value at the last observed event, d = number of events
    // that fired since the previous poll (all attributed to the new run: events
    // only fire while timing, and the countdown jumped UP).  The first event of
    // a run carries remaining == levelTotalTime - 1, so:
    //     levelTotalTime = rem + d,   elapsed at last observed event = d seconds
    //     trigger moment            = now - d seconds
    int limit = rem + d;
    if (limit <= 0 || d <= 0) return;
    g_LuaClockLimit.store(limit, std::memory_order_relaxed);

    int64_t nowFP = g_GameTimeFP.load(std::memory_order_relaxed);
    int64_t triggerFP = nowFP - (int64_t)d * FP_ONE;

    // Pre-fight time: room-enter baseline → countdown trigger.
    bool preValid = g_LuaClockPrefightValid.exchange(false, std::memory_order_relaxed);
    int64_t preFP = g_LuaClockPrefightBaseline.exchange(0, std::memory_order_relaxed);

    // Re-base the meter clock onto the run start.
    g_CombatStartWallMs.store(0, std::memory_order_relaxed);
    g_CombatStartTimeFP.store(triggerFP, std::memory_order_relaxed);
    log("[clock] Boss Blitz timer started (limit=%ds remaining=%d); meter clock synced to run start",
        limit, rem);

    // "Timer Start": the countdown began d seconds ago; report how long the
    // room was loaded / pre-fight state lasted before the trigger fired.
    json j;
    j["Type"] = "Timer Start";
    j["Time"] = gameTime();
    if (preValid && preFP != 0)
        j["PreFight"] = FormatMs(((triggerFP - preFP) * 1000LL) / FP_ONE);
    j["TimeLeft"] = rem;
    logJson(j);

    // Record #2 at combat start: fresh catalog read (build data is ready by
    // now) + unconditional re-emit.
    RefreshOriginCatalog();
    EmitOriginCatalogRecord(/*onlyIfPending=*/false);
}

static void OnLuaClockAdvance(int prevSeq, int prevRem, int newSeq, int rem) {
    g_LuaClockLastSignalWallMs.store((int64_t)GetTickCount64(), std::memory_order_relaxed);
    if (rem < 0) return;                       // malformed payload

    int d = newSeq - (prevSeq < 0 ? 0 : prevSeq);      // events since last poll
    if (d <= 0) return;

    bool runStart = false;
    if (prevSeq < 0) {
        // First successful poll.  seq == 1 means the listener was live before
        // the run started and exactly one tick has fired → this IS the run
        // start.  seq > 1 means we attached mid-run - sync silently.
        runStart = (newSeq == 1);
    } else if (rem > prevRem) {
        runStart = true;                       // countdown jumped UP → timer zeroed
    }

    if (runStart) {
        LuaClockRunStart(rem, d);
        return;
    }

    // Normal ticks: keep the meter clock locked to the game countdown
    // (elapsed == limit - remaining).  This absorbs any drift between the two
    // accumulators and covers missed polls; without a known limit (mid-run
    // attach) we leave the baseline alone.
    int limit = g_LuaClockLimit.load(std::memory_order_relaxed);
    if (limit > 0 && rem <= limit) {
        int64_t elapsedFP = (int64_t)(limit - rem) * FP_ONE;
        g_CombatStartWallMs.store(0, std::memory_order_relaxed);
        g_CombatStartTimeFP.store(g_GameTimeFP.load(std::memory_order_relaxed) - elapsedFP,
                                  std::memory_order_relaxed);
    }
}

void PollLuaClock() {
    if (!g_LuaClockInstalled.load(std::memory_order_relaxed)) {
        int64_t now = (int64_t)GetTickCount64();
        if (now >= g_LuaClockNextInstallTryMs.load(std::memory_order_relaxed)) {
            g_LuaClockNextInstallTryMs.store(now + 3000, std::memory_order_relaxed);
            std::string res = RunLuaDoString(kClockInstallChunk, "SSLClockInstall");
            if (res == "OK") {
                g_LuaClockInstalled.store(true, std::memory_order_relaxed);
                g_LuaClockSeq.store(-1, std::memory_order_relaxed);
                log("[clock] ScoreBoss_Gameplay_Time listener installed (Boss Blitz countdown sync)");
            }
        }
        return;
    }

    int64_t now = (int64_t)GetTickCount64();
    if (now < g_LuaClockNextPollMs.load(std::memory_order_relaxed)) return;
    g_LuaClockNextPollMs.store(now + 100, std::memory_order_relaxed);   // 10 Hz

    std::string res = RunLuaDoString(kClockPollChunk, "SSLClockPoll");
    if (res.empty()) return;
    int seq = -1, rem = -1, limit = -1;
    if (sscanf(res.c_str(), "%d,%d,%d", &seq, &rem, &limit) != 3) return;
    if (seq < 0) {                             // global gone (Lua env reloaded?)
        g_LuaClockInstalled.store(false, std::memory_order_relaxed);
        return;
    }
    if (g_LuaClockLimit.load(std::memory_order_relaxed) < 0 && limit > 0)
        g_LuaClockLimit.store(limit, std::memory_order_relaxed);

    // Room-enter Record still waiting for the build data (GetBuildDetailData is
    // async): retry the catalog refresh at poll rate for up to 3 s.
    if (g_LuaClockRoomRecordPending.load(std::memory_order_relaxed)) {
        RefreshOriginCatalog();
        if (EmitOriginCatalogRecord(/*onlyIfPending=*/true))
            g_LuaClockRoomRecordPending.store(false, std::memory_order_relaxed);
        else if (now - g_LuaClockLastSignalWallMs.load(std::memory_order_relaxed) > 3000)
            g_LuaClockRoomRecordPending.store(false, std::memory_order_relaxed);
    }

    int prevSeq = g_LuaClockSeq.exchange(seq, std::memory_order_relaxed);
    int prevRem = g_LuaClockRemaining.exchange(rem, std::memory_order_relaxed);
    if (prevSeq == seq) return;                // nothing new
    OnLuaClockAdvance(prevSeq, prevRem, seq, rem);
}

void BuildResetJson() {
    json j;
    j["Type"] = "Reset";
    j["Time"] = gameTime();
    // Distinguish even consecutive resets at 00:00 so readers can detect a
    // truncate-and-rewrite that grows past the previous file size.
    static std::atomic<uint64_t> resetSeq{0};
    FILETIME now;
    GetSystemTimeAsFileTime(&now);
    j["ResetId"] = std::to_string(((uint64_t)now.dwHighDateTime << 32) | now.dwLowDateTime)
        + "-" + std::to_string(resetSeq.fetch_add(1, std::memory_order_relaxed));

    int clearError = 0;
    {
        std::lock_guard<std::mutex> lk(g_Mutex);
        if (!g_JsonLog) return;
        fflush(g_JsonLog);
        clearError = _chsize_s(_fileno(g_JsonLog), 0);
        if (!clearError) fseek(g_JsonLog, 0, SEEK_SET);
        fprintf(g_JsonLog, "%s\n", j.dump().c_str());
        fflush(g_JsonLog);
    }
    if (clearError) log("[ERROR] Failed to clear JSON log on reset (errno=%d)", clearError);
}

std::mutex g_PlayerSnapshotMutex;
std::unordered_map<std::string, PlayerEffectSnapshot> g_PlayerSnapshots;
std::mutex g_MinionLinkMutex;
std::unordered_map<std::string, MinionLink> g_MinionToPlayer;

int32_t g_CurrentDamageTypeTemp = 1;

// =============================================================================
//  HITTED_ADDITIONAL_ATTR_FIX applied tracking (see logging.h)
// =============================================================================
static std::mutex g_AppliedHittedMutex;
static std::unordered_set<int32_t> g_AppliedHittedConfigIds;

void MarkHittedAdditionalAttrFixApplied(int32_t configId) {
    if (configId <= 0) return;
    std::lock_guard<std::mutex> lk(g_AppliedHittedMutex);
    g_AppliedHittedConfigIds.insert(configId);
}

std::unordered_set<int32_t> TakeAppliedHittedAttrFixSnapshot() {
    std::lock_guard<std::mutex> lk(g_AppliedHittedMutex);
    auto out = std::move(g_AppliedHittedConfigIds);
    g_AppliedHittedConfigIds.clear();
    return out;
}

// =============================================================================
//  Effect instance tracking (used by area hit path in BuildEffectListJson)
// =============================================================================
static std::mutex g_EffectTrackMutex;
static std::unordered_map<int32_t, int32_t> g_InstanceConfigMap;             // instanceId → configId
static std::unordered_map<std::string, InstanceSnapInfo> g_ScopedSnapInfoMap;  // "actorId:instanceId" → full info

void TrackInstanceConfig(int32_t instanceId, int32_t configId) {
    if (instanceId <= 0 || configId <= 0) return;
    std::lock_guard<std::mutex> lk(g_EffectTrackMutex);
    g_InstanceConfigMap[instanceId] = configId;
}

int32_t GetConfigForInstance(int32_t instanceId) {
    std::lock_guard<std::mutex> lk(g_EffectTrackMutex);
    auto it = g_InstanceConfigMap.find(instanceId);
    return (it != g_InstanceConfigMap.end()) ? it->second : 0;
}

void StoreInstanceSnapInfo(int32_t instanceId, const InstanceSnapInfo& info) {
    if (instanceId <= 0 || info.ownerId.empty() || info.ownerId == "null") return;
    std::string key = info.ownerId + ":" + std::to_string(instanceId);
    std::lock_guard<std::mutex> lk(g_EffectTrackMutex);
    g_ScopedSnapInfoMap[key] = info;
}

bool GetInstanceSnapInfo(int32_t instanceId, const std::string& actorId, InstanceSnapInfo& out) {
    std::string key = actorId + ":" + std::to_string(instanceId);
    std::lock_guard<std::mutex> lk(g_EffectTrackMutex);
    auto it = g_ScopedSnapInfoMap.find(key);
    if (it == g_ScopedSnapInfoMap.end()) {
        auto oldIt = g_InstanceConfigMap.find(instanceId);
        if (oldIt != g_InstanceConfigMap.end()) {
            out = InstanceSnapInfo{};  // zero the fields the caller expects set
            out.configId = oldIt->second;
            return true;
        }
        return false;
    }
    out = it->second;
    return true;
}

// =============================================================================
//  Utility
// =============================================================================
std::string GetLocalAppDataPath() {
    PWSTR path_tmp;
    HRESULT hr = SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, NULL, &path_tmp);
    if (FAILED(hr)) {
        OutputDebugStringA("[SS Logger] SHGetKnownFolderPath failed - COM may not be initialized on this thread\n");
        return "";
    }
    char ch[MAX_PATH];
    WideCharToMultiByte(CP_UTF8, 0, path_tmp, -1, ch, MAX_PATH, NULL, NULL);
    CoTaskMemFree(path_tmp);
    return std::string(ch);
}

void InitializeLogger() {
    std::string logDir = GetLocalAppDataPath() + "\\Stella Sora Combat Logger";
    CreateDirectoryA(logDir.c_str(), nullptr);

    std::string logPath = logDir + "\\sanity_log.txt";
    g_Log = fopen(logPath.c_str(), "a");
    if (g_Log) {
        SYSTEMTIME t{};
        GetLocalTime(&t);
        fprintf(g_Log, "\n=== SS DPS Logger started %02d:%02d:%02d ===\n", t.wHour, t.wMinute, t.wSecond);
        fflush(g_Log);
    }

    HMODULE ntdll = GetModuleHandleA("ntdll.dll");
    bool wine = ntdll && GetProcAddress(ntdll, "wine_get_version") != nullptr;
    std::string jsonDir = wine ? "Z:\\dev\\shm\\StellaSoraLogger" : logDir;
    if (wine) CreateDirectoryA("Z:\\dev\\shm\\StellaSoraLogger", nullptr);
    std::string jsonPath = jsonDir + "\\ss_jsonlog.txt";
    g_JsonLog = fopen(jsonPath.c_str(), "a");
    if (g_JsonLog) {
        SYSTEMTIME t{};
        GetLocalTime(&t);
        fprintf(g_JsonLog, "=== JSON log started %02d:%02d:%02d ===\n", t.wHour, t.wMinute, t.wSecond);
        fflush(g_JsonLog);
    } else {
        if (g_Log) {
            fprintf(g_Log, "[ERROR] Failed to open JSON log: %s (errno=%d)\n", jsonPath.c_str(), errno);
            fflush(g_Log);
        }
    }
}
