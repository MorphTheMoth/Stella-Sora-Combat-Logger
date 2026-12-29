#!/usr/bin/env python3
"""
Transpile AIScript.Disc.Disc_* classes from Hotfix.decompiled.cs into
Log Viewer/src/engine/discScripts.generated.js.

Usage:
    python3 "Log Viewer/tools/gen_disc_scripts.py"
"""

import glob
import json
import os
import re
import sys

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
OUT_PATH = os.path.join(REPO_ROOT, "Log Viewer", "src", "engine", "discScripts.generated.js")


def _version_sort_key(path):
    folder = os.path.basename(os.path.dirname(path))
    nums = []
    for part in folder.split("."):
        digits = re.match(r"(\d+)", part)
        nums.append(int(digits.group(1)) if digits else 0)
    while len(nums) < 4:
        nums.append(0)
    # A suffix like "2.3.0b" should sort after plain "2.3.0" only if no newer version exists.
    suffix = re.sub(r"^\d+(?:\.\d+)*", "", folder)
    return (tuple(nums), suffix)


def find_latest_hotfix():
    candidates = sorted(
        glob.glob(os.path.join(REPO_ROOT, "decompilation", "hotfix", "*", "Hotfix.decompiled.cs")),
        key=_version_sort_key,
    )
    if not candidates:
        raise FileNotFoundError("No Hotfix.decompiled.cs found under decompilation/hotfix/*/")
    return candidates[-1]


def extract_brace_block(text, open_brace_idx):
    depth = 0
    in_str = False
    esc = False
    for i in range(open_brace_idx, len(text)):
        ch = text[i]
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
    return len(text) - 1


def split_top_level_members(class_body):
    """Split a C# class body (without outer braces) into individual fields, properties, and methods."""
    members = []
    i = 0
    n = len(class_body)
    while i < n:
        while i < n and class_body[i].isspace():
            i += 1
        if i >= n:
            break
        # Skip comments
        if class_body[i:i+2] == "//":
            nl = class_body.find("\n", i)
            i = n if nl < 0 else nl + 1
            continue
        start = i
        # Scan until ; or { (at paren depth 0)
        pdepth = 0
        in_str = False
        esc = False
        while i < n:
            ch = class_body[i]
            if in_str:
                if esc:
                    esc = False
                elif ch == "\\":
                    esc = True
                elif ch == '"':
                    in_str = False
                i += 1
                continue
            if ch == '"':
                in_str = True
            elif ch == "(":
                pdepth += 1
            elif ch == ")":
                pdepth -= 1
            elif ch == ";" and pdepth == 0:
                members.append(class_body[start:i+1].strip())
                i += 1
                break
            elif ch == "{" and pdepth == 0:
                end_b = extract_brace_block(class_body, i)
                # Check if field initializer ends with ; after }
                j = end_b + 1
                while j < n and class_body[j].isspace():
                    j += 1
                if j < n and class_body[j] == ";":
                    members.append(class_body[start:j+1].strip())
                    i = j + 1
                else:
                    members.append(class_body[start:end_b+1].strip())
                    i = end_b + 1
                break
            i += 1
    return members


CS_KEYWORDS = {
    "if", "else", "for", "foreach", "while", "do", "switch", "case", "default",
    "break", "continue", "return", "yield", "true", "false", "null", "this",
    "base", "new", "var", "in", "out", "ref", "is", "as", "not", "and", "or",
    "void", "int", "float", "double", "bool", "string", "long", "short", "byte",
    "uint", "ulong", "object", "Math", "Mathf", "FP", "HotfixEnum", "Singleton",
    "SceneSingleton", "ModuleController", "AdventureActor", "BuffManager",
    "AdventurePlayerController", "AdventureModuleController", "PlayerAdventureActor",
    "MonsterAdventureActor", "CoroutineNode", "List", "Dictionary", "HashSet",
    "Console", "String", "Array", "Number", "Set", "Map", "undefined", "let", "const",
}


