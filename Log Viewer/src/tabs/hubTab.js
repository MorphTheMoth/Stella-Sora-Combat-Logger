// ─── tabs/hubTab.js ───────────────────────────────────────────────────────────
// Full-page Shared Log Hub matching the Log Viewer / Nebula Record Builder UI:
// neutral charcoal surfaces, 2px corners, 1px hairlines, element-tinted section
// headers (REC_ELEM_TINT), uploader navigation, and character + main enemy portraits.

import {
    isHostedHub,
    getHubBaseUrl,
    getShareableUrl,
    getDeleteToken,
    exportDeleteTokensHash,
    fetchHubMeta,
    fetchAllHubLogs,
    renameHubLog,
    deleteHubLog,
} from '../core/hubConfig.js';
import {
    recHeadUrl,
    recHeadFallbackUrl,
    recMonsterUrl,
    recMonsterFallbackUrl,
    recElemBadgeUrl,
    recInitials,
    HUB_POT_ICON_URL,
    HUB_POT_ICON_FALLBACK_URL,
    HUB_EMBLEM_ICON_URL,
    HUB_EMBLEM_ICON_FALLBACK_URL,
    TOUGHNESS_BROKEN_ICON_URL,
    TOUGHNESS_BROKEN_ICON_FALLBACK_URL,
    REC_ELEM_TINT,
    ELEM_ACCENT,
    ELEM_ORDER,
} from '../core/art.js';
import { resolveActorKey, charMeta, monsterIconMap, discF2pMap } from '../data/tables.js';
import { seedHubMeta } from '../data/tableBuilders.js';
import { charColor, charFillColor } from './analyticsTab.js';

let _hooks = {
    onOpenLog: null,       // (meta) => Promise<void>
    onOpenBuilder: null,   // (meta, window) => Promise<boolean>
    onBackToViewer: null,  // () => void
    onShareLocal: null,    // () => void
    onMassShareLocal: null,// () => void
};

let _logs = [];
let _loading = false;
let _refreshInFlight = null;
let _pollTimer = null;
let _hasLoadedLogs = false;
let _searchQuery = '';
let _sortBy = 'newest';
let _selectedAuthor = '';   // '' = All Users
let _selectedElement = '';  // '' = All Elements
let _selectedCharId = 0;    // 0 = All Characters
let _selectedEnemy = '';    // '' = All Enemies
let _toughnessMode = 'default'; // 'default' | 'off' | 'on'
const NO_BREAK_TOUGHNESS_GAIN = 50 / 180 / 2;
let _activeLogId = null;
const _rowElCache = new Map();   // log.id -> rendered .hub-run-row element
const _charTileCache = new Map(); // charId -> <button class="hub-char-tile">
const _enemyTileCache = new Map(); // enemyRaw -> <button class="hub-char-tile">
let _canReturnToViewer = true;

function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
}

function displayName(s) {
    const name = String(s ?? '');
    return name.charAt(0).toUpperCase() + name.slice(1);
}

function formatDamage(n) {
    if (!Number.isFinite(n) || n <= 0) return '0.00B';
    const v = n / 1e9;
    const dec = v >= 100 ? 0 : (v >= 10 ? 1 : 2);
    return v.toFixed(dec) + 'B';
}

function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return '0.0s';
    if (sec >= 60) {
        const m = Math.floor(sec / 60);
        const s = (sec % 60).toFixed(1).padStart(4, '0');
        return `${m}m ${s}s`;
    }
    return `${sec.toFixed(1)}s`;
}

function formatRelativeTime(iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const diff = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (diff < 60) return 'just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    if (diff < 86400 * 30) return `${Math.floor(diff / 86400)}d ago`;
    return new Date(t).toLocaleDateString();
}

let _charIdByNameSize = -1;
const _charIdByName = new Map();
function findCharIdByName(name) {
    if (_charIdByNameSize !== charMeta.size) {
        _charIdByName.clear();
        for (const [cid, meta] of charMeta.entries()) {
            if (meta?.name) _charIdByName.set(meta.name, cid);
            if (meta?.shortName && !_charIdByName.has(meta.shortName)) {
                _charIdByName.set(meta.shortName, cid);
            }
        }
        _charIdByNameSize = charMeta.size;
    }
    return _charIdByName.get(name);
}

function parseActorKey(raw) {
    if (!raw || typeof raw !== 'string') return { kind: 'other', id: NaN, raw: '' };
    if (raw.startsWith('p:')) return { kind: 'player', id: parseInt(raw.slice(2), 10), raw };
    if (raw.startsWith('e:')) return { kind: 'enemy', id: parseInt(raw.slice(2), 10), raw };
    const byName = findCharIdByName(raw);
    if (byName != null) return { kind: 'player', id: byName, raw };
    return { kind: 'other', id: parseInt(raw, 10), raw };
}

function getPlayerTeam(log) {
    const rawOrder = Array.isArray(log.team_order) && log.team_order.length
        ? log.team_order
        : (Array.isArray(log.attacker_damages) && log.attacker_damages.length
            ? log.attacker_damages.map(e => e.id)
            : (log.attackers || []));

    const players = [];
    const seen = new Set();

    for (const rawId of rawOrder) {
        const parsed = parseActorKey(rawId);
        if (parsed.kind !== 'player' || Number.isNaN(parsed.id) || seen.has(parsed.id)) continue;
        seen.add(parsed.id);
        const meta = charMeta.get(parsed.id);
        const name = meta?.name || resolveActorKey(rawId) || String(parsed.id);
        players.push({
            id: parsed.id,
            raw: rawId,
            name,
            element: meta?.element || 'Other',
        });
    }
    if (players.length > 2) {
        const [main, ...supports] = players;
        supports.sort((a, b) => a.name.localeCompare(b.name));
        return [main, ...supports];
    }
    return players;
}

function getMainEnemy(log) {
    const raw = log.main_defender || (log.defenders && log.defenders[0]) || '';
    if (!raw) return null;
    const parsed = parseActorKey(raw);
    const name = resolveActorKey(raw) || raw;
    const iconPath = !Number.isNaN(parsed.id) ? monsterIconMap.get(parsed.id) : null;
    const imgUrl = iconPath ? recMonsterUrl(iconPath) : '';
    const fallbackUrl = iconPath ? recMonsterFallbackUrl(iconPath) : '';
    return { id: parsed.id, raw, name, imgUrl, fallbackUrl };
}

