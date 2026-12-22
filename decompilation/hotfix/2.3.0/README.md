# 2.3.0

Game version `2.3.0` (`prefs.dat` `LOCAL_GAME_VERSION 2.3.0`, `LOCAL_CLIENT_VERSION 2.0.0`, `LOCAL_SERVER_RESOURCE_VERSION 155`, `LOCAL_BIN_DIFF_PATCH_RESOURCE_VERSION 14`, Steam install). Mirrors `2.2.0/`.

## Inputs

- `Hotfix.dll` - `Persistent_Store/Scripts/Hotfix.dll`, md5 `c73e23f78a55b7c585a562c35bf25a59`, 18366256 B, mtime 2026-12-21 19:44:42 +0100. Differs from 2.2.0 (`f170207d1919df5598c8ff6303fedb83`, 17963224 B) → **new build**, `$RES_VER:2612211942`, `$CLIENT_VER:2.0.0`, `$GAME_VER:2.3.0`.
- `Hotfix.dec.dll` - `scripts/cdph_dump.py --opstable scripts/opstable.json` (opstable md5 `2fb2f276962761906f500d3c28d834e0`, 10413 B), `CDPH version 1, key check OK` (same opcode table, no re-extract). md5 `7a8f7953dbbc21ef8a86434b25814410`, 18366256 B.
- `Hotfix.decompiled.cs` - `ilspycmd` 10.1.1.8388 (`ICSharpCode.Decompiler` 10.1.1.8388), md5 `46b5868feade02ceabc882273f3a2297`, 33255824 B / 1197123 lines, 4 residual `Unknown result type` warnings (unchanged, lines 731696–731697 and 732335–732336).
- Reference stubs: `decompilation/versions/2.0.0/dumper/DummyDll` (via `decompilation/il2cppDumper_out`). `LOCAL_CLIENT_VERSION` stayed `2.0.0` and `Unknown result type` stayed at 4, so no new `decompilation/versions/` folder was created. Note that the Steam install's `GameAssembly.dll` (md5 `7e41750be75b21e5fcd445183035ff41`, 126520832 B, mtime 2026-12-08 10:53:48 +0100; +1024 B vs 2.0.0 `be9c5f631fadbadf14a524c0a4aec4c2`) and `global-metadata.dat` (md5 `4dca3ecaf3b04454f735860548c817e6`, 28705408 B; decrypted md5 `99243b853b294b4c1caf9060bd072b5c`, 28705072 B vs 2.0.0 `5dc1cb4067cf9a557de59ef1f0fe8858`, 28704332 B, +740 B with 39 header uint32 offset diffs starting at byte 20) differ slightly from the archived 2.0.0 non-Steam binary.

## Counts

`TypeDef` rows **15510** (+299 vs 2.2.0, row size 22), method bodies **93368** (+2119 vs 2.2.0), 7 namespaces added / 0 removed (436 → 443).

Diff vs `2.2.0/Hotfix.decompiled.cs`: **1925 hunks, +77392 / −47996 lines**, 1140 changed types across 41 namespaces (bulk is `UnitySourceGeneratedAssemblyMonoScriptTypes_v1` at +46180 / −44359 lines, plus `Nova.Hotfix` +12405 / −1823 and `HotfixDataController` +1694 / −1).

## Combat-relevant

