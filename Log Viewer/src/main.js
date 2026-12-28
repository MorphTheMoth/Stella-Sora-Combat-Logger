// ─── main.js ──────────────────────────────────────────────────────────────────
// Single ES module entry point for the Stella Sora Combat Logger Log Viewer.
// Wires datamine tables, Web Worker calc client, live SSE log loader, shared
// filters, calc store, and all six tabs with zero global soup and zero inline
// HTML event handlers.

import { initQuickSwap } from './core/prefs.js';
import { getActiveTab, registerTab, setTabLifecycleHooks, switchTab } from './core/tabs.js';
import { promptCompressLegacyLogs } from './core/compressModal.js';
import {
    detectHubMode,
    isHostedHub,
    getHubBaseUrl,
    getShareableUrl,
    fetchHubLogMeta,
    getDeleteToken,
    saveHubRecordEdits,
    setHubLogVisibility,
} from './core/hubConfig.js';
import { openShareModal } from './core/shareModal.js';
import { initTables, isHubMetaSeeded } from './data/tableBuilders.js';
import { loadCharacterColors } from './data/colorData.js';
import {
    setLoaderHooks,
    isBacklogDone,
    getCurrentSavedLog,
    getCurrentHubLog,
    getAllEvents,
    loadSavedLogsList,
    onSavedLogChange,
    saveLog,
    saveLogAs,
    loadHubLog,
    clearFailedHubLog,
    clearLog,
    lastRun,
    startLiveUpdates,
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
    uiState,
    setCalcStoreHooks,
    getFilteredHits,
    isCollectCacheValid,
    refilterHits,
    scheduleWorkerCompute,
    syncCritModeForTab,
    hideCharDeltas,
    resetAllCalcState,
    restoreSharedRecordEdits,
} from './state/calcStore.js';
import { calcClient, createCharGainsSession } from './worker/calcClient.js';
import { recordEditFingerprint } from './engine/recordEditFingerprint.js';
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
    captureSharedRecordEdits,
    recOpenBuilder,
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
import {
    initDiscsTab,
    renderDiscsTab,
    renderDiscsView,
    abortDiscsTab,
    resetDiscsTab,
} from './tabs/discsTab.js';
import {
    initHubTab,
    refreshHubLogs,
    renderHubList,
    setActiveHubLogId,
    syncHubHostedUi,
} from './tabs/hubTab.js';

let tablesReady = false;
let _streamTimer = null;
let _searchTimer = null;
let _critModeChangedOnSwitch = false;
let _savedRecordEditFingerprint = null;
let _savedRecordEditLogId = null;