def transpile_expr_and_body(code, field_names, method_names):
    """Transpile a C# method body or expression to JS."""
    s = code

    pat_vars = set()

    # Normalize float literals like 0.5f, 10f, 1.25F -> 0.5, 10, 1.25
    s = re.sub(r"\b(\d+(?:\.\d+)?)[fFdDmM]\b", r"\1", s)
    # Generic method calls like `.GetLogicComponent<PlayerSkillCd>()` -> `.GetLogicComponent()`
    s = re.sub(r"\.([A-Za-z_]\w*)<[A-Za-z_][\w\.\[\]]*>\(", r".\1(", s)

    # Normalize long literals 0L -> 0 and C# `default` expression -> 0
    s = re.sub(r"\b(\d+)[lL]\b", r"\1", s)
    s = re.sub(r"\bdefault(?:\([^)]*\))?(?!\s*:)", "0", s)
    # Fixed-point helpers left by the decompiler
    s = s.replace("FP.Zero", "0").replace("FP.One", "1")
    s = re.sub(r"\bFDP\.FromDouble\(([^()]+)\)", r"(\1)", s)
    s = re.sub(r"\bFDP\.ToDouble\(([^()]+)\)", r"(\1)", s)
    # HitBox feature flags -> numeric 0 (no flags)
    s = re.sub(r"\bHitBox\.FeatureFlag\.None\b", "0", s)
    s = re.sub(r"\bHitBox\.FeatureFlag\.(\w+)\b", "0", s)
    # Enum-ish namespaces that aren't imported as globals in generated JS
    s = s.replace("ActionKey.", "this._rt.ActionKey.")
    # Cross-class static helper used by Disc_214070
    s = re.sub(r"\bCommonHelper_12101\.IsHuaLingLvTuan\(([^()]+)\)", r"((\1).HasCharacterDescTag(316))", s)
    # CommonUtils helpers
    s = s.replace("CommonUtils.SearchNearTargetsByCircle(", "this._rt.api.SearchNearTargetsByCircle(")

    # Singletons / controllers -> runtime globals
    s = re.sub(r"ModuleController<AdventureModuleController>\.Instance\??\.", "this._rt.module.", s)
    s = re.sub(r"SceneSingleton<AdventurePlayerController>\.Instance\??\.", "this._rt.playerCtrl.", s)
    s = re.sub(r"Singleton<BuffManager>\.Instance\??\.", "this._rt.buffMgr.", s)
    s = re.sub(r"Singleton<(\w+)>\.Instance\??\.", r"this._rt.singleton('\1').", s)
    s = re.sub(r"SceneSingleton<(\w+)>\.Instance\??\.", r"this._rt.singleton('\1').", s)
    s = re.sub(r"AdventureActor\.AddFromAttr\(", "this._rt.AddFromAttr(", s)
    s = re.sub(r"AdventureActor\.AddToAttr\(", "this._rt.AddToAttr(", s)
    s = re.sub(r"Math\.Min\(", "Math.min(", s)
    s = re.sub(r"Math\.Max\(", "Math.max(", s)
    s = re.sub(r"Math\.Abs\(", "Math.abs(", s)
    s = re.sub(r"Math\.Floor\(", "Math.floor(", s)
    s = re.sub(r"Math\.Ceiling\(", "Math.ceil(", s)
    s = re.sub(r"Mathf\.Min\(", "Math.min(", s)
    s = re.sub(r"Mathf\.Max\(", "Math.max(", s)
    s = re.sub(r"Mathf\.Clamp\(", "this._rt.clamp(", s)
    s = re.sub(r"FP\.op_Implicit\(([^)]+)\)", r"(\1)", s)
    s = re.sub(r"\(FP\)", "", s)
    # Capture a simple cast operand so `(int)x` becomes `Math.trunc(x)`.
    s = re.sub(r"\(int\)\s*([A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\([^()]*\))*)", r"Math.trunc(\1)", s)
    s = re.sub(r"\(float\)", "", s)
    s = re.sub(r"\(double\)", "", s)
    s = re.sub(r"\(long\)", "", s)
    s = re.sub(r"\(object\)", "", s)
    # Strip C# reference casts like `(AdventurActorSpawned)_evt` or `(PlayerAdventureActor)x`
    s = re.sub(r"\([A-Z][A-Za-z0-9_]*\)(?=[A-Za-z_])", "", s)

    # base.Method( -> super.Method( ; base._actor -> this._actor
    s = re.sub(r"\bbase\._", "this._", s)
    s = re.sub(r"\bbase\.", "super.", s)

    # Nested C# property pattern: `evt is Type1 { sender: PlayerAdventureActor { isAssist: false } } varName`
    def repl_is_prop_nested(m):
        expr, t1, prop, t2, subp, subval, vname = m.group(1), m.group(2), m.group(3), m.group(4), m.group(5), m.group(6).strip(), m.group(7)
        pat_vars.add(vname)
        t2c = "?.isPlayer" if t2 == "PlayerAdventureActor" else " != null"
        return f"((this._rt.isType({expr}, '{t1}') && ({expr}).{prop}{t2c} && ({expr}).{prop}.{subp} === {subval}) ? (({vname} = ({expr})), true) : false)"
    s = re.sub(
        r"\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s+is\s+([A-Z]\w+)\s*\{\s*(\w+)\s*:\s*([A-Z]\w+)\s*\{\s*(\w+)\s*:\s*([^{},]+?)\s*\}\s*\}\s+([a-z_]\w*)",
        repl_is_prop_nested, s
    )

    # General C# property pattern: `evt is TypeName { prop: Type2 varName }` (with optional trailing outer var)
    def repl_is_prop_single(m):
        expr, tname, prop, t2, vname, outer = m.group(1), m.group(2), m.group(3), m.group(4), m.group(5), m.group(6)
        pat_vars.add(vname)
        t2_check = "?.isPlayer" if t2 == "PlayerAdventureActor" else ("?.isMonster" if t2 == "MonsterAdventureActor" else " != null")
        assigns = f"({vname} = ({expr}).{prop})"
        if outer:
            pat_vars.add(outer)
            assigns = f"({outer} = ({expr})), " + assigns
        return f"((this._rt.isType({expr}, '{tname}') && ({expr}).{prop}{t2_check}) ? ({assigns}, true) : false)"
    s = re.sub(
        r"\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s+is\s+([A-Z]\w+)\s*\{\s*(\w+)\s*:\s*([A-Z]\w+)\s+(\w+)\s*\}(?:\s+([a-z_]\w*))?",
        repl_is_prop_single, s
    )

    # C# property pattern with literal value: `expr is TypeName { prop: val } varName`
    def repl_is_prop_val(m):
        expr, tname, prop, val, vname = m.group(1), m.group(2), m.group(3), m.group(4).strip(), m.group(5)
        tcheck = f"this._rt.isType({expr}, '{tname}')"
        if vname:
            pat_vars.add(vname)
            return f"(({tcheck} && ({expr}).{prop} === {val}) ? (({vname} = ({expr})), true) : false)"
        return f"({tcheck} && ({expr}).{prop} === {val})"
    s = re.sub(
        r"\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s+is\s+([A-Z]\w+)\s*\{\s*(\w+)\s*:\s*([^{},]+?)\s*\}(?:\s+([a-z_]\w*))?",
        repl_is_prop_val, s
    )

    # C# property pattern: `evt is TypeName { skillEventInfo: not null, sender: PlayerAdventureActor sender } varName`
    def repl_is_prop_pat(m):
        expr, tname, prop1, prop2, vname = m.group(1), m.group(2), m.group(3), m.group(4), m.group(5)
        pat_vars.add(prop2)
        pat_vars.add(vname)
        return (f"((this._rt.isType({expr}, '{tname}') && ({expr}).{prop1} != null && ({expr}).sender?.isPlayer) "
                f"? (({vname} = ({expr})), ({prop2} = ({expr}).sender), true) : false)")
    s = re.sub(
        r"\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s+is\s+([A-Z]\w+)\s*\{\s*(\w+)\s*:\s*not\s+null\s*,\s*sender\s*:\s*PlayerAdventureActor\s+(\w+)\s*\}\s+(\w+)",
        repl_is_prop_pat, s
    )

    s = s.replace("LockStepManager.deltaTime", "this._rt.tickSec")
    s = s.replace("BuffManager.BuffRemoveType.", "this._rt.buffRemoveType.")
    s = s.replace("CommonUtils.GetAllSummons(", "this._rt.GetAllSummons(")
    s = re.sub(r"CommonUtils\.GetScriptValue\(([^,]+),\s*([^()]+)\)\.AsInt\(\)", r"Math.trunc(this._rt.GetScriptValue(\1, \2))", s)
    s = s.replace("CommonUtils.GetScriptValue(", "this._rt.GetScriptValue(")

    # `x.IsPlayerMinion(out var summoner)` / `out var _`
    def repl_minion(m):
        obj, vname = m.group(1), m.group(2)
        if vname == "_":
            return f"(({obj}).GetSummoner() != null)"
        pat_vars.add(vname)
        return f"((({vname} = ({obj}).GetSummoner()) != null))"
    s = re.sub(r"([A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[\w+\])*)\.IsPlayerMinion\(\s*out\s+(?:var\s+)?([A-Za-z_]\w*)\s*\)", repl_minion, s)

    # C# anonymous `delegate(Type param) {` -> `(param) => {`
    def repl_delegate(m):
        params = m.group(1).strip()
        pnames = []
        if params:
            for p in params.split(","):
                toks = p.strip().split()
                if toks:
                    pnames.append(toks[-1])
        return f"({', '.join(pnames)}) => {{"
    s = re.sub(r"\bdelegate\s*\(([^)]*)\)\s*\{", repl_delegate, s)
    s = re.sub(r"\bILRuntimeAPI\.", "this._rt.api.", s)

    # `StartCoroutine(ref x, gen)` / `StopCoroutine(ref x)`
    s = re.sub(r"\bStartCoroutine\(\s*ref\s+([^,]+),\s*", r"(\1 = this.StartLogicCoroutine(", s)
    # Balance the extra paren added above on the matching `);`
    s = re.sub(r"(\([^=]+ = this\.StartLogicCoroutine\([^;]+)\);", r"\1));", s)
    s = re.sub(r"\bStopCoroutine\(\s*ref\s+([^)]+)\)", r"this.StopLogicCoroutine(\1)", s)
    s = re.sub(r"\bref\s+", "", s)

    # Named C# args in calls: `foo(x, checkAssit: true, isAssist: true)` -> `foo(x, true, true)`
    s = re.sub(r"([,(]\s*)[a-zA-Z_]\w*\s*:\s*(?=[^:])", r"\1", s)

    # `new CommomAreaHitConfig { ... }` -> object literal preserving field values; `new PlayFX()` -> noop
    def repl_area_hit_config(m):
        body = re.sub(r"(^|[,{\s])([A-Za-z_]\w*)\s*=", r"\1\2:", m.group(1))
        return f"({{{body}}})"
    s = re.sub(r"new\s+CommomAreaHitConfig\s*\{([^}]*)\}", repl_area_hit_config, s, flags=re.S)
    s = re.sub(r"new\s+PlayFX\s*\([^)]*\)", "this._rt.noopFx()", s)

    # C# pattern matching: `if (evt is TypeName varName)` -> `if (this._rt.isType(evt, 'TypeName')) ...`
    def repl_is_var(m):
        expr, tname, vname = m.group(1), m.group(2), m.group(3)
        return f"(this._rt.isType({expr}, '{tname}') ? (({vname} = ({expr})), true) : false)"

    # Pre-declare any pattern-matched variables
    for m in re.finditer(r"\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s+is\s+([A-Z]\w+)\s+([a-z_]\w*)\b", s):
        pat_vars.add(m.group(3))
    s = re.sub(r"\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s+is\s+([A-Z]\w+)\s+([a-z_]\w*)\b", repl_is_var, s)

    # `x is TypeName` (without var)
    s = re.sub(r"\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s+is\s+([A-Z]\w+)\b", r"this._rt.isType(\1, '\2')", s)

    # `x as PlayerAdventureActor` / `x as MonsterAdventureActor` / `x as AdventureActor` (including indexed `arr[i] as T`)
    s = re.sub(r"\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[[^\]]+\])*)\s+as\s+PlayerAdventureActor\b", r"((\1)?.isPlayer ? (\1) : null)", s)
    s = re.sub(r"\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[[^\]]+\])*)\s+as\s+MonsterAdventureActor\b", r"((\1)?.isMonster ? (\1) : null)", s)
    s = re.sub(r"\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[[^\]]+\])*)\s+as\s+([A-Z]\w+)\b", r"(\1)", s)
    s = re.sub(r"\bTSRandom\.Range\(([^,]+),\s*([^)]+)\)", r"(\1)", s)

    # C# `!(x == null)` -> `(x != null)` (Unity fake-null idiom)
    s = re.sub(r"!\(\s*([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*==\s*null\s*\)", r"(\1 != null)", s)

    # `new List<...> { a, b, c }` -> `[a, b, c]`
    s = re.sub(r"new\s+List<[^>]+>\s*\{([^}]*)\}", r"[\1]", s)
    s = re.sub(r"new\s+List<[^>]+>\s*\([^)]*\)", "[]", s)
    s = re.sub(r"new\s+HashSet<[^>]+>\s*\{([^}]*)\}", r"new Set([\1])", s)
    s = re.sub(r"new\s+HashSet<[^>]+>\s*\([^)]*\)", "new Set()", s)
    # Handle nested generic Dictionary<K, List<int>> with optional initializer
    def repl_dict_init(m):
        body = m.group(1)
        # Convert `{ k, [...] }` or `[k] = [...]` entries into `[k, [...]]`
        body = re.sub(r"\{\s*([^{},]+?)\s*,\s*(\[[^\]]*\]|[^{}]+?)\s*\}", r"[\1, \2]", body)
        body = re.sub(r"\[\s*([^\]]+?)\s*\]\s*=\s*(\[[^\]]*\]|[^,}\n]+)", r"[\1, \2]", body)
        return f"this._rt.dict([{body}])"
    s = re.sub(r"new\s+Dictionary<(?:[^<>]|<[^<>]*>)+>\s*\{([\s\S]*?)\}(?=\s*(?:[;,)]|$))", repl_dict_init, s)
    s = re.sub(r"new\s+Dictionary<(?:[^<>]|<[^<>]*>)+>\s*\([^)]*\)", "this._rt.dict()", s)
    s = re.sub(r"new\s+(?:int|float|double|long|bool|string)\[\]\s*\{([^}]*)\}", r"[\1]", s)

    # Tuple deconstruction: `(a, b) = Expr;` -> `[a, b] = Expr;`
    s = re.sub(r"\(\s*([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)\s*\)\s*=", r"[\1, \2] =", s)
    # `(int, int) x = Expr;` -> `let x = Expr;`
    s = re.sub(r"\(\s*int\s*,\s*int\s*\)\s+([A-Za-z_]\w*)\s*=", r"let \1 =", s)
    # `.Item1` / `.Item2` -> `[0]` / `[1]`
    s = re.sub(r"\.Item1\b", "[0]", s)
    s = re.sub(r"\.Item2\b", "[1]", s)

    # `TryGetValue(k, out var v)` or `TryGetValue(k, out v)`
    def repl_tryget(m):
        obj, key, is_var, vname = m.group(1), m.group(2), m.group(3), m.group(4)
        if is_var:
            pat_vars.add(vname)
        return f"(({obj}).has({key}) ? (({vname} = ({obj}).get({key})), true) : (({vname} = 0), false))"
    s = re.sub(r"([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.TryGetValue\(([^,]+),\s*out\s+(?:(var|\w+)\s+)?([A-Za-z_]\w*)\)", repl_tryget, s)

    # `GetSkillLevel(..., out int x)` / `out var x` / `out x`
    def repl_getskill_out(m):
        args, is_var, vname = m.group(1), m.group(2), m.group(3)
        if is_var:
            pat_vars.add(vname)
        return f"((({vname} = GetSkillLevel({args})) > 0))"
    s = re.sub(r"GetSkillLevel\(([^)]+),\s*out\s+(?:(var|int)\s+)?([A-Za-z_]\w*)\)", repl_getskill_out, s)

    # `foreach (Type v in coll)` -> `for (const v of coll)`
    s = re.sub(r"\bforeach\s*\(\s*[A-Za-z_][\w<>,\.\?\[\]]*\s+([A-Za-z_]\w*)\s+in\s+", r"for (const \1 of ", s)

    # Dictionary/Map methods
    s = re.sub(r"\.ContainsKey\(", ".has(", s)
    s = re.sub(r"\.Values\b", ".values()", s)
    s = re.sub(r"\.Keys\b", ".keys()", s)
    s = re.sub(r"\.Clear\(\)", ".clear()", s)
    # Note: List.Add / Set.Add / Map.Remove handled via Array/Map/Set helper prototypes or runtime methods?
    # Better: convert `.Count` -> `.length` ONLY on arrays/lists, or use `this._rt.count(...)`?
    # Actually in JS we can attach `.Count` / `.Add` / `.Contains` / `.Remove` cleanly or handle Map vs Array!
    # In Disc_* classes, Map is ONLY used for `_corDic` / `_corDict` / `_hitCountDic` / `_cdDic` / etc.
    # Let's convert Map indexing `dict[key]`? Easier: use a tiny `CSDict` class in runtime (extends Map with `get/set/has/delete/clear/Values/Keys`) OR use `Object`? Wait: `dict[k] = v` and `dict[k]` work natively on a `Proxy` or plain object, AND `.ContainsKey(k)` / `.Remove(k)` / `.Clear()` / `.Values` work natively on a tiny `CSDict` helper!
    # Wait: plain JS Proxy or helper class `CSDict` doesn't need `[]` rewriting if we use `CSDict` as a Proxy, OR even simpler: `new CSDict()` with Proxy supports BOTH `d[k]` AND `d.ContainsKey(k)` AND `d.Remove(k)` AND `d.Clear()` AND `d.Values` AND `d.TryGetValue`!
    # Let's undo the Map rewrites above and use `this._rt.dict()` (a Proxy-backed CSDict)!

    # Undo Map-specific rewrites so CSDict handles them uniformly:
    s = s.replace("new Map()", "this._rt.dict()")
    s = s.replace(".has(", ".ContainsKey(")
    s = s.replace(".values()", ".Values")
    s = s.replace(".keys()", ".Keys")
    s = s.replace(".clear()", ".Clear()")
    s = re.sub(r"\(\(([^)]+)\)\.ContainsKey\(([^)]+)\) \? \(\(([A-Za-z_]\w*) = \(\1\)\.get\(\2\)\), true\) : false\)",
               r"((\1).ContainsKey(\2) ? ((\3 = (\1)[\2]), true) : false)", s)

    # C# collections all support Clear; JS arrays and sets need different methods.
    s = re.sub(r"([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.Clear\(\)", r"this._rt.clear(\1)", s)
    # Object-keyed dictionaries must use Map identity instead of JS property coercion.
    s = re.sub(r"((?:this\.)?(?:hitCountDic|hitCdDic))\[([^\]]+)\]\s*=\s*([^;]+);", r"\1.set(\2, \3);", s)
    s = re.sub(r"((?:this\.)?(?:hitCountDic|hitCdDic))\[([^\]]+)\]", r"\1.get(\2)", s)

    # `.Count` -> `._count`? Better: wrap via `this._rt.len(x)` for Array/Set/CSDict uniformity
    s = re.sub(r"([A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[\w+\])*)\.Count\b", r"this._rt.len(\1)", s)
    # `.Contains(x)` -> `this._rt.has(coll, x)`
    s = re.sub(r"([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.Contains\(([^)]+)\)", r"this._rt.has(\1, \2)", s)

    # `yield return X;` -> `yield X;`
    s = re.sub(r"\byield\s+return\s+", "yield ", s)
    s = re.sub(r"\byield\s+break\s*;", "return;", s)

    # Local variable declarations: `Type name = ...;` or `Type name;`
    # Match lines/statements with C# types (including generics like `List<int>`, `Dictionary<long, CoroutineNode>`, `PlayerAdventureActor`, `int`, `bool`, `float`, `var`, `FP`, `CoroutineNode`, etc.)
    type_pat = r"(?:var|int|float|double|long|bool|string|FP|CoroutineNode|AdventureActor|PlayerAdventureActor|MonsterAdventureActor|BuffEntity|LogicEntity|List<[^>]+>|Dictionary<[^>]+>|HashSet<[^>]+>|[A-Z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)"
    # Inside `for (int i = 0; ...)`
    s = re.sub(rf"\bfor\s*\(\s*{type_pat}\s+([a-zA-Z_]\w*)\s*=", r"for (let \1 =", s)
    # Statement-level declarations: after `{`, `;`, or start of line
    s = re.sub(rf"(^|[{{;\n])([ \t]*){type_pat}\s+([a-z_][A-Za-z0-9_]*)\s*([=;])", r"\1\2let \3 \4", s)

    # Prefix class fields and methods with `this.` when not preceded by `.` or `super.` or `this.` or `let ` or `const ` or `function `
    member_set = (field_names | method_names) - CS_KEYWORDS
    if member_set:
        # Sort longest first
        pat = r"(?<![.\w$])(" + "|".join(re.escape(x) for x in sorted(member_set, key=len, reverse=True)) + r")(?![\w$])"
        # Protect string literals while replacing
        parts = re.split(r'("(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\')', s)
        for idx in range(0, len(parts), 2):
            seg = parts[idx]
            def repl_mem(m):
                name = m.group(1)
                start = m.start()
                before = seg[max(0, start - 20):start]
                # Don't prefix if declared as local `let name` or `const name` or object key `name:`
                if re.search(r"\b(?:let|const|function)\s+$", before):
                    return name
                if re.search(r"(?:this|super)\.$", before):
                    return name
                after = seg[m.end():m.end() + 5]
                if re.match(r"^\s*:(?!:)", after) and not re.search(r"\?\s*$", before):
                    return name
                return "this." + name
            parts[idx] = re.sub(pat, repl_mem, seg)
        s = "".join(parts)

    # Fix any `this.this.` or `super.this.`
    s = s.replace("this.this.", "this.").replace("super.this.", "super.")

    # Prepend pattern-matched local declarations at top of block if any
    if pat_vars:
        # Exclude any var already declared via `let <name>` inside this method body
        already_let = set(re.findall(r"\blet\s+([A-Za-z_]\w*)\b", s))
        need = sorted(pat_vars - already_let)
        if need:
            decls = "var " + ", ".join(need) + ";\n"
            bi = s.find("{")
            if bi >= 0:
                s = s[:bi+1] + "\n" + decls + s[bi+1:]

    return s


