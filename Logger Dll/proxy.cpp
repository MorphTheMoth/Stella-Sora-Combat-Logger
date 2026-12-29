#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include <shlobj.h>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <string>
#include <unordered_map>
#include "MinHook.h"
#include "logging.h"
#include "hybrid_hooks.h"
#include "http_hooks.h"
#include "star_tower_hooks.h"
#include "game_structs.h"

// ─── ScoreBoss "dummy" test-stage feature (dummy.cpp) ───────────────────────
// Alt+1..5 entry hotkeys + the Blitz formation-screen "Dummy" button, pumped
// over the game window's message loop and torn down on detach.
bool InstallHotkeys();
void StartHotkeyRetry();
void RemoveHotkeys();
void EnsureScoreBossTestButton();

#ifdef WINHTTP_PROXY
// =============================================================================
//  WINHTTP FORWARDING
// =============================================================================
HMODULE real_winhttp = nullptr;
extern "C" {
    void* real_WinHttpOpen = nullptr;
    void* real_WinHttpGetProxyForUrl = nullptr;
    void* real_WinHttpGetIEProxyConfigForCurrentUser = nullptr;
    void* real_WinHttpCloseHandle = nullptr;

    __declspec(dllexport) __attribute__((naked)) void WinHttpOpen()                           { __asm__ volatile ("jmpq *real_WinHttpOpen(%rip)\n"); }
    __declspec(dllexport) __attribute__((naked)) void WinHttpGetProxyForUrl()                 { __asm__ volatile ("jmpq *real_WinHttpGetProxyForUrl(%rip)\n"); }
    __declspec(dllexport) __attribute__((naked)) void WinHttpGetIEProxyConfigForCurrentUser() { __asm__ volatile ("jmpq *real_WinHttpGetIEProxyConfigForCurrentUser(%rip)\n"); }
    __declspec(dllexport) __attribute__((naked)) void WinHttpCloseHandle()                    { __asm__ volatile ("jmpq *real_WinHttpCloseHandle(%rip)\n"); }
}
__attribute__((constructor)) void init_forwards() {
    real_winhttp = LoadLibraryA("C:\\windows\\system32\\winhttp.dll");
    real_WinHttpOpen                           = (void*)GetProcAddress(real_winhttp, "WinHttpOpen");
    real_WinHttpGetProxyForUrl                 = (void*)GetProcAddress(real_winhttp, "WinHttpGetProxyForUrl");
    real_WinHttpGetIEProxyConfigForCurrentUser = (void*)GetProcAddress(real_winhttp, "WinHttpGetIEProxyConfigForCurrentUser");
    real_WinHttpCloseHandle                    = (void*)GetProcAddress(real_winhttp, "WinHttpCloseHandle");
}
#endif

// =============================================================================
//  Module base
// =============================================================================
// Since 2.0.0 the combat/AI implementation is HybridCLR-interpreted code in
// `Hotfix.dll`; there are no per-method addresses to hook.  The module base is
// still needed to locate the interpreter (hybrid::Detect) and for the one
// remaining AOT hook, `HttpNetworkManager$$DispatchMsgToLua` (http_hooks.cpp).
static uintptr_t g_base = 0;

//  Per-hit effect snapshot (set by GetBothAllInfo hook, used by CalculateNormalDamage)
static EffectSnapshot g_GetBothAllInfoSnapshot;
static bool g_HaveHitSnapshot = false;

//  Per-area effect snapshot (set by CopyBattleData hook, used for damageTypeTemp=5)
static std::mutex g_AreaSnapshotMutex;
static std::unordered_map<uintptr_t, SnapshotEntry> g_AreaSnapshots;

//  Per-weapon effect snapshot (set by AdventureWeapon::Setup, used for damageTypeTemp=2)
static std::mutex g_WeaponSnapshotMutex;
static std::unordered_map<uintptr_t, SnapshotEntry> g_WeaponSnapshots;

//  Snapshot time for GetBothAllInfo (actor hits)
static std::string g_SnapshotTime;

// Per-room hit snapshot state, cleared on room change - shared with the Lua
// clock's run-start path (LuaClockRunStart in logging.cpp).
void ResetHitSnapshots() {
    g_HaveHitSnapshot = false;
    g_SnapshotTime.clear();
    ResetInputRecorderState();
}

// =============================================================================
//  Boss Blitz floor-enter hook (room-enter signal for the Lua game clock)
//  AdventureModuleHelper.EnterScoreBossFloor is called from ScoreBossLevel.lua:76
//  on every Blitz floor entry - first entry and retry - so it works on the first
//  combat after game start, before the Lua clock listener has been installed.
//  Room-enter processing (clock seed + Reset) runs synchronously here, before the
//  scene load starts, so it precedes the actor-spawn setup logs; the origin
//  catalog refresh is deferred to PollLuaClock (Lua VM re-entry not safe from
//  this call context).  The attach layer forwards the engine call itself.
// =============================================================================
static void __fastcall Hook_EnterScoreBossFloor(int32_t id, void* team, void* method) {
    LuaClockNotifyRoomEnter();
}

// Per-hit energy generation snapshot captured at AdventurePlayerController.AddEnergy
// entry (runs on the same thread right before CalculateNormalDamage inside
// AdventureActor.Damage).
static thread_local HitEnergyInfo g_PendingHitEnergy;

// =============================================================================
//  Reset-button hook
// =============================================================================
static void __fastcall Hook_ModuleClearData(void* self, void* method) {
    g_PendingHitEnergy.valid = false;
    OnResetTime();
    ResetHitSnapshots();
    // Re-read the live origin catalog (emblems/gems + char base + discs) from the
    // game's Lua state on the main thread; the next damage event emits it once.
    RefreshOriginCatalog();
    // Room transition (incl. back to lobby/menu): (re)install the Blitz test
    // button patch + ensure the clone exists. Same main-thread DoString context.
    EnsureScoreBossTestButton();
    // Lua-clock modes (Boss Blitz): LuaClockNotifyRoomEnter already emitted the
    // Reset at room entry, so skip a duplicate here.  The matching Record is
    // emitted by the poll once the build data is ready.
    if (!LuaClockOwnsResetLog())
        BuildResetJson();
}

// =============================================================================
//  CalculateNormalDamage hook
// =============================================================================
// Game data / helper accessors.  All of them are interpreted hotfix methods, so
// they are resolved + invoked by name through the interpreter (the old
// `g_base + RVA` direct calls only existed in <=1.16.1).
static Nova_Client_OnceAdditionalAttribute_o* __fastcall HyGetOnceAdditionalAttribute(
        GameDataController_o* self, int32_t key, void*) {
    uint64_t a[2] = { (uint64_t)(uintptr_t)self, (uint64_t)(int64_t)key };
    // Class from the live object: HotfixDataController declares ~3.5k methods
    // while its class array exposes only 935, so a class-table name lookup can
    // miss; the object already knows its class.
    auto r = hybrid::CallGameMethodOnObject(self, "GetOnceAdditionalAttribute", a, 2,
                                            "GetOnceAdditionalAttribute");
    return reinterpret_cast<Nova_Client_OnceAdditionalAttribute_o*>(r);
}

static Nova_Client_OnceAdditionalAttributeValue_o* __fastcall HyGetOnceAdditionalAttributeValue(
        GameDataController_o* self, int32_t key, void*) {
    uint64_t a[2] = { (uint64_t)(uintptr_t)self, (uint64_t)(int64_t)key };
    auto r = hybrid::CallGameMethodOnObject(self, "GetOnceAdditionalAttributeValue", a, 2,
                                            "GetOnceAdditionalAttributeValue");
    return reinterpret_cast<Nova_Client_OnceAdditionalAttributeValue_o*>(r);
}

static int32_t __fastcall HyGetValueConfigIdByLevelType(
        AdventureActor_o* actor, int32_t mainConfigId, int32_t type, int32_t data, void*) {
    uint64_t a[4] = { (uint64_t)(uintptr_t)actor, (uint64_t)(int64_t)mainConfigId,
                      (uint64_t)(int64_t)type, (uint64_t)(int64_t)data };
    uint64_t r = hybrid::CallGameMethod("CommonHelper", "GetValueConfigIdByLevelType", a, 4,
                                        "GetValueConfigIdByLevelType");
    return (int32_t)(uint32_t)r;
}

using FnCalcNormalDamage = int64_t(__fastcall*)( AdventureActor_o*, AdventureActor_o*, Nova_Client_HitDamage_o*,
    int32_t, bool, bool, int32_t*, int64_t*, int64_t*, int64_t*, int64_t*, int64_t*, int64_t*, int64_t*, int64_t*, int64_t*, int64_t*, int64_t*, int64_t*, int64_t*, int64_t*, int64_t*, void*);
static FnCalcNormalDamage g_OrigCalcNormalDamage = nullptr;


static std::atomic<GameDataController_o*> g_gdc{nullptr};

// =============================================================================
//  Capture GDC singleton from any GameDataController method
//  All Get* methods follow (GameDataController_o* __this, int32_t key, MethodInfo*)
// =============================================================================
using FnGdcGet    = void* (__fastcall*)(GameDataController_o*, int32_t, void*);
using FnGdcGetI64 = void* (__fastcall*)(GameDataController_o*, int64_t, void*);
static FnGdcGet    g_OrigGdcGetMonster                   = nullptr;
static FnGdcGetI64 g_OrigGdcGetMonsterValueTempleteAdjust = nullptr;
static FnGdcGetI64 g_OrigGdcGetMonsterValueTempleteModify = nullptr;

// Record the GDC singleton the first time any hooked Get* method fires.
static inline void CaptureGdc(GameDataController_o* __this) {
    if (!g_gdc.load(std::memory_order_relaxed) && __this)
        g_gdc.store(__this, std::memory_order_relaxed);
}