- **New playable character `AIScript.Character._15201` (unreleased — missing from `Character.json`)** (18 types, 2044 lines): `ActionScript`, `ActionScript_MainControl`, `ActionScript_Support`, `CommonHelper_15201`, `Config`, `Config_MainControl`, `Config_Support`, `ParallelScript`, `ParallelScript_MainControl`, `ParallelScript_Support`, `SkillScript_CatPunch_Support`, `SkillScript_Dodge`, `SkillScript_IdleAnim_Support`, `SkillScript_NormalAttack`, `SkillScript_Rush`, `SkillScript_Skill_MainControl`, `SkillScript_Skill_Support`, `SkillScript_Ultra`.
- **New playable character `AIScript.Character._16301` (unreleased — missing from `Character.json`)** (17 types, 1165 lines): Water kit (`WaterMarkUtil`, `WaterMark1`–`WaterMark5`, `WaterElementTriggerType2`), FSM (`Action`, `fsmStatus`, `IState`, `IdleState`, `NormalAttackState`, `SkillState`), `Config`, `ParallelScript`, `ParallelScript_MainControl`, `ParallelScript_Support`, `SkillScript_Dodge`/`NormalAttack`/`Rush`/`Skill`/`Support`/`Ultra`. Plus new summon namespace **`AIScript.Character._16301.Summoned.Hunter` (unreleased)** (9 types, 210 lines): `Action_Hunter`, `IState`, `Parallel_Hunter`, `SkillState`, `Skill_Attack_Hunter`, `Skill_Death_Hunter`, `Skill_Spawn_Hunter`, `Spawn_Hunter`, `fsmStatus`.
- **Major update to `AIScript.Character._13801` (unreleased — missing from `Character.json`)** (+1304 / −86 lines, 11 new types): `ActionScript_CombatUAV_Support`, `ActionScript_CommandUAV_Support`, `ParallelScript_CombatUAV_Support`, `ParallelScript_CommandUAV_Support`, `SkillScript_Death_CombatUAV_Support`, `SkillScript_Death_CommandUAV_Support`, `SkillScript_Skill_CombatUAV_Support`, `SkillScript_Skill_CommandUAV_Support`, `SkillScript_Spawn_CombatUAV_Support`, `SkillScript_Spawn_CommandUAV_Support`, `SkillScript_ThrowPillow_Support`; placeholder `AddBuff(0, ...)` / `""` event strings wired to real IDs (`5031`, `13843011`, `13841011`, `"NA_Shoot"`, `"NA_DoubleShoot"`, `"138_FireDone"`, `13803011`).
- **Other modified character namespaces (all released — present in `Character.json`)**:
  - `AIScript.Character._16601`: +552 / −185 lines (737 total; penguin show/hide combo events `166_ShowPenguin`/`166_HidePenguin`, `cakeBuffDelay = 2f`, new hit tags `hitTag_FlyShark_P5`, `hitTag_MainSkill_P6`/`P10`, `hitTag_Ultra_P8`, `ParallelScript_MainControl` +186 / −68, `ResetNormalPharse` removed).
  - `AIScript.Character._11001`: +47 / −3 lines (`cd_03` 5 → 4, `darkBuff_tag = "DarkAnZhuo"` check on perk `511005`, new perk `511011` `RecoverEnergy_11()`).
  - `AIScript.Character._12101`: +4 / −20 lines (perk `512130` checks `damageType == NORMAL` instead of `skillSlotType == NORMAL`; `_faceMain` guard and `OnInterrupt` removed in support skill).
  - `AIScript.Character._16101`: +12 / −8 lines (`flag5` gates `hitTag_Ultra` on `GetPerk(516132)`, perk `516131` `buff_31` moved into `OnGetBuff` checking `EarthMark1`).
  - `AIScript.Character._15501`: +9 / −9 lines (`OnTriggerMasked` now takes `IList<int> hitDamageTag`, perk `perkId_7` gated on `hitTag_LW`/`hitTag_BW`, perks `515526`/`515531` tag checks simplified).
  - `AIScript.Character._13701`: +1 / −1 line (`_attackCount` clamp upper bound `Count` → `Count - 1`).
