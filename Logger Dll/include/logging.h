#pragma once

#include <cstdint>
#include <cstdio>
#include <mutex>
#include <atomic>
#include <string>
#include <unordered_set>
#include <unordered_map>
#include <vector>

#include "json.hpp"
#include "game_structs.h"

using json = nlohmann::json;

// Function pointer types shared between proxy.cpp and logging.cpp
using FnGetOnceAttr                      = Nova_Client_OnceAdditionalAttribute_o* (__fastcall*)(GameDataController_o*, int32_t, void*);
using FnGetValueConfigId                 = int32_t                                (__fastcall*)(AdventureActor_o*, int32_t, int32_t, int32_t, void*);
using FnGetOnceAdditionalAttributeValue  = Nova_Client_OnceAdditionalAttributeValue_o* (__fastcall*)(GameDataController_o*, int32_t, void*);

struct LogConfig {
    bool buffs;
    bool effects;
    bool damage;
    bool skill_casts;
    bool inputs;
    bool on_hit_attacker_stats;
    bool on_hit_defender_stats;
    bool on_hit_buff_list;
    bool on_hit_effect_list;
    bool on_hit_attacker_attr_dict;
    bool on_hit_defender_attr_dict;
    bool player_gizmo;
    bool monster_gizmo;
    bool bullet_gizmo;
    bool hitbox_gizmo;
    bool hearing_gizmo_for_player;
    bool hearing_gizmo_for_monster;
    bool vision_gizmo_for_player;
    bool vision_gizmo_for_monster;
    bool input_and_vision_gizmo;
    bool monster_path_gizmo;
    bool player_path_gizmo;
    bool camera_gizmo;
    // Hook the HybridCLR interpreter instead of the (2.0.0-removed) AOT combat
    // methods - see include/hybrid_hooks.h.  Ignored when the interpreter is not
    // present in this game build.
    bool hotfix_hooks;
    // Diagnostics: dump the runtime field layout (name + offset) of every
    // interpreted class the logger observes.  Needed when a game update moves a
    // Nova.Client struct (the hook bodies read those structs through the offsets
    // in game_structs.h and verify them against the runtime once, see
    // docs/hybrid_hooks.md).
    bool hotfix_layout_probe;
};

extern FILE*                g_Log;
extern FILE*                g_JsonLog;
extern LogConfig            g_Cfg;
extern std::atomic<int64_t>            g_GameTimeFP;

// Basic logging
void log(const char* fmt, ...);
void logJson(const json& j);
std::string gameTime();
void loadConfig(const std::string& dir);

void ResetInputRecorderState();
void BuildButtonInputJson(int32_t actionKey, uint8_t buttonState, bool isSimulative);
void BuildAssistInputJson(AdventureActor_o* actor, int32_t actionKey);
void BuildMoveInputJson(bool moving);
// Passive event-bus logger for disc-relevant combat events (ActorEnter/Leave,
// MarkTrigger, ShieldAdd, ActorSpawn, SkillEnd, ActorDied, Toughness, PerfectDodge,
// FateCardCount). Called from AdventureModuleController.DispatchEvent(BaseAdventureEvent).
void LogAdventureEvent(void* moduleCtrl, void* baseEvent);
void LogMinionOwner(AdventureActor_o* minion, AdventureActor_o* owner);
// Game-time plumbing (defined in logging.cpp)
// OnCombatEvent: lazily seed the combat-start baseline from the first combat
//   event when ActorEffectManage$$OnBattleStart never fires (special modes).
// OnUpdateLogicTick: called every AdventureLevelController$$UpdateLogic tick;
//   hands off from the wall-clock fallback to game time seamlessly.
// OnBattleStart / OnResetTime: called from the corresponding hooks.
void OnCombatEvent();
void OnUpdateLogicTick();
void OnBattleStart();
void OnResetTime();