// =============================================================================
//  Dummy overrides (Blitz test UI, "Dummy 1" / ScoreBossLevel 1, Monster 6310010)
//  Three hooks cooperate so Dummy 1 keeps its own all-element weaknesses while
//  matching a latest Boss Blitz boss's HP bar progression and optional toughness:
//   1. HotfixDataController.GetMonster(int)
//      - fAId_                : model swap from the dropdown (0 = original)
//      - toughnessBrokenTime_ : 100000 (10 s) when toughness ON, original (0) when OFF
//      - isToughnessRecorver_ : true when toughness ON, original (false) when OFF
//   2. HotfixDataController.GetMonsterValueTempleteAdjust(long)
//      - templateId_          : latest boss's TemplateId (e.g. 9078 -> 2,533,781 base HP,
//                               295,000,000 base Toughness) instead of 7871 (10B HP, 0 tough)
//      - toughnessRatio_      : 0 when toughness ON, -10000 (-100% -> 0 max) when OFF
//      (EET / WeakEET / elemental resistance fixes on row 6310010 stay untouched.)
//   3. HotfixDataController.GetMonsterValueTempleteModify(long)
//      - Dummy 1's MonsterAttributeContact GroupId (1001, exclusive to test dummies)
//        copies hpFix_ from the latest boss's modify group (e.g. 1021) for Lv 1..100,
//        and copies toughnessFix_ when toughness ON (0 when OFF). AtkFix / ENVAMENDFix
//        stay 0 so DPS testing is unaffected.
//  NOTE: Lua UI (boss HP/toughness HUD, icons, names) reads _G.DataTable via
//  ConfigTable, never GDC - its mirror patch (__SSL_MONPATCH) lives in dummy.cpp.
// =============================================================================
static std::atomic<int32_t> g_DummyMonsterId{6310010};       // ScoreBossLevel 1 Monster.Id
static std::atomic<int32_t> g_DummyTempleteId{6310010};      // Monster.Templete key in Adjust table
static std::atomic<int32_t> g_DummySkinId{0};                // MonsterSkin.Id (0 = original)
static std::atomic<int32_t> g_DummyToughnessPct{0};      // Toughness % (0=Off, 100=1x, etc.)
static std::atomic<int32_t> g_DummyHpTemplateId{9078};       // Latest Blitz boss TemplateId (Season 14: 9078)
static std::atomic<int32_t> g_DummySrcModifyGroupId{1021};   // Latest Blitz boss Modify GroupId (Season 14: 1021)
static std::atomic<int32_t> g_DummyModifyGroupId{1001};      // Dummy 1 Modify GroupId (exclusive to test dummies)
static std::atomic<int32_t> g_DummyToughBrokenTime{100000};  // Latest Blitz boss ToughnessBrokenTime (10 s)
static std::atomic<bool>    g_DummyToughCanRecover{true};    // Latest Blitz boss IsToughnessRecorver

struct DummyOrigTough {
    int32_t brokenTime;
    uint8_t canRecover;
};
// Pristine Monster row fields per monsterId so toggling/retargeting restores cleanly.
static std::mutex g_DummyOrigMutex;
static std::unordered_map<int32_t, int32_t>        g_DummyOrigFAId;
static std::unordered_map<int32_t, DummyOrigTough> g_DummyOrigTough;

// Nova.Client.Monster (dump.cs:233375) - one row of the 'Monster' bin table.
// Only id_/fCId_/fAId_ are read directly; later fields resolve via FieldOffsetInObject.
struct Nova_Client_Monster_o {
    void* klass;             // 0x00
    void* monitor;           // 0x08
    void* unknownFields;     // 0x10
    int32_t id_;             // 0x18
    void* name_;             // 0x20
    int32_t epicLv_;         // 0x28
    int32_t subBossType_;    // 0x2C
    int32_t monsterPosition_;// 0x30
    int32_t bloodType_;      // 0x34
    void* force_;            // 0x38
    int32_t fCId_;           // 0x40  MonsterAI id (behaviour)
    int32_t fAId_;           // 0x44  MonsterSkin id (model)
};
static_assert(offsetof(Nova_Client_Monster_o, fAId_) == 0x44, "Nova.Client.Monster.fAId_ offset");

static int32_t CachedFieldOffset(const void* obj, const char* name, std::atomic<int32_t>& cache) {
    int32_t off = cache.load(std::memory_order_relaxed);
    if (off != 0) return off;
    off = hybrid::FieldOffsetInObject(obj, name);
    if (off > 0) {
        cache.store(off, std::memory_order_relaxed);
    } else if (off == -2) {
        cache.store(-2, std::memory_order_relaxed);
        log("[dummy] field '%s' not found in runtime class", name);
    }
    return off;
}

// Updated from the test-button chunk each pump (and right before Alt+1..5 entry).
// Zero values keep existing defaults so early entries before tables load still work.
void SetDummyOverrides(int32_t monsterId, int32_t templeteId, int32_t skinId,
                       int32_t toughnessPct, int32_t hpTemplateId,
                       int32_t srcModifyGroupId, int32_t dummyModifyGroupId,
                       int32_t toughBrokenTime, bool toughCanRecover) {
    if (toughnessPct < 0) toughnessPct = 0;
    if (monsterId <= 0) monsterId = g_DummyMonsterId.load(std::memory_order_relaxed);
    if (templeteId <= 0) templeteId = g_DummyTempleteId.load(std::memory_order_relaxed);
    if (hpTemplateId <= 0) hpTemplateId = g_DummyHpTemplateId.load(std::memory_order_relaxed);
    if (srcModifyGroupId <= 0) srcModifyGroupId = g_DummySrcModifyGroupId.load(std::memory_order_relaxed);
    if (dummyModifyGroupId <= 0) dummyModifyGroupId = g_DummyModifyGroupId.load(std::memory_order_relaxed);
    if (toughBrokenTime <= 0) toughBrokenTime = g_DummyToughBrokenTime.load(std::memory_order_relaxed);

    const bool changed =
        g_DummyMonsterId.load(std::memory_order_relaxed) != monsterId ||
        g_DummyTempleteId.load(std::memory_order_relaxed) != templeteId ||
        g_DummySkinId.load(std::memory_order_relaxed) != skinId ||
        g_DummyToughnessPct.load(std::memory_order_relaxed) != toughnessPct ||
        g_DummyHpTemplateId.load(std::memory_order_relaxed) != hpTemplateId ||
        g_DummySrcModifyGroupId.load(std::memory_order_relaxed) != srcModifyGroupId ||
        g_DummyModifyGroupId.load(std::memory_order_relaxed) != dummyModifyGroupId ||
        g_DummyToughBrokenTime.load(std::memory_order_relaxed) != toughBrokenTime ||
        g_DummyToughCanRecover.load(std::memory_order_relaxed) != toughCanRecover;

    if (!changed) return;
    g_DummyMonsterId.store(monsterId, std::memory_order_relaxed);
    g_DummyTempleteId.store(templeteId, std::memory_order_relaxed);
    g_DummySkinId.store(skinId, std::memory_order_relaxed);
    g_DummyToughnessPct.store(toughnessPct, std::memory_order_relaxed);
    g_DummyHpTemplateId.store(hpTemplateId, std::memory_order_relaxed);
    g_DummySrcModifyGroupId.store(srcModifyGroupId, std::memory_order_relaxed);
    g_DummyModifyGroupId.store(dummyModifyGroupId, std::memory_order_relaxed);
    g_DummyToughBrokenTime.store(toughBrokenTime, std::memory_order_relaxed);
    g_DummyToughCanRecover.store(toughCanRecover, std::memory_order_relaxed);
    log("[dummy] config: monster=%d tmpl=%d skin=%d tough=%d%% srcTmpl=%d srcGrp=%d dummyGrp=%d broken=%d rec=%d",
        monsterId, templeteId, skinId, toughnessPct,
        hpTemplateId, srcModifyGroupId, dummyModifyGroupId, toughBrokenTime, toughCanRecover ? 1 : 0);
}

// Rewrite (or restore) fAId_, toughnessBrokenTime_, and isToughnessRecorver_
// on the targeted Monster row.
static void ApplyDummyMonster(void* monster) {
    if (monster == nullptr) return;
    const int32_t target = g_DummyMonsterId.load(std::memory_order_relaxed);
    if (target == 0) return;
    auto* row = reinterpret_cast<Nova_Client_Monster_o*>(monster);
    if (row->id_ != target) return;          // only the dummy row is ever touched

    // 1. Model skin (fAId_)
    int32_t origFAId;
    {
        std::lock_guard<std::mutex> lk(g_DummyOrigMutex);
        auto it = g_DummyOrigFAId.find(target);
        if (it == g_DummyOrigFAId.end())
            it = g_DummyOrigFAId.emplace(target, row->fAId_).first;
        origFAId = it->second;
    }
    const int32_t skin = g_DummySkinId.load(std::memory_order_relaxed);
    const int32_t wantSkin = (skin > 0) ? skin : origFAId;
    if (row->fAId_ != wantSkin) {
        log("[dummy] monster %d model: skin %d -> %d", target, row->fAId_, wantSkin);
        row->fAId_ = wantSkin;
    }

    // 2. Toughness broken duration + recover flag
    static std::atomic<int32_t> s_offBrokenTime{0};
    static std::atomic<int32_t> s_offCanRecover{0};
    const int32_t offBroken = CachedFieldOffset(monster, "toughnessBrokenTime_", s_offBrokenTime);
    const int32_t offRec    = CachedFieldOffset(monster, "isToughnessRecorver_", s_offCanRecover);
    if (offBroken > 0 && offRec > 0) {
        auto* pBroken = reinterpret_cast<int32_t*>(reinterpret_cast<uint8_t*>(monster) + offBroken);
        auto* pRec    = reinterpret_cast<uint8_t*>(reinterpret_cast<uint8_t*>(monster) + offRec);
        DummyOrigTough origTough;
        {
            std::lock_guard<std::mutex> lk(g_DummyOrigMutex);
            auto it = g_DummyOrigTough.find(target);
            if (it == g_DummyOrigTough.end())
                it = g_DummyOrigTough.emplace(target, DummyOrigTough{ *pBroken, *pRec }).first;
            origTough = it->second;
        }
        const bool toughOn = g_DummyToughnessPct.load(std::memory_order_relaxed) > 0;
        const int32_t wantBroken = toughOn ? g_DummyToughBrokenTime.load(std::memory_order_relaxed) : origTough.brokenTime;
        const uint8_t wantRec    = toughOn ? (g_DummyToughCanRecover.load(std::memory_order_relaxed) ? 1 : 0) : origTough.canRecover;
        if (*pBroken != wantBroken || *pRec != wantRec) {
            log("[dummy] monster %d toughness cfg: brokenTime %d -> %d, recover %u -> %u",
                target, *pBroken, wantBroken, (unsigned)*pRec, (unsigned)wantRec);
            *pBroken = wantBroken;
            *pRec    = wantRec;
        }
    }
}

// Point Dummy 1's MonsterValueTempleteAdjust row at the latest Boss Blitz boss's
// TemplateId (base HP + base Toughness) while leaving EET/WeakEET/res intact, and
// gate toughness via toughnessRatio_ (0 = full, -10000 = 0 max -> bar hidden).
static void ApplyDummyTempleteAdjust(void* row, int64_t key) {
    if (row == nullptr) return;
    const int32_t targetTmpl = g_DummyTempleteId.load(std::memory_order_relaxed);
    if (targetTmpl == 0 || key != targetTmpl) return;

    static std::atomic<int32_t> s_offTemplateId{0};
    static std::atomic<int32_t> s_offToughRatio{0};
    const int32_t offTmpl  = CachedFieldOffset(row, "templateId_", s_offTemplateId);
    const int32_t offRatio = CachedFieldOffset(row, "toughnessRatio_", s_offToughRatio);
    if (offTmpl <= 0 || offRatio <= 0) return;

    auto* pTmpl  = reinterpret_cast<int32_t*>(reinterpret_cast<uint8_t*>(row) + offTmpl);
    auto* pRatio = reinterpret_cast<int32_t*>(reinterpret_cast<uint8_t*>(row) + offRatio);

    const int32_t wantTmpl  = g_DummyHpTemplateId.load(std::memory_order_relaxed);
    const int32_t toughPct  = g_DummyToughnessPct.load(std::memory_order_relaxed);
    const int32_t wantRatio = (toughPct <= 0) ? -10000 : (toughPct - 100) * 100;

    if ((wantTmpl > 0 && *pTmpl != wantTmpl) || *pRatio != wantRatio) {
        log("[dummy] adjust %lld: templateId %d -> %d, toughnessRatio %d -> %d (tough=%d%%)",
            (long long)key, *pTmpl, wantTmpl > 0 ? wantTmpl : *pTmpl,
            *pRatio, wantRatio, toughPct);
        if (wantTmpl > 0) *pTmpl = wantTmpl;
        *pRatio = wantRatio;
    }
}