function getLogElement(log) {
    // Group by the main damaging unit's element (main_attacker)
    if (log.main_attacker) {
        const parsed = parseActorKey(log.main_attacker);
        if (parsed.kind === 'player' && !Number.isNaN(parsed.id)) {
            const el = charMeta.get(parsed.id)?.element;
            if (el && ELEM_ACCENT[el]) return el;
        }
    }
    const team = getPlayerTeam(log);
    if (team.length > 0 && team[0].element) {
        return ELEM_ACCENT[team[0].element] ? team[0].element : 'Other';
    }
    return 'Other';
}

function effectiveLogMetrics(log) {
    if (!log) return log;
    if (_toughnessMode === 'off') {
        const nt = log.no_toughness;
        if (!nt) return log;
        return {
            ...log,
            total_damage: nt.total_damage,
            dps: nt.dps,
            calculated_char_damages: nt.calculated_char_damages,
            char_gains: nt.char_gains,
            disc_gains: nt.disc_gains,
            emblem_gain_pct: nt.emblem_gain_pct,
        };
    }
    if (_toughnessMode === 'on' && !log.no_toughness) {
        const mult = 1 + NO_BREAK_TOUGHNESS_GAIN;
        const scaleDmg = (v) => (Number.isFinite(Number(v)) ? Number(v) * mult : v);
        return {
            ...log,
            total_damage: scaleDmg(log.total_damage),
            dps: scaleDmg(log.dps),
            calculated_char_damages: Array.isArray(log.calculated_char_damages)
                ? log.calculated_char_damages.map(d => (d ? { ...d, damage: scaleDmg(d.damage) } : d))
                : log.calculated_char_damages,
            attacker_damages: Array.isArray(log.attacker_damages)
                ? log.attacker_damages.map(d => (d ? { ...d, damage: scaleDmg(d.damage) } : d))
                : log.attacker_damages,
        };
    }
    return log;
}

function sortLogs(logs) {
    const arr = [...logs];
    if (_sortBy === 'damage') {
        arr.sort((a, b) => (effectiveLogMetrics(b).total_damage - effectiveLogMetrics(a).total_damage) || b.created_at.localeCompare(a.created_at));
    } else if (_sortBy === 'oldest') {
        arr.sort((a, b) => a.created_at.localeCompare(b.created_at));
    } else {
        arr.sort((a, b) => b.created_at.localeCompare(a.created_at));
    }
    return arr;
}

function matchesSearch(log, query) {
    if (!query) return true;
    const q = query.toLowerCase();
    if (log.title?.toLowerCase().includes(q)) return true;
    if (log.author?.toLowerCase().includes(q)) return true;
    if (log.notes?.toLowerCase().includes(q)) return true;
    if ((log.tags || []).some(t => t.toLowerCase().includes(q))) return true;
    if (getLogElement(log).toLowerCase().includes(q)) return true;
    if (getPlayerTeam(log).some(p => p.name.toLowerCase().includes(q))) return true;
    const enemy = getMainEnemy(log);
    if (enemy && enemy.name.toLowerCase().includes(q)) return true;
    return false;
}

export function setActiveHubLogId(id) {
    _activeLogId = id || null;
    for (const [logId, row] of _rowElCache) {
        row.classList.toggle('hub-row-active', logId === _activeLogId);
    }
}

const BACK_ARROW_SVG = '<svg class="hub-back-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5L5.5 8 10 12.5"/></svg>';
const EDIT_PEN_SVG = '<svg class="hub-title-edit-ico" viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M11.5 2.5l2 2L5 13H3v-2l8.5-8.5z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
const LINK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13.5a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.7 1.7"/><path d="M14 10.5a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.7-1.7"/></svg>';
const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>';
const DELETE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/></svg>';