// Lua game clock (Boss Blitz "ScoreBoss_Gameplay_Time" countdown) - defined in
// logging.cpp:
//   PollLuaClock: call every Hook_UpdateLogic tick.  Installs the persistent Lua
//     listener via xLua DoString (3 s retry), then polls it at 10 Hz.  On
//     countdown start it re-bases the meter clock on the in-game countdown
//     (elapsed == limit - remaining) and emits "Timer Start" + a Record.
//   LuaClockNotifyRoomEnter: called from the native EnterScoreBossFloor hook;
//     seeds the pre-fight clock and emits Reset (the first Record follows from
//     the poll once the async build data is ready).
//   LuaClockOwnsResetLog: true while a Blitz session is alive (room entry or
//     countdown event within a 10 min window) - gates Hook_ModuleClearData's
//     Reset/Record emission and the OnBattleStart re-seed.
//   ResetHitSnapshots: defined in proxy.cpp - clears the per-room hit snapshot
//     state (g_HaveHitSnapshot / g_SnapshotTime) on room enter.
void PollLuaClock();
bool LuaClockOwnsResetLog();
void ResetHitSnapshots();
void LuaClockNotifyRoomEnter();

// String helpers
std::string Il2CppStringToStd(System_String_o* strObj);

// Actor logging
std::string adventureActorId(AdventureActor_o* actor);
struct ElemDictEntry { int32_t attributeType; int32_t elementOrDamageType; bool isElementType; int32_t mode; double value; };

// Read a pointer-typed field by *name* from a live object, resolving the offset
// from the object's own runtime class (walks the base chain).  Needed for classes
// whose layout changed between versions even though the C# source only reordered
// members - e.g. ActorAdditionalAttrInfo in 2.0.0 (dictionary declared before the
// attributeList property), and the GameDataController object, which is actually a
// HotfixDataController in 2.0.0.  Returns nullptr when the class has no such field
// or the object is unusable - never a stale offset.
void* ReadObjectFieldPtr(void* obj, const char* fieldName);
json logAdventureActorAttrsJson(AttributeList_o* attrList, const std::vector<ElemDictEntry>* overlay = nullptr);
json logAdventureActorSpecialAttrsJson(AdventureActor_o* actor);

// Effect snapshot: a set of effect instance IDs captured at snapshot time
using EffectSnapshot = std::unordered_set<int32_t>;

// Timed snapshot stored for weapon/area hits
struct SnapshotEntry {
    EffectSnapshot ids;
    std::string gameTime;
};

// Per-effect snapshot data stored at effect init time (Hook_EffectOnInit).
struct InstanceSnapInfo {
    int32_t configId;
    int32_t levelTypeData;
    int32_t levelData;
    int32_t sourceType;
    int32_t valueConfigId;
    int64_t damage;
    std::string ownerId;
};
void StoreInstanceSnapInfo(int32_t instanceId, const InstanceSnapInfo& info);
bool GetInstanceSnapInfo(int32_t instanceId, const std::string& actorId, InstanceSnapInfo& out);
void TrackInstanceConfig(int32_t instanceId, int32_t configId);
int32_t GetConfigForInstance(int32_t instanceId);
extern int32_t g_CurrentDamageTypeTemp;  // set before BuildHitJson