// Copy per-level HpFix (and ToughnessFix when toughness ON; 0 when OFF) from the
// latest Boss Blitz boss's MonsterValueTempleteModify group onto Dummy 1's own
// exclusive modify group (1001001..1001100). AtkFix and ENVAMENDFix stay 0.
static void ApplyDummyTempleteModify(GameDataController_o* __this, void* row, int64_t key) {
    if (!__this || row == nullptr) return;
    const int64_t dummyGrp = g_DummyModifyGroupId.load(std::memory_order_relaxed);
    const int64_t srcGrp   = g_DummySrcModifyGroupId.load(std::memory_order_relaxed);
    if (dummyGrp <= 0 || srcGrp <= 0 || dummyGrp == srcGrp) return;
    if (key < dummyGrp * 1000 + 1 || key > dummyGrp * 1000 + 100) return;

    const int64_t lv     = key - dummyGrp * 1000;
    const int64_t srcKey = srcGrp * 1000 + lv;
    uint64_t a[2] = { (uint64_t)(uintptr_t)__this, (uint64_t)srcKey };
    void* srcRow = reinterpret_cast<void*>(hybrid::DupCall(a, 2));
    if (srcRow == nullptr) return;

    static std::atomic<int32_t> s_offHpFix{0};
    static std::atomic<int32_t> s_offToughFix{0};
    const int32_t offHp    = CachedFieldOffset(row, "hpFix_", s_offHpFix);
    const int32_t offTough = CachedFieldOffset(row, "toughnessFix_", s_offToughFix);
    if (offHp <= 0 || offTough <= 0) return;

    auto* pDstHp    = reinterpret_cast<int64_t*>(reinterpret_cast<uint8_t*>(row) + offHp);
    auto* pDstTough = reinterpret_cast<int64_t*>(reinterpret_cast<uint8_t*>(row) + offTough);
    const int64_t srcHp    = *reinterpret_cast<const int64_t*>(reinterpret_cast<const uint8_t*>(srcRow) + offHp);
    const int64_t srcTough = *reinterpret_cast<const int64_t*>(reinterpret_cast<const uint8_t*>(srcRow) + offTough);

    const int32_t toughPct  = g_DummyToughnessPct.load(std::memory_order_relaxed);
    const int64_t wantTough = (toughPct <= 0) ? 0 : (srcTough * toughPct) / 100;

    if (*pDstHp != srcHp || *pDstTough != wantTough) {
        *pDstHp    = srcHp;
        *pDstTough = wantTough;
        if (lv == 1 || lv == 2 || lv == 5 || lv == 10 || lv == 30 || srcTough != 0) {
            log("[dummy] modify Lv %lld (key=%lld <- %lld): hpFix=%lld toughFix=%lld",
                (long long)lv, (long long)key, (long long)srcKey,
                (long long)srcHp, (long long)wantTough);
        }
    }
}

static void* __fastcall GdcHook_GetHitDamage(GameDataController_o* __this, int32_t key, void* method) {
    CaptureGdc(__this);
    return nullptr;
}
static void* __fastcall GdcHook_GetMonster(GameDataController_o* __this, int32_t key, void* method) {
    CaptureGdc(__this);
    void* row = g_OrigGdcGetMonster(__this, key, method);
    ApplyDummyMonster(row);
    return row;
}
static void* __fastcall GdcHook_GetMonsterValueTempleteAdjust(GameDataController_o* __this, int64_t key, void* method) {
    CaptureGdc(__this);
    void* row = g_OrigGdcGetMonsterValueTempleteAdjust(__this, key, method);
    ApplyDummyTempleteAdjust(row, key);
    return row;
}
static void* __fastcall GdcHook_GetMonsterValueTempleteModify(GameDataController_o* __this, int64_t key, void* method) {
    CaptureGdc(__this);
    void* row = g_OrigGdcGetMonsterValueTempleteModify(__this, key, method);
    ApplyDummyTempleteModify(__this, row, key);
    return row;
}

static GameDataController_o* GetGDC() {
    return g_gdc.load(std::memory_order_relaxed);
}

static int64_t __fastcall Hook_CalcNormalDamage(
    AdventureActor_o* fromActor, AdventureActor_o* toActor, Nova_Client_HitDamage_o* hitDamageConfig,
    int32_t skillLevel, bool isCrit, bool isDot, int32_t* hudColorIndex, int64_t* skillPercentAmend,
    int64_t* talentGroupPercentAmend, int64_t* skillAbsAmend, int64_t* talentGroupAbsAmend, int64_t* perkIntensityRatio, int64_t* slotDmgRatio,
    int64_t* fromEE, int64_t* erAmend, int64_t* defAmend, int64_t* rcdSlotDmgRatio, int64_t* toEERCD, int64_t* skillIntensityRatio,
    int64_t* toughnessBrokenDmgRatio, int64_t* critRatio, int64_t* envAmendRatio, void* method)
{
    auto callOriginal = [&]() -> int64_t {
        return g_OrigCalcNormalDamage(
            fromActor, toActor, hitDamageConfig, skillLevel, isCrit, isDot, hudColorIndex,
            skillPercentAmend, talentGroupPercentAmend, skillAbsAmend, talentGroupAbsAmend,
            perkIntensityRatio, slotDmgRatio, fromEE, erAmend, defAmend, rcdSlotDmgRatio,
            toEERCD, skillIntensityRatio, toughnessBrokenDmgRatio, critRatio, envAmendRatio, method);
    };

    // ── Step 0: drain the HITTED_ADDITIONAL_ATTR_FIX applied set for this hit ──
    // HittedAdditionalAttriFix_Execute runs right before CalculateNormalDamage and
    // records which configIds actually landed in the static fromAdditionalAttrInfo.
    // Take (copy-and-clear) here so the logged effect list is scoped to this hit.
    std::unordered_set<int32_t> appliedHitted = TakeAppliedHittedAttrFixSnapshot();
    const std::unordered_set<int32_t>* pAppliedHitted =
        appliedHitted.empty() ? nullptr : &appliedHitted;

    // ── Step 1: walk klass chain for static fields ───────────────────────────
    if (!fromActor)         { return callOriginal(); }
    if (!fromActor->klass)  { return callOriginal(); }

    Il2CppClass* parentKlass = fromActor->klass->_1.parent;
    if (!parentKlass) { return callOriginal(); }

    AdventureActor_c* actorClass = reinterpret_cast<AdventureActor_c*>(parentKlass);
    if (!actorClass->static_fields) { return callOriginal(); }

    AdventureActor_StaticFields* staticFields = actorClass->static_fields;

    int32_t damageTypeTemp = staticFields->damageTypeTemp;
    g_CurrentDamageTypeTemp = damageTypeTemp;

    // ── Step 2: choose the right effect snapshot for this hit ──────────────────
    EffectSnapshot hitSnapshot;
    std::string snapshotTime;
    const EffectSnapshot* hitEffectSnapshot = nullptr;
    const std::string* pHitSnapshotTime = nullptr;

    if (damageTypeTemp == 2 && staticFields->fromWeaponTemp) {
        auto weaponPtr = reinterpret_cast<uintptr_t>(staticFields->fromWeaponTemp);
        {
            std::lock_guard<std::mutex> lk(g_WeaponSnapshotMutex);
            auto it = g_WeaponSnapshots.find(weaponPtr);
            if (it != g_WeaponSnapshots.end()) {
                hitSnapshot = it->second.ids;
                snapshotTime = it->second.gameTime;
                hitEffectSnapshot = &hitSnapshot;
                pHitSnapshotTime = &snapshotTime;
            }
        }
    }
    if (!hitEffectSnapshot && damageTypeTemp == 5 && staticFields->fromAreaTemp) {
        auto areaPtr = reinterpret_cast<uintptr_t>(staticFields->fromAreaTemp);
        {
            std::lock_guard<std::mutex> lk(g_AreaSnapshotMutex);
            auto it = g_AreaSnapshots.find(areaPtr);
            if (it != g_AreaSnapshots.end()) {
                hitSnapshot = it->second.ids;
                snapshotTime = it->second.gameTime;
                hitEffectSnapshot = &hitSnapshot;
                pHitSnapshotTime = &snapshotTime;
            }
        }
    }
    if (!hitEffectSnapshot && g_HaveHitSnapshot) {
        hitSnapshot = g_GetBothAllInfoSnapshot;
        snapshotTime = g_SnapshotTime;
        hitEffectSnapshot = &hitSnapshot;
        pHitSnapshotTime = &snapshotTime;
    }

    // ── Step 3: original call ────────────────────────────────────────────────
    int64_t dmg = callOriginal();

    // ── Step 4: GDC ─────────────────────────────────────────────────────────
    GameDataController_o* gdc = GetGDC();
    FnGetOnceAttr                     GetOnceAttr      = nullptr;
    FnGetValueConfigId                GetValueConfigId = nullptr;
    FnGetOnceAdditionalAttributeValue GetAttrValue     = nullptr;
    if (gdc) {
        GetOnceAttr      = &HyGetOnceAdditionalAttribute;
        GetValueConfigId = &HyGetValueConfigIdByLevelType;
        GetAttrValue     = &HyGetOnceAdditionalAttributeValue;
    }

    // ── Step 5: resolve raw attr lists  ──────────────────────────────────────
    // Resolve through the runtime class: 2.0.0 reordered ActorAdditionalAttrInfo
    // (dictionary before the attributeList property), so the struct offset from
    // the 1.15 dump would read the wrong member.
    AttributeList_o* attackerInfo = nullptr;
    AttributeList_o* defenderInfo = nullptr;
    if (staticFields->fromAdditionalAttrInfo)
        attackerInfo = reinterpret_cast<AttributeList_o*>(
            ReadObjectFieldPtr(staticFields->fromAdditionalAttrInfo, "_attributeList_k__BackingField"));
    if (staticFields->toAdditionalAttrInfo)
        defenderInfo = reinterpret_cast<AttributeList_o*>(
            ReadObjectFieldPtr(staticFields->toAdditionalAttrInfo, "_attributeList_k__BackingField"));

    // ── Step 5b: match pending per-hit energy captured in AddEnergy ──────────
    HitEnergyInfo hitEnergy{};
    const HitEnergyInfo* pHitEnergy = nullptr;
    if (!isDot && g_PendingHitEnergy.valid &&
        g_PendingHitEnergy.actor == fromActor &&
        (!hitDamageConfig || g_PendingHitEnergy.skillId == hitDamageConfig->fields.skillId_)) {
        hitEnergy = g_PendingHitEnergy;
        g_PendingHitEnergy.valid = false;
        pHitEnergy = &hitEnergy;
    }

    BuildHitJson(
        fromActor, toActor, hitDamageConfig, skillLevel, isCrit, isDot, hudColorIndex,
        skillPercentAmend, talentGroupPercentAmend, skillAbsAmend, talentGroupAbsAmend,
        perkIntensityRatio, slotDmgRatio, fromEE, erAmend, defAmend, rcdSlotDmgRatio,
        toEERCD, skillIntensityRatio, toughnessBrokenDmgRatio, critRatio, envAmendRatio,
        dmg, attackerInfo, defenderInfo,
        staticFields->fromAdditionalAttrInfo,
        staticFields->toAdditionalAttrInfo,
        staticFields->fromAdditionalAttrDict,
        staticFields->toAdditionalAttrDict,
        gdc, GetOnceAttr, GetValueConfigId,
        GetAttrValue, hitEffectSnapshot, pHitSnapshotTime,
        pAppliedHitted, pHitEnergy);

    return dmg;
}

