// ─── main.js ──────────────────────────────────────────────────────────────────
// Single ES module entry point for the Stella Sora Combat Logger Log Viewer.
// Wires datamine tables, Web Worker calc client, live SSE log loader, shared
// filters, calc store, and all six tabs with zero global soup and zero inline
// HTML event handlers.

import { initQuickSwap } from './core/prefs.js';
import { getActiveTab, registerTab, setTabLifecycleHooks, switchTab } from './core/tabs.js';
import { levelMap } from './data/tables.js';
import { initTables } from './data/tableBuilders.js';
import {
    setLoaderHooks,
    isBacklogDone,
    isAutoClearOn,
    toggleAutoClear,
    loadSavedLogsList,
    onSavedLogChange,
    saveLog,
    clearLog,
    lastRun,
    startLiveUpdates,
    startLevelMapPolling,
    fetchLevelMap,
} from './data/logLoader.js';
import {
    filterState,
    fcActiveDomain,
    fcRenderSelects,
    fcResetFilters,
    getSearchQueryForTab,
    setSearchQueryForTab,
    syncSearchInputToTab,
} from './state/filters.js';
import {
    ctx,
    setCalcStoreHooks,
    getFilteredHits,
    isCollectCacheValid,
    refilterHits,
    scheduleWorkerCompute,
    syncCritModeForTab,
    hideCharDeltas,
    resetAllCalcState,
} from './state/calcStore.js';
import { calcClient } from './worker/calcClient.js';
import {
    initLogTab,
    logRefilterAndRender,
    scheduleLogRefresh,
    markLogDirty,
    resetLogTab,
    onLogTabEnter,
    navigateSearch,
    closeSearch,
    updateLogStats,
} from './tabs/logTab.js';
import { initAnalyticsTab, refreshAnalytics } from './tabs/analyticsTab.js';
import {
    initDmgCalcSidebar,
    renderSidebarTotals,
    renderDamageShare,
    renderCharList,
    paintFieldToggleBtns,
    renderEffectsPanel,
    isEffectsLevelEditing,
} from './tabs/dmgCalcSidebar.js';
import {
    initDmgCalcTab,
    renderFormulaBar,
    renderDmgCalcList,
    resetDmgCalcTab,
} from './tabs/dmgCalcTab.js';
import {
    renderRecordTab,
    refreshRecordTab,
    resetRecordTab,
} from './tabs/recordTab.js';
import {
    initEffectImpactTab,
    renderEffectImpact,
    renderEiTable,
    renderEiSidebarChips,
    abortEffectImpact,
    resetEffectImpactTab,
} from './tabs/effectImpactTab.js';
import {
    initEmblemsTab,
    renderEmblemsTab,
    renderEmblemsTable,
    abortEmblemsTab,
    resetEmblemsTab,
} from './tabs/emblemsTab.js';

let tablesReady = false;
let _streamTimer = null;
let _searchTimer = null;
let _critModeChangedOnSwitch = false;

function ensureHitsReady({ refreshActiveTab = false } = {}) {
    if (filterState.dirtyHits || !getFilteredHits().length) {
        refilterHits({ immediate: true, refreshActiveTab });
        return true;
    }
    if (_critModeChangedOnSwitch || refreshActiveTab) {
        scheduleWorkerCompute({ delay: 0, refreshActiveTab });
    }
    return false;
}

// Expose minimal diagnostic hook for automated tests / console inspection
window.__VIEWER__ = {
    isLoaded: () => tablesReady && isBacklogDone(),
    getActiveTab,
    switchTab,
};

function updateHitStatsCount() {
    const st = document.getElementById('stats');
    if (st) st.textContent = `${getFilteredHits().length} hits`;
}

// ─── Coalesced streaming refresh for hit-based tabs ───────────────────────────
function scheduleStreamingHitTabRefresh() {
    const tab = getActiveTab();
    if (tab === 'log') return;
    if (_streamTimer) return;
    const wait = !isBacklogDone() ? 140 : 60;
    _streamTimer = setTimeout(() => {
        _streamTimer = null;
        const active = getActiveTab();
        if (active === 'log') return;
        refilterHits({ immediate: true, refreshActiveTab: true });
        if (active === 'dmgcalc' || active === 'record') updateHitStatsCount();
    }, wait);
}

