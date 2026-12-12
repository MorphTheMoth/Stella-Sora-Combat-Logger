
# Stella Sora Combat Logger

Injects a dll into the game that logs informations about the combat, using it on the live servers is risky, i suggest using the nebula private server https://github.com/Melledy/Nebula.

<table> <tr> <td width="50%" valign="top">

### Log with Hits, Skill Casts, Buff Applications
<img src="https://github.com/user-attachments/assets/0650373a-0631-4806-9174-11a66e600d4d" width="100%"/>

</td> <td width="50%" valign="top">

### Charts for dmg share and buff uptimes
<img src="https://github.com/user-attachments/assets/cb5349ab-5f8e-4de0-a21d-9565d5ed459a" width="100%"/> <img src="https://github.com/user-attachments/assets/afb4e2e7-6a26-4d5c-a2fa-b1f30066d967" width="100%"/>

</td> </tr> <tr> <td width="50%" valign="top">

### Recalculate every hit's damage removing any combination of effects
<img src="https://github.com/user-attachments/assets/9e2ceb64-dc7d-4208-916d-da1b83d2f5ae" width="100%"/>

</td> <td width="50%" valign="top">

### Automatically recalculate the total contribution of each effect
<img src="https://github.com/user-attachments/assets/3694c0f9-e562-4784-8dc3-963b9721bce4" width="100%"/>

</td> </tr> </table>

## Installation

- Download `stellaCombatLogger.dll` and `log_viewer.exe` from the releases tab https://github.com/MorphTheMoth/Stella-Sora-Combat-Logger/releases
- Download `stellaDllInjector.exe` from https://github.com/MorphTheMoth/StellaSora-Injector/releases
- Put the 2 in the same folder, open a command prompt as administrator and navigate to that folder
- Run the command `stellaDllInjector.exe stellaCombatLogger.dll`, then open the game

A folder called Stella Sora Combat Logger should get created in %localappdata% with the log files, sanity_log.txt has logs to check if all the hooks went well, http_log.txt has emblems rolls logs, ss_jsonlog has the actual combat logs.

## Usage

- run `log_viewer.exe` or `./log_viewer.exe` from command line (if you double click it, it works, but you can only close it from task manager).
- If the log viewer doesn't find the log file automatically, run `./log_viewer.exe "path/to/ss_jsonlog.txt"`
- On Windows, the local viewer checks GitHub's latest release for a matching viewer executable and links to the release if it differs. DLL-only releases should reuse the same viewer binary to avoid an unnecessary notice; custom builds can also differ. The check is skipped if GitHub or the matching asset digest is unavailable, and on Linux or Wine.
- On load, the logger records its DLL path in `%localappdata%/Stella Sora Combat Logger/logger-dll-path.json`. On Windows, when the viewer opens, it hashes the file currently at that path and compares it with the matching DLL asset in the latest GitHub release. Launch the game with a logger that supports this once before the DLL can be checked; if you move it, launch the game again and reopen the viewer. A different hash does not establish whether a custom DLL is newer or older.
- Use **Share to Hub** to publish a saved or live log. Shared logs are public. Edit/delete tokens are stored in browser storage and backed up as `.hub-delete-tokens.json` beside the `saved logs` folder; keep that file private and back it up with your logs.
- Logs without a Record/Origin entry, with differing records, without usable hit timestamps, or with hit timestamps that move backwards by over 0.1 seconds are shared as testing logs after a warning; identical records with different event timestamps count as one. The hub hides testing-log total damage. The hub accepts up to 100 uploads per IP per hour and 1,000 uploads in total per UTC calendar month.


In `log_config.json` there are toggles for logging and for enabling hitboxes.

## How the hooks work

- **Up to 1.16.1** the combat implementation was AOT-compiled into `GameAssembly.dll`, so the DLL hooked fixed RVAs (`g_base + RVA_xxx`) and called the game's helper functions directly. That path has been removed - it only ever applied to those builds.
- **Since 2.0.0** the combat/AI implementation lives in the HybridCLR-interpreted `Hotfix.dll` and has no stable native address per method. The DLL attaches to the interpreter instead: `Interpreter::Execute` (native/AOT → hotfix entries) and `InterpFrameGroup::EnterFrameFromInterpreter` (hotfix → hotfix calls), resolves the 23 logged methods by metadata class/method name, and converts the interpreter's argument slots into the same hook bodies. Outgoing game calls (`HotfixDataController`, `CommonHelper`, `ActorHelper`) are resolved by name and invoked through the interpreter as well. Details, layouts and limitations: `docs/hybrid_hooks.md`.
- Detection is automatic; `hotfix_hooks` in `log_config.json` (default `true`) turns the interpreter attach layer off. `sanity_log.txt` shows one `[hybrid] target ready: ...` line per hooked method, and one `[layout] … OK`/`MISMATCH` line per struct the log bodies read. A `MISMATCH` line disables hotfix logging on purpose (the class layout moved in the update) - set `hotfix_layout_probe: true` to dump the runtime field offsets and report them.
- Debug gizmos (`player_gizmo`, `hitbox_gizmo`, …) read the `AdventureModuleDebugHelper` singleton (`SceneSingleton<T>.g_instance`) through the hotfix class and resolve the flag offsets by field name, so they keep working in 2.0.0.