export function initHubTab(hooks = {}) {
    Object.assign(_hooks, hooks);
    const page = document.getElementById('hubPage');
    if (!page) return;

    page.innerHTML = `
        <aside class="sidebar hub-sidebar">
            <div class="sidebar-section hidden" id="hubTopActions">
                <button type="button" id="hubBackBtn" class="hub-back-btn">${BACK_ARROW_SVG}<span>Viewer</span></button>
            </div>
            <div class="sidebar-section hub-rail-section">
                <select id="hubAuthorSelect" class="hub-author-select">
                    <option value="">All Users</option>
                </select>
            </div>
            <div class="sidebar-section hub-rail-section">
                <div id="hubElemIcons" class="hub-elem-icons"></div>
                <div id="hubCharList" class="hub-rail-list hub-char-list"></div>
            </div>
            <div class="sidebar-section hub-rail-section">
                <div id="hubEnemyList" class="hub-rail-list"></div>
            </div>
        </aside>
        <div class="flex-spacer"></div>
        <div class="hub-main-col">
            <div class="rec-top hub-topbar">
                <img class="mog-hub-icon" src="/src/mog-hub-favicon.webp" onerror="this.onerror=null;this.src='https://raw.githubusercontent.com/MorphTheMoth/Stella-Sora-Combat-Logger/main/Log%20Viewer/src/mog-hub-favicon.webp'" alt="">
                <span id="hubViewTitle" class="hub-view-title">Mog Hub</span>
                <div class="hub-topbar-controls">
                    <input type="text" id="hubSearchInput" class="hub-search-input" placeholder="Search…" autocomplete="off" spellcheck="false">
                    <select id="hubSortSelect" class="hub-sort-select">
                        <option value="newest">Newest</option>
                        <option value="damage">Highest Damage</option>
                        <option value="oldest">Oldest</option>
                    </select>
                    <button type="button" id="hubNormalizeToughnessBtn" class="hub-top-btn hub-tough-btn" aria-pressed="false" title="Toggle toughness break (990050012) off to normalize logs">Toughness</button>
                    <button type="button" id="hubRefreshBtn" class="hub-top-btn" title="Refresh logs">Refresh</button>
                    <button type="button" id="hubOpenWebBtn" class="hub-top-btn local-only" title="Open Mog Hub in browser and sync your edit/delete tokens">Web Hub</button>
                </div>
            </div>
            <div id="hubContent" class="hub-scroll"></div>
        </div>
        <div class="flex-spacer"></div>
        <div class="hub-right-spacer"></div>
    `;

    const backBtn = page.querySelector('#hubBackBtn');
    const searchInput = page.querySelector('#hubSearchInput');
    const sortSelect = page.querySelector('#hubSortSelect');
    const normBtn = page.querySelector('#hubNormalizeToughnessBtn');
    const refreshBtn = page.querySelector('#hubRefreshBtn');

    const syncToughnessBtn = () => {
        normBtn.setAttribute('aria-pressed', _toughnessMode === 'default' ? 'false' : 'true');
        normBtn.classList.toggle('is-off', _toughnessMode === 'off');
        normBtn.classList.toggle('is-on', _toughnessMode === 'on');
        normBtn.title = _toughnessMode === 'off'
            ? 'Toughness: All Off — break (990050012) removed (click for All On)'
            : (_toughnessMode === 'on'
                ? `Toughness: All On — logs without breaks gain +${(NO_BREAK_TOUGHNESS_GAIN * 100).toFixed(1)}% (click for Default)`
                : 'Toughness: Default (click for All Off)');
    };
    syncToughnessBtn();

    normBtn.addEventListener('click', () => {
        _toughnessMode = _toughnessMode === 'default' ? 'off' : (_toughnessMode === 'off' ? 'on' : 'default');
        syncToughnessBtn();
        for (const [id, rowEl] of _rowElCache) {
            const log = _logs.find(l => l.id === id);
            if (log) updateRowMetrics(rowEl, log);
        }
        renderHubList();
    });

    refreshBtn.addEventListener('click', async () => {
        refreshBtn.disabled = true;
        refreshBtn.textContent = 'Refreshing…';
        const ok = await refreshHubLogs();
        refreshBtn.textContent = ok ? 'Refresh' : 'Retry';
        refreshBtn.title = ok ? 'Refresh logs' : 'Refresh failed; try again';
        refreshBtn.disabled = false;
    });

    if (_pollTimer !== null) clearInterval(_pollTimer);
    _pollTimer = setInterval(() => {
        if (document.hidden || page.classList.contains('hidden') || _loading
            || page.querySelector('.hub-title-input')) return;
        refreshHubLogs();
    }, 30_000);

    backBtn.addEventListener('click', () => {
        if (typeof _hooks.onBackToViewer === 'function') _hooks.onBackToViewer();
    });

    searchInput.addEventListener('input', () => {
        _searchQuery = searchInput.value.trim();
        renderHubList();
    });

    sortSelect.addEventListener('change', () => {
        _sortBy = sortSelect.value;
        renderHubList();
    });

    page.querySelector('#hubOpenWebBtn')?.addEventListener('click', () => {
        const url = `${getHubBaseUrl()}/${exportDeleteTokensHash()}`;
        window.open(url, '_blank', 'noopener');
    });

    page.querySelector('#hubAuthorSelect').addEventListener('change', e => {
        _selectedAuthor = e.target.value || '';
        _selectedElement = '';
        _selectedCharId = 0;
        _selectedEnemy = '';
        renderHubList();
    });

    page.querySelector('#hubElemIcons').addEventListener('click', e => {
        const btn = e.target.closest('[data-elem-filter]');
        if (!btn) return;
        const el = btn.dataset.elemFilter || '';
        _selectedElement = (_selectedElement === el) ? '' : el;
        if (_selectedElement && _selectedCharId) {
            const charElem = charMeta.get(_selectedCharId)?.element || 'Other';
            if (charElem !== _selectedElement) _selectedCharId = 0;
        }
        renderHubList();
    });

    page.querySelector('#hubCharList').addEventListener('click', e => {
        const btn = e.target.closest('[data-char-filter]');
        if (!btn) return;
        const cid = parseInt(btn.dataset.charFilter || '0', 10) || 0;
        _selectedCharId = (_selectedCharId === cid) ? 0 : cid;
        renderHubList();
    });

    page.querySelector('#hubEnemyList').addEventListener('click', e => {
        const btn = e.target.closest('[data-enemy-filter]');
        if (!btn) return;
        const enemyRaw = btn.dataset.enemyFilter || '';
        _selectedEnemy = (_selectedEnemy === enemyRaw) ? '' : enemyRaw;
        renderHubList();
    });

    const hubContent = page.querySelector('#hubContent');
    hubContent.addEventListener('auxclick', e => {
        if (e.button !== 1 || e.target.closest('button, a, input, [data-pick-author], [data-hub-action]')) return;
        const row = e.target.closest('.hub-row[data-log-id]');
        if (!row) return;
        const meta = _logs.find(l => l.id === row.dataset.logId);
        if (!meta) return;
        e.preventDefault();
        window.open(getShareableUrl(meta), '_blank', 'noopener');
    });

    hubContent.addEventListener('click', async e => {
        const authorLink = e.target.closest('[data-pick-author]');
        if (authorLink) {
            _selectedAuthor = authorLink.dataset.pickAuthor || '';
            _selectedElement = '';
            _selectedCharId = 0;
            _selectedEnemy = '';
            renderHubList();
            return;
        }

        const btn = e.target.closest('[data-hub-action]');
        if (btn) {
            const action = btn.dataset.hubAction;
            const id = btn.dataset.logId;
            const meta = _logs.find(l => l.id === id);
            if (!meta) return;

            if (action === 'builder') {
                if (typeof _hooks.onOpenBuilder !== 'function') return;
                const targetWindow = window.open('', '_blank');
                if (!targetWindow) {
                    alert('Allow pop-ups to open the record builder.');
                    return;
                }
                targetWindow.opener = null;
                btn.disabled = true;
                try {
                    const opened = await _hooks.onOpenBuilder(meta, targetWindow);
                    if (!opened) {
                        targetWindow.close();
                        if (opened === false) alert('No record data is available for this log.');
                    }
                } catch (err) {
                    targetWindow.close();
                    alert('Could not open the record builder: ' + (err?.message || 'Unknown error'));
                } finally {
                    btn.disabled = false;
                }
            } else if (action === 'copy') {
                const url = getShareableUrl(meta);
                try {
                    await navigator.clipboard.writeText(url);
                    btn.innerHTML = CHECK_SVG;
                    btn.title = 'Link copied';
                    btn.setAttribute('aria-label', 'Link copied');
                    setTimeout(() => {
                        btn.innerHTML = LINK_SVG;
                        btn.title = 'Copy link';
                        btn.setAttribute('aria-label', 'Copy link');
                    }, 1400);
                } catch {
                    prompt('Shareable link:', url);
                }
            } else if (action === 'delete') {
                const token = getDeleteToken(meta.id);
                if (!token) return;
                if (!confirm(`Delete "${meta.title}" from the Hub?`)) return;
                btn.disabled = true;
                try {
                    await deleteHubLog(meta.id, token);
                    await refreshHubLogs();
                } catch (err) {
                    alert('Delete failed: ' + (err?.message || 'Unknown error'));
                    btn.disabled = false;
                }
            }
            return;
        }

        const titleEl = e.target.closest('.hub-title-editable[data-rename-id]');
        if (titleEl) {
            e.stopPropagation();
            if (titleEl.querySelector('.hub-title-input')) return;
            const id = titleEl.dataset.renameId;
            const meta = _logs.find(l => l.id === id);
            const token = meta ? getDeleteToken(meta.id) : null;
            if (!meta || !token) return;

            const inp = document.createElement('input');
            inp.type = 'text';
            inp.className = 'hub-title-input';
            inp.maxLength = 120;
            inp.value = meta.title || '';
            titleEl.innerHTML = '';
            titleEl.appendChild(inp);
            inp.focus();
            inp.select();

            let settled = false;
            const cancel = () => {
                if (settled) return;
                settled = true;
                titleEl.innerHTML = `${escapeHtml(displayName(meta.title))}${EDIT_PEN_SVG}`;
            };
            const commit = async () => {
                if (settled) return;
                const next = inp.value.trim();
                if (!next || next === meta.title) {
                    cancel();
                    return;
                }
                settled = true;
                inp.disabled = true;
                try {
                    const res = await renameHubLog(meta.id, next, token);
                    meta.title = res.title || next;
                    meta.slug = res.slug || meta.slug;
                    _rowElCache.delete(meta.id);
                    renderHubList();
                } catch (err) {
                    alert('Rename failed: ' + (err?.message || 'Unknown error'));
                    titleEl.innerHTML = `${escapeHtml(displayName(meta.title))}${EDIT_PEN_SVG}`;
                }
            };
            inp.addEventListener('click', ev => ev.stopPropagation());
            inp.addEventListener('keydown', ev => {
                if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
                else if (ev.key === 'Escape') { ev.preventDefault(); cancel(); }
            });
            inp.addEventListener('blur', () => commit());
            return;
        }

        const row = e.target.closest('.hub-row[data-log-id]');
        if (!row || e.target.closest('button, a, input')) return;
        const meta = _logs.find(l => l.id === row.dataset.logId);
        if (!meta || typeof _hooks.onOpenLog !== 'function') return;
        row.classList.add('hub-row-loading');
        try {
            await _hooks.onOpenLog(meta);
        } finally {
            row.classList.remove('hub-row-loading');
        }
    });

    page.addEventListener('error', e => {
        const img = e.target;
        if (!img || img.tagName !== 'IMG') return;
        const fb = img.dataset.fallback;
        if (fb && img.src !== fb) {
            img.dataset.fallback = '';
            if (fb.includes('/icon/monster/')) img.classList.add('is-uncropped');
            img.src = fb;
        } else {
            img.classList.add('is-failed');
        }
    }, true);
}