// =============================================================================
//  AreaEffectEntity::CopyBattleData - snapshot effects when area snapshots stats
// =============================================================================
// Resolve the real stats source: if the actor is a summoned entity, use the
// summoner instead (ActorHelper.IsUseHitFromSummon).
static AdventureActor_o* ResolveHitSource(AdventureActor_o* source) {
    if (!source) return source;

    // Until the game has run any ActorHelper method the class is unknown and the
    // source is returned unchanged (the resolver logs the miss once).
    PlayerAdventureActor_o* summoner = nullptr;
    uint64_t a[2] = { (uint64_t)(uintptr_t)source, (uint64_t)(uintptr_t)&summoner };
    uint64_t r = hybrid::CallGameMethod("ActorHelper", "IsUseHitFromSummon", a, 2, "IsUseHitFromSummon");
    bool isSummoned = (r & 0xFF) != 0;
    return (isSummoned && summoner) ? reinterpret_cast<AdventureActor_o*>(summoner) : source;
}

// Collect the live effect instance IDs registered on `source`'s effectsDict.
// requireStackAlive=false: deliberately NOT stack-filtered - the snapshot only
// defines the lookup candidates; per-hit payloads (Hitted*) write into the
// shared static overlay and their stack may already be popped when an
// area/weapon calc consumes that overlay - the row gate in BuildEffectListJson
// combines the stack check with the executed-since-last-calc record instead.
// requireStackAlive=true: only effects with a currently pushed payload.
static EffectSnapshot CollectEffectIds(AdventureActor_o* source, bool requireStackAlive) {
    EffectSnapshot snap;
    if (!source || !source->fields.effectManage) return snap;
    auto* effectsDict = source->fields.effectManage->fields.effectsDict;
    if (!effectsDict) return snap;
    auto* entriesArr = effectsDict->fields._entries;
    int slotCount = effectsDict->fields._count;
    if (!entriesArr || slotCount <= 0) return snap;
    for (int i = 0; i < slotCount; ++i) {
        const auto& e = entriesArr->m_Items[i].fields;
        if (e.hashCode < 0) continue;
        AdventureEffect_o* effect = reinterpret_cast<AdventureEffect_o*>(e.value);
        if (!effect || effect->fields.removed) continue;
        if (requireStackAlive) {
            auto* stack = effect->fields._effectStack;
            if (!stack || !stack->fields._array || stack->fields._size <= 0) continue;
        }
        snap.insert(effect->fields.id);
    }
    return snap;
}

static void __fastcall Hook_CopyBattleData(void* areaEntity, bool force, void* method)
{
    auto* area = reinterpret_cast<AreaEffectEntity_o*>(areaEntity);

    // Owner is the game's stats source.  `_fxPlayer` is a real AdventureFXPlayer
    // (MonoBehaviour, not an actor) in 2.0.0; it stays only as a fallback for the
    // older layout where it pointed at the owner actor.
    AdventureActor_o* fxPlayer = reinterpret_cast<AdventureActor_o*>(area->fields._fxPlayer_k__BackingField);
    AdventureActor_o* owner = area->fields._owner_k__BackingField;
    AdventureActor_o* source = owner ? owner : fxPlayer;

    source = ResolveHitSource(source);
    EffectSnapshot snap = CollectEffectIds(source, /*requireStackAlive=*/false);

    {
        std::lock_guard<std::mutex> lk(g_AreaSnapshotMutex);
        g_AreaSnapshots[reinterpret_cast<uintptr_t>(areaEntity)] = { std::move(snap), gameTime() };
    }
}

// =============================================================================
//  AdventureWeapon::Setup - snapshot effects when weapon copies owner stats
// =============================================================================
static void __fastcall Hook_WeaponSetup(AdventureWeapon_o* weapon, LogicEntity_o* owner,
                                         void* pos, void* posY, void* dir, void* target,
                                         void* targetPos, void* targetPosY, int32_t aimType, void* method)
{
    AdventureActor_o* source = ResolveHitSource(reinterpret_cast<AdventureActor_o*>(owner));
    EffectSnapshot snap = CollectEffectIds(source, /*requireStackAlive=*/false);

    {
        std::lock_guard<std::mutex> lk(g_WeaponSnapshotMutex);
        g_WeaponSnapshots[reinterpret_cast<uintptr_t>(weapon)] = { std::move(snap), gameTime() };
    }
}

// =============================================================================
//  Minion/Summon stat initialization hooks
// =============================================================================

static void __fastcall Hook_FakeSetAttrInfo(AdventureActor_o* self, int32_t templeteId,
                                            int64_t attributeId, int32_t factionID, void* method)
{
    log("[MINION] FakeAdventureActor$$SetAttrInfo id=%d attrId=%lld faction=%d time=%s",
        templeteId, (long long)attributeId, factionID, gameTime().c_str());
}

// Captures a player's live attribute base/pct values + active effects.
// Defined below; both the live-inherit summon hook and the battle-start
// snapshot hook use it at their respective reference times.
static PlayerEffectSnapshot CapturePlayerEffectSnapshot(AdventureActor_o* player);

static void __fastcall Hook_SetPlayerSummonAttr(AdventureActor_o* self, AdventureActor_o* player,
                                                int32_t percent, void* method)
{
    // Live-inherit path (summonAttrType=1): the engine copies the player's LIVE
    // attributeList into the minion's .origin at summon time, so capture the
    // player's effects/values right now (not the battle-start snapshot).
    if (self && player) {
        MinionLink link;
        link.playerId = adventureActorId(player);
        link.summonAttrType = 1;
        link.summonSnapshot = CapturePlayerEffectSnapshot(player);
        link.summonSnapshot.time = gameTime();
        {
            std::lock_guard<std::mutex> lk(g_MinionLinkMutex);
            g_MinionToPlayer[adventureActorId(self)] = std::move(link);
        }
        LogMinionOwner(self, player);
    }
}

static void __fastcall Hook_SetPlayerSummonSnap(AdventureActor_o* self, AdventureActor_o* player,
                                                int32_t percent, void* method)
{
    // Store minion→player mapping for inherited effect tracking.
    // Snapshot path (summonAttrType=2): the minion's stats come from the
    // player's battle-start snapshot, so no per-minion capture is stored here -
    // BuildEffectListJson resolves the player's snapshot via playerId.
    if (self && player) {
        MinionLink link;
        link.playerId = adventureActorId(player);
        link.summonAttrType = 2;
        {
            std::lock_guard<std::mutex> lk(g_MinionLinkMutex);
            g_MinionToPlayer[adventureActorId(self)] = std::move(link);
        }
        LogMinionOwner(self, player);
    }
}

// =============================================================================
//  Player snapshot stat capture - shared by the battle-start save hook and the
//  live-inherit summon hook (SetPlayerSummonAttrInfo).
// =============================================================================

// Capture a player's live attribute base/pct values plus active effects into a
// PlayerEffectSnapshot. The caller decides the reference time: battle start for
// the snapshot path, summon time for the live-inherit path.
static PlayerEffectSnapshot CapturePlayerEffectSnapshot(AdventureActor_o* player) {
    PlayerEffectSnapshot snap;
    std::vector<double> baseValues(0x61, 0.0);
    std::vector<double> pctValues(0x61, 0.0);

    // Read origin + baseAmend (total base) AND percentAmend from player's attributeList
    if (auto* sl = player->fields.attributeList) {
        if (auto* entriesArr = sl->fields.entries) {
            for (int t = 1; t < 0x61; t++) {
                const auto& e = entriesArr->m_Items[t].fields;
                baseValues[t] = (double)(e.origin + e.baseAmend) / 16777216.0;
                pctValues[t] = (double)(e.percentAmend) / 16777216.0;
            }
        }
    }

    // Collect active effects from player's effectsDict
    if (auto* em = player->fields.effectManage) {
        if (auto* dict = em->fields.effectsDict) {
            auto* entriesArr = dict->fields._entries;
            int slotCount = dict->fields._count;
            if (entriesArr && slotCount > 0) {
                for (int i = 0; i < slotCount; ++i) {
                    const auto& e = entriesArr->m_Items[i].fields;
                    if (e.hashCode < 0) continue;
                    AdventureEffect_o* effect = reinterpret_cast<AdventureEffect_o*>(e.value);
                    if (!effect) continue;
                    if (effect->fields.removed) continue;

                    auto* stack = effect->fields._effectStack;
                    if (!stack || !stack->fields._array || stack->fields._size <= 0) continue;

                    auto* array = stack->fields._array;
                    int size = stack->fields._size;

                    for (int s = 0; s < size; ++s) {
                        AdventureEffectBase_o* base = array->m_Items[s];
                        if (!base) continue;

                        AdventureEffect_o* parentEffect = base->fields._effect;
                        auto* effectCfg = parentEffect->fields._effectConfig_k__BackingField;
                        auto* valueCfg = parentEffect->fields._effectValueConfig_k__BackingField;

                        int32_t configId = effectCfg ? effectCfg->fields.id_ : 0;
                        int32_t valueConfigId = valueCfg ? valueCfg->fields.id_ : 0;
                        int32_t attrType = valueCfg ? valueCfg->fields.effectTypeFirstSubtype_ : 0;
                        int32_t paramType = valueCfg ? valueCfg->fields.effectTypeSecondSubtype_ : 0;

                        if (configId == 0) continue;

                        PlayerEffectEntry pe;
                        pe.configId = configId;
                        pe.valueConfigId = valueConfigId;
                        pe.sourceType = parentEffect->fields.sourceType;
                        pe.damage = static_cast<int64_t>(parentEffect->fields.Damage);
                        pe.attributeType = attrType;
                        pe.parameterType = paramType;

                        if (attrType > 0 && attrType < 0x61) {
                            pe.baseStatOnSnapshot = baseValues[attrType];
                            pe.pctStatOnSnapshot = pctValues[attrType];
                        } else {
                            pe.baseStatOnSnapshot = 0.0;
                            pe.pctStatOnSnapshot = 0.0;
                        }

                        if (parentEffect->fields._owner)
                            pe.ownerId = adventureActorId(parentEffect->fields._owner);

                        snap.entries.push_back(pe);
                    }
                }
            }
        }
    }

    return snap;
}

