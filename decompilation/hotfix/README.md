# HybridCLR Hotfix.dll decompilation

`Hotfix.dll` (from `Persistent_Store/Scripts/`) is the game's HybridCLR hot-update assembly - it contains the actual C# implementation of the **monster / trekker attack AI** (`AIScript.Monster.*`, `AIScript.Character.*`, `SkillSimpleBase`, etc.). The enemy skill logic that the combat logger sees ("enemy hit X with skillId Y") is executed here.
- `scripts/` - everything needed to re-run after a game update (decryptor, opcode-table extractor, one-shot `rerun.sh`). See `scripts/README.md`.

## How it's protected

The file is a `CDPH` container (Code Philosophy "Obfuz" + HybridCLR). The decryption is a tiny interpreted VM whose opcode semantics are **random per game build** - extracted from the game's `GameAssembly.dll` into `tools/cdph/opstable.json` (see `tools/cdph/cdph_dump.py` for the full reconstruction: VM reverse, key check, stream/TypeDef/IL layers).

## First attempt for a new Hotfix.dll

Do not decompile `decompiled.c` just to decompile `Hotfix.dll`. The relevant part of that C output - the opcode-table lookup and the `"Hello, HybridCLR"` key check - is the same in every version. Start by running the current decryptor with the existing `scripts/opstable.json`; the 256-byte key is read from `Hotfix.dll` itself and the key check confirms whether the current table works. Only reread the relevant `decompiled.c` code and re-extract the table if that attempt fails.

## Is a fresh Hotfix.dll a new build? (check before creating a version folder)

The launcher replaces `Persistent_Store/Scripts/Hotfix.dll` (and `hotfix.arch`) on every persistent-store patch, including patches that only touch assets or Lua. Do not assume a new folder is needed - the content decides:

```bash
# 1. md5 against the archived input of the newest version folder
md5sum "<install>/Persistent_Store/Scripts/Hotfix.dll" decompilation/hotfix/<ver>/Hotfix.dll
# 2. if it differs, decrypt and compare the recorded row counts (README table / <ver>/README.md)
python3 decompilation/hotfix/scripts/cdph_dump.py \
    "<install>/Persistent_Store/Scripts/Hotfix.dll" \
    --opstable decompilation/hotfix/scripts/opstable.json -o /tmp/hf/Hotfix.dec.dll
# 3. authoritative test: decompile and diff against the existing version's artifact
~/.dotnet/tools/ilspycmd -r decompilation/versions/<ver>/dumper/DummyDll /tmp/hf/Hotfix.dec.dll -o /tmp/hf
diff -q /tmp/hf/Hotfix.dec.decompiled.cs decompilation/hotfix/<newver or oldver>/Hotfix.decompiled.cs
```

Byte-identical output means the same build for our purposes: no new folder, just record the check in the newest version's `README.md` (as `2.0.0/README.md` does for the 2026-10-20 13:43 re-patch). Otherwise create `decompilation/hotfix/<ver>/` with `Hotfix.dll`, `Hotfix.dec.dll`, `Hotfix.decompiled.cs` and a `README.md`, mirroring `2.0.0/`. Note that an identical `.cs` proves identical *decompiled content*; it cannot detect a rebuild whose sources are unchanged, so keep the container md5 too when the archived copy exists.

## Reproduce

Run `scripts/rerun.sh` (see `scripts/README.md`): it decrypts `Persistent_Store/Scripts/Hotfix.dll` with the CDPH decryptor and decompiles it with `ilspycmd`, using the `DummyDll/` stubs from `decompilation/il2cppDumper_out` (i.e. `decompilation/current/dumper/DummyDll`) as references. Without those stubs ILSpy can't resolve the game's AOT assemblies (`Game`, `GameFramework`, `TrueSync`, `spine-*`, Unity…) and emits ~70k "Unknown result type (missing references)" comments.

When the patch also ships a new `GameAssembly.dll` (as 2.0.0 did), the stubs must come from that build, not the old one: run `docs/ghidra.md` steps 0–1 (decrypt metadata + Il2CppDumper into `decompilation/versions/<ver>/`) and pass the result with `--dummy decompilation/versions/<ver>/dumper/DummyDll`, or point `decompilation/current` at the new version first. Stale stubs still decompile, but every type that changed shape shows up as a spurious `Unknown result type`.

## Why the decompile needs the DummyDll references

`Hotfix.dll` references the game's IL2CPP-compiled assemblies (`Game`, `GameFramework`, `TrueSync`, `spine-*`, `UIEffect`, ...) which are not shipped as managed DLLs. ILSpy alone shows `//IL_xxxx: Unknown result type (might be due to invalid IL or missing references)` on any call into them - the IL itself is valid, only the referenced types can't be resolved. Passing `decompilation/il2cppDumper_out/DummyDll` as a reference path fixes that (70k warnings → 4). The 4 remaining sit in one `FP <= FP` comparison pattern (`ILRuntimeAPI.CalcDistanceBetweenMonsterAndPlayer`) - an ILSpy stack-analysis edge case on TrueSync structs, still readable.

## Asset-bundle layer (hit timing / hitbox / weapons)

`Skill.json` / `HitDamage.json` only say *which* `HitDamageId`s are involved. *When* they hit and with what shape lives in Unity asset bundles in the install (`StellaSora_Data/StreamingAssets/InstallResource/`; 7213 `.unity3d`, `manifest.json` index):

- `AI.json:FCComboGroup = Character/<id>/Combos/ComboGroup_Char_<id>` → `char_<id>_combos.unity3d` (`ComboGroup_Char_*` + `ComboClip_*` monoBehaviours with `comboEventSkins[0].comboEvents[]`: `activeNormalizedTimeRange`, `hitBoxShape/Width/Length/Radius/Angle/Offset`, `hitDamageId`, `hitFlags` read at `decompiled.c:3425183` / `HitBox` tick  `decompiled.c:3551461`). Summons: `char_<id>_combos_monster.unity3d`, weapons: `char_<id>_weapons*.unity3d`, monster areas: `mons_*_areaeffect.unity3d`.

Extracted immutably under `../CombatAssetsBundles/extracted/<charId>/` (`155` for Shia) via `../CombatAssetsBundles/extract_combat_bundles.py` (UnityPy) and decoded in `*_summary.json` by `summarize_combos.py` (`time = nTime * animationLength / playSpeed`). See that folder's `ExtractCombatAssetsBundles.md` for the full mapping, filtering rationale (combat-only, no models/textures/fx) and `//100` id grouping.

## What you can now read

Monster attacks are driven by these tables (from `StellaSoraData .../CN/bin`): `MonsterAI.json` (`ActionAIPath` → the C# type here) and `MonsterActionBranch.json` (which `SkillId` fires when). The `SkillId` resolves into `Skill.json` → `FCPath` → a class like `AIScript.Monster._50161BianSuCiKe.Skill_Spin_Wind`, whose `DoMainLogic()` coroutine is the actual attack: `PlayEffect("SpinAttackFX")`, `BeginDashActorForward(...)`, `PlayAreaEffect("SpinAttackArea", GetPosition())`, `yield return WaitDashFinish()`, etc.