export function syncHubHostedUi({ canReturnToViewer } = {}) {
    if (typeof canReturnToViewer === 'boolean') {
        _canReturnToViewer = canReturnToViewer;
    }
    const backBtn = document.getElementById('hubBackBtn');
    if (backBtn) {
        backBtn.classList.toggle('hidden', !_canReturnToViewer);
        backBtn.innerHTML = `${BACK_ARROW_SVG}<span>${isHostedHub() ? 'Active Log' : 'Viewer'}</span>`;
    }
    const topActions = document.getElementById('hubTopActions');
    if (topActions) {
        topActions.classList.toggle('hidden', !_canReturnToViewer);
    }
    const openWebBtn = document.getElementById('hubOpenWebBtn');
    if (openWebBtn) {
        openWebBtn.classList.toggle('hidden', isHostedHub());
    }
}

export async function refreshHubLogs() {
    while (_refreshInFlight) await _refreshInFlight;
    const request = refreshHubLogsNow();
    _refreshInFlight = request;
    try {
        return await request;
    } finally {
        if (_refreshInFlight === request) _refreshInFlight = null;
    }
}

async function refreshHubLogsNow() {
    const contentEl = document.getElementById('hubContent');
    if (!contentEl) return false;

    syncHubHostedUi();
    _loading = true;
    if (!_hasLoadedLogs) {
        contentEl.innerHTML = '<div class="hub-empty">Loading shared logs…</div>';
    }

    try {
        const [data, meta] = await Promise.all([
            fetchAllHubLogs(),
            charMeta.size === 0 ? fetchHubMeta() : Promise.resolve(null),
        ]);
        if (document.querySelector('#hubPage .hub-title-input')) {
            _loading = false;
            return true;
        }
        if (meta) seedHubMeta(meta);
        const nextLogs = Array.isArray(data.logs) ? data.logs : [];
        const changed = !_hasLoadedLogs || Boolean(meta) || JSON.stringify(nextLogs) !== JSON.stringify(_logs);
        const previousLogs = new Map(_logs.map(log => [log.id, log]));
        const nextIds = new Set(nextLogs.map(log => log.id));
        for (const id of _rowElCache.keys()) {
            if (meta || !nextIds.has(id)) _rowElCache.delete(id);
        }
        for (const log of nextLogs) {
            if (JSON.stringify(log) !== JSON.stringify(previousLogs.get(log.id))) {
                _rowElCache.delete(log.id);
            }
        }
        _logs = nextLogs;
        _hasLoadedLogs = true;
        _loading = false;
        if (changed) renderHubList();
        return true;
    } catch (err) {
        _loading = false;
        if (!_hasLoadedLogs) {
            contentEl.innerHTML = `
                <div class="hub-empty hub-empty-err">
                    Could not reach Hub server (${escapeHtml(err?.message || 'Network error')}).
                </div>
            `;
        } else {
            console.warn('[hub] Could not refresh shared logs:', err);
        }
        return false;
    }
}

