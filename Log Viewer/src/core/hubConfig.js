// ─── core/hubConfig.js ────────────────────────────────────────────────────────
// Central configuration and API client for the Stella Sora Log Hub.
// When running locally (via log_viewer.exe / log_viewer_linux), requests go to
// DEFAULT_HUB_URL (the Raspberry Pi on LAN; swap to your public URL later).
// When served directly by the Pi Hub server, it automatically uses same-origin.

export const DEFAULT_HUB_URL = 'https://hub.morphina.moe';

const LS_AUTHOR_KEY = 'ss_hub_author';
const LS_TOKENS_KEY = 'ss_hub_delete_tokens';
const OWNER_KEY = '__hub_owner_token__';
let _ownedIds = new Set();

let _isHosted = false;
let _hubBaseUrl = DEFAULT_HUB_URL;
let _maxUploadBytes = 10 * 1024 * 1024;
let _backupQueue = Promise.resolve();

export function isHostedHub() { return _isHosted; }
export function getHubBaseUrl() { return _hubBaseUrl; }
export function getMaxUploadBytes() { return _maxUploadBytes; }

export function getShareableUrl(log) {
    const reference = typeof log === 'string' ? log : (log.slug || log.id);
    return `${_hubBaseUrl}/log/${encodeURIComponent(reference)}`;
}

export function getSavedAuthor() {
    try { return localStorage.getItem(LS_AUTHOR_KEY) || ''; } catch { return ''; }
}

export function setSavedAuthor(name) {
    try { localStorage.setItem(LS_AUTHOR_KEY, String(name || '').trim()); } catch {}
}