// Player effect snapshot for minion inherited effects
struct PlayerEffectEntry {
    int32_t configId;
    int32_t valueConfigId;
    int32_t sourceType;
    int64_t damage;
    int32_t attributeType;
    int32_t parameterType;
    double baseStatOnSnapshot;
    double pctStatOnSnapshot;
    std::string ownerId;
};
struct PlayerEffectSnapshot {
    std::vector<PlayerEffectEntry> entries;
    std::string time;
};
struct MinionLink {
    std::string playerId;
    int32_t summonAttrType;
    // useSummonHit=true: the minion's hits are re-attributed to the player-summoner
    // and scale off the owner's LIVE stats, overriding the summonAttrType semantics.
    bool useSummonHit;
    // Live-inherit path (summonAttrType=1) only: the player's effects/stats at
    // the moment the minion was summoned, since the engine copies the LIVE
    // attributeList on that path. Empty for the snapshot path, which instead
    // resolves the player's battle-start snapshot via playerId.
    PlayerEffectSnapshot summonSnapshot;
};
extern std::mutex g_PlayerSnapshotMutex;
extern std::unordered_map<std::string, PlayerEffectSnapshot> g_PlayerSnapshots;
extern std::mutex g_MinionLinkMutex;
extern std::unordered_map<std::string, MinionLink> g_MinionToPlayer;
// JSON builders for different event types
// reason = BuffAddType for adds, BuffRemoveType for removals (-1 = unknown).
void BuildBuffJson(const char* type, int32_t configId, AdventureActor_o* owner, AdventureActor_o* fromActor, int isAdd, int32_t buffNum = 0, int reason = -1);
json BuildBuffListJson(AdventureActor_o* fromActor);
json BuildEffectListJson(ActorEffectManage_o* effectManage,
                          GameDataController_o* gdc = nullptr,
                          AdventureActor_o* resolveActor = nullptr,
                          const EffectSnapshot* effectSnapshot = nullptr,
                          const std::unordered_set<int32_t>* appliedHittedAttrFix = nullptr);
json BuildAdditionalAttrDictJson(
    System_Collections_Generic_Dictionary_int__int__o* dict,
    AdventureActor_o*     fromActor,
    GameDataController_o* gdc,
    FnGetOnceAttr         GetOnceAttr,
    FnGetValueConfigId    GetValueConfigId,
    FnGetOnceAdditionalAttributeValue GetAttrValue = nullptr,
    int32_t hitElementType = 0);
// Per-hit energy generation state captured in AdventurePlayerController.AddEnergy
// right before CommonHelper.CalculateNormalDamage runs on the same thread.
struct HitEnergyInfo {
    bool        valid           = false;
    void*       actor           = nullptr;
    int32_t     skillId         = 0;
    int32_t     attackId        = 0;
    int64_t     rawFP           = 0;
    int64_t     gainedFP        = 0;
    bool        hasPool         = false;
    int64_t     poolCurAfterFP  = 0;
    int64_t     poolMaxFP       = 0;
    const char* reason          = nullptr; // "ok" | "uncapped" | "partial" | "capped" | "expired" | "duplicate" | "dot"
};

void BuildHitJson(
    AdventureActor_o* fromActor, AdventureActor_o* toActor, Nova_Client_HitDamage_o* hitDamageConfig,
    int32_t skillLevel, bool isCrit, bool isDot,
    int32_t* hudColorIndex, int64_t* skillPercentAmend,
    int64_t* talentGroupPercentAmend, int64_t* skillAbsAmend,
    int64_t* talentGroupAbsAmend, int64_t* perkIntensityRatio,
    int64_t* slotDmgRatio, int64_t* fromEE, int64_t* erAmend,
    int64_t* defAmend, int64_t* rcdSlotDmgRatio, int64_t* toEERCD,
    int64_t* skillIntensityRatio, int64_t* toughnessBrokenDmgRatio,
    int64_t* critRatio, int64_t* envAmendRatio,
    int64_t finalDamage,
    AttributeList_o* attackerInfo, AttributeList_o* defenderInfo,
    ActorAdditionalAttrInfo_o* fromAdditionalAttrInfo,
    ActorAdditionalAttrInfo_o* toAdditionalAttrInfo,
    System_Collections_Generic_Dictionary_int__int__o* fromAttrDict,
    System_Collections_Generic_Dictionary_int__int__o* toAttrDict,
    GameDataController_o* gdc,
    FnGetOnceAttr GetOnceAttr, FnGetValueConfigId GetValueConfigId,
    FnGetOnceAdditionalAttributeValue GetAttrValue = nullptr,
    const EffectSnapshot* effectSnapshot = nullptr,
    const std::string* snapshotTime = nullptr,
    const std::unordered_set<int32_t>* appliedHittedAttrFix = nullptr,
    const HitEnergyInfo* hitEnergy = nullptr);
