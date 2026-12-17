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

    // Maximum file size: 100 MB (in bytes)
    const MAX_FILE_SIZE = 100 * 1024 * 1024;

    // Upload queue state
    let uploadQueue = [];        // validated files awaiting upload
    let uploadIndex = 0;         // index of currently uploading file
    let results = [];            // completed uploads: {name, size, directUrl, previewUrl}
    let currentXHR = null;
    let retryTimer;
    let activeStep = uploadStep;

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

    // Select Button trigger
    selectBtn.addEventListener('click', () => {
        fileInput.click();
    });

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

        // Start a fresh batch
        uploadQueue = valid;
        uploadIndex = 0;
        results = [];

        const expireSeconds = expireSelect.value;
        const expireLabel = expireSelect.options[expireSelect.selectedIndex].text;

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
        uploadQueue = [];
        uploadIndex = 0;
        results = [];
        fileInput.value = '';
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
