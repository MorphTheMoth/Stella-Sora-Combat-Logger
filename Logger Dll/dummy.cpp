// =============================================================================
//  dummy.cpp - ScoreBoss "dummy" test-stage entry feature
// =============================================================================
// Client-side entry into datamined ScoreBoss test levels, bypassing the
// server-gated score_boss_apply_req:
//   * Alt+1..5 hotkeys (enter immediately) and Shift+Alt+1..5 (preset the
//     Dummy button's target without entering), via a WndProc subclass
//   * a clickable "Dummy <level>" button cloned from the Blitz formation
//     screen's own Deploy button (RegionBossFormationCtrl.btnStartBattle)
//   * a test-run settle bypass so a server-less run ends cleanly instead of
//     hanging on a settle ack the server rejects
//
// All of it funnels through the game's own
// PlayerScoreBossData:EnterScoreBossInstance(levelId, buildId) via xLua
// DoString, which is only safe on the Unity main thread (see RunLuaDoString /
// RefreshOriginCatalog in logging.cpp). The entry points below are called from
// proxy.cpp (window subclass + WM_TIMER pump over the game window, plus the
// room-transition hook).
//
// Hotkey map (Alt+1..5), all server-free ScoreBoss entries:
//   1 -> ScoreBossLevel 1    (Roguelike_2_MiniBoss_005, prefab Roguelike_MiniBoss_DaWuGui_Test)
//   2 -> ScoreBossLevel 998  (BossRush arena Levels/StoryActivity/StoryActivity_13/
//                             StoryActivity_13_Boss_A_01, prefab
//                             StoryActivity_13_Boss_BossRush_1; the no-mechanic
//                             variant of Lv 26)
//   3 -> ScoreBossLevel 999  (BossRush arena Levels/Roguelike/Roguelike_2/
//                             Roguelike_2_Boss_002, prefab
//                             Roguelike_Boss_ShaSha_BossRush_3; the no-mechanic
//                             variant of Lv 27)
//   4 -> ScoreBossLevel 12   (Roguelike_2_MiniBoss_005, prefab MiniBoss_BingXiangGuai_Test_Lv1)
//   5 -> ScoreBossLevel 13   (Roguelike_2_MiniBoss_005, prefab MiniBoss_BingXiangGuai_Test_Lv2)
//
// NOTE: scores from a dummy run do not persist (there is no server-side run to
// settle); the settle bypass only makes the fight end cleanly.
// =============================================================================

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdint>
#include <cstdio>
#include <string>
#include <atomic>

#include "logging.h"
#include "ui_toolkit.h"
#include "arenafix.h"

// Entry points consumed by proxy.cpp.
bool InstallHotkeys();
void StartHotkeyRetry();
void RemoveHotkeys();
void EnsureScoreBossTestButton();

// Provided by proxy.cpp: Dummy 1 overrides (model skin, latest-boss HP bar
// template/modify group, and toughness bar toggle).
void SetDummyOverrides(int32_t monsterId, int32_t templeteId, int32_t skinId,
                       int32_t toughnessPct, int32_t hpTemplateId,
                       int32_t srcModifyGroupId, int32_t dummyModifyGroupId,
                       int32_t toughBrokenTime, bool toughCanRecover);

// =============================================================================
//  SCOREBOSS TEST-STAGE HOTKEY ENTRY (Alt+1..5)
// =============================================================================
// ── Boss Blitz TEST-RUN settle bypass (installed once) ───────────────────────
// The dummy entry calls PlayerScoreBossData:EnterScoreBossInstance directly and
// never sends score_boss_apply_req, so the server has no record of the run and
// answers the end-of-fight score_boss_settle_req with score_boss_settle_failed_ack
// (11106, see NetMsgId.lua:967). Nothing is registered for 11106 in
// HttpNetHandler's dispatch table, while SendScoreBossSettleReq had already
// called AdventureModuleHelper.PauseLogic() (PlayerScoreBossData.lua:515) whose
// only ResumeLogic() lives in the *success* callback (:460) - so a rejected
// settle leaves the lock-step combat frozen forever, with no result screen.
// For test runs we settle locally instead: compute the score, resume, fire the
// ScoreBossSettleSuccess event (which drives ScoreBossLevel:PlaySuccessPerform →
// result panel) and end the level.
// __SSL_TESTMODE is set by our own entry points; a normal, server-authorized
// entry (RegionBossFormationCtrl.lua:438 → SendEnterScoreBossApplyReq) clears it,
// so real Blitz runs keep using the genuine server settle (and still save scores).
// No top-level return: this chunk is concatenated in front of other chunks.
static const char* kScoreBossSettlePatch = R"ssl(
if __SSL_SETTLEPATCH == nil then
  local okp = pcall(function()
    local cls = require('GameCore.Data.DataClass.PlayerScoreBossData')
    if cls == nil then return end
    if type(cls.SendScoreBossSettleReq) == 'function' then
      local origSettle = cls.SendScoreBossSettleReq
      cls.SendScoreBossSettleReq = function(self, totalTime)
        if __SSL_TESTMODE == true then
          self.TotalTime = totalTime
          pcall(function() NovaAPI.StopRecord() end)
          local totalScore = self.HPLvScore + self.CurHPLvScore + self.BehaviorScore
          local totalStar = self:ScoreToStar()
          CS.AdventureModuleHelper.ResumeLogic()
          EventManager.Hit('ScoreBossSettleSuccess', self.entryLevelId, totalScore, totalStar)
          self:LevelEnd()
          return
        end
        return origSettle(self, totalTime)
      end
    end
    if type(cls.SendEnterScoreBossApplyReq) == 'function' then
      local origApply = cls.SendEnterScoreBossApplyReq
      cls.SendEnterScoreBossApplyReq = function(self, ...)
        __SSL_TESTMODE = false
        return origApply(self, ...)
      end
    end
  end)
  if okp then __SSL_SETTLEPATCH = true end
end
-- __SSL_MONPATCH: Lua-side mirror of the C++ GetMonster rewrites (model FAId
-- and toughness broken-time/recover flags).
-- The boss HP/toughness bar (BossHUDCtrl:SetBossInfo/InitUI/RefreshUI) reads
-- ConfigTable.GetData('Monster', nDataId) from _G.DataTable (pure Lua) and
-- never goes through C# HotfixDataController - so wrapping GetData('Monster',
-- <dummy target>) to return a shallow copy with FAId / ToughnessBrokenTime /
-- IsToughnessRecorver patched keeps the Lua HUD in sync with C#. Copy, never
-- mutate: GetData caches and returns the shared row.
if __SSL_MONPATCH_V ~= 2 then
  local okm = pcall(function()
    local origGet = _G.__SSL_ORIG_GETDATA or ConfigTable.GetData
    if type(origGet) ~= 'function' then error('no ConfigTable.GetData') end
    _G.__SSL_ORIG_GETDATA = origGet
    ConfigTable.GetData = function(name, key, ...)
      local row = origGet(name, key, ...)
      if name == 'Monster' and type(row) == 'table' and __SSL_TB ~= nil then
        local tb = __SSL_TB
        local tgt = tonumber(tb.dummyTarget) or 0
        if tgt == 0 then
          local sbl = _G.DataTable ~= nil and _G.DataTable.ScoreBossLevel or nil
          local lvl = sbl ~= nil and sbl[tonumber(tb.dummyLevel) or 1] or nil
          if lvl ~= nil then tgt = tonumber(lvl.MonsterId) or 0 end
        end
        local skin = 0
        if tb.models ~= nil then skin = tonumber(tb.models[(tonumber(tb.mdl) or 0) + 1]) or 0 end
        local tough = (tb.tough == true)
        if tgt ~= 0 and (skin ~= 0 or tough) and tonumber(key) == tgt then
          local c = {}
          for k, v in pairs(row) do c[k] = v end
          if skin ~= 0 then c.FAId = skin end
          if tough then
            local bt = (tb.latest ~= nil and tonumber(tb.latest.brokenTime)) or 100000
            local rec = (tb.latest == nil or tb.latest.canRecover ~= false)
            c.ToughnessBrokenTime = bt
            c.IsToughnessRecorver = rec
          end
          return c
        end
      end
      return row
    end
  end)
  if okm then __SSL_MONPATCH = true __SSL_MONPATCH_V = 2 end
