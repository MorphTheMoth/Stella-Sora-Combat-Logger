// ─── core/shareModal.js ───────────────────────────────────────────────────────
// Modal for sharing local saved logs (prompting to save first if on Live).

import {
    getSavedAuthor,
    getMaxUploadBytes,
    uploadHubLog,
} from './hubConfig.js';
import { createCharGainsSession } from '../worker/calcClient.js';
import { captureSharedRecordEdits } from '../tabs/recordTab.js';

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function confirmTestingLog(audit, title) {
    if (!audit?.testing) return true;
    return confirm(`"${title}" will be uploaded as a testing log, not a full run. Its total damage will be hidden.\n\n${audit.reasons.join('\n')}\n\nUpload anyway?`);
}

async function exportLocalSavedBlob(targetSavedName, onStatus = () => {}) {
    onStatus(`Preparing ${targetSavedName}…`);
    let exportRes = await fetch('/api/export-compact?savedlog=' + encodeURIComponent(targetSavedName), {
        cache: 'no-cache',
    });

    // If the saved log is a legacy uncompressed .txt, compress it first automatically
    if (exportRes.status === 409) {
        onStatus(`Compressing ${targetSavedName}…`);
        const compRes = await fetch('/api/compress-saved', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: targetSavedName }),
        });
        const compData = await compRes.json().catch(() => ({}));
        if (!compRes.ok || !compData.ok) {
            throw new Error(compData.error || 'Failed to compress legacy log');
        }
        exportRes = await fetch('/api/export-compact?savedlog=' + encodeURIComponent(targetSavedName), {
            cache: 'no-cache',
        });
    }

    if (!exportRes.ok) {
        const errData = await exportRes.json().catch(() => ({}));
        throw new Error(errData.error || `Failed exporting log (HTTP ${exportRes.status})`);
    }
    return exportRes.blob();
}

/**
 * Opens the Share / Upload modal.
 * @param {object} opts
 * @param {string|null} opts.savedLogName - Currently selected local saved log name, or null if Live / Hosted.
 * @param {function} [opts.onSaveLive] - Async callback `(name) => Promise<boolean>` to save the live log first.
 * @param {function} [opts.onUploaded] - Callback `(uploadResult)` after successful upload.
 */