// ─── CalcStore subscriber hooks ───────────────────────────────────────────────
setCalcStoreHooks({
    onImmediateChange({ resetScroll = false, refiltered = false } = {}) {
        const tab = getActiveTab();
        if (tab === 'record') refreshRecordTab();
        if (tab === 'dmgcalc') {
            renderFormulaBar(true);
            renderDmgCalcList({ resetScroll, refiltered });
            updateHitStatsCount();
        }
        if (tab !== 'log') {
            if (isCollectCacheValid() && !isEffectsLevelEditing()) renderEffectsPanel();
            renderCharList();
            if (isCollectCacheValid() && (tab === 'effectimpact' || tab === 'analytics' || tab === 'emblemscomp')) {
                renderEiSidebarChips();
            }
        }
    },
    onCollectedUpdated() {
        const tab = getActiveTab();
        if (tab === 'log') return;
        if (!isEffectsLevelEditing()) renderEffectsPanel();
        renderCharList();
        if (tab === 'effectimpact' || tab === 'analytics' || tab === 'emblemscomp') {
            renderEiSidebarChips();
        }
        if (tab === 'record') refreshRecordTab();
    },
    onTotalsUpdated() {
        renderSidebarTotals();
        renderDamageShare();
        renderCharList();
    },
    onDeltasUpdated() {
        renderDamageShare();
        renderCharList();
    },
    onAfterWorkerSync() {
        const tab = getActiveTab();
        if (tab === 'effectimpact') return renderEffectImpact();
        if (tab === 'emblemscomp') return renderEmblemsTab();
        if (tab === 'analytics') return refreshAnalytics();
        if (tab === 'dmgcalc' && !isCollectCacheValid() && !isEffectsLevelEditing()) {
            renderEffectsPanel();
        }
        return null;
    },
});

// ─── Shared filter change dispatcher ──────────────────────────────────────────
function refilterActiveDomain(resetScroll = true) {
    if (fcActiveDomain() === 'hits') {
        hideCharDeltas();
        refilterHits({ resetScroll, immediate: true, refreshActiveTab: true });
        filterState.dirtyLog = true;
    } else {
        filterState.dirtyHits = true;
        logRefilterAndRender(true, true);
    }
}

function handleSidebarSearchInput(val) {
    const tab = getActiveTab();
    setSearchQueryForTab(val, tab);
    if (tab === 'log') filterState.dirtyHits = true;
    else if (tab === 'dmgcalc') filterState.dirtyLog = true;

    if (_searchTimer) clearTimeout(_searchTimer);
    _searchTimer = setTimeout(() => {
        _searchTimer = null;
        const active = getActiveTab();
        if (active === 'log') {
            filterState.dirtyLog = false;
            logRefilterAndRender(true, false);
        } else if (active === 'dmgcalc') {
            refilterHits({ resetScroll: true, immediate: true, refreshActiveTab: false });
        } else if (active === 'analytics') {
            refilterHits({ resetScroll: false, immediate: true, refreshActiveTab: true });
        } else if (active === 'effectimpact') {
            // Fixed bug: EI search filters EI rows only and never wipes dcFiltered hits!
            renderEiTable();
        } else if (active === 'emblemscomp') {
            // EC search filters EC rows only and never wipes dcFiltered hits!
            renderEmblemsTable();
        }
    }, 120);
}

