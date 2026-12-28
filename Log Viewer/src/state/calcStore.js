// ─── state/calcStore.js ───────────────────────────────────────────────────────
// Single source of truth for combat calculation state on the main thread,
// user mutations, quick toggles, tab-scoped defaults, and Web Worker sync.
//
// Zero per-hit full-log loops run on the main thread during interactive edits:
//   - Visible ~20 rows in Dmg Calc compute synchronously via src/engine/damage.js.
//   - All full-log totals, damage share, WBA, char deltas, Effect Impact,
//     Emblems Comparison, and Analytics run asynchronously in calcWorker.js.

import { hitSkillStr } from '../core/utils.js';
import { getActiveTab } from '../core/tabs.js';
import {
    effectValueTable,
    dcPotLevelable,
    resolveRecordDiscName,
    dcDiscLadder,
    dcDiscPartForEffect,
} from '../data/tables.js';
import {
    getOriginRecord,
    setOriginRecord,
    invalidateRecordEmblemRows,
    recomputeRecordEmblemDelta,
} from '../data/recordEffects.js';
import { clearEventDetailCache } from '../data/logLoader.js';
import {
    createCalcState,
    bumpStateVersion,
    bumpLevelState,
    resetCalcState,
    serializeCalcState,
    invalidateRecordSig,
} from '../engine/state.js';
import {
    DC_CHAR_TIER_START,
    dcCharTierMin,
    dcCharTierMax,
    dcEffectOwnerCharId,
    dcEffectSkillSlot,
    dcPotEffectiveLevel,
    dcEnsurePotLevel,
    dcSkillMaxLevel,
    dcSkillEffectiveLevel,
    dcEnsureSkillLevel,
    dcCharLadder,
    dcCharEffectiveIdx,
    dcNoteEffectiveLevel,
    dcEnsureNoteLevel,
    dcDiscCopiesMax,
    dcReconcileDiscCompositeLevels,
    dcRefreshDiscOverrides,
    dcIsTalentRow,
    dcEnsureLevelTables,
    dcGetLevelOverride,
} from '../engine/levelTables.js';
import { dcRewirePotKeys, dcHitCharName } from '../engine/damage.js';
import {
    POT_LEVEL,
    dcCharOwnsSource,
    dcDiscNameOf,
    dcTalentGroupKey,
    dcGroupSourceMatcher,
    dcPlayerCharNames,
    dcPotSkillTitlesOf,
} from '../engine/simulations.js';
import {
    filterState,
    fcFullPass,
    fcFollowAutoDefender,
    fcRenderSelects,
} from './filters.js';
import { calcClient } from '../worker/calcClient.js';
import { applySharedRecord } from '../engine/recordShare.js';

export async function restoreSharedRecordEdits(snapshot) {
    refilterHits({ immediate: true });
    const record = getOriginRecord();
    if (!record) throw new Error('Shared edits require a record in the log.');
    applySharedRecord(ctx, record, snapshot, filteredHits);
    // Synchronize the edited record before resolving the talent effect keys.
    await calcClient.updateRecord(record, true);
    const fv = filteredVersion;
    const sv = ctx.recordStampVersion;
    const result = await calcClient.setFiltered(filteredHits);
    if (!result || !applyCollectedFromWorker(fv, sv, result.collectedEffects)) throw new Error('Could not initialize shared record edits.');
    for (const group of snapshot.talentGroups || []) {
        if (Array.isArray(group) && group.length === 2) setTalentOff(group[0], group[1], true);
    }
    commitRecordEmblemEdit(record);
}

// ─── Tab-scoped field defaults ────────────────────────────────────────────────
export const DC_TAB_FIELD_DEFAULTS = [
    { key: 'critRate', tabs: ['effectimpact', 'emblemscomp', 'discs', 'record'] },
    { key: 'envAmend', tabs: ['effectimpact', 'emblemscomp', 'discs', 'record'] },
];

// ─── Core store state ─────────────────────────────────────────────────────────
export const ctx = createCalcState();

let filteredHits = [];
let filteredVersion = 0;
let collectedCache = { key: null, rows: [] };

export const uiState = {
    compares: [],         // [{ id, name, value }]
    compareSeq: 0,
    charEffectKeys: new Map(),  // charName -> Set<effectKey>
    groupEffectKeys: new Map(), // groupKey -> Set<effectKey>
    potsMaxLvl6: { active: false, prev: new Map() },
    potsAllLvl6: { active: false, prev: new Map() },
    potRestore: new Map(),      // potId -> level to restore
    tabFieldChoices: new Map(), // '<key>@<tab>' -> boolean
    sourceOpenStates: {},       // gkey -> boolean
    showCharDeltas: true,
    totals: {
        totalCalc: 0,
        totalInGame: 0,
        durationSec: 0,
        hitCount: 0,
        byChar: [],
        wba: null,
    },
    charDeltas: {
        baseTotal: 0,
        deltas: {},
        quick: {},
        ready: false,
    },
};

// Subscriber hooks registered by UI modules (wired in main.js)
const hooks = {
    onImmediateChange: null,  // () => void - paint Record, FormulaBar, Effects, CharList, visible VL
    onTotalsUpdated: null,    // (totals) => void
    onDeltasUpdated: null,    // (charDeltas) => void
    onAfterWorkerSync: null,  // (opts) => void - trigger active tab (EI / Emblems / Analytics)
    onUpdatingChange: null,   // (isUpdating) => void
};

export function setCalcStoreHooks(h) {
    Object.assign(hooks, h);
}

// ─── Updating indicator (sweeping hairline on #dcTotalsHead) ──────────────────
const UPDATING_SHOW_DELAY_MS = 150;
let _updatingTimerPending = false;
let _totalsInFlight = 0;
let _updatingVisible = false;
let _updatingDelayTimer = null;

function applyUpdatingIndicator(visible) {
    if (_updatingVisible === visible) return;
    _updatingVisible = visible;
    const head = document.getElementById('dcTotalsHead');
    if (head) head.classList.toggle('dc-busy', visible);
    if (hooks.onUpdatingChange) hooks.onUpdatingChange(visible);
}

function syncUpdatingClass() {
    const active = _updatingTimerPending || _totalsInFlight > 0;
    if (!active) {
        if (_updatingDelayTimer) {
            clearTimeout(_updatingDelayTimer);
            _updatingDelayTimer = null;
        }
        applyUpdatingIndicator(false);
        return;
    }
    if (!_updatingVisible && !_updatingDelayTimer) {
        _updatingDelayTimer = setTimeout(() => {
            _updatingDelayTimer = null;
            if (_updatingTimerPending || _totalsInFlight > 0) {
                applyUpdatingIndicator(true);
            }
        }, UPDATING_SHOW_DELAY_MS);
    }
}

