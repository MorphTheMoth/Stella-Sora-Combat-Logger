// ─── engine/state.js ──────────────────────────────────────────────────────────
// Single explicit CalcState container holding all damage-calculation knobs,
// overrides, level tables, and per-state memo caches. Serializable to/from the
// calc Web Worker with zero DOM dependencies.

export function createCalcState() {
    return {
        disabled: new Set(),
        bonus: {},
        effectsDisabled: new Set(),
        charsDisabled: new Set(),
        effectLevelOverrides: new Map(),
        discOverrideKeys: new Set(),
        discOverrideVersion: -1,

        potLevels: new Map(),
        skillLevels: new Map(),
        noteLevels: new Map(),
        charLevels: new Map(),
        discLevels: new Map(),
        recordBuildLevel: null,

        effectPot: new Map(),
        skillScaled: new Map(),
        inferredRoles: new Map(),

        originRecord: null,
        levelTablesSig: null,
        levelTablesStamp: { sig: null, ver: -1 },
        stateVersion: 1,
        levelStateVersion: 1,
        recordStampVersion: 1,

        // Per-state memo caches (not serialized across worker boundary)
        _gloMemo: new WeakMap(),
        _potOffNamesVersion: -1,
        _potOffNamesSet: new Set(),
        _recordSigCache: new WeakMap(),
    };
}

export function bumpStateVersion(ctx) {
    ctx.stateVersion++;
    return ctx.stateVersion;
}

export function bumpLevelState(ctx) {
    ctx.levelStateVersion++;
    return ctx.levelStateVersion;
}

export function resetCalcState(ctx) {
    ctx.disabled.clear();
    ctx.bonus = {};
    ctx.effectsDisabled.clear();
    ctx.charsDisabled.clear();
    ctx.effectLevelOverrides.clear();
    ctx.discOverrideKeys.clear();
    ctx.discOverrideVersion = -1;

    ctx.potLevels.clear();
    ctx.skillLevels.clear();
    ctx.noteLevels.clear();
    ctx.charLevels.clear();
    ctx.discLevels.clear();
    ctx.recordBuildLevel = null;

    ctx.inferredRoles.clear();
    ctx.originRecord = null;
    ctx.levelTablesSig = null;
    ctx.levelTablesStamp = { sig: null, ver: -1 };
    ctx._gloMemo = new WeakMap();
    ctx._potOffNamesVersion = -1;
    ctx._potOffNamesSet.clear();
    ctx._recordSigCache = new WeakMap();

    ctx.levelStateVersion++;
    ctx.stateVersion++;
}

// ─── Per-hit record scoping ───────────────────────────────────────────────────
export function recordLevelSig(ctx, rec) {
    if (!rec) return null;
    let cached = ctx._recordSigCache.get(rec);
    if (cached !== undefined) return cached;
    const chars = (rec.chars || []).map(c => [
        Number(c.charId) || 0,
        Number(c.level) || 0,
        Number(c.advance) || 0,
        c.pots || null,
        c.skills || null,
        c.gems || null,
    ]).sort((a, b) => a[0] - b[0]);
    cached = JSON.stringify([chars, rec.notes || null, rec.discStats || null, rec.secondarySkills || null]);
    ctx._recordSigCache.set(rec, cached);
    return cached;
}

export function levelRecordMismatch(ctx, ev) {
    if (!ev) return false;
    if (ctx.levelTablesSig == null) return false;
    if (ev._levelSig === undefined) ev._levelSig = recordLevelSig(ctx, ev._recordRef || null);
    return ev._levelSig !== ctx.levelTablesSig;
}

export function invalidateRecordSig(ctx, rec) {
    if (rec) ctx._recordSigCache.delete(rec);
    if (rec && ctx.originRecord && rec === ctx.originRecord) {
        ctx.levelTablesSig = recordLevelSig(ctx, rec);
    }
    bumpLevelState(ctx);
}

// ─── Worker serialization ─────────────────────────────────────────────────────
// Produce a plain structured-cloneable snapshot of all mutable calc knobs.
// Excludes WeakMaps and heavy table references (worker owns its own tables).
export function serializeCalcState(ctx) {
    // Strip non-essential heavy `meta` from discLevels? `meta` is small and plain
    // objects, so cloning discLevels directly is fast and keeps worker identical.
    return {
        disabled: new Set(ctx.disabled),
        bonus: { ...ctx.bonus },
        effectsDisabled: new Set(ctx.effectsDisabled),
        charsDisabled: new Set(ctx.charsDisabled),
        effectLevelOverrides: new Map(ctx.effectLevelOverrides),
        discOverrideKeys: new Set(ctx.discOverrideKeys),
        discOverrideVersion: ctx.discOverrideVersion,
        potLevels: new Map([...ctx.potLevels].map(([k, v]) => [k, { ...v }])),
        skillLevels: new Map([...ctx.skillLevels].map(([k, v]) => [k, { ...v, bonusByRow: (v.bonusByRow || []).map(b => [...b]) }])),
        noteLevels: new Map([...ctx.noteLevels].map(([k, v]) => [k, { ...v, bonusByRow: (v.bonusByRow || []).map(b => [...b]) }])),
        charLevels: new Map([...ctx.charLevels].map(([k, v]) => [k, { ...v }])),
        discLevels: new Map([...ctx.discLevels].map(([k, v]) => [k, {
            ...v,
            harmonies: (v.harmonies || []).map(h => h ? { ...h } : null),
        }])),
        recordBuildLevel: ctx.recordBuildLevel ? { ...ctx.recordBuildLevel } : null,
        inferredRoles: new Map(ctx.inferredRoles),
        stateVersion: ctx.stateVersion,
        levelStateVersion: ctx.levelStateVersion,
        recordStampVersion: ctx.recordStampVersion,
    };
}

export function applyCalcStateSnapshot(ctx, snap) {
    ctx.disabled = snap.disabled;
    ctx.bonus = snap.bonus;
    ctx.effectsDisabled = snap.effectsDisabled;
    ctx.charsDisabled = snap.charsDisabled;
    ctx.effectLevelOverrides = snap.effectLevelOverrides;
    ctx.discOverrideKeys = snap.discOverrideKeys;
    ctx.discOverrideVersion = snap.discOverrideVersion;
    ctx.potLevels = snap.potLevels;
    ctx.skillLevels = snap.skillLevels;
    ctx.noteLevels = snap.noteLevels;
    ctx.charLevels = snap.charLevels;
    ctx.discLevels = snap.discLevels;
    ctx.recordBuildLevel = snap.recordBuildLevel ? { ...snap.recordBuildLevel } : null;
    ctx.inferredRoles = snap.inferredRoles;
    ctx.stateVersion = snap.stateVersion;
    ctx.levelStateVersion = snap.levelStateVersion;
    ctx.recordStampVersion = snap.recordStampVersion;
    ctx.levelTablesSig = recordLevelSig(ctx, ctx.originRecord);
    ctx.levelTablesStamp = { sig: ctx.levelTablesSig, ver: ctx.levelStateVersion };
    ctx._gloMemo = new WeakMap();
    ctx._potOffNamesVersion = -1;
}
