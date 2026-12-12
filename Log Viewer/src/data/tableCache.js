// ─── data/tableCache.js ───────────────────────────────────────────────────────
// IndexedDB snapshot cache for built datamine tables, keyed on both server
// ETags and a source hash of all builder functions + constants.

import { DATA_TABLE_ENTRIES } from './tables.js';
import { buildEmblemLineCatalog } from './recordEffects.js';

const IDB_NAME = 'stella-table-cache';

function hashStr(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16);
}

export function computeCodeHash(parts) {
    return hashStr(parts.map(x => (typeof x === 'string' ? x : typeof x === 'function' ? x.toString() : JSON.stringify(x))).join('\n'));
}

function idbOpen() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

export async function snapshotGet() {
    const db = await idbOpen();
    const data = await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readonly');
        const req = tx.objectStore('kv').get('snapshot');
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
    });
    db.close();
    return data;
}

export function snapshotValid(snap, codeHash, etags) {
    if (!snap || snap.codeHash !== codeHash) return false;
    if (!Array.isArray(snap.tables) || snap.tables.length !== DATA_TABLE_ENTRIES.length) return false;
    if (!Array.isArray(snap.etags) || snap.etags.length !== etags.length) return false;
    // Require at least one valid ETag (so offline/no-ETag servers don't freeze
    // stale caches), while allowing optional 404 files whose ETag is null on
    // both sides to still hit the cache.
    const anyEtag = etags.some(e => e != null);
    if (!anyEtag) return false;
    return snap.etags.every((e, i) => e === etags[i]);
}

export function snapshotRestore(snap) {
    for (let i = 0; i < DATA_TABLE_ENTRIES.length; i++) {
        const [, map] = DATA_TABLE_ENTRIES[i];
        map.clear();
        for (const [k, v] of snap.tables[i]) map.set(k, v);
    }
    buildEmblemLineCatalog();
    console.log('[tableResolver] built tables restored from cache (' +
        snap.tables.reduce((s, m) => s + m.length, 0) + ' entries) - datamine unchanged (ETags match)');
}

export async function snapshotPut(codeHash, etags) {
    const data = {
        codeHash,
        etags,
        tables: DATA_TABLE_ENTRIES.map(([, m]) => Array.from(m.entries())),
    };
    const db = await idbOpen();
    await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readwrite');
        const store = tx.objectStore('kv');
        store.put(data, 'snapshot');
        try {
            const keyReq = store.getAllKeys();
            keyReq.onsuccess = () => {
                for (const k of (keyReq.result || [])) {
                    if (typeof k === 'string' && k.startsWith('tables-v')) store.delete(k);
                }
            };
        } catch { /* ignore */ }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
    db.close();
}