// ─── Filtered hits & collected effects accessors ──────────────────────────────
export function getFilteredHits() { return filteredHits; }
export function getFilteredVersion() { return filteredVersion; }

function collectKey() {
    return `${filteredVersion}|${ctx.recordStampVersion}`;
}

export function getCollectedEffects() {
    return collectedCache.rows;
}

export function isCollectCacheValid() {
    return collectedCache.key === collectKey();
}

export function invalidateCollectedCache() {
    collectedCache.key = null;
}

function applyCollectedFromWorker(fv, sv, rows) {
    if (!rows || filteredVersion !== fv || ctx.recordStampVersion !== sv) return false;
    collectedCache = { key: `${fv}|${sv}`, rows };
    dcRewirePotKeys(ctx, rows);
    const compIds = new Set();
    for (let i = 0; i < rows.length; i++) {
        const ef = rows[i];
        if (ef.configId == null) continue;
        if (dcDiscPartForEffect(ef.configId)?.part === 'stat') compIds.add(Number(ef.configId));
        if (ef.levelTypeData === 3 && ef.levelData != null) {
            ctx.skillScaled.set(ef.configId, ef.levelData);
            if (ef.valueConfigId != null && ef.valueConfigId > ef.configId) {
                const cid = ef.fromAttrDict ? (ef._charId ?? null) : (dcEffectOwnerCharId(ef.configId) ?? ef._charId);
                if (cid != null) {
                    const slot = dcEffectSkillSlot(ctx, ef.configId, ef.levelData, cid);
                    dcEnsureSkillLevel(ctx, cid, slot, Math.round((ef.valueConfigId - ef.configId) / 10));
                }
            }
        } else if (ef.levelTypeData === 5 && ef.levelData != null) {
            const curL = (ef.valueConfigId != null && ef.valueConfigId > ef.configId)
                ? Math.round((ef.valueConfigId - ef.configId) / 10) : 0;
            dcEnsureNoteLevel(ctx, ef.levelData, curL);
        } else if (ef.levelSource != null && !dcIsTalentRow(ef)) {
            const lo0 = ef.configId - (ef.configId % 1000);
            if (ef.valueConfigId != null && ef.valueConfigId > lo0) {
                dcEnsurePotLevel(ctx, ef.levelSource, Math.floor(((ef.valueConfigId - lo0) % 100) / 10), ef._charId);
            }
        }
    }
    if (compIds.size && dcReconcileDiscCompositeLevels(ctx, compIds)) {
        dcRefreshDiscOverrides(ctx);
        syncStateToWorker(null);
    }
    return true;
}

// ─── Filter pass + worker sync ────────────────────────────────────────────────
function hitSearchText(ev) {
    const hc = ev.HitConfig || {};
    const dp = ev.DamageParams || {};
    const attName = ev.AttackerDisplay || ev.Attacker || '?';
    const baseMult = dp.skillPercentAmend != null ? ` [${(dp.skillPercentAmend / 10000).toFixed(2)}%]` : '';
    return `${attName}${hitSkillStr(hc)}${baseMult}`.toLowerCase();
}

export function applyHitsFilters() {
    let evs = fcFullPass('hits');
    if (fcFollowAutoDefender('hits')) evs = fcFullPass('hits');
    const q = filterState.hitSearchQuery.trim().toLowerCase();
    if (q) {
        evs = evs.filter(e => hitSearchText(e).includes(q));
    }
    return evs;
}

export function refilterHits(opts = {}) {
    ctx.originRecord = getOriginRecord();
    filteredHits = applyHitsFilters();
    filteredVersion++;
    collectedCache.key = null;
    filterState.dirtyHits = false;
    fcRenderSelects('hits', true);

    dcEnsureLevelTables(ctx, filteredHits);
    dcRefreshDiscOverrides(ctx);

    const fv = filteredVersion;
    const sv = ctx.recordStampVersion;
    calcClient.setFiltered(filteredHits).then(res => {
        if (res && applyCollectedFromWorker(fv, sv, res.collectedEffects)) {
            syncCharEffectKeys();
            syncQuickToggles();
            if (hooks.onCollectedUpdated) hooks.onCollectedUpdated();
        }
    }).catch(() => {});

    syncStateToWorker(null);
    scheduleWorkerCompute({
        delay: opts.immediate ? 0 : 16,
        refreshActiveTab: opts.refreshActiveTab !== false,
    });
    if (hooks.onImmediateChange) hooks.onImmediateChange({ resetScroll: !!opts.resetScroll, refiltered: true });
}

// ─── Worker sync & coalesced compute pipeline ─────────────────────────────────
let _computeTimer = null;
let _pendingRefreshTab = false;
let _lastSyncedVersion = -1;
let _lastSyncedLevelVersion = -1;
let _lastSyncedStamp = -1;

export function syncStateToWorker(changeKeys = null) {
    ctx.originRecord = getOriginRecord();
    _lastSyncedVersion = ctx.stateVersion;
    _lastSyncedLevelVersion = ctx.levelStateVersion;
    _lastSyncedStamp = ctx.recordStampVersion;
    return calcClient.syncState(serializeCalcState(ctx), changeKeys);
}

function ensureWorkerStateSynced() {
    if (_lastSyncedVersion !== ctx.stateVersion
        || _lastSyncedLevelVersion !== ctx.levelStateVersion
        || _lastSyncedStamp !== ctx.recordStampVersion) {
        syncStateToWorker(null);
    }
}