end
-- __SSL_RESOLVE_BUILD: which formation build a dummy entry should use.
-- PlayerScoreBossData.entryBuild is written by EnterScoreBossInstance (:232) and
-- never cleared, so it is only a last-resort fallback. The team the player
-- actually has selected lives in:
--   * RegionBossFormationCtrl.mbuildId - the live panel selection and exactly
--     what Deploy passes to SendEnterScoreBossApplyReq (:528);
--   * PlayerScoreBossData.tabCachedBuildId[levelId] - written by the build
--     picker, RegionBossBuildCtrl:OnBtnClickGrid (:394).
-- Per-level sources are used for the level being entered, not "any level with a
-- cached team".
if __SSL_BUILDRESOLVE_V ~= 2 then
  __SSL_RESOLVE_BUILD = function(level)
    level = tonumber(level) or 0
    local SB = (PlayerData ~= nil) and PlayerData.ScoreBoss or nil
    if SB == nil then return 0 end
    local tb = _G.__SSL_TB
    local ctrl = (tb ~= nil) and tb.ctrl or nil
    local live, ctrlBuild = false, 0
    if ctrl ~= nil then
      local okc, blitz = pcall(function()
        if tb.isBlitzFormation ~= nil then return tb.isBlitzFormation(ctrl) end
        return ctrl.nType == AllEnum.RegionBossFormationType.ScoreBoss
      end)
      pcall(function() ctrlBuild = tonumber(ctrl.mbuildId) or 0 end)
      live = (okc and blitz == true)
    end
    local panelOpen = false
    pcall(function() panelOpen = PanelManager.CheckPanelOpen(PanelId.RegionBossFormation) == true end)
    -- (1) Live panel: the team Deploy would send right now.
    if panelOpen and live and ctrlBuild ~= 0 then return ctrlBuild end
    -- (2) Team cached for this floor by the build picker.
    local b = 0
    pcall(function() b = tonumber(SB:GetCachedBuild(level)) or 0 end)
    if b ~= 0 then return b end
    -- (3) Team recorded for this floor by a previous server-authorised run.
    b = 0
    pcall(function() b = tonumber(SB:GetLevelBuild(level)) or 0 end)
    if b ~= 0 then return b end
    -- (4) Last team shown on the formation panel (panel already closed).
    if live and ctrlBuild ~= 0 then return ctrlBuild end
    -- (5) Whatever the previous entry used (first-run fallback only).
    b = tonumber(SB.entryBuild) or 0
    if b ~= 0 then return b end
    -- (6) Any cached team at all, keeps a brand-new floor entry working.
    for _, v in pairs(SB.tabCachedBuildId or {}) do
      if (tonumber(v) or 0) ~= 0 then return tonumber(v) end
    end
    return 0
  end
  __SSL_BUILDRESOLVE_V = 2
end
)ssl";

// Must run on the Unity main thread (xLua DoString re-entry is only safe
// there - same constraint as PollLuaClock/RefreshOriginCatalog).
static const char* kTestEntryChunkTemplate = R"ssl(
local LEVEL = %d
local ok, res = pcall(function()
  if PlayerData == nil or PlayerData.ScoreBoss == nil then
    error('ScoreBoss data not ready (open Boss Blitz once first)')
  end
  local SB = PlayerData.ScoreBoss
  if SB.curLevel ~= nil then
    error('already inside a level (quit to menu first)')
  end
  if not SB.isGetScInfo then
    error('Blitz season info not loaded (open Boss Blitz once first)')
  end
  local build = tonumber(__SSL_RESOLVE_BUILD(LEVEL)) or 0
  if build == 0 then
    error('no formation build (set a team on any Blitz floor first)')
  end
  local lvCfg = ConfigTable.GetData('ScoreBossLevel', LEVEL)
  if lvCfg == nil then error('ScoreBossLevel ' .. LEVEL .. ' missing from tables') end
  local fl = ConfigTable.GetData('ScoreBossFloor', lvCfg.FloorId)
  local scene = fl and fl.SceneName or ''
  if type(scene) == 'string' and scene:find('^Levels/Test/') then
    error('scene ' .. scene .. ' is stripped from the client bundles (entry would hang on loading) - needs a custom AssetBundle via patch server')
  end
  -- Mirror SendEnterScoreBossApplyReq's msgCallback (PlayerScoreBossData.lua):
  -- the server apply response zeroes the run score state, which EnterScoreBossInstance
  -- alone never sets. Without this, GetTotalScore/DamageToScore/BehaviorToScore do
  -- arithmetic on nil (pause Refresh crash, stuck input, broken scoring).
  SB.CurHPLvScore = 0
  SB.HPLvScore = 0
  SB.CurHPDamage = 0
  SB.BehaviorScore = 0
  SB.BehaviorScoreCount = 0
  -- Mark this server-less test run: SendScoreBossSettleReq (installed above) will
  -- then finish the fight locally instead of waiting on a settle ack the server
  -- will reject. A real, server-authorized entry clears this flag again.
  __SSL_TESTMODE = true
  local info = 'build=' .. tostring(build)
    .. ' floor=' .. tostring(lvCfg.FloorId)
    .. ' monster=' .. tostring(lvCfg.MonsterId)
    .. ' scene=' .. tostring(fl and fl.SceneName or '?')
    .. ' prefab=' .. tostring(fl and fl.ConfigPrefabName or '?')
  SB:EnterScoreBossInstance(LEVEL, build)
  return info
end)
if ok then return 'OK ' .. tostring(res) else return 'ERR:' .. tostring(res) end
)ssl";

// Parse colon-separated dummy config from Lua and push into proxy.cpp hooks.
static void ApplyDummyStateString(const char* s) {
    if (!s) return;
    int mon = 0, tmpl = 0, skin = 0, tough = 0, hpTmpl = 0, srcGrp = 0, dummyGrp = 0, broken = 0, rec = 1;
    if (sscanf(s, "%d:%d:%d:%d:%d:%d:%d:%d:%d",
               &mon, &tmpl, &skin, &tough, &hpTmpl, &srcGrp, &dummyGrp, &broken, &rec) == 9) {
        SetDummyOverrides(mon, tmpl, skin, tough, hpTmpl, srcGrp, dummyGrp, broken, rec != 0);
    }
}