function renderAuthorsRail(allLogs) {
    const sel = document.getElementById('hubAuthorSelect');
    if (!sel) return;

    const byAuthor = new Map();
    for (const log of allLogs) {
        const name = log.author || 'Unknown';
        let entry = byAuthor.get(name);
        if (!entry) {
            entry = { name, count: 0, latest: log.created_at };
            byAuthor.set(name, entry);
        }
        entry.count += 1;
        if (log.created_at > entry.latest) entry.latest = log.created_at;
    }
    if (_selectedAuthor && !byAuthor.has(_selectedAuthor)) {
        byAuthor.set(_selectedAuthor, { name: _selectedAuthor, count: 0, latest: '' });
    }

    const authors = [...byAuthor.values()].sort((a, b) =>
        (b.count - a.count) || b.latest.localeCompare(a.latest) || a.name.localeCompare(b.name)
    );

    const sig = `${allLogs.length}|` + authors.map(a => `${a.name}:${a.count}`).join(',');
    if (sel.dataset.sig !== sig) {
        let html = `<option value="">All Users(${allLogs.length})</option>`;
        for (const a of authors) {
            html += `<option value="${escapeHtml(a.name)}">${escapeHtml(displayName(a.name))} (${a.count})</option>`;
        }
        sel.innerHTML = html;
        sel.dataset.sig = sig;
    }
    sel.value = (_selectedAuthor && byAuthor.has(_selectedAuthor)) ? _selectedAuthor : '';
}

const NEBULA_ELEMS = ['Aqua', 'Ignis', 'Ventus', 'Terra', 'Lux', 'Umbra'];

function renderElementAndCharRail(scopedLogs) {
    const iconsEl = document.getElementById('hubElemIcons');
    const charsEl = document.getElementById('hubCharList');
    if (iconsEl) {
        if (!iconsEl.dataset.built) {
            let html = `
                <button type="button" class="hub-elem-icon-btn" data-elem-filter="" title="All elements">
                    <img src="${recElemBadgeUrl('None')}" alt="">
                </button>
            `;
            for (const el of NEBULA_ELEMS) {
                html += `
                    <button type="button" class="hub-elem-icon-btn" data-elem-filter="${el}" title="${el}">
                        <img src="${recElemBadgeUrl(el)}" alt="">
                    </button>
                `;
            }
            iconsEl.innerHTML = html;
            iconsEl.dataset.built = '1';
        }
        for (const btn of iconsEl.querySelectorAll('[data-elem-filter]')) {
            btn.classList.toggle('active', (btn.dataset.elemFilter || '') === _selectedElement);
        }
    }

    if (!charsEl) return;

    // Count characters across logs scoped by author (and element if selected)
    const elemScoped = _selectedElement
        ? scopedLogs.filter(l => getLogElement(l) === _selectedElement)
        : scopedLogs;

    const byChar = new Map();
    for (const log of elemScoped) {
        const seenInLog = new Set();
        for (const p of getPlayerTeam(log)) {
            if (seenInLog.has(p.id)) continue;
            seenInLog.add(p.id);
            if (_selectedElement && p.element !== _selectedElement) continue;
            let entry = byChar.get(p.id);
            if (!entry) {
                entry = { id: p.id, name: p.name, element: p.element, count: 0 };
                byChar.set(p.id, entry);
            }
            entry.count += 1;
        }
    }
    if (_selectedCharId && !byChar.has(_selectedCharId)) {
        const selected = _logs.flatMap(getPlayerTeam).find(p => p.id === _selectedCharId);
        if (selected) byChar.set(selected.id, { ...selected, count: 0 });
        else _selectedCharId = 0;
    }

    const chars = [...byChar.values()].sort((a, b) =>
        (b.count - a.count) || a.name.localeCompare(b.name)
    );

    if (!chars.length) {
        charsEl.innerHTML = '';
        charsEl.dataset.sig = '';
        return;
    }

    const charSig = `${_selectedElement}|` + chars.map(c => `${c.id}:${c.count}`).join(',');
    if (charsEl.dataset.sig === charSig) {
        for (const btn of charsEl.querySelectorAll('[data-char-filter]')) {
            const cid = parseInt(btn.dataset.charFilter || '0', 10) || 0;
            btn.classList.toggle('active', _selectedCharId === cid);
        }
        return;
    }

    const getCharTile = c => {
        let btn = _charTileCache.get(c.id);
        if (!btn) {
            btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'hub-char-tile';
            btn.dataset.charFilter = String(c.id);
            const img = document.createElement('img');
            img.src = recHeadUrl(c.id);
            img.dataset.fallback = recHeadFallbackUrl(c.id);
            img.alt = '';
            img.loading = 'lazy';
            btn.appendChild(img);
            _charTileCache.set(c.id, btn);
        }
        btn.classList.toggle('active', _selectedCharId === c.id);
        btn.title = `${c.name} (${c.count})`;
        return btn;
    };

    const groups = new Map();
    for (const c of chars) {
        const el = NEBULA_ELEMS.includes(c.element) ? c.element : 'Other';
        if (!groups.has(el)) groups.set(el, []);
        groups.get(el).push(c);
    }
    const order = [...NEBULA_ELEMS, 'Other'].filter(el => groups.has(el));
    const frag = document.createDocumentFragment();
    for (const el of order) {
        const tint = REC_ELEM_TINT[el] || '';
        const head = document.createElement('div');
        head.className = `hub-char-elem-head${tint ? ' has-tint' : ''}`;
        if (tint) head.style.setProperty('--rec-tint', tint);
        const span = document.createElement('span');
        span.textContent = el;
        head.appendChild(span);
        const grid = document.createElement('div');
        grid.className = 'hub-char-grid';
        for (const c of groups.get(el)) grid.appendChild(getCharTile(c));
        frag.appendChild(head);
        frag.appendChild(grid);
    }

    charsEl.replaceChildren(frag);
    charsEl.dataset.sig = charSig;
}