static void __fastcall Hook_SavePlayerSnapshot(AdventureActor_o* player, void* method)
{
    if (!player) { log("[SNAP] SavePlayerSnapshot: player is null"); return; }

    PlayerEffectSnapshot snap = CapturePlayerEffectSnapshot(player);
    snap.time = gameTime();

    {
        std::lock_guard<std::mutex> lk(g_PlayerSnapshotMutex);
        g_PlayerSnapshots[adventureActorId(player)] = std::move(snap);
    }
}

static void __fastcall Hook_CloneSetAttr(AdventureActor_o* self, AdventureActor_o* master, void* method)
{
    log("[MINION] MonsterCloneAdventureActor$$SetAttr master=%s self=%s time=%s",
        master ? adventureActorId(master).c_str() : "null",
        self ? adventureActorId(self).c_str() : "null",
        gameTime().c_str());
}

// Player dataID → display name (for summon-owner logging).
static const char* SummonerName(int32_t dataId) {
    switch (dataId) { case 103: return "Amber"; case 106: return "Aeloria"; case 107: return "Tilia"; case 108: return "Kasimira"; case 109: return "Aobelle"; case 110: return "Firenze"; case 111: return "Iris"; case 112: return "Noya"; case 113: return "Shimiao"; case 114: return "Chaton"; case 115: return "Firefly"; case 116: return "Ridge"; case 117: return "Jinglin"; case 118: return "Coronis"; case 119: return "Nanoha"; case 120: return "Canace"; case 123: return "Ann"; case 125: return "Freesia"; case 126: return "Flora"; case 127: return "Teresa"; case 129: return "Yoranda"; case 130: return "Donna"; case 131: return "Bloc"; case 132: return "Minova"; case 133: return "Nazuka"; case 134: return "Fuyuka"; case 135: return "Mistique"; case 136: return "Angie"; case 137: return "Eleanor"; case 138: return "Nyx"; case 139: return "Allie"; case 140: return "Sparkla"; case 141: return "Chixia"; case 142: return "Cosette"; case 143: return "Wraith"; case 144: return "Chitose"; case 145: return "Otoha"; case 146: return "Benito"; case 147: return "Caramel"; case 149: return "Gerie"; case 150: return "Laru"; case 151: return "Yunshu"; case 152: return "Jiyue"; case 153: return "Danyun"; case 155: return "Shia"; case 156: return "Nazuna"; case 157: return "Karin"; case 158: return "Laru"; case 159: return "Coronis"; case 160: return "Willow"; case 163: return "Greyhorn"; case 164: return "Shuo"; default: return "?"; }
}

static void __fastcall Hook_ParseSummonCfg(MonsterSummonInfo_o* summonInfo, SummonCfg_o* cfgData, void* spawnInfo, void* method)
{
    int32_t attrType = -1;
    int32_t perc = 0;
    bool useSummonHit = false;
    if (cfgData) {
        attrType = cfgData->fields.summonAttrType;
        perc = cfgData->fields.attrPercent;
        useSummonHit = cfgData->fields.useSummonHit;
    }
    // Summoner (owner) is MonsterSummonInfo._SummonActor_k__BackingField
    int32_t ownerId = 0;
    const char* ownerName = "?";
    if (summonInfo) {
        AdventureActor_o* summoner = summonInfo->fields._SummonActor_k__BackingField;
        if (summoner) {
            ownerId = summoner->fields._dataID_k__BackingField;
            ownerName = SummonerName(ownerId);
        }
        // useSummonHit is copied onto the summoned monster's MonsterSummonInfo by
        // ParseSummonCfg; also record it on the minion link so damage events from
        // this minion can be labeled "Live". The minion is the LogicComponent
        // entity: MonsterSummonInfo._Entity_k__BackingField (inherited).
        AdventureActor_o* minion = reinterpret_cast<AdventureActor_o*>(summonInfo->fields._Entity_k__BackingField);
        if (minion) {
            std::lock_guard<std::mutex> lk(g_MinionLinkMutex);
            g_MinionToPlayer[adventureActorId(minion)].useSummonHit = useSummonHit;
        }
    }
    log("[MINION] summonAttrType=%d attrPercent=%d useSummonHit=%d owner=%s(%d) time=%s",
        attrType, perc, useSummonHit, ownerName, ownerId, gameTime().c_str());
}

static void __fastcall Hook_GetBothAllInfo(AdventureActor_o* actor, void* method)
{
    // Snapshot the effects of the actor the hit is computed from (static
    // fromActorTemp on the AdventureActor parent class) with their payload
    // currently pushed (stack > 0).
    EffectSnapshot snap;
    auto* parentKlass = actor ? actor->klass->_1.parent : nullptr;
    if (parentKlass) {
        auto* actorClass = reinterpret_cast<AdventureActor_c*>(parentKlass);
        auto* sf = actorClass->static_fields;
        if (sf)
            snap = CollectEffectIds(sf->fromActorTemp, /*requireStackAlive=*/true);
    }
    g_GetBothAllInfoSnapshot = snap;
    g_SnapshotTime = gameTime();
    g_HaveHitSnapshot = true;
}

// =============================================================================
//  Effect / Buff hooks
// =============================================================================
static void __fastcall Hook_EffectOnInit(void* self, int32_t effType, int32_t sourceType, int32_t id, Nova_Client_Effect_o* effectConfig,
                                         Nova_Client_EffectValue_o* effectValueConfig, AdventureActor_o* owner, AdventureActor_o* fromActor,
                                         bool shareCD, int32_t takeEffectLimit, bool shareTakeEffectLimit,
                                         TrueSync_FP_o initCD, BuffEntity_o* fromBuff, void* method)
{
    int32_t configId = 0;
    if (effectConfig)
        configId = effectConfig->fields.id_;

    if (configId > 0) {
        int32_t instanceId = reinterpret_cast<AdventureEffect_o*>(self)->fields.id;
        TrackInstanceConfig(instanceId, configId);
        InstanceSnapInfo info = {};
        info.configId = configId;
        info.levelTypeData = effectConfig ? effectConfig->fields.levelTypeData_ : 0;
        info.levelData = effectConfig ? effectConfig->fields.levelData_ : 0;
        info.sourceType = sourceType;
        info.valueConfigId = effectValueConfig ? effectValueConfig->fields.id_ : 0;
        info.damage = 0;
        info.ownerId = adventureActorId(owner);
        StoreInstanceSnapInfo(instanceId, info);
    }

    if (g_Cfg.effects) {
        BuildBuffJson("Effect", configId, owner, fromActor, 1);
    }
}

static void __fastcall Hook_BuffEffectOnInit(void* self, AdventureActor_o* owner, AdventureActor_o* fromActor, BuffEntity_o* buffEntity,
                                             Nova_Client_BuffEffect_o* buffEffectConfig, int32_t buffUid, void* method)
{
    int32_t configId = 0;
    if (buffEffectConfig)
        configId = buffEffectConfig->fields.id_;

    if (g_Cfg.buffs) {
        BuildBuffJson("Buff", configId, owner, fromActor, 1);
    }
}

static void __fastcall Hook_BuffEntityExcute(BuffEntity_o* self, int32_t addType,
                                             AdventureActor_o* fromActor, void* method)
{
    int32_t configId = 0;
    if (self->fields.buffConfig)
        configId = self->fields.buffConfig->fields.id_;
    int32_t buffNum = self->fields.buffNum;

    // Owner is the actor who owns the BuffCom that contains this BuffEntity
    AdventureActor_o* owner = nullptr;
    BuffCom_o* bc = self->fields._buffCom;
    if (bc)
        owner = bc->fields._owner;
    if (!owner)
        owner = fromActor;

    // This method only ever *adds* (or re-applies) a buff; removals come through
    // BuffEntity.BuffEnd, so the old `addType==3 ? -1 : 1` guess logged real
    // removals as adds. addType is BuffManager.BuffAddType here.
    if (g_Cfg.buffs) {
        BuildBuffJson("Buff", configId, owner, fromActor, 1, buffNum, addType);
    }
}

// BuffEntity.BuffEnd(BuffManager.BuffRemoveType) - the single removal funnel:
// BuffCom.RemoveBuff calls it, expiry calls RemoveBuff with TimeFinish, dispels
// and instance-limit evictions come through with their own reason. Entry mode so
// `removed` is still false on the first call; the guard keeps a repeated call
// from logging the same buff twice.
static void __fastcall Hook_BuffEntityBuffEnd(BuffEntity_o* self, int32_t removeType, void* method)
{
    if (!self || self->fields.removed) return;
    if (!g_Cfg.buffs) return;

    int32_t configId = self->fields.buffConfig ? self->fields.buffConfig->fields.id_ : 0;
    int32_t buffNum  = self->fields.buffNum;

    AdventureActor_o* owner = nullptr;
    BuffCom_o* bc = self->fields._buffCom;
    if (bc) owner = bc->fields._owner;

    BuildBuffJson("Buff", configId, owner, nullptr, -1, buffNum, removeType);
}

static void __fastcall Hook_EffectOnClear(AdventureEffectBase_o* effectBase, MethodInfo* method)
{
    if (effectBase)
    {
        AdventureEffect_o* effect = effectBase->fields._effect;
        if (effect)
        {
            if (g_Cfg.effects)
            {
                auto* clearCfg = effect->fields._effectConfig_k__BackingField;
                AdventureActor_o* owner = effect->fields._owner;
                AdventureActor_o* fromActor = effect->fields._fromActor;

                int32_t configId = clearCfg ? clearCfg->fields.id_ : 0;

                BuildBuffJson("Effect", configId, owner, fromActor, -1);
            }
        }
    }
}

// =============================================================================
//  HittedAdditionalAttriFix::Execute - record that this HITTED effect was applied
//  to the per-hit fromAdditionalAttrInfo snapshot for the in-flight hit.
// =============================================================================
static void __fastcall Hook_HittedAdditionalAttrFixExecute(AdventureEffectBase_o* effectBase, void* method)
{
    if (effectBase && effectBase->fields._effect) {
        auto* effectCfg = effectBase->fields._effect->fields._effectConfig_k__BackingField;
        if (effectCfg)
            MarkHittedAdditionalAttrFixApplied(effectCfg->fields.id_);
    }
}


// =============================================================================
//  Battle start / timer / spawn
// =============================================================================
static void __fastcall Hook_UpdateLogic(void* self, TrueSync_FP_o logicDeltaTime, void* method) {
    OnUpdateLogicTick();
    g_GameTimeFP.fetch_add(logicDeltaTime.fields._serializedValue, std::memory_order_relaxed);
    PollLuaClock();   // Boss Blitz countdown sync (10 Hz internally throttled)

    // Re-apply gizmo flags every tick - the engine clears them between frames,
    // so a one-shot write at DllMain is not enough.
    EnableAllDebugGizmos();
}