// Pull the current dummy state (model, toughness toggle, latest boss HP/toughness
// template/group) right before entering: Alt+1 can be pressed inside a pump
// interval, and the level reads the Monster/Adjust rows once it spawns monsters.
static void SyncDummyStateNow() {
    static const char* kChunk =
        "if __SSL_TB ~= nil and __SSL_TB.dummyStateStr ~= nil then return __SSL_TB.dummyStateStr() end\n"
        "return ''";
    std::string res = RunLuaDoString(kChunk, "SSLDummyState");
    if (!res.empty())
        ApplyDummyStateString(res.c_str());
}

static void RequestScoreBossTestEntry(int levelId) {
    char chunk[4096];
    snprintf(chunk, sizeof(chunk), kTestEntryChunkTemplate, levelId);
    log("[hotkey] Alt entry requested: ScoreBossLevel %d", levelId);
    SyncDummyStateNow();
    std::string full = std::string(kScoreBossSettlePatch) + chunk;
    std::string res = RunLuaDoString(full.c_str(), "SSLTestEntry");
    if (res.empty()) {
        log("[hotkey] entry %d: DoString failed (see [origin] log above)", levelId);
        return;
    }
    if (res.rfind("ERR:", 0) == 0)
        log("[hotkey] entry %d blocked: %s", levelId, res.c_str() + 4);
    else
        log("[hotkey] entry %d: %s", levelId, res.c_str());
}

// =============================================================================
//  SCOREBOSS TEST-STAGE GUI BUTTONS (Blitz formation panel)
// =============================================================================
// Clones the Deploy button (btnStartBattle, RegionBossFormationCtrl._mapNodeConfig:32)
// via the game's own instantiate().  The clone is a sibling of btnStartBattle
// under "---Team---" (goHaveTeam) and is shown/hidden the same way the natives
// are: by mirroring btnStartBattle's own active state, which Refresh() (:105)
// toggles together with the goHaveTeam/goNoneTeam localScale swap.  Both
// OnEnable and Refresh are hooked: OnEnable creates the clone, Refresh reveals
// the team UI (after the async build load / returning from team select).
// Shown only for Blitz formations (nType == RegionBossFormationType.ScoreBoss
// == 8, PanelId 43); the GameObject.Find fallback covers a formation screen that
// was already open when the patch installed. Runs on the Unity main thread only
// (WM_TIMER pump installed with the WndProc subclass, plus Hook_ModuleClearData).
static const char* kTestButtonChunk = R"lua(
if __SSL_TB == nil or __SSL_TB.v ~= 36 then
  local prevSel = (__SSL_TB ~= nil and __SSL_TB.sel) or 0
  local prevMdl = (__SSL_TB ~= nil and __SSL_TB.mdl) or 0
  local prevToughIdx = (__SSL_TB ~= nil and __SSL_TB.toughIdx) or ((__SSL_TB ~= nil and __SSL_TB.tough == true) and 2 or 0)
  local prevDrawer = (__SSL_TB ~= nil and __SSL_TB.drawerOpen == true) or false
  if __SSL_TB ~= nil and __SSL_TB.btnTough ~= nil then
    pcall(function() __SSL_TB.btnTough:SetActive(false) end)
  end
  __SSL_TB = { v = 36, patched = false, go = nil, btnCfg = nil, dd = nil, dd2 = nil, ddTough = nil,
    ctrl = nil, tplDeploy = nil, lastCtrl = 'never', sel = prevSel, mdl = prevMdl,
    toughIdx = prevToughIdx, drawerOpen = prevDrawer,
    levels = { 1, 998, 999, 12, 13 },
    labels = { 'Floor 1', 'Floor 998', 'Floor 999', 'Floor 12', 'Floor 13' },
    dummyLevel = 1, dummyTarget = 0, dummyTemplete = 0, dummyGroup = 0, latest = nil,
    toughPcts = { 0, 50, 100, 125, 150, 200, 250, 300 },
    toughLabels = { 'Off (0x)', 'Light (0.5x)', 'Low (1x)', 'Medium (1.25x)', 'Solid (1.5x)', 'High (2x)', 'Heavy (2.5x)', 'Full (3x)' },
    models = { 0, 9912101, 9912102, 5054101, 3093101, 7000101, 7200101, 1651001, 5058101 },
    modelLabels = { 'King Glopo III', 'Sherlock', 'Sherlock Small', 'Flavor Dread', 'Hazana', 'Opera Ghost: Rovina', 'Celsia Red', 'Lithe Beauty', 'Evernight Emberflies' } }
end
-- UI toolkit (__SSL_UI: clone/fit/wire buttons + dropdowns) lives in
-- ui_toolkit.cpp and is concatenated ahead of this chunk; re-alias it here.
local UI = __SSL_UI
-- =============================================================================
-- ScoreBoss test entries (Dummy button + level/model dropdowns).
-- Donor = the character EQUIPMENT panel's preset dropdown ('tc_dropdown_01',
-- CharacterInfoEx/CharEquipmentPanel.prefab): unlike the list panels' empty
-- arrow stubs it carries the full ornament (imgBg plate + imgUp/imgDown).
-- =============================================================================
__SSL_TB.enter = function()
  UI.closeDrop(__SSL_TB.dd)
  UI.closeDrop(__SSL_TB.dd2)
  UI.closeDrop(__SSL_TB.ddTough)
  local ok, res = pcall(function()
    if PlayerData == nil or PlayerData.ScoreBoss == nil then
      error('ScoreBoss data not ready (open Boss Blitz once first)')
    end
    local SB = PlayerData.ScoreBoss
    if SB.curLevel ~= nil then error('already inside a level (quit to menu first)') end
    if not SB.isGetScInfo then error('Blitz season info not loaded (open Boss Blitz once first)') end
    local lvl = __SSL_TB.selLevel()
    local build = tonumber(__SSL_RESOLVE_BUILD(lvl)) or 0
    if build == 0 then error('no formation build (set a team on any Blitz floor first)') end
    -- Mirror SendEnterScoreBossApplyReq's msgCallback (PlayerScoreBossData.lua):
    -- the server apply response zeroes the run score state, which
    -- EnterScoreBossInstance alone never sets.
    SB.CurHPLvScore = 0
    SB.HPLvScore = 0
    SB.CurHPDamage = 0
    SB.BehaviorScore = 0
    SB.BehaviorScoreCount = 0
    -- Mark this server-less test run: the settle patch finishes the fight
    -- locally instead of waiting on a settle ack the server will reject. A
    -- real, server-authorized entry clears this flag again.
    __SSL_TESTMODE = true
    SB:EnterScoreBossInstance(lvl, build)
    return 'entered Lv' .. tostring(lvl) .. ' build=' .. tostring(build)
  end)
  if ok then return 'OK ' .. tostring(res) else return 'ERR:' .. tostring(res) end
end
__SSL_TB.isBlitzFormation = function(ctrl)
  local ok, v = pcall(function() return ctrl.nType == AllEnum.RegionBossFormationType.ScoreBoss end)
  if ok then return v == true end
  return false
end
__SSL_TB.selLevel = function()
  return (__SSL_TB.levels ~= nil and __SSL_TB.levels[(__SSL_TB.sel or 0) + 1]) or 1