## Decompilation & asset extraction

- `decompilation/hotfix/` - versioned HybridCLR hotfix decompilations: one folder per build (`Hotfix.decompiled.cs`, plus `Hotfix.dll`/`Hotfix.dec.dll` from `2.0.0/` on), e.g. `2.0.0/`, `1.16.1/`, `1.13/`, `0.5/`. `Hotfix.dll` is the only HybridCLR assembly the game ships (inside `Persistent_Store/Scripts/hotfix.arch`); the rest of the C# lives in the AOT engine.
- `decompilation/decompiled.c` - AOT engine from `GameAssembly.dll` (Ghidra decompile with types/names applied from Il2CppInspectorRedux - see `docs/il2cpp-ghidra-pipeline.md`).
- `decompilation/CombatAssetsBundles/` - **extracted Unity asset-bundle data**: per-character `char_*_combos.unity3d` (`ComboGroup_Char_*` → `ComboClip_*` with `comboEvents[]` including `activeNormalizedTimeRange`, `hitBoxShape/Width/Length`, `hitDamageId`; read at `decompiled.c:3425183`), weapon prefabs, monster area effects. Run `extract_combat_bundles.py` + `summarize_combos.py` there; see its `ExtractCombatAssetsBundles.md`. `HitRepeatCatalog` synthetic timing is replaced by these clips.


## Build from source

I left the minhook libraries prebuilt already, to rebuild them follow the instructions here https://github.com/TsudaKageyu/minhook

For linux I had issues with normally injecting a dll, but you can download the stellaCombatLogger-Linux.dll, rename it to `winhttp.dll`, put `WINEDLLOVERRIDES="winhttp=n,b" %command%` in the steam launch options, move the `winhttp.dll` in the game folder inside the wine prefix `/pfx/drive_c/YostarGames/StellaSora_EN/` and wine will inject the dll for you.

```bash
x86_64-w64-mingw32-g++ -shared \
    -o stellaCombatLogger.dll \
    "Logger Dll/proxy.cpp" "Logger Dll/logging.cpp" "Logger Dll/dummy.cpp" \
    "Logger Dll/arenafix.cpp" "Logger Dll/ui_toolkit.cpp" \
    "Logger Dll/http_hooks.cpp" "Logger Dll/star_tower_hooks.cpp" \
    "Logger Dll/hybrid_hooks.cpp" \
    -I "./Logger Dll/include" \
    -I "./Logger Dll/minhook/include" \
    -L "./Logger Dll/minhook" \
    -lMinHook -m64 -O2 -std=c++17 \
    -static-libgcc -static-libstdc++ \
    -lole32 -luuid -lwinhttp
```

```bash
x86_64-w64-mingw32-g++ -shared \
    -o stellaCombatLogger-Linux.dll \
    "Logger Dll/proxy.cpp" "Logger Dll/logging.cpp" "Logger Dll/dummy.cpp" \
    "Logger Dll/arenafix.cpp" "Logger Dll/ui_toolkit.cpp" \
    "Logger Dll/http_hooks.cpp" "Logger Dll/star_tower_hooks.cpp" \
    "Logger Dll/hybrid_hooks.cpp" \
    -I "./Logger Dll/include" \
    -I "./Logger Dll/minhook/include" \
    -L "./Logger Dll/minhook" \
    -lMinHook -m64 -O2 -std=c++17 \
    -static-libgcc -static-libstdc++ \
    -lole32 -luuid -lwinhttp \
    -DWINHTTP_PROXY
```

```bash
x86_64-w64-mingw32-g++ log_viewer.cpp mongoose.c -o log_viewer.exe -std=c++17 -lws2_32 -ladvapi32 -lwininet -static-libgcc -static-libstdc++
```
```bash
g++ log_viewer.cpp mongoose.c -o log_viewer_linux -std=c++17 -lpthread -lcurl
```