// The gizmo helper is `SceneSingleton<AdventureModuleDebugHelper>`: the helper is
// hotfix code and the singleton is an AOT generic over it, so there is no AOT
// `get_Instance` address and no interpreted MethodInfo either.  Read the instance
// from the declaring class's static field (`SceneSingleton<T>.g_instance`, set by
// the game's own Awake); the class is learned once its own methods run.
void* GetDebugHelperInstance() {
    // Nothing to do if every gizmo is off.
    bool anyGizmo = false;
    for (const auto& g : g_GizmoFlags)
        if (g_Cfg.*(g.enabled)) { anyGizmo = true; break; }
    if (!anyGizmo) return nullptr;

    // Rate-limited diagnostics - log the first ~20 attempts and every 300th
    // after that; the loop retries every logic tick until the level scene is up.
    static int64_t s_attempts = 0;
    s_attempts++;
    #define GIZMO_LOG(...) do { if (s_attempts <= 20 || (s_attempts % 300) == 0) log(__VA_ARGS__); } while (0)

    void* klass = hybrid::ClassByName("AdventureModuleDebugHelper");
    if (!klass) {
        GIZMO_LOG("[gizmo] resolve #%lld: AdventureModuleDebugHelper not learned yet "
                  "(no interpreted method of the class has run)", (long long)s_attempts);
        return nullptr;
    }

    const char* declaredOn = "?";
    void* inst = hybrid::ReadStaticFieldPtr(klass, "g_instance", &declaredOn);
    if (!inst) {
        GIZMO_LOG("[gizmo] resolve #%lld: g_instance (declared on %s) is null "
                  "(helper not awake yet, retrying)", (long long)s_attempts, declaredOn);
        return nullptr;
    }
    #undef GIZMO_LOG
    return inst;
}

static void __fastcall Hook_BattleStart(void* self, void* evt, void* method) {
    OnBattleStart();
}

static void* __fastcall Hook_SpawnSkill(void* self, int32_t skillId, void* method) {
    if (skillId >= 10000000 && g_Cfg.skill_casts)
        BuildSkillCastJson(skillId);
    return nullptr;
}

static void __fastcall Hook_DispatchButtonInput(void* self, int32_t actionKey, uint8_t buttonState, bool isSimulative, void* method) {
    (void)self; (void)method;
    if (!g_Cfg.inputs) return;
    BuildButtonInputJson(actionKey, buttonState, isSimulative);
}

static void __fastcall Hook_OnCastAssistSkillEvent(void* self, int32_t actionKey, void* method) {
    (void)method;
    if (!g_Cfg.inputs) return;
    BuildAssistInputJson(reinterpret_cast<AdventureActor_o*>(self), actionKey);
}

static void __fastcall Hook_OnMovementInput(void* self, bool hasInput, void* method) {
    (void)method;
    if (!g_Cfg.inputs || !self) return;
    int32_t offCanInput = hybrid::FieldOffsetInObject(self, "canInput");
    if (offCanInput >= 0 && *reinterpret_cast<const uint8_t*>(reinterpret_cast<const uint8_t*>(self) + offCanInput) == 0)
        return;
    BuildMoveInputJson(hasInput);
}

// AdventurePlayerController.AddEnergy(int uniqueAttackId, FP energy, AdventureActor actor, int skillId)
// Mode::Entry - mirrors Hotfix.decompiled.cs:94251-94267 without mutating game state,
// stashing the post-dedupe, post-cap energy + SkillEnergyInfo pool state for BuildHitJson.
static void __fastcall Hook_AddEnergy(
    void* controller, int32_t uniqueAttackId, TrueSync_FP_o energy,
    void* actor, int32_t skillId, void* method)
{
    (void)method;
    if (!g_Cfg.damage) {
        g_PendingHitEnergy.valid = false;
        return;
    }

    const int64_t rawFP = energy.fields._serializedValue;

    // 1. Check _alreadyAddedEnergy (scan backwards: AoE duplicates hit the last element in O(1))
    bool isDuplicate = false;
    auto* addedList = reinterpret_cast<System_Collections_Generic_List_int__o*>(
        ReadObjectFieldPtr(controller, "_alreadyAddedEnergy"));
    if (addedList && addedList->fields._items && addedList->fields._size > 0) {
        auto* items = addedList->fields._items;
        int32_t size = addedList->fields._size;
        int32_t maxLen = static_cast<int32_t>(items->max_length);
        if (size > maxLen) size = maxLen;
        for (int32_t i = size - 1; i >= 0; --i) {
            if (items->m_Items[i] == uniqueAttackId) {
                isDuplicate = true;
                break;
            }
        }
    }

    // 2. Look up per-skill SkillEnergyInfo pool directly from PlayerSkillCd.dicSkillEnergy
    //    (read-only memory inspection, no managed CallGameMethodOnObject needed;
    //     only PlayerAdventureActor declares `playerSkillCd`).
    bool hasPool = false;
    int64_t poolCurBeforeFP = 0;
    int64_t poolMaxFP = 0;
    if (actor && skillId > 0) {
        void* playerSkillCd = ReadObjectFieldPtr(actor, "playerSkillCd");
        if (playerSkillCd) {
            auto* dict = reinterpret_cast<System_Collections_Generic_Dictionary_int__FDP__o*>(
                ReadObjectFieldPtr(playerSkillCd, "dicSkillEnergy"));
            void* sei = nullptr;
            if (dict && dict->fields._entries) {
                auto* arr = reinterpret_cast<System_Collections_Generic_Dictionary_Entry_int__FDP__array*>(
                    dict->fields._entries);
                int32_t cap = static_cast<int32_t>(arr->max_length);
                int32_t count = dict->fields._count;
                if (cap > 0 && cap <= 4096) {
                    int32_t limit = (count > 0 && count < cap) ? count : cap;
                    for (int32_t i = 0; i < limit; ++i) {
                        const auto& e = arr->m_Items[i].fields;
                        if (e.hashCode >= 0 && e.key == skillId) {
                            sei = reinterpret_cast<void*>(static_cast<uintptr_t>(e.value));
                            break;
                        }
                    }
                }
            } else {
                static bool warnedDict = false;
                if (!warnedDict) {
                    warnedDict = true;
                    log("[energy] dicSkillEnergy missing on playerSkillCd=%p (dict=%p)", playerSkillCd, dict);
                }
            }
            if (sei) {
                int32_t offCur = hybrid::FieldOffsetInObject(sei, "curEnergy");
                int32_t offMax = hybrid::FieldOffsetInObject(sei, "maxEnergy");
                if (offCur >= 0 && offMax >= 0) {
                    poolCurBeforeFP = *reinterpret_cast<const int64_t*>(
                        reinterpret_cast<const uint8_t*>(sei) + offCur);
                    poolMaxFP = *reinterpret_cast<const int64_t*>(
                        reinterpret_cast<const uint8_t*>(sei) + offMax);
                    hasPool = true;
                } else {
                    static bool warnedSei = false;
                    if (!warnedSei) {
                        warnedSei = true;
                        log("[energy] SkillEnergyInfo field offsets missing (offCur=%d offMax=%d)", offCur, offMax);
                    }
                }
            }
        }
    }

    // 3. Compute exact post-dedupe, post-cap energy and resulting pool state
    HitEnergyInfo info{};
    info.valid     = true;
    info.actor     = actor;
    info.skillId   = skillId;
    info.attackId  = uniqueAttackId;
    info.rawFP     = rawFP;
    info.hasPool   = hasPool;
    info.poolMaxFP = poolMaxFP;

    if (isDuplicate) {
        info.gainedFP       = 0;
        info.poolCurAfterFP = poolCurBeforeFP;
        info.reason         = "duplicate";
    } else if (hasPool) {
        int64_t remFP = poolMaxFP - poolCurBeforeFP;
        if (remFP < 0) remFP = 0;
        int64_t gainedFP = (remFP < rawFP) ? remFP : rawFP;
        info.gainedFP       = gainedFP;
        info.poolCurAfterFP = poolCurBeforeFP + gainedFP;
        if (poolMaxFP <= 0) {
            info.reason = "expired";
        } else if (gainedFP <= 0 && rawFP > 0) {
            info.reason = "capped";
        } else if (gainedFP < rawFP) {
            info.reason = "partial";
        } else {
            info.reason = "ok";
        }
    } else {
        info.gainedFP       = rawFP;
        info.poolCurAfterFP = 0;
        info.reason         = "uncapped";
    }

    g_PendingHitEnergy = info;
}

// =============================================================================
//  HybridCLR (hotfix) attach layer
// =============================================================================
//  2.0.0 moved the combat/AI implementation into the HybridCLR-interpreted
//  `Hotfix.dll`, so this is the only hook path (the 1.15 RVA table was removed).
//  Hooks are registered by metadata name (see include/hybrid_hooks.h) and the
//  attach layer performs the engine call itself, so a body only observes.  Two
//  targets are exceptions because their bodies consume the call's result:
//  `CalculateNormalDamage` (damage value + out parameters) and
//  `HotfixDataController.GetMonster` (dummy-model row).  Their `HyOrig_*`
//  adapters return what the engine call produced: the captured `ret` value on
//  native entries, the callee's still-pushed return slot at LeaveFrame on the
//  interpreted→interpreted path.  `DupCall` is the fallback when that slot is
//  unavailable (LeaveFrame not hooked, multi-slot return).
//  The `HyGet*` helpers are the only implementation of the hotfix
//  GameDataController/CommonHelper/ActorHelper accessors.
// =============================================================================

// GDC table row (dummy-model feature): the engine call already ran, so reuse its
// result (captured native `ret` or the frame's return slot); only re-run the
// side-effect free lookup if neither is available.
static void* __fastcall HyOrig_GdcGetMonster(GameDataController_o* self, int32_t key, void* method) {
    if (hybrid::CurrentRetValid()) return (void*)hybrid::CurrentRetValue();
    uint64_t a[2] = { (uint64_t)(uintptr_t)self, (uint64_t)(int64_t)key };
    (void)method;
    return (void*)hybrid::DupCall(a, 2);
}

static void* __fastcall HyOrig_GdcGetI64(GameDataController_o* self, int64_t key, void* method) {
    if (hybrid::CurrentRetValid()) return (void*)hybrid::CurrentRetValue();
    uint64_t a[2] = { (uint64_t)(uintptr_t)self, (uint64_t)key };
    (void)method;
    return (void*)hybrid::DupCall(a, 2);
}