end
__SSL_TB.selLabel = function()
  return 'Dummy ' .. tostring(__SSL_TB.selLevel())
end
-- Hotkey preset for the Dummy target (Shift+Alt+1..5, wired in HotkeyWndProc):
-- selects without entering. Alt+1..5 alone still enters immediately.
__SSL_TB.setSel = function(i)
  local n = #(__SSL_TB.levels or { 1 })
  i = tonumber(i) or 0
  if i < 0 then i = 0 end
  if i >= n then i = n - 1 end
  __SSL_TB.sel = i
  if UI.alive(__SSL_TB.go) then UI.setText(__SSL_TB.go, __SSL_TB.selLabel()) end
  pcall(function()
    if UI.alive(__SSL_TB.dd) then
      local dd = UI.dropComp(__SSL_TB.dd)
      if dd ~= nil then dd.value = i end
    end
  end)
  pcall(function() __SSL_TB.refreshModelDD() end)
  return 'preset Lv' .. tostring((__SSL_TB.levels or {})[i + 1] or '?')
end
__SSL_TB.ddPrefabPath = 'Assets/AssetBundles/UI/CharacterInfoEx/CharEquipmentPanel.prefab'
__SSL_TB.ddNodeNames = { 'tc_dropdown_01', 'goSortDropdown' }
__SSL_TB.ddTemplate = function()
  -- Retry once after evicting: covers the case where the cached asset passes
  -- the touch test but instantiate still throws (unloaded mid-frame).
  local ok, tpl = pcall(function() return UI.loadNode(__SSL_TB.ddPrefabPath, __SSL_TB.ddNodeNames) end)
  if ok and tpl ~= nil then
    local usable = pcall(function() local _ = tpl.name end)
    if usable then return tpl end
    UI.evictNode(__SSL_TB.ddPrefabPath)
  end
  return UI.loadNode(__SSL_TB.ddPrefabPath, __SSL_TB.ddNodeNames)
end
__SSL_TB.wireButton = function(tplGo)
  local ok, res = pcall(function()
    if tplGo == nil then error('no template') end
    -- Stay in the template's own parent/anchor space: guaranteed sane placement.
    local rootTr = tplGo.transform.parent
    if rootTr == nil then error('no template parent') end
    local go = UI.alive(__SSL_TB.go) and __SSL_TB.go or UI.clone(tplGo, rootTr, 'SSL_TestBlitzBtn')
    __SSL_TB.go = go
    -- Same rect as Deploy, shifted left by its own width beside it. (Not the
    -- ATK pill: it carries an attribute renderer that overwrites the label.)
    local tRt = tplGo:GetComponent('RectTransform')
    if tRt ~= nil then
      local bw = tRt.rect.width
      if bw == nil or bw < 1 then bw = tRt.sizeDelta.x end
      UI.place(go, tplGo, tRt.anchoredPosition.x - (bw + 28), tRt.anchoredPosition.y)
    end
    UI.renameTree(go)
    UI.setText(go, __SSL_TB.selLabel())
    go.transform:SetAsLastSibling()
    UI.onClick(go, function()
      local r = __SSL_TB.enter()
      printLog('[SSL] test button: ' .. tostring(r))
    end)
    return 'wired'
  end)
  if ok then return res else return 'ERR:' .. tostring(res) end
end
__SSL_TB.wireLevelDD = function(rootTr, tplGo)
  local ok, res = pcall(function()
    local tpl = __SSL_TB.ddTemplate()
    local dd = UI.alive(__SSL_TB.dd) and __SSL_TB.dd or UI.clone(tpl, rootTr, 'SSL_LevelDropdown')
    __SSL_TB.dd = dd
    UI.renameTree(dd)
    UI.manage(dd)
    -- Float above Dummy, same anchor space.
    local dRt = UI.alive(__SSL_TB.go) and __SSL_TB.go:GetComponent('RectTransform') or nil
    if dRt ~= nil then
      UI.place(dd, tplGo, dRt.anchoredPosition.x, dRt.anchoredPosition.y + (dRt.sizeDelta.y + 10))
    end
    UI.fillDrop(dd, __SSL_TB.labels, __SSL_TB.sel or 0, function(idx)
      __SSL_TB.sel = tonumber(idx) or 0
      if UI.alive(__SSL_TB.go) then UI.setText(__SSL_TB.go, __SSL_TB.selLabel()) end
      -- Selecting closes the popup: flip the chevron now instead of waiting
      -- for the next pump, and show/hide the skin bar immediately.
      UI.setArrows(dd, false)
      pcall(function() __SSL_TB.refreshDrawer() end)
      printLog('[SSL] level pick: Lv' .. tostring(__SSL_TB.selLevel()))
    end)
    UI.flipUp(dd)
    local w = UI.fitBar(dd, __SSL_TB.go)
    UI.fitList(dd, w)
    UI.setArrows(dd, false)
    UI.subEvent()
    dd.transform:SetAsLastSibling()
    return 'real-dd'
  end)
  if ok then return res else return 'ERR:' .. tostring(res) end
end
-- Dummy MODEL dropdown (second bar, only while Floor 1 is picked): a spawned
-- monster's combat model is MonsterSkin[Monster.FAId], so picking one rewrites
-- that floor's boss row to the wooden-dummy skin (model-only: stats/AI/skills
-- untouched). The pick reaches the DLL as dummy=<monsterId>:<skinId> (see
-- dummyState); skin 0 = the row's own FAId, untouched.
__SSL_TB.modelSkin = function()
  return (__SSL_TB.models or {})[(__SSL_TB.mdl or 0) + 1] or 0
end
__SSL_TB.wantModelDD = function()
  return ((__SSL_TB.levels or {})[(__SSL_TB.sel or 0) + 1] == (__SSL_TB.dummyLevel or 1))
end
__SSL_TB.tblRow = function(name, key)
  if _G.DataTable == nil or key == nil then return nil end
  local tb = _G.DataTable[name]
  if tb == nil then return nil end
  local r = tb[key]
  if r == nil then r = tb[tostring(key)] end
  return r
end
__SSL_TB.dummyTargetId = function()
  local t = __SSL_TB.dummyTarget
  if t ~= nil and t ~= 0 then return t end
  local id = 0
  pcall(function()
    local cfg = __SSL_TB.tblRow('ScoreBossLevel', __SSL_TB.dummyLevel or 1)
    if cfg ~= nil and cfg.MonsterId ~= nil then id = tonumber(cfg.MonsterId) or 0 end
  end)
  if id ~= 0 then __SSL_TB.dummyTarget = id end
  return id
end
__SSL_TB.dummyMeta = function()
  local mon = __SSL_TB.dummyTargetId()
  if mon == 0 then return 6310010, 6310010, 1001 end
  local tmpl = tonumber(__SSL_TB.dummyTemplete) or 0
  local grp = tonumber(__SSL_TB.dummyGroup) or 0
  if tmpl == 0 then
    pcall(function()
      local m = __SSL_TB.tblRow('Monster', mon)
      if m ~= nil then tmpl = tonumber(m.Templete) or 0 end
    end)
    if tmpl ~= 0 then __SSL_TB.dummyTemplete = tmpl end
  end
  if grp == 0 then
    pcall(function()
      local mc = __SSL_TB.tblRow('MonsterAttributeContact', mon)
      if mc ~= nil then grp = tonumber(mc.GroupId) or 0 end
    end)
    if grp ~= 0 then __SSL_TB.dummyGroup = grp end
  end
  return mon, (tmpl ~= 0 and tmpl or mon), (grp ~= 0 and grp or 1001)