def transpile_class(cname, raw_body):
    members = split_top_level_members(raw_body)
    field_names = set()
    method_names = set()
    field_inits = []
    getters = []
    methods = []

    # Always include base class fields/methods from DiscScriptBase
    base_members = {
        "_actor", "GetDiscInfo", "GetDiscSkillv", "GetSkillLevel",
        "AddBuffToGroup", "AddBuffToMainControl", "AddBuffToSupport",
        "StartLogicCoroutine", "StopLogicCoroutine",
    }

    parsed = []
    for mem in members:
        # Property with => : `private AdventureActor mainCtrActor => ...;`
        pm = re.match(r"^(?:public|private|protected|internal)?\s*(?:static\s+)?[\w<>,\.\?\[\]]+\s+([A-Za-z_]\w*)\s*=>\s*(.+);$", mem, re.S)
        if pm:
            pname, pexpr = pm.group(1), pm.group(2).strip()
            field_names.add(pname)
            parsed.append(("getter", pname, pexpr))
            continue

        # Method: `... ReturnType Name(params) { ... }`
        mm = re.match(
            r"^(?:public|private|protected|internal)?\s*(?:static\s+)?(?:override\s+|virtual\s+|new\s+)*"
            r"([A-Za-z_][\w<>,\.\?\[\]\(\)\s]*?)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(\{.*\})$",
            mem, re.S
        )
        if mm:
            ret_type, mname, params_str, mbody = mm.group(1).strip(), mm.group(2), mm.group(3).strip(), mm.group(4)
            method_names.add(mname)
            parsed.append(("method", ret_type, mname, params_str, mbody))
            continue

        # Field: `private [const|readonly] Type name [= expr];` (allow spaces inside generic `<K, V>`)
        fm = re.match(
            r"^(?:public|private|protected|internal)?\s*(?:const\s+|static\s+|readonly\s+)*"
            r"([A-Za-z_][\w<>,\.\?\[\]\s]*?)\s+([A-Za-z_]\w*)(?:\s*=\s*(.+))?;$",
            mem, re.S
        )
        if fm:
            ftype, fname, finit = fm.group(1), fm.group(2), fm.group(3)
            field_names.add(fname)
            parsed.append(("field", ftype, fname, finit.strip() if finit else None))
            continue

    all_fields = field_names | {"_actor"}
    all_methods = method_names | base_members

    for item in parsed:
        kind = item[0]
        if kind == "field":
            _, ftype, fname, finit = item
            if finit is None:
                if ftype in ("int", "float", "double", "long", "FP"):
                    val = "0"
                elif ftype == "bool":
                    val = "false"
                else:
                    val = "null"
            else:
                val = transpile_expr_and_body(finit, all_fields, all_methods)
            field_inits.append(f"        this.{fname} = {val};")
        elif kind == "getter":
            _, pname, pexpr = item
            js_expr = transpile_expr_and_body(pexpr, all_fields, all_methods)
            getters.append(f"    get {pname}() {{ return {js_expr}; }}")
        elif kind == "method":
            _, ret_type, mname, params_str, mbody = item
            # Extract parameter names (strip types and defaults)
            js_params = []
            local_params = set()
            if params_str:
                for p in params_str.split(","):
                    p = p.strip()
                    if not p:
                        continue
                    default_part = ""
                    if "=" in p:
                        p, dval = p.split("=", 1)
                        p = p.strip()
                        default_part = " = " + transpile_expr_and_body(dval.strip(), set(), set())
                    tokens = p.split()
                    pname = tokens[-1]
                    local_params.add(pname)
                    js_params.append(pname + default_part)
            # Exclude local param names from `this.` prefixing
            body_js = transpile_expr_and_body(mbody, all_fields - local_params, all_methods - local_params)
            # Bind method references passed to AddEventListener("...", this.OnFoo) -> this._bind(this.OnFoo)
            body_js = re.sub(r"AddEventListener\(([^,]+),\s*(this\.[A-Za-z_]\w*)\)", r"AddEventListener(\1, \2.bind(this), '\2')", body_js)
            body_js = re.sub(r"RemoveEventListener\(([^,]+),\s*(this\.[A-Za-z_]\w*)\)", r"RemoveEventListener(\1, '\2')", body_js)
            star = "*" if "IEnumerator" in ret_type else ""
            methods.append(f"    {star}{mname}({', '.join(js_params)}) {body_js}")

    # Analyze approximation metadata
    meta = []
    if "CheckBuffByBuffTag(" in raw_body or ".buffTags" in raw_body or "AdventureActorGetBuff" in raw_body and ".from" in raw_body:
        meta.append("External buffs may be missing")
    if "ADVENTURE_ACTOR_PROACTIVE_REDUCESKILLSECTION" in raw_body:
        meta.append("Skill section changes may be missing")
    if "IsBossMonster(" in raw_body or "monsterInfo.epicType" in raw_body:
        meta.append("Target rank assumed")
    if "TSRandom.Range(" in raw_body:
        meta.append("Random outcomes assumed 100%")
    if "SearchNearTargetsByCircle(" in raw_body or "SearchByRange(" in raw_body:
        meta.append("Target distance")
    if "ILRuntimeAPI.HitActor(" in raw_body or "ILRuntimeAPI.CircleAreaHit(" in raw_body or "GetHearRangeSearch(" in raw_body:
        meta.append("Disc-generated attacks")
    if "OnActorEnter(" in raw_body or "OnActorLeave(" in raw_body:
        meta.append("OnField")
    if "OnElementMarkTrigger(" in raw_body:
        meta.append("MarkTrigger")
    if "ACTOR_REFRESH_FATECARD_INFO" in raw_body:
        meta.append("FateCardCount")
    if "ADVENTURE_ACTOR_SPAWN" in raw_body or "GetAllSummons(" in raw_body:
        meta.append("SummonSpawn")
    if "ACTOR_ADD_SHIELD" in raw_body:
        meta.append("ShieldAdd")
    if "OnToughnessState(" in raw_body or "monsterToughnessInfo" in raw_body:
        meta.append("Toughness")
    if "OnPerfectDodge(" in raw_body:
        meta.append("PerfectDodge")
    if "ACTOR_HP_CHANGED" in raw_body or "hpPercentage" in raw_body or "actorHealthInfo" in raw_body:
        meta.append("HpChange")
    if "AddEnergy(" in raw_body:
        meta.append("Energy")
    if ".AddShield(" in raw_body:
        meta.append("ShieldGrant")
    if "ACTOR_SHOOT_COST" in raw_body:
        meta.append("ShootCost")
    if "OnUpdate(" in raw_body:
        meta.append("TickUpdate")
    if "OnReceiveAttack(" in raw_body:
        meta.append("ReceiveAttack")
    if "OnLevelSuccess(" in raw_body:
        meta.append("LevelSuccess")
    if "isStun" in raw_body:
        meta.append("StunState")
    if "onceAttackTargetCount" in raw_body:
        meta.append("HitTargetCount")

    lines = [
        f"class {cname} extends DiscScriptBase {{",
        "    constructor(rt) {",
        "        super(rt);",
        *field_inits,
        "    }",
        *getters,
        *methods,
        "}",
    ]
    return "\n".join(lines), meta