export function buildQuickToggleSpecs() {
    const rec = getOriginRecord();
    const specs = [];
    if (rec && collectedCache.rows.length) {
        const discNames = new Set();
        for (const ef of collectedCache.rows) {
            if (ef.source !== 'Discs') continue;
            const n = dcDiscNameOf(ef.name);
            if (n) discNames.add(n);
        }
        const recOrder = new Map();
        (rec.discStats || []).forEach((d, i) => {
            const nm = resolveRecordDiscName(d.id);
            if (nm && !recOrder.has(nm)) recOrder.set(nm, i);
        });
        const sorted = [...discNames].sort((a, b) => {
            const ia = recOrder.has(a) ? recOrder.get(a) : Infinity;
            const ib = recOrder.has(b) ? recOrder.get(b) : Infinity;
            return ia !== ib ? ia - ib : a.localeCompare(b);
        });
        for (const dn of sorted) {
            specs.push({
                kind: 'group',
                groupKey: `disc:${dn}`,
                label: dn,
                title: `Disable all effects and stat changes of the disc "${dn}" (stat rows + Melody/Harmony buffs + bonus notes)`,
                enableStyle: false,
                strikeWhenActive: true,
                section: 'discs',
            });
        }
    }
    specs.push(
        {
            kind: 'field',
            fieldKey: 'critRate',
            label: 'Average Crit Rate',
            title: 'Same switch as the CritRate field in the Dmg Calc formula bar',
            enableStyle: true,
            strikeWhenActive: false,
            section: 'crit',
        },
        {
            kind: 'field',
            fieldKey: 'envAmend',
            label: 'Disable Env Amend',
            title: 'Same switch as the EnvAmd field in the Dmg Calc formula bar',
            enableStyle: false,
            strikeWhenActive: false,
            section: 'crit',
        },
        {
            kind: 'potsMax',
            label: 'Pots Max Lvl 6',
            title: 'Force every Potentials above level 6 to level 6',
            enableStyle: true,
            strikeWhenActive: false,
            section: 'static',
        },
        {
            kind: 'potsAll',
            label: 'Pots All Lvl 6',
            title: 'Force every Potentials to level 6',
            enableStyle: true,
            strikeWhenActive: false,
            section: 'static',
        },
        {
            kind: 'group',
            groupKey: 'bossblitz',
            label: 'Boss Blitz',
            title: 'Disable all Boss Blitz effects',
            enableStyle: false,
            strikeWhenActive: true,
            section: 'static',
        },
        {
            kind: 'group',
            groupKey: 'talents',
            label: 'Talents',
            title: 'Disable all Talent effects',
            enableStyle: false,
            strikeWhenActive: true,
            section: 'static',
        },
        {
            kind: 'group',
            groupKey: 'emblems',
            label: 'Emblems',
            title: 'Disable all Emblem effects',
            enableStyle: false,
            strikeWhenActive: true,
            section: 'static',
        },
    );
    return specs;
}

export function serializeGroupKeys() {
    return [...uiState.groupEffectKeys].map(([k, s]) => [k, [...s]]);
}

export function scheduleWorkerCompute(opts = {}) {
    if (opts.refreshActiveTab !== false) _pendingRefreshTab = true;
    const delay = opts.delay != null ? opts.delay : 16;

    if (_computeTimer) {
        clearTimeout(_computeTimer);
        _computeTimer = null;
    }

    const run = async () => {
        _computeTimer = null;
        _updatingTimerPending = false;
        const doRefreshTab = _pendingRefreshTab;
        _pendingRefreshTab = false;
        ensureWorkerStateSynced();

        try {
            _totalsInFlight++;
            syncUpdatingClass();
            let totals;
            try {
                totals = await calcClient.computeTotals();
            } finally {
                _totalsInFlight = Math.max(0, _totalsInFlight - 1);
                syncUpdatingClass();
            }
            if (totals) {
                uiState.totals = totals;
                if (hooks.onTotalsUpdated) hooks.onTotalsUpdated(totals);
            }
            // Prioritize the visible active tab (Effect Impact / Emblems / Analytics)
            // before computing secondary sidebar char & quick-toggle deltas.
            if (doRefreshTab && hooks.onAfterWorkerSync) {
                await hooks.onAfterWorkerSync();
            }
            if (uiState.showCharDeltas) {
                const charList = dcPlayerCharNames(filteredHits);
                const specs = buildQuickToggleSpecs();
                const deltas = await calcClient.computeCharDeltas({
                    charList,
                    charEffectKeys: [...uiState.charEffectKeys].map(([k, s]) => [k, [...s]]),
                    groupEffectKeys: serializeGroupKeys(),
                    potsMaxActive: uiState.potsMaxLvl6.active,
                    potsMaxPrev: [...uiState.potsMaxLvl6.prev.entries()],
                    potsAllActive: uiState.potsAllLvl6.active,
                    potsAllPrev: [...uiState.potsAllLvl6.prev.entries()],
                    quickToggleSpecs: specs.map(s => ({
                        kind: s.kind,
                        label: s.label,
                        fieldKey: s.fieldKey,
                        groupKey: s.groupKey,
                    })),
                });
                if (deltas) {
                    uiState.charDeltas = { ...deltas, ready: true };
                    if (hooks.onDeltasUpdated) hooks.onDeltasUpdated(uiState.charDeltas);
                }
            }
        } catch (err) {
            console.error('[calcStore] worker compute error:', err);
        }
    };

    if (delay <= 0) {
        _updatingTimerPending = false;
        run();
    } else {
        _updatingTimerPending = true;
        syncUpdatingClass();
        _computeTimer = setTimeout(run, delay);
    }
}

export function requestCharDeltasNow() {
    uiState.showCharDeltas = true;
    uiState.charDeltas.ready = false;
    scheduleWorkerCompute({ delay: 0, refreshActiveTab: false });
}

export function hideCharDeltas() {
    // Keep showCharDeltas = true (Calculate button was removed); only invalidate
    // cached deltas and cancel in-flight delta compute so the next wave recomputes.
    uiState.showCharDeltas = true;
    uiState.charDeltas.ready = false;
    calcClient.cancelChannel('deltas');
}

// ─── Core mutation dispatcher ─────────────────────────────────────────────────
export function applyCalcMutation(changedKeys = null, opts = {}) {
    bumpStateVersion(ctx);
    bumpLevelState(ctx);
    dcRefreshDiscOverrides(ctx);
    // Keep collectedCache warm across level/toggle edits (unique effect list only
    // changes on refilter or emblem restamp - avoids synchronous O(hits) scan!).

    if (opts.hideDeltas) hideCharDeltas();
    syncStateToWorker(changedKeys);

    // Paint lightweight interactive surfaces immediately (<2ms)
    if (hooks.onImmediateChange) hooks.onImmediateChange({ mutated: true, changedKeys });

    scheduleWorkerCompute({
        delay: opts.delay != null ? opts.delay : 16,
        refreshActiveTab: opts.refreshActiveTab !== false,
    });
}

// ─── Tab-scoped field defaults (critRate / envAmend) ──────────────────────────
export function tabFieldDefaultOn(key, tab) {
    const d = DC_TAB_FIELD_DEFAULTS.find(f => f.key === key);
    return !!d && d.tabs.includes(tab);
}

export function tabFieldWanted(key, tab) {
    const choice = uiState.tabFieldChoices.get(`${key}@${tab}`);
    return choice === undefined ? tabFieldDefaultOn(key, tab) : choice;
}