end
-- Resolve HP/Toughness template + modify group from the latest Boss Blitz season
-- in DataTable.ScoreBossControl so future game seasons are picked up automatically.
-- Falls back to Season 14 (Lv 30, Monster 6310290: tmpl 9078, grp 1021, 10 s broken).
__SSL_TB.latestBossStats = function()
  if __SSL_TB.latest ~= nil then return __SSL_TB.latest end
  local bestId, best = -1, nil
  pcall(function()
    local scTbl = _G.DataTable ~= nil and _G.DataTable.ScoreBossControl or nil
    if scTbl == nil then return end
    local function visit(c)
      if type(c) ~= 'table' then return end
      local cid = tonumber(c.Id) or -1
      if cid <= bestId or type(c.LevelGroup) ~= 'table' then return end
      for _, lid in ipairs(c.LevelGroup) do
        local lv = __SSL_TB.tblRow('ScoreBossLevel', lid)
        local mid = lv ~= nil and tonumber(lv.MonsterId) or 0
        local m = mid ~= 0 and __SSL_TB.tblRow('Monster', mid) or nil
        local adj = m ~= nil and __SSL_TB.tblRow('MonsterValueTempleteAdjust', m.Templete) or nil
        local mc = mid ~= 0 and __SSL_TB.tblRow('MonsterAttributeContact', mid) or nil
        local tid = adj ~= nil and tonumber(adj.TemplateId) or 0
        local gid = mc ~= nil and tonumber(mc.GroupId) or 0
        local vrow = tid ~= 0 and __SSL_TB.tblRow('MonsterValueTemplete', tid * 1000 + 11) or nil
        local tough = vrow ~= nil and tonumber(vrow.Toughness) or 0
        if tid ~= 0 and gid ~= 0 and tough > 0 then
          bestId = cid
          best = {
            hpTmpl = tid,
            srcGrp = gid,
            brokenTime = (tonumber(m.ToughnessBrokenTime) or 0) > 0 and tonumber(m.ToughnessBrokenTime) or 100000,
            canRecover = (m.IsToughnessRecorver ~= false)
          }
          break
        end
      end
    end
    if type(ForEachTableLine) == 'function' then
      ForEachTableLine(scTbl, visit)
    else
      for _, c in pairs(scTbl) do visit(c) end
    end
  end)
  if best ~= nil then
    __SSL_TB.latest = best
    return best
  end
  return { hpTmpl = 9078, srcGrp = 1021, brokenTime = 100000, canRecover = true }
end
__SSL_TB.toughPct = function()
  local list = __SSL_TB.toughPcts
  if type(list) ~= 'table' then return 0 end
  return tonumber(list[(__SSL_TB.toughIdx or 0) + 1]) or 0
end
__SSL_TB.dummyStateStr = function()
  local mon, tmpl, dgrp = __SSL_TB.dummyMeta()
  local skin = __SSL_TB.modelSkin()
  local tough = __SSL_TB.toughPct()
  local lat = __SSL_TB.latestBossStats()
  return tostring(mon) .. ':' .. tostring(tmpl) .. ':' .. tostring(skin) .. ':' .. tostring(tough)
    .. ':' .. tostring(lat.hpTmpl) .. ':' .. tostring(lat.srcGrp) .. ':' .. tostring(dgrp)
    .. ':' .. tostring(lat.brokenTime) .. ':' .. tostring(lat.canRecover and 1 or 0)
end
__SSL_TB.setDropCaption = function(ddGo, prefix, label)
  if not UI.alive(ddGo) then return end
  pcall(function()
    local dd = UI.dropComp(ddGo)
    if dd ~= nil and dd.captionText ~= nil then
      local want = prefix .. tostring(label or '')
      if dd.captionText.text ~= want then dd.captionText.text = want end
      dd.captionText.enableAutoSizing = true
      dd.captionText.fontSizeMin = 14
    end
  end)
end
__SSL_TB.wireConfigBtn = function(tplGo)
  local ok, res = pcall(function()
    if tplGo == nil then error('no template') end
    local rootTr = tplGo.transform.parent
    if rootTr == nil then error('no template parent') end
    local go = UI.alive(__SSL_TB.btnCfg) and __SSL_TB.btnCfg or UI.clone(tplGo, rootTr, 'SSL_ConfigBtn')
    __SSL_TB.btnCfg = go
    local tRt = tplGo:GetComponent('RectTransform')
    local dRt = UI.alive(__SSL_TB.go) and __SSL_TB.go:GetComponent('RectTransform') or nil
    if tRt ~= nil then
      local bw = tRt.rect.width
      if bw == nil or bw < 1 then bw = tRt.sizeDelta.x end
      local baseX = (dRt ~= nil) and dRt.anchoredPosition.x or (tRt.anchoredPosition.x - (bw + 28))
      local baseY = (dRt ~= nil) and dRt.anchoredPosition.y or tRt.anchoredPosition.y
      UI.place(go, tplGo, baseX - (bw + 28), baseY)
    end
    UI.renameTree(go)
    UI.setText(go, __SSL_TB.drawerOpen and 'Close' or 'Config')
    go.transform:SetAsLastSibling()
    UI.onClick(go, function()
      __SSL_TB.drawerOpen = not (__SSL_TB.drawerOpen == true)
      UI.setText(go, __SSL_TB.drawerOpen and 'Close' or 'Config')
      __SSL_TB.refreshDrawer()
    end)
    return 'cfg-btn'
  end)
  if ok then return res else return 'ERR:' .. tostring(res) end
end
__SSL_TB.wireToughDD = function(rootTr, tplGo)
  local ok, res = pcall(function()
    local tpl = __SSL_TB.ddTemplate()
    local dd = UI.alive(__SSL_TB.ddTough) and __SSL_TB.ddTough or UI.clone(tpl, rootTr, 'SSL_ToughDropdown')
    __SSL_TB.ddTough = dd
    UI.renameTree(dd)
    UI.manage(dd)
    local cRt = UI.alive(__SSL_TB.btnCfg) and __SSL_TB.btnCfg:GetComponent('RectTransform') or nil
    if cRt ~= nil then
      local bh = cRt.rect.height
      if bh == nil or bh < 1 then bh = cRt.sizeDelta.y end
      UI.place(dd, tplGo, cRt.anchoredPosition.x, cRt.anchoredPosition.y + (bh + 10))
    end
    UI.fillDrop(dd, __SSL_TB.toughLabels, __SSL_TB.toughIdx or 0, function(idx)
      __SSL_TB.toughIdx = tonumber(idx) or 0
      UI.setArrows(dd, false)
      local lbl = (__SSL_TB.toughLabels or {})[(__SSL_TB.toughIdx or 0) + 1] or '?'
      __SSL_TB.setDropCaption(dd, 'Tough: ', lbl)
      printLog('[SSL] dummy toughness: ' .. tostring(lbl) .. ' (' .. tostring(__SSL_TB.toughPct()) .. '%)')
    end)
    UI.flipUp(dd)
    local w = UI.fitBar(dd, __SSL_TB.go)
    UI.fitList(dd, w)
    UI.setArrows(dd, false)
    local curLbl = (__SSL_TB.toughLabels or {})[(__SSL_TB.toughIdx or 0) + 1] or '?'
    __SSL_TB.setDropCaption(dd, 'Tough: ', curLbl)
    dd.transform:SetAsLastSibling()
    return 'tough-dd'
  end)
  if ok then return res else return 'ERR:' .. tostring(res) end