export function openShareModal({ savedLogName = null, onSaveLive = null, onUploaded = null, savedRecordEdits = null } = {}) {
    const isLiveLocal = !savedLogName;
    const savedAuthor = getSavedAuthor();
    const maxMb = Math.round(getMaxUploadBytes() / (1024 * 1024));

    const backdrop = document.createElement('div');
    backdrop.className = 'cm-backdrop hub-modal-backdrop';
    backdrop.innerHTML = `
        <div class="cm-dialog hub-modal-dialog" role="dialog" aria-modal="true" aria-labelledby="hubShareTitle">
            <div class="cm-header">
                <h2 id="hubShareTitle">Share</h2>
            </div>
            <div class="cm-body hub-modal-body">
                ${isLiveLocal ? `
                    <div class="hub-field">
                        <label for="hubSaveNameInput">Save Name</label>
                        <input type="text" id="hubSaveNameInput" maxlength="80" autocomplete="off">
                    </div>
                ` : ''}

                <div class="hub-field">
                    <label for="hubTitleInput">Title</label>
                    <input type="text" id="hubTitleInput" value="${escapeHtml(savedLogName || '')}" maxlength="120" autocomplete="off">
                </div>

                <div class="hub-field">
                    <label for="hubAuthorInput">Username</label>
                    <input type="text" id="hubAuthorInput" value="${escapeHtml(savedAuthor)}" maxlength="40" autocomplete="off">
                </div>
                <label class="hub-mass-check hub-share-option">
                    <input type="checkbox" id="hubShareRecordEdits">
                    <span>Share with record edits</span>
                </label>
                <label class="hub-mass-check hub-share-option">
                    <input type="checkbox" id="hubShareUnlisted">
                    <span>Unlisted (hidden from public Hub)</span>
                </label>

                <div class="hub-modal-status hidden" id="hubModalStatus"></div>
                <div class="hub-modal-success hidden" id="hubModalSuccess"></div>
            </div>
            <div class="cm-footer">
                <button type="button" class="cm-btn cm-btn-secondary" data-action="mass" style="margin-right:auto">Mass Share</button>
                <button type="button" class="cm-btn cm-btn-secondary" data-action="cancel">Cancel</button>
                <button type="button" class="cm-btn cm-btn-primary" data-action="submit">
                    ${isLiveLocal ? 'Save & Share' : 'Share'}
                </button>
            </div>
        </div>
    `;

    document.body.appendChild(backdrop);

    const saveNameInput = backdrop.querySelector('#hubSaveNameInput');
    const titleInput = backdrop.querySelector('#hubTitleInput');
    const authorInput = backdrop.querySelector('#hubAuthorInput');
    const statusEl = backdrop.querySelector('#hubModalStatus');
    const successEl = backdrop.querySelector('#hubModalSuccess');
    const cancelBtn = backdrop.querySelector('[data-action="cancel"]');
    const submitBtn = backdrop.querySelector('[data-action="submit"]');
    const massBtn = backdrop.querySelector('[data-action="mass"]');

    let busy = false;
    const close = () => {
        if (busy) return;
        backdrop.remove();
    };

    cancelBtn.addEventListener('click', close);
    massBtn?.addEventListener('click', () => {
        if (busy) return;
        backdrop.remove();
        openMassShareModal({ onUploaded });
    });
    backdrop.addEventListener('click', e => {
        if (e.target === backdrop) close();
    });
    backdrop.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.isComposing && e.target.tagName === 'INPUT') {
            e.preventDefault();
            submitBtn.click();
        }
    });

    if (saveNameInput) {
        saveNameInput.addEventListener('input', () => {
            if (!titleInput.dataset.touched) {
                titleInput.value = saveNameInput.value;
            }
        });
    }
    titleInput.addEventListener('input', () => {
        titleInput.dataset.touched = '1';
    });

    function setStatus(msg, isError = false) {
        statusEl.classList.remove('hidden', 'hub-status-err');
        if (isError) statusEl.classList.add('hub-status-err');
        statusEl.textContent = msg;
    }

    submitBtn.addEventListener('click', async () => {
        if (busy) return;
        if (submitBtn.dataset.mode === 'done') {
            backdrop.remove();
            return;
        }

        const title = titleInput.value.trim();
        const author = authorInput.value.trim();

        if (isLiveLocal && !saveNameInput.value.trim()) {
            setStatus('Please enter a local save name first.', true);
            saveNameInput.focus();
            return;
        }
        if (!title) {
            setStatus('Please enter a title.', true);
            titleInput.focus();
            return;
        }
        if (!author) {
            setStatus('Please enter your username.', true);
            authorInput.focus();
            return;
        }

        busy = true;
        submitBtn.disabled = true;
        cancelBtn.disabled = true;

        try {
            const recordEdits = backdrop.querySelector('#hubShareRecordEdits').checked ? (savedRecordEdits || captureSharedRecordEdits()) : null;
            const unlisted = Boolean(backdrop.querySelector('#hubShareUnlisted')?.checked);
            let targetSavedName = savedLogName;
            if (isLiveLocal) {
                const saveName = saveNameInput.value.trim();
                setStatus(`Saving live log as "${saveName}"…`);
                if (typeof onSaveLive !== 'function') {
                    throw new Error('Save handler unavailable.');
                }
                const ok = await onSaveLive(saveName);
                if (!ok) {
                    busy = false;
                    submitBtn.disabled = false;
                    cancelBtn.disabled = false;
                    setStatus('Save cancelled.');
                    return;
                }
                targetSavedName = saveName;
            }
            const blob = await exportLocalSavedBlob(targetSavedName, setStatus);
            if (blob.size > getMaxUploadBytes()) throw new Error(`File exceeds ${maxMb} MB limit.`);
            setStatus('Calculating contributions…');
            const session = createCharGainsSession();
            let rawGains;
            try { rawGains = await session.computeFromBlob(blob, recordEdits); }
            finally { session.close(); }
            if (!confirmTestingLog(rawGains?.audit, title)) {
                busy = false;
                submitBtn.disabled = false;
                cancelBtn.disabled = false;
                setStatus('Upload cancelled.');
                return;
            }
            const charGains = Array.isArray(rawGains) ? rawGains : (rawGains?.charGains || null);
            const emblemGainPct = (rawGains && !Array.isArray(rawGains) && Number.isFinite(rawGains.emblemGainPct))
                ? rawGains.emblemGainPct
                : null;
            setStatus(`Uploading (${formatBytes(blob.size)})…`);
            const result = await uploadHubLog({ blob, filename: `${targetSavedName}.sslog.gz`, title, author, charGains, emblemGainPct, discGains: rawGains?.discGains, totalDamage: rawGains?.totalDamage, charDamages: rawGains?.charDamages, noToughness: rawGains?.noToughness, recordEdits, unlisted });
            busy = false;
            close();
            if (typeof onUploaded === 'function') {
                try { onUploaded(result); } catch {}
            }
        } catch (err) {
            busy = false;
            submitBtn.disabled = false;
            cancelBtn.disabled = false;
            setStatus(err?.message || 'Upload failed', true);
        }
    });

    setTimeout(() => {
        if (isLiveLocal && saveNameInput) saveNameInput.focus();
        else if (!titleInput.value) titleInput.focus();
        else if (!authorInput.value) authorInput.focus();
    }, 20);
}