export function syncCritModeForTab(tab) {
    let changed = false;
    for (const { key } of DC_TAB_FIELD_DEFAULTS) {
        const want = tabFieldWanted(key, tab);
        if (want === ctx.disabled.has(key)) continue;
        if (want) ctx.disabled.add(key);
        else ctx.disabled.delete(key);
        changed = true;
    }
    if (!changed) return false;
    bumpStateVersion(ctx);
    syncStateToWorker(null);
    return true;
}

// ─── Quick-toggle helpers ─────────────────────────────────────────────────────
function potsApply(state, onlyAboveMax) {
    const activePots = new Set();
    for (const ef of getCollectedEffects()) {
        if (ef.levelSource != null) activePots.add(ef.levelSource);
    }
    for (const potId of activePots) {
        const st = ctx.potLevels.get(potId);
        if (!st) continue;
        if (dcPotEffectiveLevel(ctx, st) === POT_LEVEL) continue;
        if (onlyAboveMax && dcPotEffectiveLevel(ctx, st) <= POT_LEVEL) continue;
        if (!state.prev.has(potId)) state.prev.set(potId, st.change || 0);
        st.change = POT_LEVEL - st.recordLv - st.bonus;
    }
    bumpLevelState(ctx);
}

function potsRevert(state) {
    for (const [potId, prev] of state.prev) {
        const st = ctx.potLevels.get(potId);
        if (st) st.change = prev;
    }
    state.prev.clear();
    bumpLevelState(ctx);
}

export function syncQuickToggles() {
    for (const [groupKey, keys] of uiState.groupEffectKeys) {
        const matcher = dcGroupSourceMatcher(groupKey);
        const newKeys = new Set();
        for (const ef of getCollectedEffects()) {
            if (matcher(ef.source, ef.name)) newKeys.add(ef.key);
        }
        for (const k of newKeys) ctx.effectsDisabled.add(k);
        for (const k of keys) {
            if (!newKeys.has(k)) ctx.effectsDisabled.delete(k);
        }
        uiState.groupEffectKeys.set(groupKey, newKeys);
    }
    if (uiState.potsMaxLvl6.active) potsApply(uiState.potsMaxLvl6, true);
    if (uiState.potsAllLvl6.active) potsApply(uiState.potsAllLvl6, false);
}

export function syncCharEffectKeys() {
    if (!uiState.charEffectKeys.size) return;
    const effects = getCollectedEffects();
    for (const [name, keys] of uiState.charEffectKeys) {
        const newKeys = new Set();
        for (const ef of effects) {
            if (dcCharOwnsSource(name, ef.source)) newKeys.add(ef.key);
        }
        for (const k of dcPotSkillTitlesOf(filteredHits, name)) newKeys.add(k);
        for (const k of newKeys) ctx.effectsDisabled.add(k);
        for (const k of keys) {
            if (!newKeys.has(k)) ctx.effectsDisabled.delete(k);
        }
        uiState.charEffectKeys.set(name, newKeys);
    }
}

// ─── Public user actions ──────────────────────────────────────────────────────
export function toggleField(key) {
    if (ctx.disabled.has(key)) ctx.disabled.delete(key);
    else ctx.disabled.add(key);
    const tab = getActiveTab();
    if (tab && DC_TAB_FIELD_DEFAULTS.some(f => f.key === key)) {
        uiState.tabFieldChoices.set(`${key}@${tab}`, ctx.disabled.has(key));
    }
    applyCalcMutation(null, { hideDeltas: true });
}

export function setBonus(key, val) {
    const n = parseFloat(val);
    ctx.bonus[key] = Number.isNaN(n) ? 0 : n;
    applyCalcMutation(null, { hideDeltas: true });
}

export function toggleChar(name) {
    const turningOff = !ctx.charsDisabled.has(name);
    if (turningOff) {
        ctx.charsDisabled.add(name);
        const keys = new Set();
        for (const ef of getCollectedEffects()) {
            if (dcCharOwnsSource(name, ef.source)) keys.add(ef.key);
        }
        for (const k of dcPotSkillTitlesOf(filteredHits, name)) keys.add(k);
        uiState.charEffectKeys.set(name, keys);
        for (const k of keys) ctx.effectsDisabled.add(k);
    } else {
        ctx.charsDisabled.delete(name);
        const keys = uiState.charEffectKeys.get(name);
        if (keys) {
            for (const k of keys) ctx.effectsDisabled.delete(k);
            uiState.charEffectKeys.delete(name);
        }
    }
    applyCalcMutation(null, { hideDeltas: true });
}

export function toggleGroupDisable(groupKey) {
    let keys;
    if (!uiState.groupEffectKeys.has(groupKey)) {
        const matcher = dcGroupSourceMatcher(groupKey);
        keys = new Set();
        for (const ef of getCollectedEffects()) {
            if (matcher(ef.source, ef.name)) keys.add(ef.key);
        }
        uiState.groupEffectKeys.set(groupKey, keys);
        for (const k of keys) ctx.effectsDisabled.add(k);
    } else {
        keys = uiState.groupEffectKeys.get(groupKey);
        if (keys) for (const k of keys) ctx.effectsDisabled.delete(k);
        uiState.groupEffectKeys.delete(groupKey);
    }
    applyCalcMutation(new Set(keys || []));
}

export function togglePotsMaxLvl6() {
    uiState.potsMaxLvl6.active = !uiState.potsMaxLvl6.active;
    if (uiState.potsMaxLvl6.active) potsApply(uiState.potsMaxLvl6, true);
    else potsRevert(uiState.potsMaxLvl6);
    applyCalcMutation(null);
}

export function togglePotsAllLvl6() {
    uiState.potsAllLvl6.active = !uiState.potsAllLvl6.active;
    if (uiState.potsAllLvl6.active) potsApply(uiState.potsAllLvl6, false);
    else potsRevert(uiState.potsAllLvl6);
    applyCalcMutation(null);
}

export function toggleEffect(key) {
    if (ctx.effectsDisabled.has(key)) ctx.effectsDisabled.delete(key);
    else ctx.effectsDisabled.add(key);
    applyCalcMutation(new Set([key]), { hideDeltas: true });
}

export function disableAllEffects() {
    const effects = getCollectedEffects();
    if (!effects.length) return;
    for (const ef of effects) ctx.effectsDisabled.add(ef.key);
    applyCalcMutation(null, { hideDeltas: true });
}