// Damage value: same treatment.  The out parameters are the ones the engine's
// own call wrote; only the return value is needed here.  The fallback duplicate
// is safe because CommonHelper.CalculateNormalDamage only writes the static
// from/to attribute caches (see docs/damage_flow_analysis.md).
static int64_t __fastcall HyOrig_CalcNormalDamage(
    AdventureActor_o* fromActor, AdventureActor_o* toActor, Nova_Client_HitDamage_o* hitDamageConfig,
    int32_t skillLevel, bool isCrit, bool isDot, int32_t* hudColorIndex, int64_t* skillPercentAmend,
    int64_t* talentGroupPercentAmend, int64_t* skillAbsAmend, int64_t* talentGroupAbsAmend, int64_t* perkIntensityRatio, int64_t* slotDmgRatio,
    int64_t* fromEE, int64_t* erAmend, int64_t* defAmend, int64_t* rcdSlotDmgRatio, int64_t* toEERCD, int64_t* skillIntensityRatio,
    int64_t* toughnessBrokenDmgRatio, int64_t* critRatio, int64_t* envAmendRatio, void* method)
{
    (void)method;
    if (hybrid::CurrentRetValid()) return hybrid::CurrentRetValue();
    uint64_t a[22] = {
        (uint64_t)(uintptr_t)fromActor, (uint64_t)(uintptr_t)toActor, (uint64_t)(uintptr_t)hitDamageConfig,
        (uint64_t)(int64_t)skillLevel, isCrit ? 1ull : 0ull, isDot ? 1ull : 0ull,
        (uint64_t)(uintptr_t)hudColorIndex,
        (uint64_t)(uintptr_t)skillPercentAmend, (uint64_t)(uintptr_t)talentGroupPercentAmend,
        (uint64_t)(uintptr_t)skillAbsAmend, (uint64_t)(uintptr_t)talentGroupAbsAmend,
        (uint64_t)(uintptr_t)perkIntensityRatio, (uint64_t)(uintptr_t)slotDmgRatio,
        (uint64_t)(uintptr_t)fromEE, (uint64_t)(uintptr_t)erAmend, (uint64_t)(uintptr_t)defAmend,
        (uint64_t)(uintptr_t)rcdSlotDmgRatio, (uint64_t)(uintptr_t)toEERCD,
        (uint64_t)(uintptr_t)skillIntensityRatio, (uint64_t)(uintptr_t)toughnessBrokenDmgRatio,
        (uint64_t)(uintptr_t)critRatio, (uint64_t)(uintptr_t)envAmendRatio,
    };
    return hybrid::DupCall(a, 22);
}

static void InstallHybridOriginals() {
    g_OrigCalcNormalDamage                = &HyOrig_CalcNormalDamage;
    g_OrigGdcGetMonster                   = &HyOrig_GdcGetMonster;
    g_OrigGdcGetMonsterValueTempleteAdjust = &HyOrig_GdcGetI64;
    g_OrigGdcGetMonsterValueTempleteModify = &HyOrig_GdcGetI64;
}

// ── outgoing hotfix calls: see the HyGet* adapters above (next to the
//    CalculateNormalDamage hook), which need the interpreted-method invoker.

// ── argument unpackers + target table ──────────────────────────────────────
// Each unpacker forwards the metadata arguments to the existing hook body; the
// engine call itself is performed by the attach layer (see TargetDesc::mode).
static void HY_EnterScoreBossFloor(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_EnterScoreBossFloor(hybrid::I32(s, o[0]), hybrid::Ptr(s, o[1]), mi);
}

static void HY_ModuleClearData(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_ModuleClearData(hybrid::Ptr(s, o[0]), mi);
}

static void HY_CalcNormalDamage(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_CalcNormalDamage(
        (AdventureActor_o*)hybrid::Ptr(s, o[0]), (AdventureActor_o*)hybrid::Ptr(s, o[1]),
        (Nova_Client_HitDamage_o*)hybrid::Ptr(s, o[2]), hybrid::I32(s, o[3]),
        hybrid::Bool(s, o[4]), hybrid::Bool(s, o[5]),
        (int32_t*)hybrid::Ptr(s, o[6]),
        (int64_t*)hybrid::Ptr(s, o[7]),  (int64_t*)hybrid::Ptr(s, o[8]),
        (int64_t*)hybrid::Ptr(s, o[9]),  (int64_t*)hybrid::Ptr(s, o[10]),
        (int64_t*)hybrid::Ptr(s, o[11]), (int64_t*)hybrid::Ptr(s, o[12]),
        (int64_t*)hybrid::Ptr(s, o[13]), (int64_t*)hybrid::Ptr(s, o[14]),
        (int64_t*)hybrid::Ptr(s, o[15]), (int64_t*)hybrid::Ptr(s, o[16]),
        (int64_t*)hybrid::Ptr(s, o[17]), (int64_t*)hybrid::Ptr(s, o[18]),
        (int64_t*)hybrid::Ptr(s, o[19]), (int64_t*)hybrid::Ptr(s, o[20]),
        (int64_t*)hybrid::Ptr(s, o[21]), mi);
}

static void HY_GetHitDamage(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    (void)GdcHook_GetHitDamage((GameDataController_o*)hybrid::Ptr(s, o[0]), hybrid::I32(s, o[1]), mi);
}

static void HY_GetMonster(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    (void)GdcHook_GetMonster((GameDataController_o*)hybrid::Ptr(s, o[0]), hybrid::I32(s, o[1]), mi);
}

static void HY_GetMonsterValueTempleteAdjust(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    (void)GdcHook_GetMonsterValueTempleteAdjust((GameDataController_o*)hybrid::Ptr(s, o[0]), hybrid::I64(s, o[1]), mi);
}

static void HY_GetMonsterValueTempleteModify(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    (void)GdcHook_GetMonsterValueTempleteModify((GameDataController_o*)hybrid::Ptr(s, o[0]), hybrid::I64(s, o[1]), mi);
}

static void HY_CopyBattleData(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_CopyBattleData(hybrid::Ptr(s, o[0]), hybrid::Bool(s, o[1]), mi);
}

static void HY_WeaponSetup(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    // Slot layout (descriptor-driven): this=0, owner=1, position=2 (TSVector2,
    // 2 slots), positionY=4 (FP), direction=5 (2 slots), target=7,
    // targetPosition=8 (2 slots), targetPositionY=10, aimType=11.
    // The body only reads weapon + owner; the value-type parameters are passed as
    // pointers to their inline slot bytes.
    Hook_WeaponSetup((AdventureWeapon_o*)hybrid::Ptr(s, o[0]), (LogicEntity_o*)hybrid::Ptr(s, o[1]),
                     (void*)&s[o[2]], (void*)&s[o[4]], (void*)&s[o[5]],
                     hybrid::Ptr(s, o[7]), (void*)&s[o[8]], (void*)&s[o[10]],
                     hybrid::I32(s, o[11]), mi);
}

static void HY_FakeSetAttrInfo(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_FakeSetAttrInfo((AdventureActor_o*)hybrid::Ptr(s, o[0]), hybrid::I32(s, o[1]),
                         hybrid::I64(s, o[2]), hybrid::I32(s, o[3]), mi);
}

static void HY_SetPlayerSummonAttr(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_SetPlayerSummonAttr((AdventureActor_o*)hybrid::Ptr(s, o[0]),
                             (AdventureActor_o*)hybrid::Ptr(s, o[1]), hybrid::I32(s, o[2]), mi);
}

static void HY_SetPlayerSummonSnap(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_SetPlayerSummonSnap((AdventureActor_o*)hybrid::Ptr(s, o[0]),
                             (AdventureActor_o*)hybrid::Ptr(s, o[1]), hybrid::I32(s, o[2]), mi);
}

static void HY_CloneSetAttr(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_CloneSetAttr((AdventureActor_o*)hybrid::Ptr(s, o[0]),
                      (AdventureActor_o*)hybrid::Ptr(s, o[1]), mi);
}

static void HY_ParseSummonCfg(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_ParseSummonCfg((MonsterSummonInfo_o*)hybrid::Ptr(s, o[0]),
                        (SummonCfg_o*)hybrid::Ptr(s, o[1]), hybrid::Ptr(s, o[2]), mi);
}

static void HY_SavePlayerSnapshot(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_SavePlayerSnapshot((AdventureActor_o*)hybrid::Ptr(s, o[0]), mi);
}

static void HY_GetBothAllInfo(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_GetBothAllInfo((AdventureActor_o*)hybrid::Ptr(s, o[0]), mi);
}

static void HY_EffectOnInit(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    TrueSync_FP_o initCD;
    __builtin_memcpy(&initCD, &s[o[11]], sizeof(initCD));
    Hook_EffectOnInit(hybrid::Ptr(s, o[0]), hybrid::I32(s, o[1]), hybrid::I32(s, o[2]),
                      hybrid::I32(s, o[3]), (Nova_Client_Effect_o*)hybrid::Ptr(s, o[4]),
                      (Nova_Client_EffectValue_o*)hybrid::Ptr(s, o[5]),
                      (AdventureActor_o*)hybrid::Ptr(s, o[6]), (AdventureActor_o*)hybrid::Ptr(s, o[7]),
                      hybrid::Bool(s, o[8]), hybrid::I32(s, o[9]), hybrid::Bool(s, o[10]),
                      initCD, (BuffEntity_o*)hybrid::Ptr(s, o[12]), mi);
}

static void HY_BuffEffectOnInit(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_BuffEffectOnInit(hybrid::Ptr(s, o[0]), (AdventureActor_o*)hybrid::Ptr(s, o[1]),
                          (AdventureActor_o*)hybrid::Ptr(s, o[2]), (BuffEntity_o*)hybrid::Ptr(s, o[3]),
                          (Nova_Client_BuffEffect_o*)hybrid::Ptr(s, o[4]), hybrid::I32(s, o[5]), mi);
}

static void HY_BuffEntityExcute(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_BuffEntityExcute((BuffEntity_o*)hybrid::Ptr(s, o[0]), hybrid::I32(s, o[1]),
                          (AdventureActor_o*)hybrid::Ptr(s, o[2]), mi);
}

static void HY_BuffEnd(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_BuffEntityBuffEnd((BuffEntity_o*)hybrid::Ptr(s, o[0]), hybrid::I32(s, o[1]), mi);
}

static void HY_EffectOnClear(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_EffectOnClear((AdventureEffectBase_o*)hybrid::Ptr(s, o[0]),
                       reinterpret_cast<MethodInfo*>(mi));
}

static void HY_HittedFixExecute(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_HittedAdditionalAttrFixExecute((AdventureEffectBase_o*)hybrid::Ptr(s, o[0]), mi);
}

static void HY_UpdateLogic(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    TrueSync_FP_o dt;
    __builtin_memcpy(&dt, &s[o[1]], sizeof(dt));
    Hook_UpdateLogic(hybrid::Ptr(s, o[0]), dt, mi);
}

static void HY_BattleStart(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_BattleStart(hybrid::Ptr(s, o[0]), hybrid::Ptr(s, o[1]), mi);
}

static void HY_SpawnSkill(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    (void)Hook_SpawnSkill(hybrid::Ptr(s, o[0]), hybrid::I32(s, o[1]), mi);
}

static void HY_DispatchButtonInput(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_DispatchButtonInput(hybrid::Ptr(s, o[0]), hybrid::I32(s, o[1]),
                             hybrid::U8(s, o[2]), hybrid::Bool(s, o[3]), mi);
}

static void HY_OnCastAssistSkillEvent(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_OnCastAssistSkillEvent(hybrid::Ptr(s, o[0]), hybrid::I32(s, o[1]), mi);
}

static void HY_OnMovementInput(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    Hook_OnMovementInput(hybrid::Ptr(s, o[0]), hybrid::Bool(s, o[1]), mi);
}