void BuildSkillCastJson(int32_t skillId);
void BuildResetJson();

// Utility
std::string GetLocalAppDataPath();
void InitializeLogger();

// Gizmo flag table: {field name on AdventureModuleDebugHelper, LogConfig flag}.
// Defined in logging.cpp; shared by EnableAllDebugGizmos (resolves the offset
// from the runtime class and writes the flag bytes) and GetDebugHelperInstance
// in proxy.cpp ("any gizmo enabled" early-out).  Names are resolved at runtime
// because 2.0.0's helper is a hotfix class and gained an `IndicatorsRoot` field
// in front of the bools, so the 1.15 offsets no longer apply.
struct GizmoFlag { const char* field; bool LogConfig::* enabled; };
extern const std::vector<GizmoFlag> g_GizmoFlags;

// HITTED_ADDITIONAL_ATTR_FIX (effectType 45) applied tracking.
// These effects persist in the actor's effectsDict but only mutate the shared
// per-hit static fromAdditionalAttrInfo when their Execute actually runs during
// a hit. So "present in the dict" != "stat applied". The game calls
// HittedAdditionalAttriFix.Execute right before CalculateNormalDamage folds that
// snapshot into damage, so we hook it and record which configIds were actually
// applied for the in-flight hit, then filter the logged AttackerEffects list to
// only those.
//   MarkHittedAdditionalAttrFixApplied(configId)  - called from the Execute hook
//   TakeAppliedHittedAttrFixSnapshot()             - copy-and-clear (start of a hit)
void MarkHittedAdditionalAttrFixApplied(int32_t configId);
std::unordered_set<int32_t> TakeAppliedHittedAttrFixSnapshot();

// ─── Lua VM origin catalog (blitz team: char base + discs + build + gems) ────
// Executes a Lua chunk in the game's xlua VM via LuaManager.luaEnv:DoString on
// the Unity main thread. The chunk calls the game's own accessors
// (PlayerData.ScoreBoss, PlayerData.Equipment, PlayerData.Char, ...) and returns
// a JSON string with, per character, the pieces that bake into the attr 'origin'
// bucket:
//   base  - Attribute-table row values (char base, per AllEnum.AttachAttr key)
//   disc  - summed disc mapAttrBase contributions
//   build - summed record/build attrs
//   gems  - equipped gem rolls (attrs/effects/potentials/skills)
//   pots/skills - record potential and skill levels (record vs effective)
// The chunk returns "" outside Boss Blitz.  Results are cached; a refresh runs on
// every room transition (Hook_ModuleClearData) and from the Lua-clock room-enter
// path.  A parsed team is emitted as one "Record" entry immediately, except in
// Lua-clock mode, where the first Record follows from the poll once the async
// build data is ready.
void RefreshOriginCatalog();
void MaybeEmitOriginCatalog(AdventureActor_o* fromActor, AdventureActor_o* toActor);

// Runs a Lua chunk on the Unity main thread through the game's own LuaEnv
// (il2cpp DoString).  Returns the chunk's result, or "" on failure (the reason
// is logged).  Callers must already be on the main thread.  Used by the origin
// catalog and by dummy.cpp's ScoreBoss test entry.
std::string RunLuaDoString(const char* chunk, const char* label);

// Resolve the AdventureModuleDebugHelper singleton (defined in proxy.cpp: reads
// the SceneSingleton<T>.g_instance static field).  Used by EnableAllDebugGizmos
// to write the gizmo flag bytes onto the same instance the engine reads.
void* GetDebugHelperInstance();

bool InstallHook(uintptr_t target, void* hook, void** original, const char* name);

// Re-apply the configured gizmo flags onto the live helper (called every logic
// tick - the engine clears the fields between frames).  No-op until the helper
// exists; returns false in that case.
bool EnableAllDebugGizmos();