/**
 * Opens the Mass Share modal for local saved logs.
 */
export async function openMassShareModal({ onUploaded = null } = {}) {
    const savedAuthor = getSavedAuthor();
    const maxMb = Math.round(getMaxUploadBytes() / (1024 * 1024));

    const backdrop = document.createElement('div');
    backdrop.className = 'cm-backdrop hub-modal-backdrop';
    backdrop.innerHTML = `
        <div class="cm-dialog hub-modal-dialog hub-mass-dialog" role="dialog" aria-modal="true" aria-labelledby="hubMassTitle">
            <div class="cm-header">
                <h2 id="hubMassTitle">Mass Share</h2>
            </div>
            <div class="cm-body hub-modal-body">
                <div class="hub-field">
                    <label for="hubMassAuthorInput">Username</label>
                    <input type="text" id="hubMassAuthorInput" value="${escapeHtml(savedAuthor)}" maxlength="40" autocomplete="off">
                </div>

                    <div class="hub-mass-head">
                        <span class="hub-mass-lbl">Saved Logs</span>
                        <div class="hub-mass-tools">
                            <button type="button" class="hub-act-btn" id="hubMassAllBtn">All</button>
                            <button type="button" class="hub-act-btn" id="hubMassNoneBtn">None</button>
                        </div>
                    </div>

                <div class="hub-mass-list" id="hubMassList">
                    <div class="hub-mass-empty">Loading saved logs…</div>
                </div>

                <div class="hub-modal-status hidden" id="hubMassStatus"></div>
            </div>
            <div class="cm-footer">
                <button type="button" class="cm-btn cm-btn-secondary" data-action="cancel">Cancel</button>
                <button type="button" class="cm-btn cm-btn-primary" data-action="submit">Upload</button>
            </div>
        </div>
    `;

    document.body.appendChild(backdrop);

    const authorInput = backdrop.querySelector('#hubMassAuthorInput');
    const listEl = backdrop.querySelector('#hubMassList');
    const statusEl = backdrop.querySelector('#hubMassStatus');
    const cancelBtn = backdrop.querySelector('[data-action="cancel"]');
    const submitBtn = backdrop.querySelector('[data-action="submit"]');
    const allBtn = backdrop.querySelector('#hubMassAllBtn');
    const noneBtn = backdrop.querySelector('#hubMassNoneBtn');

    let busy = false;

    const close = () => {
        if (busy) return;
        backdrop.remove();
    };

    cancelBtn.addEventListener('click', close);
    backdrop.addEventListener('click', e => {
        if (e.target === backdrop) close();
    });

    function setStatus(msg, isError = false) {
        statusEl.classList.remove('hidden', 'hub-status-err');
        if (isError) statusEl.classList.add('hub-status-err');
        statusEl.textContent = msg;
    }

    function updateSubmitLabel() {
        if (submitBtn.dataset.mode === 'done') return;
        const count = listEl.querySelectorAll('input[type="checkbox"]:checked:not(:disabled)').length;
        submitBtn.textContent = count ? `Share (${count})` : 'Share';
    }

    {
        try {
            const res = await fetch('/savedlogslist', { cache: 'no-cache' });
            const data = await res.json();
            const logs = (data.logs || []).sort((a, b) =>
                String(a).localeCompare(String(b), undefined, { sensitivity: 'base' })
            );
            if (!logs.length) {
                listEl.innerHTML = '<div class="hub-mass-empty">No saved logs found.</div>';
            } else {
                listEl.innerHTML = logs.map((name, idx) => `
                    <label class="hub-mass-item hub-mass-check" data-mass-idx="${idx}">
                        <input type="checkbox" value="${escapeHtml(name)}">
                        <span class="hub-mass-name">${escapeHtml(name)}</span>
                        <span class="hub-mass-state"></span>
                    </label>
                `).join('');
            }
        } catch {
            listEl.innerHTML = '<div class="hub-mass-empty">Could not load saved logs list.</div>';
        }

        listEl.addEventListener('change', updateSubmitLabel);
        allBtn?.addEventListener('click', () => {
            listEl.querySelectorAll('input[type="checkbox"]:not(:disabled)').forEach(cb => { cb.checked = true; });
            updateSubmitLabel();
        });
        noneBtn?.addEventListener('click', () => {
            listEl.querySelectorAll('input[type="checkbox"]').forEach(cb => { cb.checked = false; });
            updateSubmitLabel();
        });
        updateSubmitLabel();
    }

    submitBtn.addEventListener('click', async () => {
        if (busy) return;
        if (submitBtn.dataset.mode === 'done') {
            backdrop.remove();
            return;
        }

        const author = authorInput.value.trim();
        if (!author) {
            setStatus('Please enter your username.', true);
            authorInput.focus();
            return;
        }

        const queue = Array.from(listEl.querySelectorAll('input[type="checkbox"]:checked:not(:disabled)')).map(cb => ({
                idx: Number(cb.closest('[data-mass-idx]')?.dataset.massIdx),
                savedName: cb.value,
                title: cb.value,
                filename: `${cb.value}.sslog.gz`,
            }));

        if (!queue.length) {
            setStatus('Please select at least one saved log.', true);
            return;
        }

        busy = true;
        submitBtn.disabled = true;
        cancelBtn.disabled = true;

        let okCount = 0;
        let errCount = 0;
        const gainsSession = createCharGainsSession();

        try {
            for (let i = 0; i < queue.length; i++) {
                const item = queue[i];
                const rowEl = listEl.querySelector(`[data-mass-idx="${item.idx}"]`);
                const stateEl = rowEl?.querySelector('.hub-mass-state');
                if (stateEl) {
                    stateEl.textContent = 'Calculating…';
                    stateEl.className = 'hub-mass-state';
                }
                setStatus(`Processing ${i + 1} / ${queue.length}: ${item.title}…`);

                try {
                    const blob = await exportLocalSavedBlob(item.savedName);
                    if (blob.size > getMaxUploadBytes()) throw new Error(`Exceeds ${maxMb} MB limit`);
                    const gains = await gainsSession.computeFromBlob(blob);
                    if (!confirmTestingLog(gains?.audit, item.title)) {
                        if (stateEl) stateEl.textContent = 'Skipped';
                        errCount += 1;
                        continue;
                    }
                    const charGains = Array.isArray(gains) ? gains : (gains?.charGains || null);
                    const emblemGainPct = (gains && !Array.isArray(gains) && Number.isFinite(gains.emblemGainPct))
                        ? gains.emblemGainPct
                        : null;
                    if (stateEl) stateEl.textContent = 'Uploading…';
                    setStatus(`Uploading ${i + 1} / ${queue.length}: ${item.title}…`);
                    await uploadHubLog({ blob, filename: item.filename, title: item.title, author, charGains, emblemGainPct, discGains: gains?.discGains, totalDamage: gains?.totalDamage, charDamages: gains?.charDamages, noToughness: gains?.noToughness });
                    okCount += 1;
                    if (stateEl) {
                        stateEl.textContent = 'Uploaded';
                        stateEl.className = 'hub-mass-state is-ok';
                    }
                    const checkbox = rowEl?.querySelector('input[type="checkbox"]');
                    if (checkbox) { checkbox.checked = false; checkbox.disabled = true; }
                } catch (err) {
                    errCount += 1;
                    if (stateEl) {
                        stateEl.textContent = err?.message || 'Failed';
                        stateEl.className = 'hub-mass-state is-err';
                    }
                }
            }
        } finally {
            gainsSession.close();
        }

        busy = false;
        submitBtn.disabled = false;
        cancelBtn.disabled = false;
        updateSubmitLabel();

        if (okCount > 0 && typeof onUploaded === 'function') {
            try { onUploaded(); } catch {}
        }

        if (errCount === 0) {
            close();
        } else {
            setStatus(`Uploaded ${okCount}, ${errCount} failed.`, true);
        }
    });

    setTimeout(() => {
        if (!authorInput.value) authorInput.focus();
    }, 20);
}