static void HY_AddEnergy(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    TrueSync_FP_o energy;
    __builtin_memcpy(&energy, &s[o[2]], sizeof(energy));
    Hook_AddEnergy(hybrid::Ptr(s, o[0]), hybrid::I32(s, o[1]), energy,
                   hybrid::Ptr(s, o[3]), hybrid::I32(s, o[4]), mi);
}

// Hooked on AdventureModuleController.ReleaseEvent(BaseAdventureEvent) rather
// than DispatchEvent(BaseAdventureEvent): DispatchEvent is a 20-byte branchless
// wrapper that HybridCLR inlines into callers, whereas ReleaseEvent (30 bytes,
// brtrue.s conditional branch) is never inlined and receives the same (this,
// aEvent) arguments immediately after _dispatcher.DispatchEvent returns (and
// also catches BaseAdventureEvent releases from AdventureActor.DispatchEvent /
// AdventureEntityGroup.Broadcast).
static void HY_ReleaseEvent(void* mi, const hybrid::StackObject* s, const int* o, void*) {
    (void)mi;
    LogAdventureEvent(hybrid::Ptr(s, o[0]), hybrid::Ptr(s, o[1]));
}

static const hybrid::TargetDesc g_HybridTargets[] = {
    // klass,                        method,                          args, mode,               dup, body
    { "AdventureEffect",             "OnInit",                          13,  hybrid::Mode::After, false, HY_EffectOnInit },
    { "AdventureEffectBase",         "OnClear",                          1,  hybrid::Mode::Entry, false, HY_EffectOnClear },
    { "HittedAdditionalAttriFix",    "Execute",                          1,  hybrid::Mode::Entry, false, HY_HittedFixExecute },
    { "AdventureLevelController",    "UpdateLogic",                      2,  hybrid::Mode::Entry, false, HY_UpdateLogic },
    { "ActorEffectManage",           "OnBattleStart",                    2,  hybrid::Mode::Entry, false, HY_BattleStart },
    { "AdventureLevelController",    "SpawnSkill",                       2,  hybrid::Mode::Entry, false, HY_SpawnSkill },
    { "AdventurePlayerController",   "DispatchButtonInput",              4,  hybrid::Mode::Entry, false, HY_DispatchButtonInput },
    { "PlayerAdventureActor",        "OnCastAssistSkillEvent",           2,  hybrid::Mode::Entry, false, HY_OnCastAssistSkillEvent },
    { "PlayerAdventureActor",        "OnMovementInput",                  4,  hybrid::Mode::Entry, false, HY_OnMovementInput },
    { "AdventurePlayerController",   "AddEnergy",                        5,  hybrid::Mode::Entry, false, HY_AddEnergy },
    { "BuffEffectBase",              "OnInit",                           6,  hybrid::Mode::After, false, HY_BuffEffectOnInit },
    { "BuffEntity",                  "BuffExcute",                       3,  hybrid::Mode::After, false, HY_BuffEntityExcute },
    { "BuffEntity",                  "BuffEnd",                          2,  hybrid::Mode::Entry, false, HY_BuffEnd },
    { "CommonHelper",                "CalculateNormalDamage",           22,  hybrid::Mode::After, true,  HY_CalcNormalDamage },
    { "AdventureModuleController",   "ClearData",                        1,  hybrid::Mode::Entry, false, HY_ModuleClearData },
    { "AdventureModuleController",   "ReleaseEvent",                     2,  hybrid::Mode::Entry, false, HY_ReleaseEvent },
    { "AdventureModuleHelper",       "EnterScoreBossFloor",              2,  hybrid::Mode::Entry, false, HY_EnterScoreBossFloor },
    { "AdventureActor",              "GetBothAllInfo",                   1,  hybrid::Mode::After, false, HY_GetBothAllInfo },
    { "AreaEffectEntity",            "CopyBattleData",                   2,  hybrid::Mode::After, false, HY_CopyBattleData },
    { "AdventureWeapon",             "Setup",                            9,  hybrid::Mode::After, false, HY_WeaponSetup },
    { "FakeAdventureActor",          "SetAttrInfo",                      4,  hybrid::Mode::After, false, HY_FakeSetAttrInfo },
    { "MonsterAdventureActor",       "SetPlayerSummonAttrInfo",          3,  hybrid::Mode::After, false, HY_SetPlayerSummonAttr },
    { "MonsterAdventureActor",       "SetPlayerSummonAttrInfoBySnapshot",3,  hybrid::Mode::After, false, HY_SetPlayerSummonSnap },
    { "MonsterCloneAdventureActor",  "SetAttr",                          2,  hybrid::Mode::After, false, HY_CloneSetAttr },
    { "MonsterSummonInfo",           "ParseSummonCfg",                   3,  hybrid::Mode::After, false, HY_ParseSummonCfg },
    { "PlayerAdventureActor",        "SavePlayerAttributeSnapshot",      1,  hybrid::Mode::After, false, HY_SavePlayerSnapshot },
    { "HotfixDataController",        "GetHitDamage",                     2,  hybrid::Mode::Entry, false, HY_GetHitDamage },
    { "HotfixDataController",        "GetMonster",                       2,  hybrid::Mode::After, true,  HY_GetMonster },
    { "HotfixDataController",        "GetMonsterValueTempleteAdjust",    2,  hybrid::Mode::After, true,  HY_GetMonsterValueTempleteAdjust },
    { "HotfixDataController",        "GetMonsterValueTempleteModify",    2,  hybrid::Mode::After, true,  HY_GetMonsterValueTempleteModify },
};

// Install the hotfix attach layer.  Returns true when it is live; without it
// there are no combat hooks at all (the legacy AOT path no longer exists).
static bool InstallHybridLayer() {
    if (!hybrid::Detect(g_base)) {
        log("[init] HybridCLR interpreter not found - this is not a 2.0.0+ build; "
            "no combat hooks installed");
        return false;
    }
    InstallHybridOriginals();
    const int count = (int)(sizeof(g_HybridTargets) / sizeof(g_HybridTargets[0]));
    hybrid::InstallAll(g_HybridTargets, count);
    if (hybrid::Active()) {
        log("[init] hotfix attach layer active - %d combat methods hooked by name", count);
        return true;
    }
    log("[init] hotfix attach layer detected but hotfix_hooks is disabled in the config - "
        "no combat hooks");
    return false;
}

// =============================================================================
//  Hook installer / init
// =============================================================================
bool InstallHook(uintptr_t target, void* hook, void** original, const char* name) {
    MH_STATUS s = MH_CreateHook(reinterpret_cast<void*>(target), hook, original);
    if (s != MH_OK) { log("[ERROR] MH_CreateHook failed for %s: %d", name, (int)s); return false; }
    s = MH_EnableHook(reinterpret_cast<void*>(target));
    if (s != MH_OK) { log("[ERROR] MH_EnableHook failed for %s: %d", name, (int)s); return false; }
    log("[init] Hooked %s at 0x%llX", name, (unsigned long long)target);
    return true;
}

// Record where this DLL was loaded from, not a version number that would go
// stale when the file is replaced before the next game launch.
static void RecordDllPath(HMODULE module) {
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (ntdll && GetProcAddress(ntdll, "wine_get_version")) return;
    wchar_t path[32768];
    DWORD len = GetModuleFileNameW(module, path, static_cast<DWORD>(sizeof(path) / sizeof(path[0])));
    if (!len || len >= sizeof(path) / sizeof(path[0])) return;
    int utf8Len = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, len, nullptr, 0, nullptr, nullptr);
    if (!utf8Len) return;
    std::string utf8Path(utf8Len, '\0');
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, len, &utf8Path[0], utf8Len, nullptr, nullptr);
    json record = {{"path_windows", utf8Path},
#ifdef WINHTTP_PROXY
                   {"asset", "stellaCombatLogger-Linux.dll"}
#else
                   {"asset", "stellaCombatLogger.dll"}
#endif
    };
    std::string body;
    try { body = record.dump(); } catch (...) { return; }
    auto writeRecord = [&](const std::wstring& filename) {
        std::wstring temp = filename + L"." + std::to_wstring(GetCurrentProcessId()) + L".tmp";
        HANDLE file = CreateFileW(temp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file == INVALID_HANDLE_VALUE) return;
        DWORD written = 0;
        bool ok = WriteFile(file, body.data(), static_cast<DWORD>(body.size()), &written, nullptr) && written == body.size();
        CloseHandle(file);
        if (!ok || !MoveFileExW(temp.c_str(), filename.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH))
            DeleteFileW(temp.c_str());
    };
    wchar_t appdata[MAX_PATH];
    if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA, nullptr, 0, appdata))) {
        std::wstring dir = std::wstring(appdata) + L"\\Stella Sora Combat Logger";
        CreateDirectoryW(dir.c_str(), nullptr);
        writeRecord(dir + L"\\logger-dll-path.json");
    }
}

static DWORD WINAPI InitThread(LPVOID module) {
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    InitializeLogger();
    RecordDllPath(static_cast<HMODULE>(module));
    if (!g_Log) { CoUninitialize(); return 1; }

    std::string logDir = GetLocalAppDataPath() + "\\Stella Sora Combat Logger";
    loadConfig(logDir);
    InitHttpLogger(logDir);
    InitStarTowerLogger(logDir);

    for (int i = 0; i < 60; i++) {
        g_base = reinterpret_cast<uintptr_t>(GetModuleHandleA("GameAssembly.dll"));
        if (g_base) break;
        log("[init] Waiting for GameAssembly.dll... attempt %d/60", i + 1);
        Sleep(500);
    }
    if (!g_base) { log("[ERROR] GameAssembly.dll never loaded!"); CoUninitialize(); return 1; }
    log("[init] GameAssembly base=0x%llX", (unsigned long long)g_base);

    if (MH_Initialize() != MH_OK) { log("[ERROR] MH_Initialize failed."); CoUninitialize(); return 1; }

    // Combat/AI lives in the HybridCLR-interpreted Hotfix.dll; the attach layer
    // is the only hook path (see the hybrid block above).
    InstallHybridLayer();

    InstallHttpHooks(g_base);
    if (!InstallHotkeys())
        log("[hotkey] game window not ready yet; retrying in background for Alt+1..5");
    StartHotkeyRetry();

    log("[init] Ready.");
    CoUninitialize();
    return 0;
}

BOOL APIENTRY DllMain(HMODULE hInst, DWORD reason, LPVOID reserved) {
    if (reason == DLL_PROCESS_ATTACH) {
        DisableThreadLibraryCalls(hInst);
        HANDLE h = CreateThread(nullptr, 0, InitThread, hInst, 0, nullptr);
        if (h) CloseHandle(h);
    }
    else if (reason == DLL_PROCESS_DETACH) {
        RemoveHotkeys();
        MH_DisableHook(MH_ALL_HOOKS);
        MH_Uninitialize();
        if (g_Log)     { log("[uninit] DLL detached."); fclose(g_Log); g_Log = nullptr; }
        if (g_JsonLog) { fclose(g_JsonLog); g_JsonLog = nullptr; }
        ShutdownStarTowerLogger();
        ShutdownHttpLogger();
    }
    return TRUE;
}