export function enableAllEffects() {
    ctx.effectsDisabled.clear();
    for (const keys of uiState.charEffectKeys.values()) for (const k of keys) ctx.effectsDisabled.add(k);
    for (const keys of uiState.groupEffectKeys.values()) for (const k of keys) ctx.effectsDisabled.add(k);
    applyCalcMutation(null, { hideDeltas: true });
}

// ─── Potentials on/off + levels ───────────────────────────────────────────────
export function potIdOfEffect(ef) {
    if (!ef) return null;
    if (ef.levelSource != null) return Number(ef.levelSource);
    if (ef.linkPotential && ef.linkPotential.potId != null) return Number(ef.linkPotential.potId);
    return null;
}

export function potIsOff(potId) {
    const st = ctx.potLevels.get(Number(potId));
    return !!st && dcPotEffectiveLevel(ctx, st) <= 0;
}

export function potLoggedLevel(potId) {
    const st = ctx.potLevels.get(Number(potId));
    if (!st) return 0;
    const cap = !dcPotLevelable(potId) ? 1 : 9;
    return Math.min(Math.max(st.recordLv + st.bonus, 0), cap);
}

export function setPotOff(potId, off) {
    const id = Number(potId);
    const st = ctx.potLevels.get(id);
    if (!st) return false;
    const cur = dcPotEffectiveLevel(ctx, st);
    if (off) {
        if (cur > 0) uiState.potRestore.set(id, cur);
        if (cur !== 0) setPotLevel(id, 0);
        return true;
    }
    const back = uiState.potRestore.get(id) || potLoggedLevel(id) || 1;
    uiState.potRestore.delete(id);
    for (const e of getCollectedEffects()) {
        if (potIdOfEffect(e) === id) ctx.effectsDisabled.delete(e.key);
    }
    setPotLevel(id, back);
    return true;
}

export function togglePotOff(potId) {
    const st = ctx.potLevels.get(Number(potId));
    if (!st) return false;
    return setPotOff(potId, dcPotEffectiveLevel(ctx, st) > 0);
}

export function toggleEffectRow(key) {
    const ef = getCollectedEffects().find(e => e.key === key);
    const potId = potIdOfEffect(ef);
    if (potId != null && ctx.potLevels.has(potId)) {
        togglePotOff(potId);
        return;
    }
    toggleEffect(key);
}

export function setPotLevel(potId, targetLevel) {
    const st = ctx.potLevels.get(Number(potId));
    if (!st) return;
    const t = Math.round(Number(targetLevel));
    if (!Number.isFinite(t)) return;
    const cur = dcPotEffectiveLevel(ctx, st);
    const next = Math.min(Math.max(t, 0), 9);
    if (next === cur) return;
    st.change = (st.change || 0) + (next - cur);
    applyCalcMutation(null, { hideDeltas: true });
}

export function resetPotLevelChange(potId) {
    const st = ctx.potLevels.get(Number(potId));
    if (!st || !st.change) return;
    st.change = 0;
    applyCalcMutation(null, { hideDeltas: true });
}

// ─── Talents on/off ───────────────────────────────────────────────────────────
export function talentRowsOf(unit, index) {
    const matcher = dcGroupSourceMatcher(dcTalentGroupKey(unit, index));
    return getCollectedEffects().filter(ef => matcher(ef.source, ef.name));
}

export function talentIsOffNow(unit, index) {
    const gkey = dcTalentGroupKey(unit, index);
    if (uiState.groupEffectKeys.has(gkey)) return true;
    const rows = talentRowsOf(unit, index);
    return rows.length > 0 && rows.every(r => ctx.effectsDisabled.has(r.key));
}

export function setTalentOff(unit, index, off) {
    const gkey = dcTalentGroupKey(unit, index);
    const rows = talentRowsOf(unit, index);
    if (!rows.length) return false;
    const keys = new Set(rows.map(r => r.key));
    if (off) {
        uiState.groupEffectKeys.set(gkey, keys);
        for (const k of keys) ctx.effectsDisabled.add(k);
    } else {
        const prev = uiState.groupEffectKeys.get(gkey);
        if (prev) for (const k of prev) ctx.effectsDisabled.delete(k);
        for (const k of keys) ctx.effectsDisabled.delete(k);
        uiState.groupEffectKeys.delete(gkey);
    }
    applyCalcMutation(keys, { hideDeltas: true });
    return true;
}

// ─── Skills / Chars / Notes / Discs level actions ─────────────────────────────
export function changeSkillLevel(charId, slot, direction) {
    const st = ctx.skillLevels.get(`${Number(charId)}:${Number(slot)}`);
    if (!st) return;
    const max = dcSkillMaxLevel(ctx, st);
    const curL = dcSkillEffectiveLevel(ctx, st);
    const newL = Math.min(Math.max(curL + direction, 0), max);
    if (newL === curL) return;
    st.change = (st.change || 0) + (newL - curL);
    applyCalcMutation(null, { hideDeltas: true });
}

export function setSkillLevel(charId, slot, targetLevel) {
    const st = ctx.skillLevels.get(`${Number(charId)}:${Number(slot)}`);
    if (!st) return;
    const t = Math.round(Number(targetLevel));
    if (!Number.isFinite(t)) return;
    const max = dcSkillMaxLevel(ctx, st);
    const curL = dcSkillEffectiveLevel(ctx, st);
    const newL = Math.min(Math.max(t, 0), max);
    if (newL === curL) return;
    st.change = (st.change || 0) + (newL - curL);
    applyCalcMutation(null, { hideDeltas: true });
}

export function resetSkillLevelChange(charId, slot) {
    const st = ctx.skillLevels.get(`${Number(charId)}:${Number(slot)}`);
    if (!st || !st.change) return;
    st.change = 0;
    applyCalcMutation(null, { hideDeltas: true });
}

export function changeCharLevel(charId, direction) {
    const st = ctx.charLevels.get(Number(charId));
    if (!st) return;
    const ladder = dcCharLadder(st.charId);
    if (!ladder || !ladder.length) return;
    const curIdx = dcCharEffectiveIdx(st);
    const newIdx = Math.min(Math.max(curIdx + direction, 0), ladder.length - 1);
    if (newIdx === curIdx) return;
    st.change = (st.change || 0) + (newIdx - curIdx);
    applyCalcMutation(null, { hideDeltas: true });
}