async function checkViewerUpdate() {
    const notice = document.getElementById('viewerUpdate');
    if (!notice) return;
    try {
        const identityResponse = await fetch('/api/viewer-identity', { cache: 'no-store' });
        if (!identityResponse.ok) return;
        const identity = await identityResponse.json();
        if (identity.update_check === false) return;
        if (!/^[a-f0-9]{64}$/.test(identity.sha256) || !identity.asset) return;
        const dllNotice = document.getElementById('dllUpdate');
        const dllText = document.getElementById('dllUpdateText');
        const dllLink = document.getElementById('dllUpdateLink');
        const showDllNotice = (message, showLink = false) => {
            if (!dllNotice || !dllText || !dllLink) return;
            dllText.textContent = message;
            dllLink.hidden = !showLink;
            dllNotice.hidden = false;
        };
        if (identity.dll?.status === 'unknown') {
            showDllNotice('DLL location unknown. Run the game with the updated logger, then reopen the viewer.');
        } else if (identity.dll?.status === 'unavailable') {
            showDllNotice('Could not read the last used DLL. Run the game with the logger, then reopen the viewer.');
        }
        const response = await fetch('https://api.github.com/repos/MorphTheMoth/Stella-Sora-Combat-Logger/releases/latest', {
            signal: AbortSignal.timeout(10000),
            cache: 'no-store',
        });
        if (!response.ok) return;
        const release = await response.json();
        const asset = release.assets?.find(item => item.name === identity.asset);
        const digest = asset?.digest;
        if (/^sha256:[a-f0-9]{64}$/.test(digest || '') && digest.slice(7) !== identity.sha256)
            notice.hidden = false;
        if (identity.dll?.status === 'ok' && /^[a-f0-9]{64}$/.test(identity.dll.sha256)) {
            const dllAsset = release.assets?.find(item => item.name === identity.dll.asset);
            const dllDigest = dllAsset?.digest;
            if (/^sha256:[a-f0-9]{64}$/.test(dllDigest || '')) {
                if (dllDigest.slice(7) !== identity.dll.sha256)
                    showDllNotice('Your last used DLL differs from the latest release.', true);
            } else {
                showDllNotice('The latest release has no matching DLL to check.', true);
            }
        }
    } catch (err) {
        console.debug('[update] Could not check viewer release:', err);
    }
}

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
        updateSaveEditsButton();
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
        updateSaveEditsButton();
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
        if (tab === 'record') refreshRecordTab();
        if (tab === 'effectimpact') return renderEffectImpact();
        if (tab === 'emblemscomp') return renderEmblemsTab();
        if (tab === 'discs') return renderDiscsTab();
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
        } else if (active === 'discs') {
            renderDiscsView();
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
            || nextTab === 'emblemscomp' || nextTab === 'discs' || nextTab === 'analytics';
        const showDcSidebar = isHitsDomain || nextTab === 'record';

        document.getElementById('sidebarFilters')?.classList.toggle('hidden', nextTab === 'record' || nextTab === 'hub');
        document.getElementById('logTypeRow')?.classList.toggle('hidden', !isLogDomain);
        document.getElementById('eiSearchBlock')?.classList.toggle('hidden', !(isHitsDomain || nextTab === 'log'));
        document.getElementById('sidebarEiFilters')?.classList.toggle('hidden', nextTab !== 'effectimpact');
        document.getElementById('eiZeroGainWrap')?.classList.toggle('hidden', nextTab !== 'effectimpact');
        document.getElementById('sidebarDcStats')?.classList.toggle('hidden', !showDcSidebar);

        if (nextTab !== 'hub') {
            syncSearchInputToTab(nextTab);
            fcRenderSelects(isHitsDomain ? 'hits' : 'log', false);
        }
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
    id: 'discs',
    btnId: 'tabDiscs',
    panelId: 'discsPanel',
    panelShowClass: 'visible',
    onEnter() {
        ensureHitsReady({ refreshActiveTab: true });
        if (isCollectCacheValid()) {
            renderEffectsPanel();
        }
    },
    onLeave() {
        abortDiscsTab();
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

let _hubPageOpen = false;

function isHubPageOpen() {
    return _hubPageOpen;
}

function openHubPage({ skipFetch = false, historyMode = 'push' } = {}) {
    _hubPageOpen = true;
    document.body.classList.add('hub-page-open');
    document.getElementById('hubPage')?.classList.remove('hidden');
    if (isHostedHub()) {
        if (historyMode !== 'none' && location.pathname !== '/') {
            try { history[historyMode === 'replace' ? 'replaceState' : 'pushState'](null, '', '/'); } catch {}
        }
        document.title = 'Mog Hub';
    }
    syncHubHostedUi({ canReturnToViewer: !isHostedHub() || Boolean(getCurrentHubLog()) });
    if (!skipFetch) refreshHubLogs();
}

function closeHubPage() {
    _hubPageOpen = false;
    document.body.classList.remove('hub-page-open');
    document.getElementById('hubPage')?.classList.add('hidden');
}

function updateHubBanner(meta) {
    const banner = document.getElementById('hubActiveBanner');
    const textEl = document.getElementById('hubBannerText');
    const simBadge = document.getElementById('hubBannerSimBadge');
    const unlistedBadge = document.getElementById('hubBannerUnlistedBadge');
    const visBtn = document.getElementById('hubBannerVisibilityBtn');
    const returnBtn = document.getElementById('hubBannerReturnBtn');
    const saveBtn = document.getElementById('hubBannerSaveEditsBtn');
    _savedRecordEditFingerprint = null;
    _savedRecordEditLogId = null;
    if (saveBtn) {
        saveBtn.classList.add('hidden');
        saveBtn.textContent = 'Save edits to the hub';
    }
    setActiveHubLogId(meta?.id || null);
    document.body.classList.toggle('hub-log-active', Boolean(meta));
    if (!banner || !textEl) return;
    if (!meta) {
        banner.classList.add('hidden');
        simBadge?.classList.add('hidden');
        unlistedBadge?.classList.add('hidden');
        visBtn?.classList.add('hidden');
        return;
    }
    textEl.textContent = `Shared Log: ${meta.title} - by ${meta.author}`;
    simBadge?.classList.toggle('hidden', !meta.is_simulated);
    unlistedBadge?.classList.toggle('hidden', !meta.is_unlisted);
    if (visBtn) {
        const owned = Boolean(getDeleteToken(meta.id));
        visBtn.classList.toggle('hidden', !owned);
        visBtn.textContent = meta.is_unlisted ? 'List on Hub' : 'Hide from Hub';
        visBtn.disabled = false;
    }
    if (returnBtn) {
        returnBtn.textContent = isHostedHub() ? 'Back to Hub' : 'Back to Local';
    }
    banner.classList.remove('hidden');
}

function updateSaveEditsButton() {
    const btn = document.getElementById('hubBannerSaveEditsBtn');
    const meta = getCurrentHubLog();
    if (!btn) return;
    let changed = false;
    if (meta && getDeleteToken(meta.id) && _savedRecordEditLogId === meta.id && _savedRecordEditFingerprint !== null) {
        try { changed = recordEditFingerprint(captureSharedRecordEdits()) !== _savedRecordEditFingerprint; } catch {}
    }
    btn.classList.toggle('hidden', !changed);
}

async function openHubLog(meta, { historyMode = 'push' } = {}) {
    const fileUrl = `${getHubBaseUrl()}/api/hub/logs/${encodeURIComponent(meta.id)}/file`;
    const loading = loadHubLog(meta, fileUrl);
    closeHubPage();
    try {
        if (!await loading) return;
        const editsResponse = await fetch(`${getHubBaseUrl()}/api/hub/logs/${encodeURIComponent(meta.id)}/record-edits`, { cache: 'no-cache' });
        if (editsResponse.ok) {
            const edits = await editsResponse.json();
            if (edits) {
                await restoreSharedRecordEdits(edits);
            }
        } else if (editsResponse.status !== 404) {
            throw new Error('Could not load shared record edits.');
        }
        if (getCurrentHubLog()?.id !== meta.id) return false;
        refilterHits({ immediate: true });
        if (getDeleteToken(meta.id)) {
            try {
                _savedRecordEditFingerprint = recordEditFingerprint(captureSharedRecordEdits());
                _savedRecordEditLogId = meta.id;
            } catch {}
        }
        updateSaveEditsButton();
        if (isHostedHub()) {
            const path = new URL(getShareableUrl(meta)).pathname;
            if (historyMode !== 'none' && location.pathname !== path) {
                try { history[historyMode === 'replace' ? 'replaceState' : 'pushState'](null, '', path); } catch {}
            }
        }
        switchTab('effectimpact');
        return true;
    } catch (err) {
        clearFailedHubLog();
        if (!isHostedHub()) await onSavedLogChange();
        openHubPage();
        alert(`Could not open "${meta.title}": ${err?.message || 'Unknown error'}`);
        return false;
    }
}

// ─── Log loader lifecycle wiring ──────────────────────────────────────────────
function updateLocalSimBadge() {
    const badge = document.getElementById('localSimBadge');
    if (!badge) return;
    if (getCurrentHubLog()) {
        badge.classList.add('hidden');
        return;
    }
    const events = getAllEvents();
    const isSim = events.some(ev => ev && ev.Type === 'Reset' && (
        ev.Simulated === true || String(ev.ResetId || '').toLowerCase().startsWith('headless-')
    ));
    badge.classList.toggle('hidden', !isSim);
}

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
        resetDiscsTab();
        resetRecordTab();
        updateLocalSimBadge();
        if (getActiveTab() === 'record') renderRecordTab();
    },
    onInitialBatch() {
        filterState.dirtyHits = true;
        markLogDirty(true);
        updateLocalSimBadge();
        scheduleLogRefresh();
        scheduleStreamingHitTabRefresh();
    },
    onIncrementalBatch() {
        filterState.dirtyHits = true;
        updateLocalSimBadge();
        scheduleLogRefresh();
        scheduleStreamingHitTabRefresh();
    },
    onBacklogDone() {
        updateLogStats();
        updateLocalSimBadge();
        scheduleStreamingHitTabRefresh();
    },
    onStatsChange() {
        updateLocalSimBadge();
        if (getActiveTab() === 'log') updateLogStats();
    },
    onHubLogChange(meta) {
        updateHubBanner(meta);
        updateLocalSimBadge();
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
    document.getElementById('savedLogFilter')?.addEventListener('change', () => onSavedLogChange());
    const openLocalShare = (savedName = getCurrentSavedLog(), savedRecordEdits = null) => {
        openShareModal({
            savedLogName: savedName,
            savedRecordEdits,
            onSaveLive: saveLogAs,
            onUploaded: () => openHubPage(),
        });
    };

    document.getElementById('saveLogBtn')?.addEventListener('click', () => saveLog({
        onShare: getCurrentHubLog() ? null : (savedName, edits) => openLocalShare(savedName, edits),
    }));
    document.getElementById('openHubPageBtn')?.addEventListener('click', () => {
        openHubPage();
    });
    document.getElementById('shareLogBtn')?.addEventListener('click', () => openLocalShare());
    document.getElementById('hubBannerSaveEditsBtn')?.addEventListener('click', async e => {
        const meta = getCurrentHubLog();
        const token = meta && getDeleteToken(meta.id);
        if (!meta || !token) return;
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Saving…';
        try {
            const edits = captureSharedRecordEdits();
            const response = await fetch(`${getHubBaseUrl()}/api/hub/logs/${encodeURIComponent(meta.id)}/file`, { cache: 'no-store' });
            if (!response.ok) throw new Error('Could not load the original log.');
            const text = await response.text();
            const session = createCharGainsSession();
            let gains;
            try { gains = await session.computeFromText(text, edits); }
            finally { session.close(); }
            if (!Number.isFinite(gains?.totalDamage)) throw new Error('Could not calculate the edited log.');
            await saveHubRecordEdits(meta.id, token, edits, gains);
            if (getCurrentHubLog()?.id === meta.id) {
                _savedRecordEditFingerprint = recordEditFingerprint(edits);
                _savedRecordEditLogId = meta.id;
                if (getActiveTab() === 'record') renderRecordTab();
            }
        } catch (err) {
            alert(`Could not save edits: ${err?.message || 'Unknown error'}`);
        } finally {
            btn.textContent = 'Save edits to the hub';
            btn.disabled = false;
            updateSaveEditsButton();
        }
    });
    document.getElementById('hubBannerVisibilityBtn')?.addEventListener('click', async e => {
        const meta = getCurrentHubLog();
        const token = meta && getDeleteToken(meta.id);
        if (!meta || !token) return;
        const btn = e.currentTarget;
        const nextUnlisted = !meta.is_unlisted;
        btn.disabled = true;
        try {
            const res = await setHubLogVisibility(meta.id, nextUnlisted, token);
            meta.is_unlisted = Boolean(res.is_unlisted);
            document.getElementById('hubBannerUnlistedBadge')?.classList.toggle('hidden', !meta.is_unlisted);
            btn.textContent = meta.is_unlisted ? 'List on Hub' : 'Hide from Hub';
        } catch (err) {
            alert(`Could not update visibility: ${err?.message || 'Unknown error'}`);
        } finally {
            btn.disabled = false;
        }
    });
    document.getElementById('hubBannerCopyBtn')?.addEventListener('click', async e => {
        const meta = getCurrentHubLog();
        if (!meta) return;
        const url = getShareableUrl(meta);
        const btn = e.currentTarget;
        try {
            await navigator.clipboard.writeText(url);
            btn.textContent = 'Copied!';
            setTimeout(() => { btn.textContent = 'Copy Link'; }, 1400);
        } catch {
            prompt('Shareable link:', url);
        }
    });
    document.getElementById('hubBannerReturnBtn')?.addEventListener('click', () => {
        if (isHostedHub()) {
            openHubPage();
        } else {
            onSavedLogChange();
        }
    });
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
    initDiscsTab();
    initHubTab({
        onOpenLog: openHubLog,
        onOpenBuilder: async (meta, targetWindow) => {
            if (!await openHubLog(meta)) return null;
            renderRecordTab();
            return recOpenBuilder(targetWindow);
        },
        onBackToViewer: () => {
            const meta = getCurrentHubLog();
            if (isHostedHub() && meta) {
                closeHubPage();
                const path = new URL(getShareableUrl(meta)).pathname;
                if (location.pathname !== path) history.pushState(null, '', path);
            } else {
                closeHubPage();
            }
        },
        onShareLocal: () => {
            openShareModal({
                savedLogName: getCurrentSavedLog(),
                onSaveLive: saveLogAs,
                onUploaded: () => refreshHubLogs(),
            });
        },
    });

    const [hosted] = await Promise.all([detectHubMode(), loadCharacterColors()]);
    if (hosted) {
        document.body.classList.add('hub-hosted');
        document.title = 'Mog Hub';
        const lbl = document.getElementById('openHubPageBtnLabel');
        if (lbl) {
            lbl.classList.add('hub-back-btn');
            lbl.innerHTML = '<svg class="hub-back-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5L5.5 8 10 12.5"/></svg><span>Mog Hub</span>';
        }
    } else {
        document.body.classList.remove('hub-hosted', 'hub-page-open');
        document.title = 'Stella Sora Logs';
        document.getElementById('viewerUpdateDismiss')?.addEventListener('click', () => {
            document.getElementById('viewerUpdate').hidden = true;
        });
        document.getElementById('dllUpdateDismiss')?.addEventListener('click', () => {
            document.getElementById('dllUpdate').hidden = true;
        });
        void checkViewerUpdate();
    }
    syncHubHostedUi({ canReturnToViewer: !hosted });

    // Ensure initial sidebar visibility matches active tab
    switchTab('log');
    const deepLinkMatch = hosted ? location.pathname.match(/^\/log\/([A-Za-z0-9_-]+)\/?$/) : null;
    if (hosted && !deepLinkMatch) {
        openHubPage();
    }

    const statsEl = document.getElementById('stats');
    if (statsEl) statsEl.textContent = 'Loading tables…';

    try {
        await initTables();
        await calcClient.initTables();
        tablesReady = true;
    } catch (err) {
        console.error('[main] Failed to initialize datamine tables:', err);
        tablesReady = true;
    }

    if (hosted) {
        if (statsEl) statsEl.textContent = '';
        if (deepLinkMatch) {
            try {
                const meta = await fetchHubLogMeta(deepLinkMatch[1]);
                await openHubLog(meta, { historyMode: 'replace' });
            } catch (err) {
                console.error('[main] Failed to load deep-linked hub log:', err);
                alert('Shared log not found: ' + (err?.message || deepLinkMatch[1]));
                openHubPage();
            }
        } else {
            // Re-render hub list only if lightweight hub meta wasn't already seeded
            if (!isHubMetaSeeded()) renderHubList();
        }
        window.addEventListener('popstate', async () => {
            const match = location.pathname.match(/^\/log\/([A-Za-z0-9_-]+)\/?$/);
            if (!match) {
                openHubPage({ historyMode: 'none' });
                return;
            }
            try {
                const meta = await fetchHubLogMeta(match[1]);
                await openHubLog(meta, { historyMode: 'none' });
            } catch (err) {
                console.error('[main] Failed to load history-linked hub log:', err);
                openHubPage({ historyMode: 'none' });
            }
        });
    } else {
        const savedList = await loadSavedLogsList();
        if (savedList?.uncompressed?.length > 0) {
            promptCompressLegacyLogs(savedList.uncompressed, loadSavedLogsList);
        }
        startLiveUpdates();
    }
}

bootstrap();