function renderEnemyRail(scopedLogs) {
    const rail = document.getElementById('hubEnemyList');
    if (!rail) return;

    const byEnemy = new Map();
    for (const log of scopedLogs) {
        const enemy = getMainEnemy(log);
        if (!enemy || !enemy.raw) continue;
        let entry = byEnemy.get(enemy.raw);
        if (!entry) {
            entry = { raw: enemy.raw, name: enemy.name, imgUrl: enemy.imgUrl, fallbackUrl: enemy.fallbackUrl, count: 0 };
            byEnemy.set(enemy.raw, entry);
        }
        entry.count += 1;
    }
    if (_selectedEnemy && !byEnemy.has(_selectedEnemy)) {
        const selected = _logs.map(getMainEnemy).find(en => en?.raw === _selectedEnemy);
        if (selected) byEnemy.set(selected.raw, { ...selected, count: 0 });
        else _selectedEnemy = '';
    }

    const enemies = [...byEnemy.values()].sort((a, b) =>
        (b.count - a.count) || a.name.localeCompare(b.name)
    );

    if (!enemies.length) {
        rail.innerHTML = '';
        rail.dataset.sig = '';
        return;
    }

    const enemySig = enemies.map(en => `${en.raw}:${en.count}`).join(',');
    if (rail.dataset.sig === enemySig) {
        for (const btn of rail.querySelectorAll('[data-enemy-filter]')) {
            btn.classList.toggle('active', _selectedEnemy === (btn.dataset.enemyFilter || ''));
        }
        return;
    }

    const getEnemyTile = en => {
        let btn = _enemyTileCache.get(en.raw);
        if (!btn) {
            btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'hub-char-tile';
            btn.dataset.enemyFilter = en.raw;
            if (en.imgUrl) {
                const img = document.createElement('img');
                img.src = en.imgUrl;
                img.dataset.fallback = en.fallbackUrl || '';
                img.alt = '';
                img.loading = 'lazy';
                btn.appendChild(img);
            }
            const fb = document.createElement('span');
            fb.className = 'hub-portrait-fb';
            fb.setAttribute('aria-hidden', 'true');
            fb.textContent = recInitials(en.name);
            btn.appendChild(fb);
            _enemyTileCache.set(en.raw, btn);
        }
        btn.classList.toggle('active', _selectedEnemy === en.raw);
        btn.title = `${en.name} (${en.count})`;
        return btn;
    };

    let grid = rail.querySelector('.hub-char-grid');
    if (!grid) {
        rail.innerHTML = '<div class="hub-char-elem-head"><span>Enemies</span></div><div class="hub-char-grid"></div>';
        grid = rail.querySelector('.hub-char-grid');
    }
    grid.replaceChildren(...enemies.map(getEnemyTile));
    rail.dataset.sig = enemySig;
}

function renderTopbarHeader() {
    const titleEl = document.getElementById('hubViewTitle');
    if (!titleEl) return;
    titleEl.textContent = _selectedAuthor ? displayName(_selectedAuthor) : 'Mog Hub';
}

function renderMiniDamageShare(log) {
    const metrics = effectiveLogMetrics(log);
    const dmgList = Array.isArray(metrics.attacker_damages) ? metrics.attacker_damages : [];
    const gainMap = new Map();
    if (Array.isArray(metrics.char_gains)) {
        for (const g of metrics.char_gains) {
            if (g && g.name && Number.isFinite(g.gain_pct)) {
                gainMap.set(g.name, g.gain_pct);
            }
        }
    }

    const teamOrder = new Map();
    if (Array.isArray(log.team_order)) {
        log.team_order.forEach((rawId, idx) => {
            const p = parseActorKey(rawId);
            if (p.kind === 'player' && !Number.isNaN(p.id) && !teamOrder.has(p.id)) {
                teamOrder.set(p.id, idx);
            }
        });
    }

    const rows = [];
    let total = 0;
    const calculated = Array.isArray(metrics.calculated_char_damages) && metrics.calculated_char_damages.length
        ? new Map(metrics.calculated_char_damages.map(d => [d.name, Number(d.damage) || 0])) : null;
    const entries = calculated
        ? [...dmgList, ...(log.team_order || []).filter(id => !dmgList.some(entry => entry.id === id)).map(id => ({ id }))]
        : dmgList;
    for (const entry of entries) {
        const parsed = parseActorKey(entry.id);
        if (parsed.kind !== 'player' || Number.isNaN(parsed.id)) continue;
        const meta = charMeta.get(parsed.id);
        const name = meta?.name || resolveActorKey(entry.id) || String(parsed.id);
        const dmg = calculated ? (calculated.get(name) || 0) : (Number(entry.damage) || 0);
        const shortName = meta?.shortName || name;
        total += dmg;
        rows.push({ id: parsed.id, name, shortName, dmg });
    }
    rows.sort((a, b) => {
        const oa = teamOrder.has(a.id) ? teamOrder.get(a.id) : Infinity;
        const ob = teamOrder.has(b.id) ? teamOrder.get(b.id) : Infinity;
        return oa !== ob ? oa - ob : b.dmg - a.dmg;
    });
    const denom = calculated ? (Number(metrics.total_damage) || 0) : (total > 0 ? total : (Number(metrics.total_damage) || 0));
    for (const r of rows) {
        r.share = denom > 0 ? r.dmg / denom : 0;
    }

    const ledger = rows.slice(0, 3).map(r => {
        const gain = gainMap.has(r.name) ? gainMap.get(r.name) : null;
        const gainHtml = (gain != null && r.share <= 0.85)
            ? `<span class="dc-share-gain">${gain >= 0 ? '+' : ''}${gain.toFixed(1)}%</span>`
            : '<span class="dc-share-gain"></span>';
        return `<div class="dc-share-row">`
            + `<span class="dc-share-dot" style="background:${charFillColor(r.name)}"></span>`
            + `<span class="dc-share-nm" title="${escapeHtml(r.name)}">${escapeHtml(r.shortName)}</span>`
            + gainHtml
            + `<span class="dc-share-pct">${(r.share * 100).toFixed(1)}%</span>`
            + `</div>`;
    }).join('');

    const isToughnessBoosted = _toughnessMode === 'on' && !log.no_toughness && !log.is_testing;
    const totalCls = `hub-share-total${isToughnessBoosted ? ' is-toughness-boosted' : ''}`;
    const totalTitle = log.is_testing
        ? ' title="Testing log"'
        : (isToughnessBoosted ? ` title="Simulated toughness break (+${(NO_BREAK_TOUGHNESS_GAIN * 100).toFixed(1)}%)"` : '');

    return {
        names: rows.map(r => r.name),
        html: `<div class="hub-share">
            <div class="${totalCls}"><b${totalTitle}>${log.is_testing ? '---' : formatDamage(denom)}</b></div>
            <div class="hub-share-ledger">${ledger}</div>
        </div>`,
    };
}