export function setCharLevel(charId, targetLevel) {
    const st = ctx.charLevels.get(Number(charId));
    if (!st) return;
    const ladder = dcCharLadder(st.charId);
    if (!ladder || !ladder.length) return;
    const t = Math.round(Number(targetLevel));
    if (!Number.isFinite(t)) return;
    const effIdx = dcCharEffectiveIdx(st);
    let newIdx;
    if (ladder.length !== 99) {
        newIdx = Math.min(Math.max(t - 1, 0), ladder.length - 1);
    } else {
        const lv = Math.min(Math.max(t, 1), 91);
        newIdx = -1;
        let bestDist = Infinity;
        for (let a = 0; a <= 8; a++) {
            if (lv < dcCharTierMin(a) || lv > dcCharTierMax(a)) continue;
            const idx = DC_CHAR_TIER_START[a] + (lv - dcCharTierMin(a));
            const d = Math.abs(idx - effIdx);
            if (d < bestDist) { bestDist = d; newIdx = idx; }
        }
        if (newIdx < 0) return;
    }
    if (newIdx === effIdx) return;
    st.change = (st.change || 0) + (newIdx - effIdx);
    applyCalcMutation(null, { hideDeltas: true });
}

export function resetCharLevelChange(charId) {
    const st = ctx.charLevels.get(Number(charId));
    if (!st || !st.change) return;
    st.change = 0;
    applyCalcMutation(null, { hideDeltas: true });
}

export function setNoteLevel(noteId, target) {
    const st = ctx.noteLevels.get(Number(noteId));
    if (!st) return;
    const t = Math.round(Number(target));
    if (!Number.isFinite(t)) return;
    const next = Math.max(t, 0);
    const cur = dcNoteEffectiveLevel(ctx, st);
    if (next === cur) return;
    st.change = (st.change || 0) + (next - cur);
    applyCalcMutation(null, { hideDeltas: true });
}

export function resetNoteLevelChange(noteId) {
    const st = ctx.noteLevels.get(Number(noteId));
    if (!st || !st.change) return;
    st.change = 0;
    applyCalcMutation(null, { hideDeltas: true });
}

export function setDiscLevel(idx, targetLevel) {
    const st = ctx.discLevels.get(Number(idx));
    if (!st || !st.editable) return;
    const ladder = dcDiscLadder(st.discId);
    if (!ladder || !ladder.length) return;
    const t = Math.round(Number(targetLevel));
    if (!Number.isFinite(t)) return;
    const maxLvl = ladder[ladder.length - 1].lvl || 90;
    const lv = Math.min(Math.max(t, 1), maxLvl);
    const curIdx = st.effIdx ?? st.recordIdx ?? 0;
    let newIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < ladder.length; i++) {
        if (ladder[i].lvl !== lv) continue;
        const d = Math.abs(i - curIdx);
        if (d < bestDist) { bestDist = d; newIdx = i; }
    }
    if (newIdx < 0 || newIdx === curIdx) return;
    st.levelChange = (st.levelChange || 0) + (newIdx - curIdx);
    st.effIdx = newIdx;
    st.level = ladder[newIdx].lvl;
    applyCalcMutation(null, { hideDeltas: true });
}

export function resetDiscLevel(idx) {
    const st = ctx.discLevels.get(Number(idx));
    if (!st || !st.levelChange) return;
    st.levelChange = 0;
    st.effIdx = st.recordIdx || 0;
    st.level = st.levelRec || 1;
    applyCalcMutation(null, { hideDeltas: true });
}

export function setRecordBuildLevel(targetLevel) {
    const st = ctx.recordBuildLevel;
    if (!st || !st.editable) return;
    const t = Math.round(Number(targetLevel));
    if (!Number.isFinite(t)) return;
    const next = Math.min(Math.max(t, 1), st.max || 40);
    const cur = st.recordLv + (st.change || 0);
    if (next === cur) return;
    st.change = next - st.recordLv;
    applyCalcMutation(null, { hideDeltas: true });
}

export function resetRecordBuildLevel() {
    const st = ctx.recordBuildLevel;
    if (!st || !st.change) return;
    st.change = 0;
    applyCalcMutation(null, { hideDeltas: true });
}

export function setDiscCopies(idx, target) {
    const st = ctx.discLevels.get(Number(idx));
    if (!st || !st.editable) return;
    const t = Math.round(Number(target));
    if (!Number.isFinite(t)) return;
    const max = dcDiscCopiesMax(st.meta);
    const next = Math.min(Math.max(t, 1), max);
    if (next === st.copies) return;
    st.copiesChange = (st.copiesChange || 0) + (next - st.copies);
    st.copies = next;
    applyCalcMutation(null, { hideDeltas: true });
}

export function setDiscHarmony(idx, slot, target) {
    const st = ctx.discLevels.get(Number(idx));
    const h = st?.harmonies?.[Number(slot) - 1];
    if (!h || !h.editable) return;
    const t = Math.round(Number(target));
    if (!Number.isFinite(t)) return;
    const next = Math.min(Math.max(t, 0), h.max);
    if (next === h.level) return;
    h.change = (h.change || 0) + (next - h.level);
    h.level = next;
    applyCalcMutation(null, { hideDeltas: true });
}

// Fixed bug: separate individual sub-row resets (copies only, or single harmony slot)
export function resetDiscCopies(idx) {
    const st = ctx.discLevels.get(Number(idx));
    if (!st || !st.copiesChange) return;
    st.copiesChange = 0;
    st.copies = st.copiesRec;
    applyCalcMutation(null, { hideDeltas: true });
}

export function resetDiscHarmony(idx, slot) {
    const st = ctx.discLevels.get(Number(idx));
    const h = st?.harmonies?.[Number(slot) - 1];
    if (!h || !h.change) return;
    h.change = 0;
    h.level = h.rec;
    applyCalcMutation(null, { hideDeltas: true });
}

export function resetDiscChange(idx) {
    const st = ctx.discLevels.get(Number(idx));
    if (!st) return;
    let touched = false;
    if (st.levelChange) { st.levelChange = 0; st.effIdx = st.recordIdx || 0; st.level = st.levelRec || 1; touched = true; }
    if (st.copiesChange) { st.copiesChange = 0; st.copies = st.copiesRec; touched = true; }
    for (const h of st.harmonies) {
        if (h && h.change) { h.change = 0; h.level = h.rec; touched = true; }
    }
    if (!touched) return;
    applyCalcMutation(null, { hideDeltas: true });
}