end
__SSL_TB.wireModelDD = function(rootTr, tplGo)
  local ok, res = pcall(function()
    local tpl = __SSL_TB.ddTemplate()
    local dd = UI.alive(__SSL_TB.dd2) and __SSL_TB.dd2 or UI.clone(tpl, rootTr, 'SSL_ModelDropdown')
    __SSL_TB.dd2 = dd
    UI.renameTree(dd)
    UI.manage(dd)
    local dRt = UI.alive(__SSL_TB.go) and __SSL_TB.go:GetComponent('RectTransform') or nil
    local lRt = UI.alive(__SSL_TB.dd) and __SSL_TB.dd:GetComponent('RectTransform') or nil
    if dRt ~= nil then
      -- Stacked above the level bar (both 72 tall after the fit, 10 px gap).
      local baseY = dRt.anchoredPosition.y + (dRt.sizeDelta.y + 10)
      if lRt ~= nil then baseY = lRt.anchoredPosition.y + 36 + 10 + 36 end
      UI.place(dd, tplGo, dRt.anchoredPosition.x, baseY)
    end
    UI.fillDrop(dd, __SSL_TB.modelLabels, __SSL_TB.mdl or 0, function(idx)
      __SSL_TB.mdl = tonumber(idx) or 0
      UI.setArrows(dd, false)
      local lbl = (__SSL_TB.modelLabels or {})[(__SSL_TB.mdl or 0) + 1] or '?'
      printLog('[SSL] dummy model: ' .. tostring(lbl) .. ' (' .. tostring(__SSL_TB.modelSkin()) .. ')')
    end)
    UI.flipUp(dd)
    local w = UI.fitBar(dd, __SSL_TB.go)
    UI.fitList(dd, w)
    UI.setArrows(dd, false)
    dd.transform:SetAsLastSibling()
    return 'model-dd'
  end)
  if ok then return res else return 'ERR:' .. tostring(res) end
end
-- Show/hide the collapsible Dummy settings drawer (Floor / Model / Toughness)
-- stacked cleanly above the Dummy button (never overlapping BuildDetail).
__SSL_TB.closeDrawerDrops = function()
  UI.closeDrop(__SSL_TB.dd)
  UI.closeDrop(__SSL_TB.dd2)
  UI.closeDrop(__SSL_TB.ddTough)
  if UI.alive(__SSL_TB.dd) then __SSL_TB.dd:SetActive(false) end
  if UI.alive(__SSL_TB.dd2) then __SSL_TB.dd2:SetActive(false) end
  if UI.alive(__SSL_TB.ddTough) then __SSL_TB.ddTough:SetActive(false) end
end
__SSL_TB.refreshDrawer = function()
  local tpl = __SSL_TB.tplDeploy
  if not (__SSL_TB.drawerOpen == true) or tpl == nil then
    __SSL_TB.closeDrawerDrops()
    return
  end
  local parentTr = tpl.transform.parent
  local listRes = __SSL_TB.wireLevelDD(parentTr, tpl)
  if tostring(listRes):sub(1, 3) == 'ERR' then
    __SSL_TB.closeDrawerDrops()
    return
  end
  if UI.alive(__SSL_TB.dd) then __SSL_TB.dd:SetActive(true) end
  local wantModel = false
  pcall(function() wantModel = __SSL_TB.wantModelDD() end)
  if wantModel then
    pcall(function() __SSL_TB.wireModelDD(parentTr, tpl) end)
    if UI.alive(__SSL_TB.dd2) then
      __SSL_TB.dd2:SetActive(true)
      __SSL_TB.dd2.transform:SetAsLastSibling()
    end
  else
    if UI.alive(__SSL_TB.dd2) then
      UI.closeDrop(__SSL_TB.dd2)
      __SSL_TB.dd2:SetActive(false)
    end
  end
  pcall(function() __SSL_TB.wireToughDD(parentTr, tpl) end)
  if UI.alive(__SSL_TB.ddTough) then
    __SSL_TB.ddTough:SetActive(true)
    __SSL_TB.ddTough.transform:SetAsLastSibling()
  end
  if UI.alive(__SSL_TB.dd2) and wantModel then __SSL_TB.dd2.transform:SetAsLastSibling() end
  if UI.alive(__SSL_TB.dd) then __SSL_TB.dd.transform:SetAsLastSibling() end
end
-- Single place that (re)creates the clones and mirrors Deploy's visibility.
-- Called from OnEnable (panel open), Refresh (team added/loaded), and the pump.
__SSL_TB.sync = function(ctrl)
  if ctrl == nil or ctrl._mapNode == nil or ctrl._mapNode.btnStartBattle == nil then
    return 'ERR:no ctrl/btnStartBattle'
  end
  __SSL_TB.ctrl = ctrl
  if not __SSL_TB.isBlitzFormation(ctrl) then
    -- Other formation modes reuse this ctrl class; never show our clones there.
    -- Close popups BEFORE deactivating or their click-eaters orphan.
    __SSL_TB.closeDrawerDrops()
    if UI.alive(__SSL_TB.go) then __SSL_TB.go:SetActive(false) end
    if UI.alive(__SSL_TB.btnCfg) then __SSL_TB.btnCfg:SetActive(false) end
    return 'nonblitz'
  end
  local tplGo = ctrl._mapNode.btnStartBattle.gameObject
  __SSL_TB.tplDeploy = tplGo
  if not UI.alive(__SSL_TB.go) then
    local r = __SSL_TB.wireButton(tplGo)
    if tostring(r):sub(1, 3) == 'ERR' then return r end
  end
  if not UI.alive(__SSL_TB.btnCfg) then
    __SSL_TB.wireConfigBtn(tplGo)
  end
  local show = false
  pcall(function() show = tplGo.activeSelf == true end)
  if UI.alive(__SSL_TB.go) then
    __SSL_TB.go:SetActive(show)
    -- Re-assert the label on every pump while shown: belt-and-braces against
    -- any component that re-localizes on enable.
    if show then UI.setText(__SSL_TB.go, __SSL_TB.selLabel()) end
  end
  if UI.alive(__SSL_TB.btnCfg) then
    __SSL_TB.btnCfg:SetActive(show)
    if show then UI.setText(__SSL_TB.btnCfg, __SSL_TB.drawerOpen and 'Close' or 'Config') end
  end
  if show and __SSL_TB.drawerOpen then
    __SSL_TB.refreshDrawer()
    UI.pollDrop(__SSL_TB.dd)
    UI.pollDrop(__SSL_TB.dd2)
    UI.pollDrop(__SSL_TB.ddTough)
  else
    __SSL_TB.closeDrawerDrops()
  end
  return (show and 'shown' or 'hidden') .. (__SSL_TB.drawerOpen and ' drawer' or '')
