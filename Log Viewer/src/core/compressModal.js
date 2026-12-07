// ─── core/compressModal.js ────────────────────────────────────────────────────
// Startup prompt to compact legacy uncompressed (.txt) saved logs into
// deduplicated .sslog.gz files and display per-file and total size gains.

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
}

export function promptCompressLegacyLogs(uncompressed, onComplete) {
    if (!Array.isArray(uncompressed) || uncompressed.length === 0) return;

    const totalBeforeEst = uncompressed.reduce((sum, f) => sum + (f.bytes || 0), 0);

    const backdrop = document.createElement('div');
    backdrop.className = 'cm-backdrop';
    backdrop.innerHTML = `
        <div class="cm-dialog" role="dialog" aria-modal="true" aria-labelledby="cmTitle">
            <div class="cm-header">
                <h2 id="cmTitle">Compress legacy saved logs?</h2>
            </div>
            <div class="cm-body">
                <p class="cm-desc">
                    Found <strong>${uncompressed.length}</strong> uncompressed saved log${uncompressed.length === 1 ? '' : 's'}
                    (<strong>${formatBytes(totalBeforeEst)}</strong> total).
                    Compressing converts them to <code>.sslog.gz</code> (deduplicated + gzip, typically 99%+ smaller and faster to load)
                    and removes the old <code>.txt</code> files.
                </p>
                <div class="cm-progress-wrap hidden">
                    <div class="cm-progress-bar"><div class="cm-progress-fill"></div></div>
                    <div class="cm-progress-text"></div>
                </div>
                <div class="cm-summary hidden"></div>
                <div class="cm-list">
                    ${uncompressed.map((f, idx) => `
                        <div class="cm-row" data-idx="${idx}">
                            <span class="cm-row-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
                            <span class="cm-row-stat">${formatBytes(f.bytes || 0)}</span>
                        </div>
                    `).join('')}
                </div>
            </div>
            <div class="cm-footer">
                <button type="button" class="cm-btn cm-btn-secondary" data-action="cancel">Not Now</button>
                <button type="button" class="cm-btn cm-btn-primary" data-action="compress">Compress All</button>
            </div>
        </div>
    `;

    document.body.appendChild(backdrop);

    const titleEl = backdrop.querySelector('#cmTitle');
    const descEl = backdrop.querySelector('.cm-desc');
    const progWrap = backdrop.querySelector('.cm-progress-wrap');
    const progFill = backdrop.querySelector('.cm-progress-fill');
    const progText = backdrop.querySelector('.cm-progress-text');
    const summaryEl = backdrop.querySelector('.cm-summary');
    const cancelBtn = backdrop.querySelector('[data-action="cancel"]');
    const primaryBtn = backdrop.querySelector('[data-action="compress"]');

    let running = false;
    const close = () => {
        if (running) return;
        backdrop.remove();
    };

    cancelBtn.addEventListener('click', close);
    backdrop.addEventListener('click', e => {
        if (e.target === backdrop) close();
    });

    primaryBtn.addEventListener('click', async () => {
        if (running) return;
        if (primaryBtn.dataset.mode === 'done') {
            backdrop.remove();
            return;
        }
        running = true;
        cancelBtn.classList.add('hidden');
        primaryBtn.disabled = true;
        primaryBtn.textContent = 'Compressing…';
        descEl.classList.add('hidden');
        progWrap.classList.remove('hidden');

        let totalBefore = 0;
        let totalAfter = 0;
        let okCount = 0;
        let failCount = 0;

        for (let i = 0; i < uncompressed.length; i++) {
            const item = uncompressed[i];
            const row = backdrop.querySelector(`.cm-row[data-idx="${i}"]`);
            const statEl = row?.querySelector('.cm-row-stat');

            progText.textContent = `Compressing ${i + 1} / ${uncompressed.length}: ${item.name}…`;
            progFill.style.width = `${Math.round((i / uncompressed.length) * 100)}%`;
            if (row) row.classList.add('cm-row-active');

            try {
                const res = await fetch('/api/compress-saved', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: item.name }),
                });
                const data = await res.json();
                if (res.ok && data.ok) {
                    okCount++;
                    const before = data.before || item.bytes || 0;
                    const after = data.after || 0;
                    totalBefore += before;
                    totalAfter += after;
                    const pct = before > 0 ? ((1 - after / before) * 100).toFixed(1) : '0.0';
                    if (statEl) {
                        statEl.innerHTML = `${formatBytes(before)} → <strong>${formatBytes(after)}</strong> <span class="cm-gain">−${pct}%</span>`;
                    }
                    if (row) {
                        row.classList.remove('cm-row-active');
                        row.classList.add('cm-row-done');
                    }
                } else {
                    failCount++;
                    if (statEl) {
                        statEl.innerHTML = `<span class="cm-err">${escapeHtml(data.error || 'Failed')}</span>`;
                    }
                    if (row) row.classList.remove('cm-row-active');
                }
            } catch (err) {
                failCount++;
                if (statEl) statEl.innerHTML = '<span class="cm-err">Request failed</span>';
                if (row) row.classList.remove('cm-row-active');
            }
        }

        progFill.style.width = '100%';
        progWrap.classList.add('hidden');

        const savedBytes = Math.max(0, totalBefore - totalAfter);
        const savedPct = totalBefore > 0 ? ((savedBytes / totalBefore) * 100).toFixed(2) : '0.00';
        const ratio = totalAfter > 0 ? (totalBefore / totalAfter).toFixed(1) : '∞';

        titleEl.textContent = failCount === 0
            ? 'Compression complete'
            : `Compressed ${okCount} of ${uncompressed.length} logs`;

        summaryEl.classList.remove('hidden');
        summaryEl.innerHTML = `
            <div class="cm-summary-big">Saved <strong>${formatBytes(savedBytes)}</strong> <span class="cm-gain">(${savedPct}% smaller, ${ratio}×)</span></div>
            <div class="cm-summary-sub">${formatBytes(totalBefore)} → ${formatBytes(totalAfter)} across ${okCount} log${okCount === 1 ? '' : 's'}${failCount ? ` (${failCount} failed)` : ''}</div>
        `;

        running = false;
        primaryBtn.disabled = false;
        primaryBtn.dataset.mode = 'done';
        primaryBtn.textContent = 'Close';

        if (typeof onComplete === 'function') {
            try { await onComplete(); } catch {}
        }
    });
}