export function changeEffectLevel(key, direction) {
    const ef = getCollectedEffects().find(e => e.key === key);
    if (!ef || ef.configId == null || dcIsTalentRow(ef)) return;

    if (ef.levelTypeData === 3 && ef.levelData != null) {
        const cid = ef.fromAttrDict ? (ef._charId ?? null) : (dcEffectOwnerCharId(ef.configId) ?? ef._charId);
        if (cid != null) {
            const slot = dcEffectSkillSlot(ctx, ef.configId, ef.levelData, cid);
            dcEnsureSkillLevel(ctx, cid, slot,
                (ef.valueConfigId != null && ef.valueConfigId > ef.configId)
                    ? Math.round((ef.valueConfigId - ef.configId) / 10) : 0);
            changeSkillLevel(cid, slot, direction);
            return;
        }
    }

    if (ef.levelTypeData === 5 && ef.levelData != null) {
        let st = ctx.noteLevels.get(Number(ef.levelData));
        if (!st) {
            const curL0 = (ef.valueConfigId != null && ef.valueConfigId > ef.configId)
                ? Math.round((ef.valueConfigId - ef.configId) / 10) : 0;
            st = dcEnsureNoteLevel(ctx, ef.levelData, curL0);
            if (!st) return;
        }
        const curEff = dcNoteEffectiveLevel(ctx, st);
        const newL = Math.max(curEff + direction, 0);
        if (newL === curEff) return;
        st.change = (st.change || 0) + (newL - curEff);
        applyCalcMutation(null, { hideDeltas: true });
        return;
    }

    if (ef.levelSource != null) {
        let st = ctx.potLevels.get(ef.levelSource);
        if (!st) {
            const lo0 = ef.configId - (ef.configId % 1000);
            const loggedL = (ef.valueConfigId != null && ef.valueConfigId > lo0)
                ? Math.floor(((ef.valueConfigId - lo0) % 100) / 10) : 0;
            st = dcEnsurePotLevel(ctx, ef.levelSource, loggedL, ef._charId);
            if (!st) return;
        }
        const curL = dcPotEffectiveLevel(ctx, st);
        const newL = Math.min(Math.max(curL + direction, 0), 9);
        if (newL === curL) return;
        st.change = (st.change || 0) + (newL - curL);
        applyCalcMutation(null, { hideDeltas: true });
        return;
    }

    if (!ef.allValueConfigIds || ef.allValueConfigIds.length < 2) return;
    const effOverride = dcGetLevelOverride(ctx, ef, ef.side);
    const curVcId = effOverride ? effOverride.newValueConfigId : ef.valueConfigId;
    let curIdx = ef.allValueConfigIds.findIndex(v => v.valueConfigId === curVcId);
    if (curIdx < 0) curIdx = ef.currentLevelIdx;
    if (curIdx < 0) return;
    const newIdx = curIdx + direction;
    if (newIdx < 0 || newIdx >= ef.allValueConfigIds.length) return;
    const newVcId = ef.allValueConfigIds[newIdx].valueConfigId;
    const ev = effectValueTable.get(newVcId);
    if (!ev || ev.value == null) return;

    const ovKey = ef.fromAttrDict ? `${ef.side}:${ef.configId}:${ef.valueConfigId ?? ''}` : key;
    if (newVcId === ef.valueConfigId) ctx.effectLevelOverrides.delete(ovKey);
    else {
        ctx.effectLevelOverrides.set(ovKey, {
            newValueConfigId: newVcId,
            newValue: ev.value,
            newAttrType: ev.attrType != null ? ev.attrType : ef.attrType,
            newSubType: ev.subType != null ? ev.subType : ef.subType,
        });
    }
    applyCalcMutation(null, { hideDeltas: true });
}

export function setEffectLevel(key, targetOneBased) {
    const t = Math.round(Number(targetOneBased));
    if (!Number.isFinite(t)) return;
    const ef = getCollectedEffects().find(e => e.key === key);
    if (!ef || ef.configId == null || dcIsTalentRow(ef)) return;
    if (ef.levelSource != null && t <= 0) {
        const potId = potIdOfEffect(ef);
        if (potId != null && ctx.potLevels.has(potId)) setPotOff(potId, true);
        return;
    }
    if (!ef.allValueConfigIds || ef.allValueConfigIds.length < 2) return;
    const newIdx = Math.min(Math.max(t - 1, 0), ef.allValueConfigIds.length - 1);
    const targetVcId = ef.allValueConfigIds[newIdx].valueConfigId;

    if (ef.levelTypeData === 3 && ef.levelData != null) {
        const cid = ef.fromAttrDict ? (ef._charId ?? null) : (dcEffectOwnerCharId(ef.configId) ?? ef._charId);
        if (cid != null) {
            const slot = dcEffectSkillSlot(ctx, ef.configId, ef.levelData, cid);
            dcEnsureSkillLevel(ctx, cid, slot,
                (ef.valueConfigId != null && ef.valueConfigId > ef.configId)
                    ? Math.round((ef.valueConfigId - ef.configId) / 10) : 0);
            setSkillLevel(cid, slot, Math.round((targetVcId - ef.configId) / 10));
            return;
        }
    }

    if (ef.levelTypeData === 5 && ef.levelData != null) {
        let st = ctx.noteLevels.get(Number(ef.levelData));
        if (!st) {
            const curL0 = (ef.valueConfigId != null && ef.valueConfigId > ef.configId)
                ? Math.round((ef.valueConfigId - ef.configId) / 10) : 0;
            st = dcEnsureNoteLevel(ctx, ef.levelData, curL0);
            if (!st) return;
        }
        const targetL = Math.max(Math.round((targetVcId - ef.configId) / 10), 0);
        const curEff = dcNoteEffectiveLevel(ctx, st);
        if (targetL === curEff) return;
        st.change = (st.change || 0) + (targetL - curEff);
        applyCalcMutation(null, { hideDeltas: true });
        return;
    }

    if (ef.levelSource != null) {
        let st = ctx.potLevels.get(ef.levelSource);
        if (!st) {
            const lo0 = ef.configId - (ef.configId % 1000);
            const loggedL = (ef.valueConfigId != null && ef.valueConfigId > lo0)
                ? Math.floor(((ef.valueConfigId - lo0) % 100) / 10) : 0;
            st = dcEnsurePotLevel(ctx, ef.levelSource, loggedL, ef._charId);
            if (!st) return;
        }
        const lo0 = ef.configId - (ef.configId % 1000);
        const targetL = Math.min(Math.max(Math.floor(((targetVcId - lo0) % 100) / 10), 0), 9);
        const curL = dcPotEffectiveLevel(ctx, st);
        if (targetL === curL) return;
        st.change = (st.change || 0) + (targetL - curL);
        applyCalcMutation(null, { hideDeltas: true });
        return;
    }

    const ev = effectValueTable.get(targetVcId);
    if (!ev || ev.value == null) return;
    const ovKey = ef.fromAttrDict ? `${ef.side}:${ef.configId}:${ef.valueConfigId ?? ''}` : key;
    if (targetVcId === ef.valueConfigId) ctx.effectLevelOverrides.delete(ovKey);
    else {
        ctx.effectLevelOverrides.set(ovKey, {
            newValueConfigId: targetVcId,
            newValue: ev.value,
            newAttrType: ev.attrType != null ? ev.attrType : ef.attrType,
            newSubType: ev.subType != null ? ev.subType : ef.subType,
        });
    }
    applyCalcMutation(null, { hideDeltas: true });
}

