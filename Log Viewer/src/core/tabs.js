// ─── core/tabs.js ─────────────────────────────────────────────────────────────
// Central tab registry — replaces the 5-deep `window.switchTab` monkey-patch
// chain with explicit, deterministic enter/leave lifecycle hooks.

const TABS = new Map();
let activeTab = 'log';
let onBeforeSwitch = null;
let onAfterSwitch = null;

export function getActiveTab() {
    return activeTab;
}

export function registerTab(def) {
    // def: { id, btnId, panelId, panelHideClass?, panelShowClass?, onEnter?, onLeave? }
    TABS.set(def.id, def);
}

export function setTabLifecycleHooks({ beforeSwitch, afterSwitch } = {}) {
    onBeforeSwitch = beforeSwitch || null;
    onAfterSwitch = afterSwitch || null;
}

export function switchTab(tabId) {
    const prevTab = activeTab;
    const prevDef = TABS.get(prevTab);
    if (prevTab !== tabId && prevDef?.onLeave) {
        prevDef.onLeave(tabId);
    }

    activeTab = tabId;

    // Run pre-switch hook (e.g. tab-scoped critRate/envAmend sync) BEFORE
    // individual tabs render so every tab sees the right calc switches.
    if (onBeforeSwitch) onBeforeSwitch(tabId, prevTab);

    for (const [id, def] of TABS) {
        const isOn = id === tabId;
        const btn = def.btnId && document.getElementById(def.btnId);
        if (btn) btn.classList.toggle('active', isOn);
        const panel = def.panelId && document.getElementById(def.panelId);
        if (panel) {
            if (def.panelHideClass) panel.classList.toggle(def.panelHideClass, !isOn);
            if (def.panelShowClass) panel.classList.toggle(def.panelShowClass, isOn);
        }
    }

    // Shared sidebar visibility + filter domain sync
    if (onAfterSwitch) onAfterSwitch(tabId, prevTab);

    const nextDef = TABS.get(tabId);
    if (nextDef?.onEnter) nextDef.onEnter(prevTab);
}