// ─── Tab registration & lifecycle ─────────────────────────────────────────────
setTabLifecycleHooks({
    beforeSwitch(nextTab) {
        const changed = syncCritModeForTab(nextTab);
        _critModeChangedOnSwitch = changed;
        if (changed) {
            if (nextTab === 'dmgcalc') renderFormulaBar(true);
            paintFieldToggleBtns();
        }
    },
    afterSwitch(nextTab) {
        const isLogDomain = nextTab === 'log' || nextTab === 'record';
        const isHitsDomain = nextTab === 'dmgcalc' || nextTab === 'effectimpact'
            || nextTab === 'emblemscomp' || nextTab === 'analytics';
        const showDcSidebar = isHitsDomain || nextTab === 'record';

        document.getElementById('sidebarFilters')?.classList.toggle('hidden', nextTab === 'record');
        document.getElementById('logTypeRow')?.classList.toggle('hidden', !isLogDomain);
        document.getElementById('eiSearchBlock')?.classList.toggle('hidden', !(isHitsDomain || nextTab === 'log'));
        document.getElementById('sidebarEiFilters')?.classList.toggle('hidden', nextTab !== 'effectimpact');
        document.getElementById('eiZeroGainWrap')?.classList.toggle('hidden', nextTab !== 'effectimpact');
        document.getElementById('sidebarDcStats')?.classList.toggle('hidden', !showDcSidebar);

        syncSearchInputToTab(nextTab);
        fcRenderSelects(isHitsDomain ? 'hits' : 'log', false);
    },
});

registerTab({
    id: 'log',
    btnId: 'tabLog',
    panelId: 'logPanel',
    panelHideClass: 'hidden',
    onEnter() {
        onLogTabEnter();
        updateLogStats();
    },
});

registerTab({
    id: 'analytics',
    btnId: 'tabAnalytics',
    panelId: 'analyticsPanel',
    panelShowClass: 'visible',
    onEnter() {
        ensureHitsReady({ refreshActiveTab: true });
    },
});

registerTab({
    id: 'dmgcalc',
    btnId: 'tabDmgCalc',
    panelId: 'dmgCalcPanel',
    panelShowClass: 'visible',
    onEnter() {
        const refiltered = ensureHitsReady({ refreshActiveTab: false });
        renderFormulaBar(false);
        if (isCollectCacheValid()) renderEffectsPanel();
        renderDmgCalcList({ refiltered });
        updateHitStatsCount();
    },
});

registerTab({
    id: 'effectimpact',
    btnId: 'tabEffectImpact',
    panelId: 'eiPanel',
    panelShowClass: 'visible',
    onEnter() {
        ensureHitsReady({ refreshActiveTab: true });
        if (isCollectCacheValid()) {
            renderEffectsPanel();
            renderEiSidebarChips();
        }
    },
    onLeave() {
        abortEffectImpact();
    },
});

registerTab({
    id: 'emblemscomp',
    btnId: 'tabEmblemsComp',
    panelId: 'ecPanel',
    panelShowClass: 'visible',
    onEnter() {
        ensureHitsReady({ refreshActiveTab: true });
        if (isCollectCacheValid()) {
            renderEffectsPanel();
            renderEiSidebarChips();
        }
    },
    onLeave() {
        abortEmblemsTab();
    },
});

registerTab({
    id: 'record',
    btnId: 'tabRecord',
    panelId: 'recordPanel',
    panelShowClass: 'visible',
    onEnter() {
        ensureHitsReady({ refreshActiveTab: false });
        if (isCollectCacheValid()) renderEffectsPanel();
        renderRecordTab();
        updateHitStatsCount();
    },
});

// ─── Log loader lifecycle wiring ──────────────────────────────────────────────
setLoaderHooks({
    onReset() {
        clearTimeout(_streamTimer);
        _streamTimer = null;
        fcResetFilters();
        resetAllCalcState();
        resetLogTab();
        resetDmgCalcTab();
        resetEffectImpactTab();
        resetEmblemsTab();
        resetRecordTab();
        if (getActiveTab() === 'record') renderRecordTab();
    },
    onInitialBatch() {
        filterState.dirtyHits = true;
        markLogDirty(true);
        scheduleLogRefresh();
        scheduleStreamingHitTabRefresh();
    },
    onIncrementalBatch() {
        filterState.dirtyHits = true;
        scheduleLogRefresh();
        scheduleStreamingHitTabRefresh();
    },
    onBacklogDone() {
        updateLogStats();
        scheduleStreamingHitTabRefresh();
    },
    onLevelMapUpdated() {
        calcClient.setLevelMap([...levelMap.entries()]);
        if (getActiveTab() !== 'log') {
            refilterHits({ immediate: true, refreshActiveTab: true });
        }
    },
    onStatsChange() {
        if (getActiveTab() === 'log') updateLogStats();
    },
});