function breakGainPct(log) {
    const base = log?.no_toughness?.total_damage;
    const total = log?.total_damage;
    if (!Number.isFinite(base) || !Number.isFinite(total) || base <= 0) return null;
    return ((total - base) / base) * 100;
}

function renderSubmetaStatIcon(src, fallback, alt, extraClass = '') {
    return `<img class="hub-submeta-ico${extraClass ? ` ${extraClass}` : ''}" src="${src}" onerror="this.onerror=null;this.src='${fallback}'" alt="${escapeHtml(alt)}">`;
}

function renderSubmetaHtml(log) {
    let totalPots = 0;
    if (Array.isArray(log.char_pots)) {
        for (const p of log.char_pots) {
            if (p && Number.isFinite(p.count) && p.count > 0) {
                totalPots += Math.round(p.count);
            }
        }
    }

    const discTag = (Array.isArray(log.discs) && log.discs.length && discF2pMap.size > 0)
        ? (log.discs.some(did => !discF2pMap.has(Number(did))) ? 'Sig Discs' : 'F2p Discs')
        : '';

    const metrics = effectiveLogMetrics(log);
    const submetaParts = [];
    if (totalPots > 0) {
        submetaParts.push(`<span class="hub-submeta-stat" title="${totalPots} potentials">${renderSubmetaStatIcon(HUB_POT_ICON_URL, HUB_POT_ICON_FALLBACK_URL, 'Pots')}<span class="hub-submeta-val">${totalPots}</span></span>`);
    }
    if (discTag) submetaParts.push(`<span>${discTag}</span>`);
    if (Number.isFinite(metrics.emblem_gain_pct)) {
        const sign = metrics.emblem_gain_pct >= 0 ? '+' : '';
        submetaParts.push(`<span class="hub-submeta-stat hub-emblem-gain" title="Total damage gain from emblems">${renderSubmetaStatIcon(HUB_EMBLEM_ICON_URL, HUB_EMBLEM_ICON_FALLBACK_URL, 'Emblems')}<span class="hub-submeta-val">${sign}${metrics.emblem_gain_pct.toFixed(1)}%</span></span>`);
    }
    if (log.no_toughness || (log.break_count > 0 && _toughnessMode !== 'on')) {
        const bg = breakGainPct(log);
        const breakText = bg != null ? `${bg >= 0 ? '+' : ''}${bg.toFixed(1)}%` : '';
        const breakCount = Number.isFinite(log.break_count) && log.break_count > 0 ? Math.round(log.break_count) : 0;
        const breakCountHtml = breakCount > 0 ? `<span class="hub-submeta-val hub-break-count">${breakCount}x</span>` : '';
        const isOff = _toughnessMode === 'off';
        const breakTitle = isOff
            ? 'Has toughness break (990050012) — currently normalized off'
            : `${breakCount > 0 ? `${breakCount} toughness break${breakCount === 1 ? '' : 's'} — ` : ''}Total damage gain from toughness break (990050012)`;
        submetaParts.push(`<span class="hub-submeta-stat hub-break-badge${isOff ? ' is-normalized' : ''}" title="${breakTitle}">${breakCountHtml}${renderSubmetaStatIcon(TOUGHNESS_BROKEN_ICON_URL, TOUGHNESS_BROKEN_ICON_FALLBACK_URL, 'Break', 'hub-break-ico')}${breakText ? `<span class="hub-submeta-val">${breakText}</span>` : ''}</span>`);
    } else if (_toughnessMode === 'on') {
        const simPct = (NO_BREAK_TOUGHNESS_GAIN * 100).toFixed(1);
        const breakTitle = `Simulated toughness break (+${simPct}%)`;
        submetaParts.push(`<span class="hub-submeta-stat hub-break-badge is-simulated" title="${breakTitle}">${renderSubmetaStatIcon(TOUGHNESS_BROKEN_ICON_URL, TOUGHNESS_BROKEN_ICON_FALLBACK_URL, 'Break', 'hub-break-ico')}<span class="hub-submeta-val">+${simPct}%</span></span>`);
    }
    return submetaParts.length
        ? `<div class="hub-row-meta hub-row-submeta">${submetaParts.join('<span class="hub-meta-sep">·</span>')}</div>`
        : '';
}

function updateRowMetrics(rowEl, log) {
    const shareEl = rowEl.querySelector('.hub-share');
    if (shareEl) {
        const tmp = document.createElement('div');
        tmp.innerHTML = renderMiniDamageShare(log).html;
        if (tmp.firstElementChild) shareEl.replaceWith(tmp.firstElementChild);
    }
    const infoEl = rowEl.querySelector('.hub-row-info');
    if (infoEl) {
        const oldSubmeta = infoEl.querySelector('.hub-row-submeta');
        const nextHtml = renderSubmetaHtml(log);
        if (nextHtml) {
            const tmp = document.createElement('div');
            tmp.innerHTML = nextHtml;
            if (tmp.firstElementChild) {
                if (oldSubmeta) oldSubmeta.replaceWith(tmp.firstElementChild);
                else infoEl.appendChild(tmp.firstElementChild);
            }
        } else if (oldSubmeta) {
            oldSubmeta.remove();
        }
    }
}