- **New discs (`AIScript.Disc`)**: `Disc_214072`, `Disc_214073` (+272 / −0 lines).
- **New / updated monsters, activity, Soldier & level scripts**:
  - New `AIScript.Monster.Activity.Vampire` (6 types, +664 lines): `Skill_Dark_Wave`, `Skill_Earth_1_Throw`, `Skill_Fire_3m_Explode`, `Skill_Light_Lightning`, `Skill_Water_3_Shoot`, `Skill_Wind_Cyclone`.
  - New `AIScript.Monster._32131DaoCaoRen` (1 type, +155 lines): `Skill_Attack_DaoCaoRen_Trap`.
  - New `AIScript.Soldier.SoldierEquipment` (35 types, +2051 lines): `SoldierEquipmentBase`, `SoldierEquipment_2101`–`2104`, `2201`–`2204`, `2301`–`2304`, `2401`–`2404`, `2501`–`2504`, `2601`–`2604`, `3001`–`3010`.
  - New `AIScript.Soldier.SoldierSpecialItem` (2 types, +235 lines): `SoldierSpecialItemBase`, `SoldierSpecialItem_6202`.
  - Updated `AIScript.Soldier.SoldierPartner` (+1440 / −805) and `AIScript.Soldier.SoldierPlayerPassive` (+423 / −72).
  - Updated `AIScript.Monster._72001ShuangZiQi` (+225 / −189), `_Boss._Fire._50251ShanDianLieQuan` (+310 / −8, added `MiniBoss_Fire_Action_Lv2_TraceHunt`), `_FanRong_Water._10012FanRongZhiShiTi` (+274 / −0, added `FanRong_Water_Action_Lv2_TraceHunt`), `_30931HaSaNa` (+177 / −32, added `Config`), `_50541ChuShi` (+122 / −10), `TowerDefense._12501` (+74 / −31), `TowerDefense._11701` (+29 / −30), `_30271ShengDanQieChe` (+46 / −0, added `Skill14_Story20_KillMonster`), `_31301JiJuXie` (+36 / −1), `_32001CaoMeiDanGao` (+24 / −0), `TowerDefense` (+5 / −5), `_50171BingXiangGuai_V3` (+5 / −4), `Soldier._18011` (+3 / −3), `_Boss._Light._50251ShanDianLieQuan` (+0 / −4), `TowerDefense._15001` (+1 / −1).
  - `AIScript.DynamicLevel` (+1037 / −2): added `SkinTrialLevelProcess_103_Main`/`Sup`, `SkinTrialLevelProcess_133_Main`/`Sup`, `TrainingLevelController`, `TrialLevelProcess_166_Main1`/`Main2`/`Sup1`/`Sup2`.
  - `AIScript.LevelAndGroupController.Group` (+857 / −17, incl. `JiJuXieGroupController_Lv4` +605 / −6 and new `ShuangZiQiGroupController_P3_Lv6`/`Type2_Lv6`) and `Level` (+32 / −2, new `ShuangZiQiLevelController_P3_Lv6`/`Type2_Lv6`).
- **Runtime helpers**: `AIScript` gained `ClearAreaEffect(long id)`; `AIScript.Level` routes `HotfixEnum.dynamicLevelType.TrainingDummy` to `TrainingLevelController`; `AIScript.Utils` gained `GetPlayerActorCountByJobClass` and optional `onCustomEvent` parameter on rush helper; `AdventureBehaviour.StopAreaEffect*` gained optional `AreaEffectFinishReason finishReason = Force` and `DirectDamage` gained optional `soldierDamageType`/`soldierDamageTypeId`.

## Non-combat

- `Nova.Hotfix` (+12405 / −1823 lines, 32 new types = 16 table pairs) & `HotfixDataController` (+1694 / −1 lines): added `DiscCompositeAttribute`, `ExtraAddHonorItems`, `GingerbreadQuest`, `MainScreenBGM`, `PlayerHeadFrame`, `SoldierEquipment`, `SoldierNotice`, `SoldierNoticeGroup`, `SoldierNoticeMain`, `SoldierSpecialItem`, `SoldierVersionOpen`, `TrainingFloor`, `TrainingLevel`, `TrainingSet`, `UIDefaultBGM`, `WeeklyQuestActiveSeason`; also updated `DormLevelController` (+1001 / −91), `SurroundEntity` (+316), `DormFurObj` (+287 / −14), `XLua.CSObjectWrap` (+341 / −9), `HotfixEnum` (+297 / −21).

**No logger hook target changed** (all **26/26** methods in `g_HybridTargets[]` in `Logger Dll/proxy.cpp` match class, method name, static/instance, and arg count identically to 2.2.0; `HotfixEnum.effectAttributeType`, `IndicatorsRoot`, `ScoreBossLevelController`, `AdventureModuleHelper.EnterScoreBossFloor`, and `HotfixDataController.GetHitDamage`/`GetMonster`/`GetMonsterValueTempleteAdjust`/`GetMonsterValueTempleteModify` are all byte-identical to 2.2.0).