// ─── Wire static DOM controls (zero inline onclick/onchange in index.html) ────
function bindStaticDom() {
    // Tab bar
    document.querySelector('.tab-bar')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-tab]');
        if (btn) switchTab(btn.dataset.tab);
    });

    // Left sidebar controls
    const autoClearBtn = document.getElementById('autoClearBtn');
    if (autoClearBtn) {
        autoClearBtn.classList.toggle('active', isAutoClearOn());
        autoClearBtn.addEventListener('click', () => toggleAutoClear());
    }
    document.getElementById('savedLogFilter')?.addEventListener('change', () => onSavedLogChange());
    document.getElementById('saveLogBtn')?.addEventListener('click', () => saveLog());
    document.getElementById('clearLogBtn')?.addEventListener('click', () => clearLog(false));
    document.getElementById('lastRunBtn')?.addEventListener('click', () => lastRun());

    // Log type filter pills
    document.getElementById('logTypeRow')?.addEventListener('click', e => {
        const btn = e.target.closest('.type-filter-btn');
        if (!btn) return;
        const type = btn.dataset.type;
        if (filterState.typeFilter.has(type)) filterState.typeFilter.delete(type);
        else filterState.typeFilter.add(type);
        btn.classList.toggle('active', filterState.typeFilter.has(type));
        refilterActiveDomain(true);
    });

    // Shared sidebar search input
    document.getElementById('eiSearchInput')?.addEventListener('input', e => {
        handleSidebarSearchInput(e.target.value);
    });

    // Shared filter selects
    document.getElementById('charFilter')?.addEventListener('change', e => {
        filterState.charFilter = e.target.value;
        filterState.skillFilter = '';
        const sk = document.getElementById('skillFilter');
        if (sk) sk.value = '';
        refilterActiveDomain(true);
    });
    document.getElementById('skillFilter')?.addEventListener('change', e => {
        filterState.skillFilter = e.target.value;
        refilterActiveDomain(true);
    });
    document.getElementById('damageTypeFilter')?.addEventListener('change', e => {
        filterState.damageTypeFilter = e.target.value;
        refilterActiveDomain(true);
    });
    document.getElementById('defenderFilter')?.addEventListener('change', e => {
        filterState.defenderAuto = false;
        filterState.defenderFilter = e.target.value;
        refilterActiveDomain(true);
    });

    // Log tab Ctrl+F search bar buttons
    document.getElementById('searchPrevBtn')?.addEventListener('click', () => navigateSearch(-1));
    document.getElementById('searchNextBtn')?.addEventListener('click', () => navigateSearch(1));
    document.getElementById('searchCloseBtn')?.addEventListener('click', () => closeSearch());
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────
async function bootstrap() {
    initQuickSwap();
    bindStaticDom();
    initLogTab({
        onIncremental() {
            if (getActiveTab() === 'analytics') refreshAnalytics();
        },
    });
    initAnalyticsTab();
    initDmgCalcSidebar();
    initDmgCalcTab();
    initEffectImpactTab();
    initEmblemsTab();

    // Ensure initial sidebar visibility matches active tab ('log')
    switchTab('log');

    const statsEl = document.getElementById('stats');
    if (statsEl) statsEl.textContent = 'Loading tables…';

    try {
        await initTables();
        await fetchLevelMap(null);
        await calcClient.initTables();
        tablesReady = true;
    } catch (err) {
        console.error('[main] Failed to initialize datamine tables:', err);
        tablesReady = true;
    }

    await loadSavedLogsList();
    startLiveUpdates();
    startLevelMapPolling();
}

bootstrap();