function renderRunRow(log, elem, allCharNames) {
    const team = getPlayerTeam(log);
    const enemy = getMainEnemy(log);
    const canDelete = Boolean(getDeleteToken(log.id));
    const isActive = log.id === _activeLogId;
    const tint = REC_ELEM_TINT[elem] || 'transparent';
    const share = renderMiniDamageShare(log);
    for (const n of share.names) allCharNames.add(n);

    const talentMap = new Map();
    if (Array.isArray(log.char_talents)) {
        for (const t of log.char_talents) {
            if (t && t.id && Number.isFinite(t.tier)) {
                talentMap.set(t.id, Math.max(0, Math.min(5, Math.round(t.tier))));
            }
        }
    }

    const teamHtml = team.slice(0, 3).map((p, idx) => {
        const isMain = idx === 0;
        const tier = talentMap.has(p.raw) ? talentMap.get(p.raw) : 0;
        const badgeHtml = tier > 0 ? `<span class="hub-talent-badge">t${tier}</span>` : '';
        return `
            <div class="hub-portrait${isMain ? ' hub-portrait-main' : ''}" title="${escapeHtml(p.name)}${tier > 0 ? ` (t${tier})` : ''}">
                <img src="${recHeadUrl(p.id)}" data-fallback="${recHeadFallbackUrl(p.id)}" alt="" loading="lazy">
                <span class="hub-portrait-fb" aria-hidden="true">${escapeHtml(recInitials(p.name))}</span>
                ${badgeHtml}
            </div>
        `;
    }).join('');

    const enemyHtml = enemy ? `
        <span class="hub-portrait-sep" aria-hidden="true"></span>
        <div class="hub-portrait hub-portrait-enemy" title="${escapeHtml(enemy.name)}">
            ${enemy.imgUrl ? `<img src="${enemy.imgUrl}" data-fallback="${escapeHtml(enemy.fallbackUrl || '')}" alt="" loading="lazy">` : ''}
            <span class="hub-portrait-fb" aria-hidden="true">${escapeHtml(recInitials(enemy.name))}</span>
        </div>
    ` : '';

    const submetaHtml = renderSubmetaHtml(log);

    return `
        <div class="hub-row${isActive ? ' hub-row-active' : ''}${log.is_simulated ? ' hub-row-simulated' : ''}" data-log-id="${escapeHtml(log.id)}">
            <div class="hub-row-portraits">
                <div class="hub-row-team${tint && tint !== 'transparent' ? ' has-tint' : ''}" style="--rec-tint:${tint}">
                    ${teamHtml}
                </div>
                ${enemyHtml}
            </div>
            <div class="hub-row-info">
                <div class="hub-row-title-wrap">
                    <div class="hub-row-title${canDelete ? ' hub-title-editable' : ''}"${canDelete ? ` data-rename-id="${escapeHtml(log.id)}" title="Click to rename"` : ''}>${escapeHtml(displayName(log.title))}${canDelete ? EDIT_PEN_SVG : ''}</div>
                    ${log.is_simulated ? '<span class="hub-sim-badge" title="Generated by StellaSoraHeadless">Simulated</span>' : ''}
                    ${log.is_unlisted ? '<span class="hub-unlisted-badge" title="Hidden from public Hub listing">Unlisted</span>' : ''}
                </div>
                <div class="hub-row-meta">
                    <button type="button" class="hub-author-link" data-pick-author="${escapeHtml(log.author)}" title="Filter by ${escapeHtml(displayName(log.author))}">${escapeHtml(displayName(log.author))}</button>
                    <span class="hub-meta-sep">·</span>
                    <span title="${escapeHtml(log.created_at)}">${escapeHtml(formatRelativeTime(log.created_at))}</span>
                </div>
                ${submetaHtml}
            </div>
            ${share.html}
            <div class="hub-row-actions">
                <button type="button" class="hub-act-btn" data-hub-action="builder" data-log-id="${escapeHtml(log.id)}" title="Open in Nebula Record Builder" aria-label="Open in Nebula Record Builder"><img class="hub-builder-icon" src="/src/nebula-builder-favicon.png" onerror="this.onerror=null;this.src='https://raw.githubusercontent.com/MorphTheMoth/Stella-Sora-Combat-Logger/main/Log%20Viewer/src/nebula-builder-favicon.png'" alt=""></button>
                <button type="button" class="hub-act-btn" data-hub-action="copy" data-log-id="${escapeHtml(log.id)}" title="Copy link" aria-label="Copy link">${LINK_SVG}</button>
                ${canDelete ? `<button type="button" class="hub-act-btn hub-act-del" data-hub-action="delete" data-log-id="${escapeHtml(log.id)}" title="Delete log" aria-label="Delete log">${DELETE_SVG}</button>` : ''}
            </div>
        </div>
    `;
}

export function renderHubList() {
    const contentEl = document.getElementById('hubContent');
    if (!contentEl || (_loading && !_hasLoadedLogs)) return;

    const searched = _logs.filter(l => matchesSearch(l, _searchQuery));
    renderAuthorsRail(searched);

    const authorScoped = _selectedAuthor
        ? searched.filter(l => l.author === _selectedAuthor)
        : searched;

    renderTopbarHeader();
    renderElementAndCharRail(authorScoped);

    let visible = _selectedElement
        ? authorScoped.filter(l => getLogElement(l) === _selectedElement)
        : authorScoped;

    if (_selectedCharId) {
        visible = visible.filter(l => getPlayerTeam(l).some(p => p.id === _selectedCharId));
    }

    renderEnemyRail(visible);

    if (_selectedEnemy) {
        visible = visible.filter(l => {
            const en = getMainEnemy(l);
            return en && en.raw === _selectedEnemy;
        });
    }

    if (!visible.length) {
        contentEl.innerHTML = `<div class="hub-empty">${
            _searchQuery || _selectedAuthor || _selectedElement || _selectedCharId || _selectedEnemy
                ? 'No shared logs match the current filter.'
                : 'No shared logs yet.'
        }</div>`;
        return;
    }

    const sorted = sortLogs(visible);
    const allCharNames = new Set();
    const rowsEl = contentEl;
    if (!rowsEl.querySelector('.hub-row')) rowsEl.replaceChildren();
    const rowNodes = sorted.map(log => {
        let el = _rowElCache.get(log.id);
        if (!el) {
            const tmp = document.createElement('div');
            tmp.innerHTML = renderRunRow(log, getLogElement(log), allCharNames);
            el = tmp.firstElementChild;
            if (el) _rowElCache.set(log.id, el);
        } else {
            el.classList.toggle('hub-row-active', log.id === _activeLogId);
        }
        return el;
    }).filter(Boolean);
    // Keep unchanged rows (and their loaded images) attached to the document.
    const wantedRows = new Set(rowNodes);
    for (const child of Array.from(rowsEl.children)) {
        if (!wantedRows.has(child)) child.remove();
    }
    let cursor = rowsEl.firstElementChild;
    for (const row of rowNodes) {
        if (row === cursor) {
            cursor = cursor.nextElementSibling;
        } else {
            rowsEl.insertBefore(row, cursor);
        }
    }
}