// ─── Record emblem edit + batched Reset All ───────────────────────────────────
export function commitRecordEmblemEdit(rec) {
    if (!rec) return;
    invalidateRecordEmblemRows(rec);
    recomputeRecordEmblemDelta(rec);
    invalidateRecordSig(ctx, rec);
    ctx.recordStampVersion++;
    clearEventDetailCache();
    collectedCache.key = null;
    // Re-run level table updates so emblem-granted pot/skill bonuses update
    dcEnsureLevelTables(ctx, filteredHits, true);
    dcRefreshDiscOverrides(ctx);
    const fv = filteredVersion;
    const sv = ctx.recordStampVersion;
    calcClient.updateRecord(rec, rec === getOriginRecord()).then(res => {
        if (res && applyCollectedFromWorker(fv, sv, res.collectedEffects)) {
            if (hooks.onCollectedUpdated) hooks.onCollectedUpdated();
        }
    }).catch(() => {});
    applyCalcMutation(null, { hideDeltas: true });
}

// Batched Reset All on Record tab - resets all level edits + emblem edits +
// disabled talents in ONE single restamp/worker sync/recalc (fixes 3x recalc bug!).
export function resetAllRecordEdits(rec, restoreGemsFn, reenableTalentsFn) {
    let touchedLevels = false;
    for (const st of ctx.potLevels.values()) { if (st.change) { st.change = 0; touchedLevels = true; } }
    for (const st of ctx.skillLevels.values()) { if (st.change) { st.change = 0; touchedLevels = true; } }
    for (const st of ctx.charLevels.values()) { if (st.change) { st.change = 0; touchedLevels = true; } }
    for (const st of ctx.noteLevels.values()) { if (st.change) { st.change = 0; touchedLevels = true; } }
    for (const st of ctx.discLevels.values()) {
        if (st.levelChange) { st.levelChange = 0; st.effIdx = st.recordIdx || 0; st.level = st.levelRec || 1; touchedLevels = true; }
        if (st.copiesChange) { st.copiesChange = 0; st.copies = st.copiesRec; touchedLevels = true; }
        for (const h of st.harmonies) {
            if (h && h.change) { h.change = 0; h.level = h.rec; touchedLevels = true; }
        }
    }
    if (ctx.recordBuildLevel && ctx.recordBuildLevel.change) {
        ctx.recordBuildLevel.change = 0;
        touchedLevels = true;
    }

    let touchedTalents = false;
    if (reenableTalentsFn) touchedTalents = !!reenableTalentsFn();

    let touchedGems = false;
    if (rec && restoreGemsFn) touchedGems = !!restoreGemsFn(rec);

    if (touchedGems && rec) {
        invalidateRecordEmblemRows(rec);
        recomputeRecordEmblemDelta(rec);
        invalidateRecordSig(ctx, rec);
        ctx.recordStampVersion++;
        clearEventDetailCache();
        collectedCache.key = null;
        dcEnsureLevelTables(ctx, filteredHits, true);
        const fv = filteredVersion;
        const sv = ctx.recordStampVersion;
        calcClient.updateRecord(rec, rec === getOriginRecord()).then(res => {
            if (res && applyCollectedFromWorker(fv, sv, res.collectedEffects)) {
                if (hooks.onCollectedUpdated) hooks.onCollectedUpdated();
            }
        }).catch(() => {});
    }

    if (touchedLevels || touchedTalents || touchedGems) {
        applyCalcMutation(null, { hideDeltas: true });
    }
}

// ─── Compare snapshots ────────────────────────────────────────────────────────
export function addCompare() {
    uiState.compareSeq++;
    uiState.compares.push({
        id: uiState.compareSeq,
        name: `Test ${uiState.compareSeq}`,
        value: uiState.totals.totalCalc || 0,
    });
    if (hooks.onTotalsUpdated) hooks.onTotalsUpdated(uiState.totals);
}

export function deleteCompare(id) {
    const idx = uiState.compares.findIndex(c => c.id === id);
    if (idx >= 0) uiState.compares.splice(idx, 1);
    if (hooks.onTotalsUpdated) hooks.onTotalsUpdated(uiState.totals);
}

export function renameCompare(id, newName) {
    const c = uiState.compares.find(x => x.id === id);
    if (c && newName) c.name = newName;
    if (hooks.onTotalsUpdated) hooks.onTotalsUpdated(uiState.totals);
}

// ─── Full reset on log swap / clear ───────────────────────────────────────────
export function resetAllCalcState() {
    if (_computeTimer) { clearTimeout(_computeTimer); _computeTimer = null; }
    _pendingRefreshTab = false;
    resetCalcState(ctx);
    setOriginRecord(null);
    filteredHits = [];
    filteredVersion++;
    collectedCache = { key: null, rows: [] };
    uiState.compares.length = 0;
    uiState.charEffectKeys.clear();
    uiState.groupEffectKeys.clear();
    uiState.potsMaxLvl6.active = false;
    uiState.potsMaxLvl6.prev.clear();
    uiState.potsAllLvl6.active = false;
    uiState.potsAllLvl6.prev.clear();
    uiState.potRestore.clear();
    uiState.tabFieldChoices.clear();
    for (const k of Object.keys(uiState.sourceOpenStates)) delete uiState.sourceOpenStates[k];
    uiState.showCharDeltas = true;
    uiState.totals = { totalCalc: 0, totalInGame: 0, durationSec: 0, hitCount: 0, byChar: [], wba: null };
    uiState.charDeltas = { baseTotal: 0, deltas: {}, quick: {}, ready: false };
    _updatingTimerPending = false;
    _totalsInFlight = 0;
    if (_updatingDelayTimer) {
        clearTimeout(_updatingDelayTimer);
        _updatingDelayTimer = null;
    }
    _updatingVisible = false;
    const head = document.getElementById('dcTotalsHead');
    if (head) head.classList.remove('dc-busy');
    calcClient.reset();
}