/**
 * Clean modal prompt for saving the active live log locally.
 * @param {object} opts
 * @param {function} opts.onSave - Async callback `(name) => Promise<boolean>`
 */
export function openSaveLogModal({ onSave, onShare } = {}) {
    const backdrop = document.createElement('div');
    backdrop.className = 'cm-backdrop hub-modal-backdrop';
    backdrop.innerHTML = `
        <div class="cm-dialog hub-modal-dialog" role="dialog" aria-modal="true" aria-labelledby="saveLogModalTitle">
            <div class="cm-header">
                <h2 id="saveLogModalTitle">Save Log</h2>
            </div>
            <div class="cm-body hub-modal-body">
                <div class="hub-field">
                    <label for="saveLogNameInput">Name</label>
                    <input type="text" id="saveLogNameInput" maxlength="80" autocomplete="off">
                </div>
                <div class="hub-modal-status hidden" id="saveLogStatus"></div>
            </div>
            <div class="cm-footer">
                ${typeof onShare === 'function' ? '<button type="button" class="cm-btn cm-btn-secondary" data-action="share" style="margin-right:auto">Share to Hub</button>' : ''}
                <button type="button" class="cm-btn cm-btn-secondary" data-action="cancel">Cancel</button>
                <button type="button" class="cm-btn cm-btn-primary" data-action="submit">Save</button>
            </div>
        </div>
    `;

    document.body.appendChild(backdrop);

    const nameInput = backdrop.querySelector('#saveLogNameInput');
    const statusEl = backdrop.querySelector('#saveLogStatus');
    const cancelBtn = backdrop.querySelector('[data-action="cancel"]');
    const submitBtn = backdrop.querySelector('[data-action="submit"]');
    const shareBtn = backdrop.querySelector('[data-action="share"]');

    let busy = false;
    const close = () => {
        if (busy) return;
        document.removeEventListener('keydown', onKeyDown);
        backdrop.remove();
    };

    const submit = async (andShare = false) => {
        if (busy) return;
        const name = nameInput.value.trim();
        if (!name) {
            statusEl.classList.remove('hidden');
            statusEl.classList.add('hub-status-err');
            statusEl.textContent = 'Please enter a name.';
            nameInput.focus();
            return;
        }
        busy = true;
        submitBtn.disabled = true;
        cancelBtn.disabled = true;
        if (shareBtn) shareBtn.disabled = true;
        statusEl.classList.add('hidden');
        try {
            let recordEdits = null;
            if (andShare) {
                try { recordEdits = captureSharedRecordEdits(); } catch {}
            }
            if (typeof onSave === 'function') {
                if (!await onSave(name)) {
                    busy = false;
                    submitBtn.disabled = false;
                    cancelBtn.disabled = false;
                    if (shareBtn) shareBtn.disabled = false;
                    return;
                }
            }
            busy = false;
            close();
            if (andShare && typeof onShare === 'function') {
                onShare(name, recordEdits);
            }
        } catch (err) {
            busy = false;
            submitBtn.disabled = false;
            cancelBtn.disabled = false;
            if (shareBtn) shareBtn.disabled = false;
            statusEl.classList.remove('hidden');
            statusEl.classList.add('hub-status-err');
            statusEl.textContent = err?.message || 'Error saving log';
        }
    };

    const onKeyDown = (e) => {
        if (e.key === 'Escape') close();
        else if (e.key === 'Enter' && document.activeElement === nameInput) {
            e.preventDefault();
            submit(false);
        }
    };

    document.addEventListener('keydown', onKeyDown);
    cancelBtn.addEventListener('click', close);
    backdrop.addEventListener('click', e => {
        if (e.target === backdrop) close();
    });
    submitBtn.addEventListener('click', () => submit(false));
    shareBtn?.addEventListener('click', () => submit(true));

    setTimeout(() => nameInput.focus(), 20);
}
