// ─── core/prefs.js ────────────────────────────────────────────────────────────
// Saved UI view preferences in localStorage (`ui.` namespace) and the opt-in
// quick-swap tab buttons (Emblems / Ascension).

const UI_PREF_PREFIX = 'ui.';

export function uiPrefGet(key, dflt) {
    try {
        const raw = localStorage.getItem(UI_PREF_PREFIX + key);
        if (raw === null || raw === undefined) return dflt;
        const val = JSON.parse(raw);
        return val === null ? dflt : val;
    } catch {
        return dflt;
    }
}

export function uiPrefSet(key, value) {
    try {
        localStorage.setItem(UI_PREF_PREFIX + key, JSON.stringify(value));
    } catch {
        /* quota / disabled storage */
    }
}

export function uiPrefBool(key, dflt) {
    const val = uiPrefGet(key, null);
    return typeof val === 'boolean' ? val : dflt;
}

export function uiPrefNum(key, dflt) {
    const val = uiPrefGet(key, null);
    return typeof val === 'number' && isFinite(val) ? val : dflt;
}

const QS_TABS = {
    emblems: { pref: 'emblemsTab', sel: '.qs-btn.emblems' },
    ascension: { pref: 'ascensionTab', sel: '.qs-btn.ascension' },
};

export function applyQuickSwapPrefs() {
    const wrap = document.getElementById('quickSwap');
    if (!wrap) return;
    let any = false;
    for (const name in QS_TABS) {
        const on = uiPrefBool(QS_TABS[name].pref, false);
        const btn = wrap.querySelector(QS_TABS[name].sel);
        if (btn) btn.classList.toggle('qs-off', !on);
        if (on) any = true;
    }
    wrap.classList.toggle('qs-off', !any);
}

function qsSetTab(name, on) {
    const tab = QS_TABS[name];
    if (!tab) { console.warn(`qsSetTab: unknown tab "${name}" (emblems | ascension)`); return; }
    uiPrefSet(tab.pref, !!on);
    applyQuickSwapPrefs();
    console.log(`${name} tab ${on ? 'enabled - button shown' : 'disabled - button hidden'} (saved)`);
}

export function initQuickSwap() {
    window.enableEmblemsTab = () => qsSetTab('emblems', true);
    window.disableEmblemsTab = () => qsSetTab('emblems', false);
    window.enableAscensionTab = () => qsSetTab('ascension', true);
    window.disableAscensionTab = () => qsSetTab('ascension', false);
    applyQuickSwapPrefs();
}