def main():
    hf_path = find_latest_hotfix()
    print(f"Reading {hf_path}...")
    with open(hf_path, "r", encoding="utf-8", errors="replace") as f:
        text = f.read()

    out_classes = []
    registry = []
    meta_map = {}

    for m in re.finditer(r"public class (Disc_\w+)\s*:\s*DiscScriptBase\s*\{", text):
        cname = m.group(1)
        open_idx = text.find("{", m.start())
        close_idx = extract_brace_block(text, open_idx)
        raw_body = text[open_idx + 1:close_idx]
        js_cls, meta = transpile_class(cname, raw_body)
        out_classes.append(js_cls)
        did = cname.replace("Disc_", "")
        registry.append(f"    '{did}': {cname},")
        if meta:
            meta_map[did] = meta

    header = f"""// ─── AUTO-GENERATED by Log Viewer/tools/gen_disc_scripts.py ─────────────────
// Source: {os.path.relpath(hf_path, REPO_ROOT)}
// Total classes: {len(out_classes)}
// Do not edit by hand; re-run gen_disc_scripts.py after updating Hotfix.decompiled.cs.

import {{ DiscScriptBase, HotfixEnum, CommonDefine, CommonHelper }} from './discScriptRuntime.js';

"""
    footer = (
        "\nexport const DISC_SCRIPT_CLASSES = {\n"
        + "\n".join(registry)
        + "\n};\n\nexport const DISC_SCRIPT_META = "
        + json.dumps(meta_map, separators=(",", ":"))
        + ";\n"
    )

    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        f.write(header + "\n\n".join(out_classes) + footer)

    print(f"Wrote {len(out_classes)} classes to {OUT_PATH}")


if __name__ == "__main__":
    main()