export function getDeleteTokens() {
    try {
        const raw = localStorage.getItem(LS_TOKENS_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch {
        return {};
    }
}

export function getDeleteToken(logId) {
    const tokens = getDeleteTokens();
    return (_ownedIds.has(logId) ? tokens[OWNER_KEY] : null) || tokens[logId] || null;
}

export function saveDeleteToken(logId, token) {
    if (!logId || !token) return false;
    try {
        const map = getDeleteTokens();
        map[logId] = token;
        localStorage.setItem(LS_TOKENS_KEY, JSON.stringify(map));
        return true;
    } catch { return false; }
}

export function removeDeleteToken(logId) {
    try {
        const map = getDeleteTokens();
        delete map[logId];
        localStorage.setItem(LS_TOKENS_KEY, JSON.stringify(map));
    } catch {}
}

export function exportDeleteTokensHash() {
    const map = getDeleteTokens();
    const keys = Object.keys(map);
    if (!keys.length) return '';
    try {
        const json = JSON.stringify(map);
        const bytes = new TextEncoder().encode(json);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        return `#tokens=${b64}`;
    } catch {
        return '';
    }
}

export function importDeleteTokensFromHash() {
    try {
        const h = window.location.hash || '';
        const m = /^#tokens=([A-Za-z0-9\-_]+)/.exec(h);
        if (!m) return 0;
        let b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
        while (b64.length % 4) b64 += '=';
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const incoming = JSON.parse(new TextDecoder().decode(bytes));
        let added = 0;
        if (incoming && typeof incoming === 'object') {
            const cur = getDeleteTokens();
            for (const [id, tok] of Object.entries(incoming)) {
                if (typeof id === 'string' && typeof tok === 'string' && id && tok && cur[id] !== tok) {
                    if (id === OWNER_KEY && cur[id]) {
                        alert('This browser already has a different Mog Hub ownership key. Its existing key was kept.');
                        continue;
                    }
                    cur[id] = tok;
                    added += 1;
                }
            }
            localStorage.setItem(LS_TOKENS_KEY, JSON.stringify(cur));
        }
        history.replaceState(null, '', window.location.pathname + window.location.search);
        return added;
    } catch {
        return 0;
    }
}

// The viewer keeps a second copy beside the saved logs folder, independent of
// browser storage. Serialize writes so uploads cannot overwrite each other's backup.
function backupToken(id, token) {
    if (_isHosted) return Promise.resolve(false);
    const operation = _backupQueue.catch(() => {}).then(async () => {
        const res = await fetch('/api/hub-tokens', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, token }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return true;
    });
    _backupQueue = operation;
    return operation;
}

async function restoreTokenBackup() {
    try {
        const res = await fetch('/api/hub-tokens', { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const backup = await res.json();
        for (const [id, token] of Object.entries(backup)) {
            if (typeof token === 'string' && !getDeleteTokens()[id]) saveDeleteToken(id, token);
        }
        for (const [id, token] of Object.entries(getDeleteTokens())) {
            if (backup[id] !== token) await backupToken(id, token);
        }
    } catch (err) {
        console.warn('[hub] Token backup unavailable:', err);
    }
}

async function ensureOwnerToken() {
    let token = getDeleteTokens()[OWNER_KEY];
    if (token) return token;
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    token = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    if (!saveDeleteToken(OWNER_KEY, token)) throw new Error('Could not save your Mog Hub ownership key.');
    if (!_isHosted) {
        try { await backupToken(OWNER_KEY, token); }
        catch (err) { console.warn('[hub] Could not back up ownership key:', err); }
    }
    return token;
}

async function syncOwnedLogs() {
    const tokens = getDeleteTokens();
    const legacy = Object.entries(tokens).filter(([id]) => id !== OWNER_KEY);
    if (!tokens[OWNER_KEY] && !legacy.length) return;
    const token = await ensureOwnerToken();
    let canMigrate = true;
    if (!_isHosted) {
        try { await backupToken(OWNER_KEY, token); }
        catch (err) {
            canMigrate = false;
            console.warn('[hub] Keeping legacy tokens because ownership key backup failed:', err);
        }
    }
    for (const [id, old] of canMigrate ? legacy : []) {
        try {
            const res = await fetch(`${_hubBaseUrl}/api/hub/logs/${encodeURIComponent(id)}/owner`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', 'X-Delete-Token': old },
                body: JSON.stringify({ owner_token: token }),
            });
            if (res.ok || res.status === 403 || res.status === 404) {
                removeDeleteToken(id);
                try { await backupToken(id, null); } catch {}
            }
        } catch (err) { console.warn('[hub] Could not migrate log ownership:', err); }
    }
    try {
        const res = await fetch(`${_hubBaseUrl}/api/hub/owned`, {
            headers: { 'X-Delete-Token': token }, cache: 'no-store',
        });
        if (res.ok) {
            const data = await res.json();
            if (Array.isArray(data.ids)) {
                _ownedIds = new Set(data.ids);
                for (const [id] of canMigrate ? legacy : []) {
                    if (!_ownedIds.has(id)) continue;
                    removeDeleteToken(id);
                    try { await backupToken(id, null); } catch {}
                }
            }
        }
    } catch (err) { console.warn('[hub] Could not sync log ownership:', err); }
}

/**
 * Probes same-origin `/api/hub/info` to determine whether this page is being
 * served by the hosted Pi Hub server or by the local C++ log_viewer.
 */
export async function detectHubMode() {
    importDeleteTokensFromHash();
    if (location.protocol === 'file:') {
        _isHosted = false;
        _hubBaseUrl = DEFAULT_HUB_URL;
        return false;
    }
    try {
        const res = await fetch('/api/hub/info', { cache: 'no-cache' });
        if (res.ok) {
            const ct = res.headers.get('Content-Type') || '';
            if (ct.includes('application/json')) {
                const data = await res.json();
                if (data && data.hosted === true) {
                    _isHosted = true;
                    _hubBaseUrl = window.location.origin;
                    if (data.max_upload_bytes) _maxUploadBytes = data.max_upload_bytes;
                    await syncOwnedLogs();
                    return true;
                }
            }
        }
    } catch {
        // Not hosted on the hub server -> local mode
    }
    _isHosted = false;
    _hubBaseUrl = DEFAULT_HUB_URL;
    await restoreTokenBackup();
    await syncOwnedLogs();
    return false;
}

export async function fetchHubMeta() {
    try {
        const res = await fetch(`${_hubBaseUrl}/api/hub/meta`, { cache: 'no-cache' });
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    }
}

export async function fetchHubLogs({ q = '', author = '', sort = 'newest', limit = 100, offset = 0 } = {}) {
    if (offset === 0) await syncOwnedLogs();
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (author) params.set('author', author);
    if (sort) params.set('sort', sort);
    params.set('limit', String(limit));
    params.set('offset', String(offset));
    const res = await fetch(`${_hubBaseUrl}/api/hub/logs?${params.toString()}`, { cache: 'no-cache' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

export async function fetchAllHubLogs() {
    const logs = [];
    const seen = new Set();
    let offset = 0;
    for (;;) {
        const page = await fetchHubLogs({ limit: 200, offset, sort: 'newest' });
        const batch = Array.isArray(page.logs) ? page.logs : [];
        for (const log of batch) {
            if (!seen.has(log.id)) { seen.add(log.id); logs.push(log); }
        }
        offset += batch.length;
        if (!batch.length || offset >= page.total) break;
    }
    return { logs };
}

export async function fetchHubLogMeta(id) {
    const res = await fetch(`${_hubBaseUrl}/api/hub/logs/${encodeURIComponent(id)}`, { cache: 'no-cache' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

function serializeNoToughness(nt) {
    if (!nt || !Number.isFinite(nt.totalDamage) || nt.totalDamage < 0) return null;
    return {
        total_damage: nt.totalDamage,
        calculated_char_damages: nt.charDamages || [],
        char_gains: nt.charGains || [],
        disc_gains: nt.discGains || [],
        emblem_gain_pct: nt.emblemGainPct ?? null,
    };
}

export async function uploadHubLog({ blob, filename = 'log.sslog.gz', title, author, notes = '', tags = '', charGains = null, emblemGainPct = null, discGains = null, totalDamage = null, charDamages = null, noToughness = null, recordEdits = null, unlisted = false, simulated = false }) {
    const ownerToken = await ensureOwnerToken();
    const fd = new FormData();
    fd.append('title', title);
    fd.append('author', author);
    if (notes) fd.append('notes', notes);
    if (tags) fd.append('tags', tags);
    if (unlisted) fd.append('unlisted', 'true');
    if (simulated) fd.append('simulated', 'true');
    if (Array.isArray(charGains) && charGains.length) {
        fd.append('char_gains', JSON.stringify(charGains));
    }
    if (Number.isFinite(emblemGainPct)) {
        fd.append('emblem_gain_pct', String(emblemGainPct));
    }
    if (Array.isArray(discGains) && discGains.length) {
        fd.append('disc_gains', JSON.stringify(discGains));
    }
    if (Number.isFinite(totalDamage) && totalDamage >= 0) {
        fd.append('calculated_total_damage', String(totalDamage));
    }
    if (Array.isArray(charDamages)) fd.append('calculated_char_damages', JSON.stringify(charDamages));
    const ntPayload = serializeNoToughness(noToughness);
    if (ntPayload) fd.append('no_toughness', JSON.stringify(ntPayload));
    if (recordEdits) fd.append('record_edits', JSON.stringify(recordEdits));
    fd.append('file', blob, filename);

    const res = await fetch(`${_hubBaseUrl}/api/hub/logs`, {
        method: 'POST',
        headers: { 'X-Delete-Token': ownerToken },
        body: fd,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Upload failed (HTTP ${res.status})`);
    if (data.id && data.delete_token === ownerToken) {
        _ownedIds.add(data.id);
    } else if (data.id && data.delete_token) {
        const saved = saveDeleteToken(data.id, data.delete_token);
        let backedUp = false;
        try { backedUp = await backupToken(data.id, data.delete_token); } catch {}
        if (!saved || (!_isHosted && !backedUp)) {
            alert(`Upload succeeded, but its edit/delete token could not be ${!saved ? 'saved in browser storage' : 'backed up beside the saved logs folder'}. Keep this token safe:\n\nLog ID: ${data.id}\nToken: ${data.delete_token}`);
        }
    }
    setSavedAuthor(author);
    return data;
}

export async function renameHubLog(id, title, token) {
    const res = await fetch(`${_hubBaseUrl}/api/hub/logs/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: {
            'Content-Type': 'application/json',
            'X-Delete-Token': token,
        },
        body: JSON.stringify({ title }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Rename failed (HTTP ${res.status})`);
    return data;
}

export async function setHubLogVisibility(id, unlisted, token) {
    const res = await fetch(`${_hubBaseUrl}/api/hub/logs/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: {
            'Content-Type': 'application/json',
            'X-Delete-Token': token,
        },
        body: JSON.stringify({ unlisted: Boolean(unlisted) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Visibility update failed (HTTP ${res.status})`);
    return data;
}

export async function saveHubRecordEdits(id, token, recordEdits, gains) {
    const res = await fetch(`${_hubBaseUrl}/api/hub/logs/${encodeURIComponent(id)}/record-edits`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Delete-Token': token },
        body: JSON.stringify({
            record_edits: recordEdits,
            char_gains: gains?.charGains || [],
            disc_gains: gains?.discGains || [],
            emblem_gain_pct: gains?.emblemGainPct ?? null,
            total_damage: gains?.totalDamage,
            calculated_char_damages: gains?.charDamages || [],
            no_toughness: serializeNoToughness(gains?.noToughness),
        }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Save failed (HTTP ${res.status})`);
    return data;
}

export async function deleteHubLog(id, token) {
    const res = await fetch(`${_hubBaseUrl}/api/hub/logs/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'X-Delete-Token': token },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Delete failed (HTTP ${res.status})`);
    removeDeleteToken(id);
    _ownedIds.delete(id);
    try { await backupToken(id, null); } catch (err) {
        console.warn('[hub] Could not remove token from backup:', err);
    }
    return data;
}