end
if not __SSL_TB.patched then
  pcall(function()
    local cls = require('Game.UI.RegionBossFormationEx.RegionBossFormationCtrl')
    local oldOn = cls.OnEnable
    if oldOn ~= nil then
      cls.OnEnable = function(self, ...)
        oldOn(self, ...)
        local okc, rc = pcall(function() return __SSL_TB.sync(self) end)
        __SSL_TB.lastCtrl = tostring(okc) .. ':' .. tostring(rc)
      end
    end
    local oldRf = cls.Refresh
    if oldRf ~= nil then
      cls.Refresh = function(self, ...)
        oldRf(self, ...)
        pcall(function() return __SSL_TB.sync(self) end)
      end
    end
    __SSL_TB.patched = true
  end)
end
local open = false
pcall(function() open = PanelManager.CheckPanelOpen(PanelId.RegionBossFormation) == true end)
local wired = 'nopanel'
if open then
  if __SSL_TB.ctrl ~= nil then
    local okc, rc = pcall(function() return __SSL_TB.sync(__SSL_TB.ctrl) end)
    wired = okc and tostring(rc) or ('ERR:' .. tostring(rc))
  else
    -- Panel opened before the patch installed: bootstrap off the live template
    -- (Find skips inactive objects, so this only fires once a team exists).
    pcall(function()
      local d = CS.UnityEngine.GameObject.Find('btnStartBattle')
      if d ~= nil then
        __SSL_TB.tplDeploy = d
        wired = 'boot:' .. tostring(__SSL_TB.wireButton(d))
      else
        wired = 'noTemplate'
      end
    end)
  end
end
-- True only while actively inside a server-less Dummy ScoreBoss run.
__SSL_TB.inDummyBattle = function()
  if __SSL_TESTMODE ~= true then return false end
  local ok, inLv = pcall(function()
    return PlayerData ~= nil and PlayerData.ScoreBoss ~= nil and PlayerData.ScoreBoss.curLevel ~= nil
  end)
  return ok and inLv == true
end
-- Instantly break the boss(es) in the current Dummy fight (triggered via C hotkey).
-- Works both with Toughness ON (sets toughness = 0 -> native break + recover)
-- and Toughness OFF (sets 10s brokenTime and pulses TOUGHNESS_MAX 0->1->0 via
-- AttributeList.ChangeValue(42, 3, +/-1) so OnAttributeValueChanged ->
-- CheckToughnessBroken triggers the real break while keeping the bar hidden).
__SSL_TB.breakBoss = function()
  if not __SSL_TB.inDummyBattle() then return 'ERR:not in dummy battle' end
  local ok, res = pcall(function()
    local list = CS.AdventureModuleHelper.GetCurrentMonsters()
    if list == nil or list.Count == 0 then return 'no monsters' end
    local lat = __SSL_TB.latestBossStats()
    local bt = (lat ~= nil and tonumber(lat.brokenTime)) or 100000
    if bt <= 0 then bt = 100000 end
    local brokenCnt = 0
    for i = 0, list.Count - 1 do
      local eid = list[i]
      local info = CS.AdventureModuleHelper.GetEntityToughnessInfo(eid)
      if info ~= nil and info.IsInit then
        -- If already broken, reset via InitComponent() so Break can be spammed
        -- (re-triggers hurt anim, shatter FX, break event, and resets duration).
        if info.isToughnessBroken then
          info:InitComponent()
        end
        local rawBt = 0
        pcall(function() rawBt = tonumber(info.toughnessBrokenTime._serializedValue) or 0 end)
        if rawBt <= 0 then
          local okFp = pcall(function() info.toughnessBrokenTime = CS.TrueSync.FP.FromMyriad(bt) end)
          if not okFp then pcall(function() info.toughnessBrokenTime = CS.TrueSync.FP.Ten end) end
        end
        if info.toughnessMax > 0 and info.toughness > 0 then
          info.toughness = 0
        else
          local actor = info.Entity
          local al = actor ~= nil and actor.attributeList or nil
          if al ~= nil then
            local FDP = CS.TrueSync.FDP
            local ok1 = pcall(function() al:ChangeValue(42, 3, FDP.FromLong(1)) end)
            if ok1 or info.toughnessMax > 0 then
              pcall(function() al:ChangeValue(42, 3, FDP.FromLong(-1)) end)
            end
          end
        end
        if info.isToughnessBroken then brokenCnt = brokenCnt + 1 end
      end
    end
    if brokenCnt > 0 then return 'broken=' .. tostring(brokenCnt) end
    return 'no breakable monster'
  end)
  if ok then return 'OK ' .. tostring(res) else return 'ERR:' .. tostring(res) end
end
local vis = 'hidden'
pcall(function()
  if UI.alive(__SSL_TB.go) then vis = __SSL_TB.go.activeSelf and 'shown' or 'hidden' end
end)
local selinfo = tostring(__SSL_TB.selLevel())
local dstate = '6310010:6310010:0:0:9078:1021:1001:100000:1'
pcall(function() dstate = __SSL_TB.dummyStateStr() end)
return 'OK patched=' .. tostring(__SSL_TB.patched) .. ' wired=' .. tostring(wired) .. ' vis=' .. tostring(vis) .. ' sel=' .. selinfo .. ' onenable=' .. tostring(__SSL_TB.lastCtrl) .. ' settle=' .. tostring(__SSL_SETTLEPATCH) .. ' dummy=' .. tostring(dstate)
)lua";

// The chunk reports dummy config as
// 'dummy=<mon>:<tmpl>:<skin>:<tough>:<hpTmpl>:<srcGrp>:<dummyGrp>:<broken>:<rec>'.
// Push it into proxy.cpp's GDC hooks.
static void PushDummyStateFromResult(const std::string& res) {
    size_t pos = res.find(" dummy=");
    if (pos == std::string::npos) return;
    ApplyDummyStateString(res.c_str() + pos + 7);
}

void EnsureScoreBossTestButton() {
    static std::atomic<int64_t> nextMs{0};
    int64_t now = (int64_t)GetTickCount64();
    if (now < nextMs.load(std::memory_order_relaxed)) return;
    // 0.5 Hz is plenty for a lobby button; poke ~3x faster while the formation
    // panel is up (the only place the dummy controls can change) so a model or
    // toughness pick is in place before the level spawns its monsters.
    nextMs.store(now + 2000, std::memory_order_relaxed);
    std::string full = std::string(kScoreBossSettlePatch) + InfinityTowerOpenPatch() + SslUiToolkitChunk() + kTestButtonChunk;
    std::string res = RunLuaDoString(full.c_str(), "SSLTestBtn");
    if (res.empty()) return;   // failure already logged by RunLuaDoString ([origin] line)
    if (res.find(" vis=shown") != std::string::npos)
        nextMs.store(now + 450, std::memory_order_relaxed);
    PushDummyStateFromResult(res);
    static std::string last;
    if (res != last) {
        last = res;
        log("[hotkey] test button: %s", res.c_str());
    }
}

