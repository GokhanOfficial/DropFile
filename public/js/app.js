document.addEventListener('DOMContentLoaded', () => {
    // Initialize Lucide Icons
    refreshIcons();

    // DOM Elements
    const dropZone = document.getElementById('drop-zone');
    const fileInput = document.getElementById('file-input');
    const selectBtn = document.getElementById('select-btn');
    const expireSelect = document.getElementById('expire-select');

    const uploadStep = document.getElementById('upload-step');
    const progressStep = document.getElementById('progress-step');
    const successStep = document.getElementById('success-step');

    const progressCounter = document.getElementById('progress-counter');
    const progressFileName = document.getElementById('progress-file-name');
    const progressFileSize = document.getElementById('progress-file-size');
    const progressBarFill = document.getElementById('progress-bar-fill');
    const progressPercent = document.getElementById('progress-percent');
    const progressSpeed = document.getElementById('progress-speed');
    const cancelBtn = document.getElementById('cancel-btn');

    const expireNotice = document.getElementById('expire-notice');
    const resultsList = document.getElementById('results-list');
    const resultsLayout = document.querySelector('.results-layout');
    const copyAllBtn = document.getElementById('copy-all-btn');
    const resetBtn = document.getElementById('reset-btn');
    const qrCanvas = document.getElementById('qr-code');

    const slugInput = document.getElementById('slug-input');
    const slugGroup = document.getElementById('slug-group');
    const slugPrefix = document.getElementById('slug-prefix');
    const slugStatus = document.getElementById('slug-status');
    const slugHint = document.getElementById('slug-hint');

    // Maximum file size: 100 MB (in bytes)
    const MAX_FILE_SIZE = 100 * 1024 * 1024;

    // Upload queue state
    let uploadQueue = [];        // validated files awaiting upload
    let uploadIndex = 0;         // index of currently uploading file
    let results = [];            // completed uploads: {name, size, directUrl, previewUrl}
    let currentXHR = null;
    let retryTimer;
    let batchSlug = '';          // custom link base for the current batch
    let activeStep = uploadStep;

    // Custom link (slug) state
    const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,58}[A-Za-z0-9]$/; // 3-60 chars (server allows 64; room for "-N")
    const SLUG_DEFAULT_HINT = 'Boş bırakırsanız rastgele bir bağlantı oluşturulur. Özel bağlantılar tahmin edilebilir; hassas dosyalar için boş bırakın.';
    let slugState = 'empty';     // empty | invalid | checking | available | taken | error
    let slugCheckTimer;
    let slugCheckSeq = 0;

    function refreshIcons() {
        if (window.lucide && typeof window.lucide.createIcons === 'function') {
            window.lucide.createIcons();
        }
    }

    /* ==========================================================================
       TOAST NOTIFICATIONS
       ========================================================================== */
    function showToast(message, type = 'error') {
        const container = document.getElementById('toast-container');
        if (!container) return;
        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;
        const iconName = type === 'success' ? 'check-circle' : 'alert-circle';
        toast.innerHTML = `<i data-lucide="${iconName}"></i><span>${escapeHtml(message)}</span>`;
        container.appendChild(toast);
        refreshIcons();
        setTimeout(() => {
            toast.classList.add('toast-out');
            setTimeout(() => toast.remove(), 200);
        }, 4000);
    }

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    /* ==========================================================================
       DRAG AND DROP HANDLERS
       ========================================================================== */
    ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
        dropZone.addEventListener(eventName, preventDefaults, false);
    });

    function preventDefaults(e) {
        e.preventDefault();
        e.stopPropagation();
    }

    ['dragenter', 'dragover'].forEach(eventName => {
        dropZone.addEventListener(eventName, () => {
            dropZone.classList.add('dragover');
        }, false);
    });

    ['dragleave', 'drop'].forEach(eventName => {
        dropZone.addEventListener(eventName, () => {
            dropZone.classList.remove('dragover');
        }, false);
    });

    // Drop handler
    dropZone.addEventListener('drop', (e) => {
        const dt = e.dataTransfer;
        const files = dt.files;
        if (files.length > 0) {
            handleFilesSelection(files);
        }
    });

    // File Input selection handler
    fileInput.addEventListener('change', (e) => {
        if (e.target.files.length > 0) {
            handleFilesSelection(e.target.files);
        }
    });

    // Dropping a file outside the drop zone would make the browser navigate
    // away to the file; swallow those drops.
    ['dragover', 'drop'].forEach(eventName => {
        window.addEventListener(eventName, (e) => {
            if (!dropZone.contains(e.target)) e.preventDefault();
        });
    });

    // Select Button trigger
    selectBtn.addEventListener('click', () => {
        fileInput.click();
    });

    /* ==========================================================================
       CUSTOM LINK (SLUG)
       ========================================================================== */
    // LRM marks keep "/f/" in place inside the RTL-ellipsis container.
    slugPrefix.textContent = `\u200E${location.host}/f/\u200E`;
    slugPrefix.title = `${location.origin}/f/`;
    setSlugUI('empty', SLUG_DEFAULT_HINT);

    const TR_MAP = { 'ı': 'i', 'İ': 'I', 'ğ': 'g', 'Ğ': 'G', 'ü': 'u', 'Ü': 'U', 'ş': 's', 'Ş': 'S', 'ö': 'o', 'Ö': 'O', 'ç': 'c', 'Ç': 'C' };

    // Friendly normalisation while typing: Turkish letters -> ASCII,
    // whitespace -> "-", everything else outside [A-Za-z0-9_-] dropped.
    function normalizeSlugInput(value) {
        return value
            .replace(/[ıİğĞüÜşŞöÖçÇ]/g, (c) => TR_MAP[c])
            .replace(/\s+/g, '-')
            .replace(/[^A-Za-z0-9_-]/g, '')
            .slice(0, 60);
    }

    function setSlugUI(state, message) {
        slugState = state;
        slugGroup.dataset.state = state;
        slugHint.dataset.state = state;
        slugHint.textContent = message;
        const icons = { available: 'check', taken: 'x', invalid: 'alert-circle', checking: 'loader', error: 'alert-circle' };
        slugStatus.innerHTML = icons[state] ? `<i data-lucide="${icons[state]}"></i>` : '';
        refreshIcons();
    }

    function currentSlug() {
        return slugInput.value.trim();
    }

    slugInput.addEventListener('input', () => {
        const normalized = normalizeSlugInput(slugInput.value);
        if (normalized !== slugInput.value) {
            const pos = Math.max(0, (slugInput.selectionStart || 0) - (slugInput.value.length - normalized.length));
            slugInput.value = normalized;
            slugInput.setSelectionRange(pos, pos);
        }
        validateSlug();
    });

    function validateSlug() {
        clearTimeout(slugCheckTimer);
        const seq = ++slugCheckSeq;
        const slug = currentSlug();
        if (!slug) {
            setSlugUI('empty', SLUG_DEFAULT_HINT);
            return;
        }
        if (!SLUG_RE.test(slug)) {
            setSlugUI('invalid', slug.length < 3
                ? 'En az 3 karakter olmalı.'
                : 'Harf veya rakamla başlayıp bitmeli; yalnızca harf, rakam, "-" ve "_" kullanılabilir.');
            return;
        }
        setSlugUI('checking', 'Kontrol ediliyor...');
        slugCheckTimer = setTimeout(async () => {
            try {
                const res = await fetch(`/api/slug/${encodeURIComponent(slug)}`, { cache: 'no-store' });
                const body = await res.json();
                if (seq !== slugCheckSeq) return; // stale answer
                if (!res.ok || body?.status !== 'success') throw new Error('bad response');
                if (!body.data.valid) {
                    setSlugUI('invalid', 'Bu bağlantı adı geçersiz.');
                } else if (body.data.available) {
                    setSlugUI('available', `Kullanılabilir: ${location.host}/f/${slug}`);
                } else {
                    setSlugUI('taken', 'Bu bağlantı zaten kullanılıyor. Başka bir ad deneyin.');
                }
            } catch (err) {
                if (seq !== slugCheckSeq) return;
                // The server re-checks on upload; let the user continue.
                setSlugUI('error', 'Uygunluk kontrol edilemedi; yükleme sırasında tekrar denenecek.');
            }
        }, 350);
    }

    // Slug for the n-th file of a batch: "ad", "ad-2", "ad-3", ...
    function slugForIndex(base, index) {
        if (!base) return '';
        return index === 0 ? base : `${base}-${index + 1}`;
    }

    /* ==========================================================================
       FILE VALIDATION AND UPLOAD LIFE CYCLE
       ========================================================================== */
    function handleFilesSelection(fileList) {
        if (activeStep !== uploadStep) return;
        const files = Array.from(fileList);
        if (files.length === 0) return;

        // Validate each file: reject empty and oversize files, keep the rest.
        const valid = [];
        for (const file of files) {
            if (file.size === 0) {
                showToast(`"${file.name}" boş bir dosya, yüklenemez.`, 'error');
                continue;
            }
            if (file.size > MAX_FILE_SIZE) {
                showToast(`"${file.name}" 100 MB sınırını aşıyor.`, 'error');
                continue;
            }
            valid.push(file);
        }

        fileInput.value = '';
        if (valid.length === 0) return;

        const slug = currentSlug();
        if (slug && (slugState === 'invalid' || slugState === 'taken')) {
            showToast(slugState === 'taken'
                ? 'Seçtiğiniz özel bağlantı kullanımda. Başka bir ad girin veya alanı boş bırakın.'
                : 'Özel bağlantı geçersiz. Düzeltin veya alanı boş bırakın.', 'error');
            slugInput.focus();
            return;
        }
        batchSlug = slug;

        // Start a fresh batch
        uploadQueue = valid;
        uploadIndex = 0;
        results = [];

        const expireSeconds = expireSelect.value;
        // "24 Saat (1 Gün) — Varsayılan" -> "24 Saat (1 Gün)"
        const expireLabel = expireSelect.options[expireSelect.selectedIndex].text.replace(/\s*—\s*Varsayılan\s*$/, '');

        startNextUpload(expireSeconds, expireLabel);
    }

    function startNextUpload(expireSeconds, expireLabel) {
        if (uploadIndex >= uploadQueue.length) {
            // All done
            handleBatchComplete(expireLabel);
            return;
        }

        const file = uploadQueue[uploadIndex];

        // Step transition on first file
        if (uploadIndex === 0) {
            showStep(progressStep);
        }

        // Counter (e.g. "2 / 5 dosya")
        progressCounter.innerHTML = uploadQueue.length > 1
            ? `<strong>${uploadIndex + 1}</strong> / ${uploadQueue.length} dosya yükleniyor`
            : '';

        // Update preview details
        progressFileName.textContent = file.name;
        progressFileSize.textContent = formatBytes(file.size);
        progressBarFill.style.width = '0%';
        progressPercent.textContent = '0%';
        progressSpeed.textContent = 'Bağlantı kuruluyor...';

        // Prepare File Data
        const formData = new FormData();
        if (expireSeconds) {
            formData.append('expire', expireSeconds);
        }
        // Text fields before the file so the server can reject a bad or
        // taken slug before the whole file has been sent.
        const slug = slugForIndex(batchSlug, uploadIndex);
        if (slug) {
            formData.append('slug', slug);
        }
        formData.append('file', file);

        // Initialize XHR for progress tracking
        const xhr = new XMLHttpRequest();
        currentXHR = xhr;
        const uploadStartTime = Date.now();
        const processingMessage = 'Şifreleniyor ve işleniyor...';

        // Track Upload Progress
        xhr.upload.addEventListener('progress', (e) => {
            if (currentXHR !== xhr) return;
            if (e.lengthComputable && e.total > 0) {
                const percentComplete = Math.min(100, Math.round((e.loaded / e.total) * 100));
                progressBarFill.style.width = percentComplete + '%';
                progressPercent.textContent = percentComplete + '%';

                if (percentComplete >= 100) {
                    progressSpeed.textContent = processingMessage;
                    return;
                }

                const timeElapsed = (Date.now() - uploadStartTime) / 1000;
                if (timeElapsed > 0.1 && e.loaded > 0) {
                    const bytesPerSecond = e.loaded / timeElapsed;
                    const speedText = formatBytes(bytesPerSecond) + '/s';
                    const remainingBytes = e.total - e.loaded;
                    const remainingSeconds = Math.round(remainingBytes / bytesPerSecond);
                    const etaText = remainingSeconds > 0 ? ` (${remainingSeconds}sn kaldı)` : ' (Hesaplanıyor...)';
                    progressSpeed.textContent = speedText + etaText;
                }
            }
        });
        xhr.upload.addEventListener('load', () => {
            if (currentXHR !== xhr) return;
            progressBarFill.style.width = '100%';
            progressPercent.textContent = '100%';
            progressSpeed.textContent = processingMessage;
        });

        const failUpload = (message) => {
            if (currentXHR !== xhr) return;
            showToast(`"${file.name}" yüklenemedi: ${message}`, 'error');
            uploadIndex++;
            currentXHR = null;
            retryTimer = setTimeout(() => {
                retryTimer = undefined;
                startNextUpload(expireSeconds, expireLabel);
            }, 300);
        };

        xhr.onload = () => {
            if (currentXHR !== xhr) return;
            const response = xhr.response;
            const message = typeof response?.message === 'string' ? response.message : '';

            if (xhr.status < 200 || xhr.status >= 300) {
                failUpload(message || `Sunucu hatası: ${xhr.status}`);
            } else if (response?.status === 'success' && response.data?.directUrl) {
                results.push({
                    name: file.name,
                    size: file.size,
                    directUrl: response.data.directUrl,
                    previewUrl: response.data.previewUrl
                });
                uploadIndex++;
                currentXHR = null;
                startNextUpload(expireSeconds, expireLabel);
            } else {
                failUpload(message || 'Sunucudan geçersiz yanıt alındı.');
            }
        };

        xhr.onerror = () => failUpload('Ağ bağlantı hatası oluştu.');

        // Open and send to local server (encrypts file server-side)
        xhr.open('POST', '/api/upload');
        xhr.responseType = 'json';
        xhr.send(formData);
    }

    function handleBatchComplete(expireLabel) {
        if (results.length === 0) {
            // everything failed
            resetApp();
            return;
        }
        renderResults(expireLabel);
        showStep(successStep);
    }

    /* ==========================================================================
       SUCCESS RENDERING (per-file cards)
       ========================================================================== */
    function renderResults(expireLabel) {
        // Expire notice
        expireNotice.innerHTML = `
            <i class="clock-icon" data-lucide="clock" style="width: 14px; height: 14px; display: inline; vertical-align: middle; margin-right: 4px;"></i>
            Bağlantılarınız <strong>${escapeHtml(expireLabel)}</strong> boyunca geçerlidir.
        `;

        // Build a card per uploaded file
        resultsList.innerHTML = '';
        results.forEach(r => {
            const card = document.createElement('div');
            card.className = 'result-card';
            card.innerHTML = `
                <div class="result-card-header">
                    <i data-lucide="file"></i>
                    <span class="result-card-name" title="${escapeHtml(r.name)}">${escapeHtml(r.name)}</span>
                    <span class="result-card-size">${formatBytes(r.size)}</span>
                </div>
                <div class="link-group">
                    <label class="field-label">
                        <i data-lucide="download"></i> Doğrudan İndirme <span class="badge-direct">En Hızlı</span>
                    </label>
                    <div class="input-copy-group">
                        <input type="text" readonly value="${escapeHtml(r.directUrl)}" />
                        <button type="button" class="btn btn-copy" data-copy="${escapeHtml(r.directUrl)}">
                            <i data-lucide="copy" class="btn-copy-icon"></i> Kopyala
                        </button>
                    </div>
                </div>
                <div class="link-group">
                    <label class="field-label">
                        <i data-lucide="eye"></i> Önizleme Sayfası
                    </label>
                    <div class="input-copy-group">
                        <input type="text" readonly value="${escapeHtml(r.previewUrl)}" />
                        <button type="button" class="btn btn-copy" data-copy="${escapeHtml(r.previewUrl)}">
                            <i data-lucide="copy" class="btn-copy-icon"></i> Kopyala
                        </button>
                    </div>
                </div>
            `;
            resultsList.appendChild(card);
        });

        // QR only makes sense for a single file
        if (results.length === 1) {
            generateQRCode(results[0].directUrl);
        } else {
            resultsLayout.classList.add('no-qr');
        }

        // "Copy all" only useful with multiple files
        copyAllBtn.style.display = results.length > 1 ? '' : 'none';

        refreshIcons();
        bindCopyButtons();
    }

    /* ==========================================================================
       COPY TO CLIPBOARD
       ========================================================================== */
    async function copyText(text) {
        // navigator.clipboard requires a secure context (HTTPS/localhost).
        // Fall back to execCommand for LAN/HTTP deployments.
        if (navigator.clipboard && navigator.clipboard.writeText) {
            return navigator.clipboard.writeText(text);
        }
        const focusedElement = document.activeElement;
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.readOnly = true;
        textarea.style.cssText = 'position: fixed; top: 0; left: -9999px; opacity: 0; pointer-events: none;';
        document.body.appendChild(textarea);
        try {
            textarea.select();
            textarea.setSelectionRange(0, text.length);
            if (!document.execCommand('copy')) throw new Error('Kopyalama başarısız oldu.');
        } finally {
            textarea.remove();
            focusedElement?.focus({ preventScroll: true });
        }
    }

    function showCopiedUI(button) {
        if (button.dataset.originalHtml === undefined) {
            button.dataset.originalHtml = button.innerHTML;
        }
        clearTimeout(button._copyTimer);
        button.classList.add('copied');
        button.innerHTML = '<i data-lucide="check" class="btn-copy-icon"></i> Kopyalandı!';
        refreshIcons();
        button._copyTimer = setTimeout(() => {
            button.classList.remove('copied');
            button.innerHTML = button.dataset.originalHtml;
            delete button.dataset.originalHtml;
            delete button._copyTimer;
            refreshIcons();
        }, 2000);
    }

    // Select the text of an input element as a visual fallback when copy fails.
    function selectInputText(input) {
        input.select();
        input.setSelectionRange(0, 99999);
    }

    function bindCopyButtons() {
        document.querySelectorAll('.btn-copy').forEach(button => {
            button.addEventListener('click', () => {
                const text = button.getAttribute('data-copy');
                if (!text) return;
                const input = button.parentElement.querySelector('input');
                copyText(text)
                    .then(() => showCopiedUI(button))
                    .catch(() => {
                        if (input) selectInputText(input);
                        showToast('Kopyalama başarısız oldu. Linki elle seçip kopyalayın.', 'error');
                    });
            });
        });
    }

    // "Copy all" — copies every direct + preview link, one per line.
    copyAllBtn.addEventListener('click', () => {
        const lines = results.map(r => `${r.name}\n${r.directUrl}\n${r.previewUrl}`).join('\n\n');
        copyText(lines)
            .then(() => {
                showCopiedUI(copyAllBtn);
                showToast('Tüm linkler panoya kopyalandı.', 'success');
            })
            .catch(() => showToast('Kopyalama başarısız oldu.', 'error'));
    });

    /* ==========================================================================
       CANCEL & RESET
       ========================================================================== */
    cancelBtn.addEventListener('click', () => {
        resetApp();
        showToast('Yükleme iptal edildi.', 'error');
    });

    resetBtn.addEventListener('click', resetApp);

    function resetApp() {
        clearTimeout(retryTimer);
        retryTimer = undefined;
        const xhr = currentXHR;
        currentXHR = null;
        xhr?.abort();
        // Clear state
        const hadResults = results.length > 0;
        uploadQueue = [];
        uploadIndex = 0;
        results = [];
        batchSlug = '';
        fileInput.value = '';
        // A used custom link is now taken: clear it after a successful batch,
        // otherwise re-check (e.g. after a cancel).
        if (hadResults) slugInput.value = '';
        validateSlug();
        resultsList.innerHTML = '';
        progressCounter.innerHTML = '';
        progressBarFill.style.width = '0%';
        progressPercent.textContent = '0%';
        progressSpeed.textContent = '';

        // Reset steps (single clean transition back to upload step)
        showStep(uploadStep);
    }

    // Handle smooth step toggles
    function showStep(targetStep) {
        if (activeStep === targetStep) return;
        activeStep.classList.remove('active');
        activeStep.style.display = '';
        targetStep.style.display = 'block';
        // Establish the starting opacity before the CSS transition.
        targetStep.offsetHeight;
        targetStep.classList.add('active');
        activeStep = targetStep;
    }

    /* ==========================================================================
       QR CODE GENERATOR
       ========================================================================== */
    function generateQRCode(text) {
        if (typeof QRious !== 'function') {
            resultsLayout.classList.add('no-qr');
            return;
        }
        resultsLayout.classList.remove('no-qr');
        new QRious({
            element: qrCanvas,
            value: text,
            size: 280, // High-res canvas scale (CSS scales it to 140px)
            background: '#ffffff',
            foreground: '#070a13', // Matches brand color background for contrast
            level: 'H' // High error correction
        });
    }

    /* ==========================================================================
       HELPER FUNCTIONS
       ========================================================================== */
    function formatBytes(bytes, decimals = 2) {
        if (!Number.isFinite(bytes) || bytes <= 0) return '0 Bytes';
        const k = 1024;
        const dm = Math.max(0, Math.min(100, decimals));
        const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB'];
        const i = Math.max(0, Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k))));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
    }
});
