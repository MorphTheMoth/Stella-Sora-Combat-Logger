# 2.2.0

Game version `2.2.0` (`prefs.dat` `LOCAL_GAME_VERSION 2.2.0`, `LOCAL_CLIENT_VERSION 2.0.0`, install updated 2026-12-04). Mirrors `2.1.1/`.

## Inputs

- `Hotfix.dll` - `Persistent_Store/Scripts/Hotfix.dll`, md5 `f170207d1919df5598c8ff6303fedb83`, 17963224 B, mtime 2026-12-03 22:02. Differs from 2.1.1 (`ddb199640bd9000ecfb1741dbcf86f5c`, 17677800 B) → **new build**, `$RES_VER:2612032200`, `$GAME_VER:2.2.0`.
- `Hotfix.dec.dll` - `scripts/cdph_dump.py --opstable scripts/opstable.json` (opstable md5 `2fb2f276962761906f500d3c28d834e0`), key check OK (same opcode table, no re-extract). md5 `1f2a8a46c4f17135178cb55b22fb0e02`, 17963224 B.
- `Hotfix.decompiled.cs` - `ilspycmd` 10.1.1.8388, md5 `9ad9d9be35d8b28b450ddd35e074d477`, 32438979 B / 1167727 lines, 4 residual `Unknown result type` warnings (unchanged).
- Reference stubs: `decompilation/versions/2.0.0/dumper/DummyDll` (via `decompilation/il2cppDumper_out`). The install's `GameAssembly.dll` is still md5 `be9c5f631fadbadf14a524c0a4aec4c2`, byte-identical to 2.0.0 - no new `versions/` folder, no opcode-table re-extract.

## Counts

`TypeDef` rows **15211** (+203 vs 2.1.1), method bodies **91249** (+1458 vs 2.1.1), 5 namespaces added / 0 removed (431 → 436), including **2 new playable character namespaces** (`_13801`, `_16601`).

Diff vs `2.1.1/Hotfix.decompiled.cs`: **1327 hunks, +70083 / −50339 lines**, 906 changed types across 39 namespaces (bulk is `MonoScriptData` at 93214 diff lines, plus `Nova.Hotfix` config/event tables and `HotfixDataController`).

## Combat-relevant

- **New playable character `AIScript.Character._13801`** (18 types, 1227 lines): `ActionScript`, `ActionScript_MainControl`, `ActionScript_Support`, `ActionScript_Summoned_Support`, `ParallelScript*`, `Config*`, `EnergyManager`, `SkillScript_Dodge`/`NormalAttack`/`Rush`/`Skill_MainControl`/`Skill_Support`/`Ultra`.
- **New playable character `AIScript.Character._16601`** (18 types, 2264 lines): Wind kit (`WindMarkUtil`, `CommonDefine.Wind`, `WindMark1`–`WindMark5`), `CreamShoot`, FSM (`Action`/`fsmStatus`/`IState`/`IdleState`/`NormalAttackState`/`SkillState`), `ParallelScript*`, `SkillScript_Dodge`/`NormalAttack`/`Rush`/`Skill`/`Support`/`Ultra`.
- **`AIScript.Character._12101`** - major kit overhaul (2517 diff lines across 16 types, led by `ActionScript_Support`, `ParallelScript_Support`, `ParallelScript_MainControl`, `ParallelScript`, `Config_*`, and all skill scripts).
- **Other character fixes**:
  - `_13901` (Allie): `SkillScript_Ultra_SecondStage` caches `_lockTarget`/`_lockTargetId` on dash and checks `CommonUtils.CheckTargetIsValid(..., ingoreSearchedImmunity: true)` before `LookAt`.
  - `_11801` (Coronis): `Parallel` perk `perkId_27` epic-type gate expanded to include `BOSSRUSH` and `JOINTDRILLBOSS`.
  - `_11401` (Chaton): `TriggerElementMarkEvent` trigger type `None` → `FireElementTriggerType2`.
  - `_14101` (Chixia): `TriggerElementMarkEvent` trigger type `FireElementTriggerType2` → `FireElementTriggerType1`.
  - `_14701` (Caramel), `_15701` (Karin), `_16001` (Suntide Willow): `ILRuntimeAPI.RectangleAreaHit` call updated to pass `out var _`.
- **New discs (`AIScript.Disc`)**: `Disc_214070`, `Disc_214071`.
- **New / updated monsters & activity scripts**:
  - New `AIScript.Monster._30931HaSaNa_WeekBoss` (`ActionScript_WeekBoss`, `Skill_Spawn_WeekBoss`).
  - New `AIScript.Monster._10003ShuZhuangShuStoryActivity` (10 skill scripts: `Skill_Charge*`, `Skill_CheerPerform`, `Skill_CommandThrow`, `Skill_JumpSmash`, `Skill_MarmotSwarm`, `Skill_Spawn`, `Skill_SporeBarrage`, `Skill_SummonSporeTrap*`) plus `StoryActivity_19` / level updates in `_10001TuBoShu`, `_10002TuBoShuSheShou`, `_10003ShuZhuangShu`, `FyGroupController_Activity`, and `AIScript.DynamicLevel`.
  - New `AIScript.Monster._32001CaoMeiDanGao` (`Skill_Die`, `Skill_Spawn`).
  - Updates to `_11011ZhongYeJingYing`, `_18011LiMingFaShi`, `_10012FanRongZhiShiTi`, `_14901001TieChuNv`, `_17011QingNuWeiBing`, `TowerDefense.*`, and `AIScript.Soldier.SoldierPlayerPassive`.
- **Runtime helpers**: `AdventureModuleHelper` gained `AddEntityShieldById`, `RemoveEntityShieldById`, `DamageAllEntityShield`; `ScoreBossLevelController` now also fires Lua event `"ScoreBoss_Result_Time"`.

## Non-combat

- `Nova.Hotfix` & `HotfixDataController`: new/updated tables for `InfinityTower*` (`Affix`/`Level`/`BountyLevel`/`SeasonFloor`/`SeasonStage`/`Floor`/`EnemySet`/`Difficulty`/`Plot`/`Map`/`Msg`), `IceCream*` (`Create`/`Char`/`CharPool`/`BuffPool`/`Fever`), `MallCustomPackage*`, `TraceHuntNpcBoss`, `GingerbreadControl`, and `GamepadButton`.

**No logger hook target changed** (all 23 methods in `g_HybridTargets[]`, `HotfixEnum.effectAttributeType`, `IndicatorsRoot`, `ScoreBossLevelController` fields, `AdventureModuleHelper.EnterScoreBossFloor`, and `HotfixDataController.GetHitDamage`/`GetMonster` are untouched).