// =============================================================================
//  Alt+1..5 ScoreBoss test-stage hotkeys (WndProc subclass)
//  The subclass proc runs on the Unity main thread (game message pump), so the
//  xLua DoString in RequestScoreBossTestEntry is safe to call synchronously.
//  Alt+1 = Lv 1 (Roguelike_2_MiniBoss_005 DaWuGui test), Alt+2/3 = Lv 998/999
//  (BossRush arenas, no-mechanic variants), Alt+4/5 = Lv 12/13
//  (Roguelike_2_MiniBoss_005; the BingXiangGuai "Test" prefabs ship inside
//  roguelike_2_miniboss_005*.unity3d).
//  Shift+Alt+1..5 only presets the Dummy button target (no entry).
// =============================================================================
static const int32_t kTestLevelByHotkey[5] = { 1, 998, 999, 12, 13 };
static HWND g_GameWnd = nullptr;
static WNDPROC g_OrigWndProc = nullptr;
// Main-thread pump for the Blitz test button: WM_TIMER is delivered to the
// window's owning thread (Unity's main thread), so the xLua DoString inside
// EnsureScoreBossTestButton runs in the only context where Lua VM re-entry is
// safe.  A room-transition-driven build would miss a player who just stands on
// the formation screen.
static constexpr UINT_PTR kButtonTimerId = 0x5153B001;
// Fires faster than the chunk's own fast throttle (700 ms while the formation
// panel is up): the timer is what actually delivers the pump, so a slower
// timer here would cap the whole UI at its own rate.
static constexpr UINT kButtonTimerMs = 500;

static LRESULT CALLBACK HotkeyWndProc(HWND hWnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_TIMER && wParam == kButtonTimerId) {
        EnsureScoreBossTestButton();
        return 0;
    }
    if ((msg == WM_SYSKEYDOWN || msg == WM_KEYDOWN) && !(lParam & 0x40000000)) {
        bool alt = (msg == WM_SYSKEYDOWN) || (GetKeyState(VK_MENU) < 0);
        if (!alt && !(GetKeyState(VK_CONTROL) < 0) && wParam == 'C') {
            std::string res = RunLuaDoString(
                "if __SSL_TB ~= nil and __SSL_TB.inDummyBattle ~= nil and __SSL_TB.inDummyBattle() then return __SSL_TB.breakBoss() end return ''",
                "SSLBreakBoss");
            if (!res.empty()) {
                log("[hotkey] C break boss: %s", res.c_str());
                return 0;
            }
        }
        if (alt && wParam >= '1' && wParam <= '5') {
            int idx = (int)(wParam - '1');
            // Shift+Alt+1..5: preset the Dummy button's target without
            // entering (main-thread Lua is safe here). Alt+1..5 alone enters
            // immediately, as before.
            if (GetKeyState(VK_SHIFT) < 0) {
                char chunk[128];
                snprintf(chunk, sizeof(chunk), "return __SSL_TB.setSel(%d)", idx);
                std::string res = RunLuaDoString(chunk, "SSLPreset");
                log("[hotkey] preset Dummy target: %s", res.empty() ? "(lua busy)" : res.c_str());
            } else {
                RequestScoreBossTestEntry(kTestLevelByHotkey[idx]);
            }
            return 0;
        }
    }
    return CallWindowProcA(g_OrigWndProc, hWnd, msg, wParam, lParam);
}

struct GameWindowPick { HWND unity = nullptr; HWND visible = nullptr; HWND any = nullptr; int n = 0; };

static BOOL CALLBACK FindGameWindowCb(HWND hWnd, LPARAM lParam) {
    // Collect candidates; ranking happens in InstallHotkeys. Logs the first
    // few so a "not found" report shows what WAS visible.
    GameWindowPick* c = reinterpret_cast<GameWindowPick*>(lParam);
    DWORD wpid = 0;
    GetWindowThreadProcessId(hWnd, &wpid);
    if (wpid != GetCurrentProcessId() || !IsWindowVisible(hWnd)) return TRUE;
    char cls[64] = {0};
    GetClassNameA(hWnd, cls, (int)sizeof(cls) - 1);
    if (c->n < 5) {
        char title[128] = {0};
        GetWindowTextA(hWnd, title, (int)sizeof(title) - 1);
        log("[hotkey] window candidate: class='%s' title='%.100s' hwnd=0x%p", cls, title, hWnd);
    }
    c->n++;
    if (!c->any) c->any = hWnd;
    if (strcmp(cls, "UnityWndClass") == 0) { if (!c->unity) c->unity = hWnd; }
    else if (GetWindow(hWnd, GW_OWNER) == nullptr) { if (!c->visible) c->visible = hWnd; }
    return TRUE;
}

static std::atomic<bool> g_HotkeysArmed{false};
static std::atomic<bool> g_HotkeyStop{false};

bool InstallHotkeys() {
    if (g_HotkeysArmed.load(std::memory_order_relaxed)) return true;
    GameWindowPick pick{};
    EnumWindows(FindGameWindowCb, reinterpret_cast<LPARAM>(&pick));
    HWND wnd = pick.unity ? pick.unity : (pick.visible ? pick.visible : pick.any);
    if (!wnd) return false;
    WNDPROC orig = (WNDPROC)(intptr_t)SetWindowLongPtrA(wnd, GWLP_WNDPROC, (LONG_PTR)HotkeyWndProc);
    if (!orig) { log("[hotkey] subclass failed (%lu); Alt+1..5 disabled", (unsigned long)GetLastError()); return false; }
    g_GameWnd = wnd;
    g_OrigWndProc = orig;
    g_HotkeysArmed.store(true, std::memory_order_relaxed);
    SetTimer(wnd, kButtonTimerId, kButtonTimerMs, nullptr);
    log("[hotkey] Alt+1..5 armed on hwnd=0x%p (1/998/999/12/13 enter; Shift+Alt+1..5 presets Dummy target); use from Blitz lobby, scores won't save", wnd);
    return true;
}

// The DLL loads at process start (winhttp proxy) before Unity creates its
// window, so a one-shot lookup in InitThread finds nothing. Retry in the
// background until the window appears; also re-arms if Unity recreates it
// (e.g. display changes).
static DWORD WINAPI HotkeyRetryThread(LPVOID) {
    for (int i = 0; i < 150 && !g_HotkeyStop.load(std::memory_order_relaxed); ++i) {
        if (!g_HotkeysArmed.load(std::memory_order_relaxed)) {
            InstallHotkeys();
        } else if (!IsWindow(g_GameWnd)) {
            log("[hotkey] game window gone; re-arming Alt+1..5");
            g_GameWnd = nullptr;
            g_OrigWndProc = nullptr;
            g_HotkeysArmed.store(false, std::memory_order_relaxed);
        }
        Sleep(2000);
    }
    return 0;
}

void StartHotkeyRetry() {
    HANDLE h = CreateThread(nullptr, 0, HotkeyRetryThread, nullptr, 0, nullptr);
    if (h) CloseHandle(h);
}

void RemoveHotkeys() {
    g_HotkeyStop.store(true, std::memory_order_relaxed);
    if (g_GameWnd && g_OrigWndProc) {
        KillTimer(g_GameWnd, kButtonTimerId);
        SetWindowLongPtrA(g_GameWnd, GWLP_WNDPROC, (LONG_PTR)g_OrigWndProc);
        g_GameWnd = nullptr;
        g_OrigWndProc = nullptr;
    }
    g_HotkeysArmed.store(false, std::memory_order_relaxed);
}
