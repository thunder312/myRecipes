import { getSetting, addRecipe, getAllRecipes, updateRecipe, deleteRecipe, getAllCookbooks, addRecipeImageEntry } from '../db.js';
import { processURL, processPDF, processImage, processImages, processText, extractSearchResults, getImportCheckpoint } from '../import.js';
import { parseVoiceIntent, ApiError } from '../api.js';
import { $, showToast, categoryChipClass, logNotification } from '../utils/helpers.js';
import { setImportRunning, getAuthToken, keepSessionAliveWhile } from '../utils/auth.js';
import { summarizeApiLog, formatApiLog, getLastApiError, describeApiEntry } from '../api-log.js';
import { ensureAuthenticated } from '../utils/auth-ui.js';
import { renderRecipeForm, readRecipeForm, updateFormImage } from '../utils/recipe-form.js';
import { t, getLanguage } from '../i18n.js';

const SUPPORTED_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.txt', '.text', '.md'];

// Module-level batch state – survives view re-renders so the import
// continues in the background when the user switches tabs.
let batchJob = null;
// batchJob = { total, current, currentFileName, results, cancelled, status }

let batchActiveContainer = null;

function appendLiveLog(status, text) {
  if (!batchActiveContainer) return;
  const log = $('#batchLiveLog', batchActiveContainer);
  if (!log) return;
  const entry = document.createElement('div');
  entry.className = `batch__live-entry batch__live-entry--${status}`;
  const icon = { pending: '⏳', success: '✓', failed: '✗', skipped: '–', ratelimit: '⏸' }[status] || '·';
  entry.textContent = `${icon} ${text}`;
  log.appendChild(entry);
  entry.scrollIntoView({ block: 'nearest' });
}

function updateBatchProgressDOM() {
  if (!batchJob || !batchActiveContainer) return;
  const bar = $('#batchBar', batchActiveContainer);
  if (!bar) return; // import view not currently visible
  const pct = batchJob.total > 0 ? Math.round((batchJob.current / batchJob.total) * 100) : 0;
  bar.style.width = `${pct}%`;
  $('#batchProgressText', batchActiveContainer).textContent = `${batchJob.current} / ${batchJob.total}`;
  $('#batchCurrentFile', batchActiveContainer).textContent = batchJob.currentFileName;
}

function getFileExtension(name) {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx).toLowerCase() : '';
}

function isImageFile(file) {
  const ext = getFileExtension(file.name);
  return ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'].includes(ext);
}

function isPdfFile(file) {
  return file.type === 'application/pdf' || getFileExtension(file.name) === '.pdf';
}

function isTextFile(file) {
  const ext = getFileExtension(file.name);
  return ['.txt', '.text', '.md'].includes(ext);
}

export async function render(container) {
  await ensureAuthenticated(container, () => renderImportForm(container));
}

let importCookbooks = [];

async function loadCookbooks() {
  try {
    importCookbooks = await getAllCookbooks();
  } catch {
    importCookbooks = [];
  }
}

function renderCookbookCheckboxes(container) {
  const box = $('#cookbookCheckboxes', container);
  const selector = $('#cookbookSelectorGlobal', container);
  if (!box) return;
  const extra = importCookbooks.filter(cb => cb.id !== 1);
  if (extra.length === 0) {
    if (selector) selector.classList.add('hidden');
    return;
  }
  if (selector) selector.classList.remove('hidden');
  box.innerHTML = extra.map(cb => `
    <label class="assign-item">
      <input type="checkbox" name="importCookbook" value="${cb.id}" />
      <span class="assign-item__title">${escImport(cb.name)}</span>
    </label>
  `).join('');
}

function getSelectedImportCookbookIds(container) {
  return Array.from(container.querySelectorAll('input[name="importCookbook"]:checked'))
    .map(cb => parseInt(cb.value, 10));
}

function escImport(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function renderImportForm(container) {
  batchActiveContainer = container;
  await loadCookbooks();

  container.innerHTML = `
    <div class="import">
      <h1>${t('import.title')}</h1>

      <div class="import__tabs">
        <button class="tab tab--active" data-tab="url">${t('import.tabUrl')}</button>
        <button class="tab" data-tab="file">${t('import.tabFile')}</button>
        <button class="tab" data-tab="text">${t('import.tabText')}</button>
        <button class="tab" data-tab="batch">${t('import.tabBatch')}</button>
      </div>

      <div class="form-group import__cookbook-selector" id="cookbookSelectorGlobal">
        <label>${t('import.additionalCookbooks')}</label>
        <div class="cookbook-checkboxes" id="cookbookCheckboxes"></div>
        <p class="settings__hint">${t('import.cookbookHint')}</p>
      </div>

      <div class="import__panel" id="panel-url">
        <div class="form-group">
          <label for="recipeUrl">${t('import.urlLabel')}</label>
          <div class="import__url-row">
            <input type="url" id="recipeUrl" class="input" placeholder="${t('import.urlPlaceholder')}" />
            <button class="btn btn--secondary import__mic-btn" id="btnVoice" type="button" title="${t('import.voiceBtn')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="20" height="20">
                <rect x="9" y="2" width="6" height="11" rx="3"/>
                <path d="M5 10a7 7 0 0 0 14 0"/>
                <line x1="12" y1="19" x2="12" y2="23"/>
                <line x1="8" y1="23" x2="16" y2="23"/>
              </svg>
            </button>
          </div>
        </div>
        <div class="form-group">
          <label for="sourceNoteUrl">${t('import.sourceNoteLabel')}</label>
          <input type="text" id="sourceNoteUrl" class="input"
                 placeholder="${t('import.sourceNotePlaceholder')}" />
        </div>
        <label class="import__multi-hint">
          <input type="checkbox" id="multiHintUrl" />
          ${t('import.multiHint')}
        </label>
        <label class="import__multi-hint">
          <input type="checkbox" id="keepOpenUrl" />
          ${t('import.keepOpenHint')}
        </label>
        <button class="btn btn--primary" id="btnImportUrl">${t('import.btnUrl')}</button>
      </div>

      <div class="import__panel hidden" id="panel-file">
        <div class="form-group">
          <label for="recipeFile">${t('import.fileLabel')}</label>
          <input type="file" id="recipeFile" class="input" accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.bmp" />
        </div>
        <div class="import__camera-group" id="cameraGroup">
          <button class="btn btn--secondary" id="btnCamera" type="button">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="20" height="20">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
              <circle cx="12" cy="13" r="4"/>
            </svg>
            ${t('import.btnCamera')}
          </button>
          <input type="file" id="cameraInput" class="hidden" accept="image/*" capture="environment" />
        </div>
        <div class="camera-collector hidden" id="cameraCollector">
          <p class="camera-collector__label">${t('import.cameraPages')}:</p>
          <div class="camera-collector__photos" id="cameraPhotos"></div>
          <div class="camera-collector__actions">
            <button class="btn btn--secondary btn--sm" id="btnAddPhoto" type="button">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                <circle cx="12" cy="13" r="4"/>
              </svg>
              ${t('import.addPageBtn')}
            </button>
            <button class="btn btn--primary" id="btnAnalyzePhotos" type="button">${t('import.btnAnalyze')}</button>
            <button class="btn btn--ghost btn--sm" id="btnClearPhotos" type="button">${t('import.cancelBtn')}</button>
          </div>
        </div>
        <div class="form-group">
          <label for="sourceNoteFile">${t('import.sourceNoteLabel')}</label>
          <input type="text" id="sourceNoteFile" class="input"
                 placeholder="${t('import.sourceNotePlaceholder')}" />
        </div>
        <label class="import__multi-hint">
          <input type="checkbox" id="multiHintFile" />
          ${t('import.multiHint')}
        </label>
        <label class="import__multi-hint">
          <input type="checkbox" id="keepOpenFile" />
          ${t('import.keepOpenHint')}
        </label>
        <button class="btn btn--primary" id="btnImportFile">${t('import.btnFile')}</button>
      </div>

      <div class="import__panel hidden" id="panel-text">
        <div class="form-group">
          <label for="recipeText">${t('import.tabText')}</label>
          <textarea id="recipeText" class="input input--textarea" rows="10" placeholder="${t('import.textPlaceholder')}"></textarea>
        </div>
        <div class="form-group">
          <label for="sourceNoteText">${t('import.sourceNoteLabel')}</label>
          <input type="text" id="sourceNoteText" class="input"
                 placeholder="${t('import.sourceNotePlaceholder')}" />
        </div>
        <label class="import__multi-hint">
          <input type="checkbox" id="multiHintText" />
          ${t('import.multiHint')}
        </label>
        <label class="import__multi-hint">
          <input type="checkbox" id="keepOpenText" />
          ${t('import.keepOpenHint')}
        </label>
        <button class="btn btn--primary" id="btnImportText">${t('import.btnText')}</button>
      </div>

      <div class="import__panel hidden" id="panel-batch">
        <p class="batch__desc">${t('import.batchDesc')}</p>
        <div class="form-group">
          <label for="batchFiles">${t('import.filesLabel')}</label>
          <input type="file" id="batchFiles" class="input" multiple
                 accept="${SUPPORTED_EXTENSIONS.join(',')}" />
        </div>
        <div class="form-group">
          <label for="batchFolder">${t('import.folderLabel')}</label>
          <input type="file" id="batchFolder" class="input" webkitdirectory directory multiple />
        </div>
        <div class="batch__file-info hidden" id="batchFileInfo">
          <span id="batchFileCount"></span>
          <div class="batch__resume hidden" id="batchResumeBox"></div>
        </div>
        <div class="batch__options">
          <div class="form-group">
            <label for="batchSourceNote">${t('import.sourceNoteLabel')}</label>
            <input type="text" id="batchSourceNote" class="input"
                   placeholder="${t('import.sourceNotePlaceholder')}" />
          </div>
          <div class="form-group">
            <label for="batchDelay">${t('import.batchDelay')}</label>
            <input type="number" id="batchDelay" class="input" value="2" min="0" max="30" style="max-width:120px" />
          </div>
        </div>
        <button class="btn btn--primary" id="btnStartBatch">${t('import.batchStart')}</button>
      </div>

      <!-- Single import loading -->
      <div class="import__loading hidden" id="importLoading">
        <div class="spinner"></div>
        <p id="loadingText">${t('import.loadingText')}</p>
      </div>

      <!-- Multi-recipe review -->
      <div class="multi-review hidden" id="multiReview">
        <div class="multi-review__header">
          <h2 id="multiReviewTitle">${t('import.multiReviewTitle')}</h2>
          <p class="multi-review__desc" id="multiReviewDesc"></p>
        </div>
        <div class="multi-review__toolbar">
          <button class="btn btn--ghost btn--sm" id="btnSelectAll">${t('import.batchSelectAll')}</button>
          <button class="btn btn--ghost btn--sm" id="btnSelectNone">${t('import.batchSelectNone')}</button>
        </div>
        <div class="multi-review__list" id="multiList"></div>
        <div class="multi-review__actions">
          <button class="btn btn--primary" id="btnMultiImport">${t('import.multiImportBtn')}</button>
          <button class="btn btn--ghost" id="btnMultiCancel">${t('import.cancelBtn')}</button>
        </div>
      </div>

      <!-- Single recipe preview -->
      <div class="import__preview hidden" id="importPreview">
        <div class="import__preview-header">
          <h2>${t('import.preview')}</h2>
          <button class="btn btn--ghost btn--sm" id="btnImgSearch">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            ${t('detail.aiImageSearchBtn')}
          </button>
        </div>
        <div class="ai-image-gallery hidden" id="previewImageGallery"></div>
        <div class="preview-form" id="previewForm"></div>
        <div class="import__preview-actions">
          <button class="btn btn--primary" id="btnSave">${t('import.saveBtn')}</button>
          <button class="btn btn--ghost" id="btnCancel">${t('import.cancelBtn')}</button>
        </div>
      </div>

      <!-- Multi-recipe import progress -->
      <div class="multi-progress hidden" id="multiProgress">
        <h2>${t('import.multiRunning')}</h2>
        <div class="batch__progress-bar-wrapper">
          <div class="batch__progress-bar" id="multiBar" style="width:0%"></div>
        </div>
        <p class="batch__progress-text" id="multiProgressText">0 / 0</p>
        <p class="batch__progress-current" id="multiCurrentRecipe"></p>
      </div>

      <!-- Multi-recipe import results -->
      <div class="multi-results hidden" id="multiResults">
        <h2>${t('import.batchResultsTitle')}</h2>
        <div class="multi-results__summary" id="multiSummary"></div>
        <button class="btn btn--primary" id="btnMultiDone">${t('import.batchToOverview')}</button>
      </div>

      <!-- Batch progress -->
      <div class="batch__progress hidden" id="batchProgress">
        <h2>${t('import.batchRunning')}</h2>
        <div class="batch__progress-bar-wrapper">
          <div class="batch__progress-bar" id="batchBar" style="width:0%"></div>
        </div>
        <p class="batch__progress-text" id="batchProgressText">0 / 0</p>
        <p class="batch__progress-current" id="batchCurrentFile"></p>
        <div class="batch__live-log" id="batchLiveLog"></div>
        <button class="btn btn--danger" id="btnCancelBatch">${t('import.cancelBtn')}</button>
      </div>

      <!-- Voice search picker -->
      <div class="voice-picker hidden" id="voicePicker">
        <h2>${t('import.voicePickTitle')}</h2>
        <div class="voice-picker__list" id="voicePickerList"></div>
        <button class="btn btn--ghost btn--sm" id="btnVoicePickerCancel">${t('import.cancelBtn')}</button>
      </div>

      <!-- Batch results -->
      <div class="batch__results hidden" id="batchResults">
        <h2>${t('import.batchResultsTitle')}</h2>
        <div class="batch__summary" id="batchSummary"></div>
        <div class="batch__api-log" id="batchApiLog"></div>
        <div class="dup-section hidden" id="dupSection"></div>
        <div class="batch__log" id="batchLog"></div>
        <div class="batch__retry hidden" id="batchRetry">
          <h3>${t('import.failedRetryTitle')}</h3>
          <div class="batch__retry-list" id="batchRetryList"></div>
          <button class="btn btn--secondary" id="btnBatchRetry">${t('import.batchRetry')}</button>
        </div>
        <button class="btn btn--primary" id="btnBatchDone">${t('import.batchToOverview')}</button>
      </div>
    </div>
  `;

  // Render cookbook checkboxes immediately (cookbooks already loaded via await)
  renderCookbookCheckboxes(container);

  // Tabs
  const allHideables = ['#importLoading', '#importPreview', '#multiReview', '#multiProgress', '#multiResults', '#batchProgress', '#batchResults', '#voicePicker'];
  container.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      container.querySelectorAll('.tab').forEach(t => t.classList.remove('tab--active'));
      container.querySelectorAll('.import__panel').forEach(p => p.classList.add('hidden'));
      tab.classList.add('tab--active');
      $(`#panel-${tab.dataset.tab}`, container).classList.remove('hidden');
      allHideables.forEach(sel => $(sel, container).classList.add('hidden'));
    });
  });

  let currentData = null;       // single recipe data for preview
  let currentMultiData = null;  // array of recipe data for multi-review
  let lastImportMeta = { tab: null, keepOpen: false }; // which tab/settings triggered the current single import

  function resetSingleImportInput(tab) {
    if (tab === 'url') $('#recipeUrl', container).value = '';
    else if (tab === 'file') $('#recipeFile', container).value = '';
    else if (tab === 'text') $('#recipeText', container).value = '';
  }

  // --- Single import handlers ---

  $('#btnImportUrl', container).addEventListener('click', async () => {
    const url = $('#recipeUrl', container).value.trim();
    if (!url) { showToast(t('import.noUrlError'), 'warning'); return; }
    const multiHint = $('#multiHintUrl', container).checked;
    const sourceNote = $('#sourceNoteUrl', container).value.trim();
    lastImportMeta = { tab: 'url', keepOpen: $('#keepOpenUrl', container).checked };
    await doImport(() => processURL(url, { multiHint }), sourceNote);
  });

  // --- Voice import ---

  const SITE_SEARCH = {
    'chefkoch.de': q => `https://www.chefkoch.de/suche.php?suche=${encodeURIComponent(q)}`,
    'allrecipes.com': q => `https://www.allrecipes.com/search?q=${encodeURIComponent(q)}`,
    'bbcgoodfood.com': q => `https://www.bbcgoodfood.com/search/recipes?q=${encodeURIComponent(q)}`,
    'jamieoliver.com': q => `https://www.jamieoliver.com/search/?q=${encodeURIComponent(q)}`,
    'lecker.de': q => `https://www.lecker.de/suche?query=${encodeURIComponent(q)}`,
    'eatsmarter.de': q => `https://eatsmarter.de/suche?q=${encodeURIComponent(q)}`,
    'epicurious.com': q => `https://www.epicurious.com/search/${encodeURIComponent(q)}`,
    'food.com': q => `https://www.food.com/search/${encodeURIComponent(q)}`,
  };

  function buildSearchUrl(site, query) {
    // Strip backslashes (Claude sometimes escapes hyphens as \- in JSON responses)
    const cleanQuery = (query || '').replace(/\\/g, '').trim();
    const normalized = (site || '').replace(/^www\./, '').toLowerCase();
    const builder = SITE_SEARCH[normalized];
    if (builder) return builder(cleanQuery);
    if (normalized) return `https://${normalized}/search?q=${encodeURIComponent(cleanQuery)}`;
    return null;
  }

  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const btnVoice = $('#btnVoice', container);

  if (!SpeechRecognition) {
    btnVoice.style.display = 'none';
  } else {
    let recognition = null;

    btnVoice.addEventListener('click', () => {
      if (recognition) {
        recognition.stop();
        return;
      }

      recognition = new SpeechRecognition();
      recognition.lang = getLanguage() === 'de' ? 'de-DE' : 'en-US';
      recognition.interimResults = false;

      btnVoice.classList.add('import__mic-btn--listening');
      btnVoice.title = t('import.voiceStop');

      function stopListening() {
        if (!recognition) return;
        recognition = null;
        btnVoice.classList.remove('import__mic-btn--listening');
        btnVoice.title = t('import.voiceBtn');
      }

      recognition.onresult = async (event) => {
        const transcript = event.results[0][0].transcript;
        stopListening();

        const urlInput = $('#recipeUrl', container);
        urlInput.value = transcript;
        showToast(t('import.voiceProcessing'), 'info');

        try {
          const intent = await parseVoiceIntent(transcript);

          let finalUrl = intent.url || '';
          let isSearchUrl = false;
          if (!finalUrl && intent.query) {
            finalUrl = buildSearchUrl(intent.site, intent.query) || '';
            isSearchUrl = !!finalUrl;
          }

          if (finalUrl) {
            if (isSearchUrl) {
              showToast(t('import.voiceSearching'), 'info');
              const results = await extractSearchResults(finalUrl);
              if (results.length === 1) {
                urlInput.value = results[0].url;
                const multiHint = $('#multiHintUrl', container).checked;
                const sourceNote = $('#sourceNoteUrl', container).value.trim();
                lastImportMeta = { tab: 'url', keepOpen: $('#keepOpenUrl', container).checked };
                await doImport(() => processURL(results[0].url, { multiHint }), sourceNote);
              } else {
                urlInput.value = '';
                showVoicePicker(results);
              }
            } else {
              urlInput.value = finalUrl;
              const multiHint = $('#multiHintUrl', container).checked;
              const sourceNote = $('#sourceNoteUrl', container).value.trim();
              lastImportMeta = { tab: 'url', keepOpen: $('#keepOpenUrl', container).checked };
              await doImport(() => processURL(finalUrl, { multiHint }), sourceNote);
            }
          } else {
            urlInput.value = '';
            showToast(t('import.voiceNoUrl'), 'warning');
          }
        } catch (err) {
          urlInput.value = '';
          showToast(`${t('import.voiceError')}: ${err.message}`, 'error');
        }
      };

      recognition.onerror = () => {
        showToast(t('import.voiceError'), 'warning');
        stopListening();
      };

      recognition.onend = () => stopListening();

      recognition.start();
    });
  }

  function showVoicePicker(results) {
    const picker = $('#voicePicker', container);
    const list = $('#voicePickerList', container);
    list.innerHTML = results.map((r, i) => `
      <button class="voice-picker__item" data-idx="${i}">
        <span class="voice-picker__title">${escImport(r.title)}</span>
        <span class="voice-picker__domain">${escImport(new URL(r.url).hostname.replace('www.', ''))}</span>
      </button>
    `).join('');
    allHideables.forEach(sel => $(sel, container).classList.add('hidden'));
    picker.classList.remove('hidden');

    list.addEventListener('click', async (e) => {
      const btn = e.target.closest('.voice-picker__item');
      if (!btn) return;
      const chosen = results[parseInt(btn.dataset.idx, 10)];
      picker.classList.add('hidden');
      const urlInput = $('#recipeUrl', container);
      urlInput.value = chosen.url;
      const multiHint = $('#multiHintUrl', container).checked;
      const sourceNote = $('#sourceNoteUrl', container).value.trim();
      lastImportMeta = { tab: 'url', keepOpen: $('#keepOpenUrl', container).checked };
      await doImport(() => processURL(chosen.url, { multiHint }), sourceNote);
    }, { once: true });
  }

  $('#btnVoicePickerCancel', container).addEventListener('click', () => {
    $('#voicePicker', container).classList.add('hidden');
  });

  $('#btnImportFile', container).addEventListener('click', async () => {
    const file = $('#recipeFile', container).files[0];
    if (!file) { showToast(t('import.noFileError'), 'warning'); return; }
    const multiHint = $('#multiHintFile', container).checked;
    const isPdf = file.type === 'application/pdf' || file.name.endsWith('.pdf');
    const sourceNote = $('#sourceNoteFile', container).value.trim();
    lastImportMeta = { tab: 'file', keepOpen: $('#keepOpenFile', container).checked };
    await doImport(() => isPdf
      ? processPDF(file, {
          multiHint,
          onProgress: ({ index, total, label }) => {
            const el = $('#loadingText', container);
            if (el) el.textContent = `${t('import.loadingText')} ${label} (${index}/${total})`;
          },
        })
      : processImage(file, { multiHint }), sourceNote);
  });

  // Camera button – triggers hidden file input with capture="environment"
  const cameraBtn = $('#btnCamera', container);
  const cameraInput = $('#cameraInput', container);
  const cameraGroup = $('#cameraGroup', container);
  const cameraCollector = $('#cameraCollector', container);
  const cameraPhotos = $('#cameraPhotos', container);

  // Show camera button only on devices with a camera (touch devices)
  if (!('ontouchstart' in window) && !navigator.maxTouchPoints) {
    cameraGroup.style.display = 'none';
  }

  let capturedPhotos = [];
  let photoObjectURLs = [];

  function buildPhotoThumbnails() {
    photoObjectURLs.forEach(u => URL.revokeObjectURL(u));
    photoObjectURLs = [];
    cameraPhotos.innerHTML = '';
    capturedPhotos.forEach((file, idx) => {
      const thumb = document.createElement('div');
      thumb.className = 'camera-collector__photo';
      const url = URL.createObjectURL(file);
      photoObjectURLs.push(url);
      thumb.innerHTML = `
        <img src="${url}" alt="Seite ${idx + 1}" />
        <span class="camera-collector__photo-num">${idx + 1}</span>
        <button class="camera-collector__remove" data-idx="${idx}" title="Entfernen">&times;</button>
      `;
      cameraPhotos.appendChild(thumb);
    });
  }

  function resetCameraCollector() {
    photoObjectURLs.forEach(u => URL.revokeObjectURL(u));
    photoObjectURLs = [];
    capturedPhotos = [];
    cameraPhotos.innerHTML = '';
    cameraCollector.classList.add('hidden');
    cameraGroup.classList.remove('hidden');
  }

  cameraBtn.addEventListener('click', () => cameraInput.click());

  cameraInput.addEventListener('change', () => {
    const file = cameraInput.files[0];
    if (!file) return;
    capturedPhotos.push(file);
    buildPhotoThumbnails();
    cameraCollector.classList.remove('hidden');
    cameraGroup.classList.add('hidden');
    cameraInput.value = '';
  });

  cameraPhotos.addEventListener('click', (e) => {
    const btn = e.target.closest('.camera-collector__remove');
    if (!btn) return;
    const idx = parseInt(btn.dataset.idx, 10);
    capturedPhotos.splice(idx, 1);
    if (capturedPhotos.length === 0) {
      resetCameraCollector();
    } else {
      buildPhotoThumbnails();
    }
  });

  $('#btnAddPhoto', container).addEventListener('click', () => cameraInput.click());

  $('#btnAnalyzePhotos', container).addEventListener('click', async () => {
    if (capturedPhotos.length === 0) return;
    const files = [...capturedPhotos];
    const sourceNote = $('#sourceNoteFile', container).value.trim();
    lastImportMeta = { tab: 'file', keepOpen: $('#keepOpenFile', container).checked };
    resetCameraCollector();
    await doImport(() => processImages(files), sourceNote);
  });

  $('#btnClearPhotos', container).addEventListener('click', () => {
    resetCameraCollector();
  });

  $('#btnImportText', container).addEventListener('click', async () => {
    const text = $('#recipeText', container).value.trim();
    if (!text) { showToast(t('import.noTextError'), 'warning'); return; }
    const multiHint = $('#multiHintText', container).checked;
    const sourceNote = $('#sourceNoteText', container).value.trim();
    lastImportMeta = { tab: 'text', keepOpen: $('#keepOpenText', container).checked };
    await doImport(() => processText(text, { multiHint }), sourceNote);
  });

  async function doImport(processFn, sourceNote = '') {
    const apiKey = await getSetting('apiKey');
    if (!apiKey) {
      showToast(t('import.noApiKey'), 'warning');
      return;
    }

    const loading = $('#importLoading', container);
    allHideables.forEach(sel => $(sel, container).classList.add('hidden'));
    loading.classList.remove('hidden');
    setImportRunning(true);

    try {
      const results = await processFn(); // always an array, with ._filtered count
      results.forEach(r => {
        r.sourceNote = sourceNote || '';
        if (r.sourceType === 'url' && r.sourceRef) {
          r.importNotes = (r.importNotes ? r.importNotes + '\n' : '') + `Quelle: ${r.sourceRef}`;
        }
      });
      const filteredCount = results._filtered || 0;

      // Abschnitte, die auch nach dem zweiten Versuch fehlgeschlagen sind: nicht stillschweigend übergehen
      if (results._warnings?.length) {
        const msg = t('import.sectionsFailed', results._warnings.join(', '));
        showToast(msg, 'warning', { duration: 12000 });
        logNotification(msg, 'warning');
      }

      if (results.length === 0) {
        const msg = filteredCount > 0
          ? t('import.filtered', filteredCount)
          : t('import.noRecognized');
        showToast(msg, 'warning', { duration: 5000 });
        return;
      }

      if (results.length === 1 && filteredCount === 0) {
        // Single recipe → show preview
        currentData = results[0];
        showPreview(currentData);
      } else {
        // Multiple recipes or some filtered → show multi-review
        currentMultiData = results;
        showMultiReview(results, filteredCount);
      }
    } catch (err) {
      if (err instanceof ApiError && err.isHtml) {
        showToast(err.message, 'error', { html: true, duration: 6000 });
      } else {
        showToast(`Fehler: ${err.message}`, 'error');
      }
    } finally {
      loading.classList.add('hidden');
      setImportRunning(false);
    }
  }

  // --- Single recipe preview ---

  // Sitzung offen halten, solange Vorschau/Prüfliste mit ungespeicherten Rezepten sichtbar ist
  function keepSessionWhileReviewOpen() {
    keepSessionAliveWhile(() => {
      const open = id => {
        const el = $(id, container);
        return !!el && el.isConnected && !el.classList.contains('hidden');
      };
      return open('#importPreview') || open('#multiReview');
    });
  }

  function showPreview(data) {
    const preview = $('#importPreview', container);
    const form = $('#previewForm', container);
    preview.classList.remove('hidden');
    keepSessionWhileReviewOpen();
    renderRecipeForm(form, data);
  }

  $('#btnSave', container).addEventListener('click', async () => {
    if (!currentData) return;

    const form = $('#previewForm', container);
    const formData = readRecipeForm(form);
    const recipe = {
      ...formData,
      sourceType: currentData.sourceType,
      sourceRef: currentData.sourceRef,
      notes: formData.importNotes
        ? [{ date: new Date().toISOString(), text: formData.importNotes }]
        : [],
      cookedDates: [],
      cookedCount: 0
    };
    delete recipe.importNotes;

    recipe.thumbnailBlob = null;
    recipe.imageBlob = currentData._imageBlob || null;
    recipe.imageMimeType = currentData._imageMimeType || null;
    const extraCookbookIds = getSelectedImportCookbookIds(container);

    try {
      const newId = await addRecipe(recipe, extraCookbookIds);
      // Post additional images (from multi-camera import)
      const allImages = currentData._allImages;
      if (Array.isArray(allImages) && allImages.length > 1) {
        for (let i = 1; i < allImages.length; i++) {
          const img = allImages[i];
          await addRecipeImageEntry(newId, img.blob, img.mimeType, 'user', false).catch(() => {});
        }
      }
      showToast(t('import.importSuccess', recipe.title), 'success');
      currentData = null;

      if (lastImportMeta.keepOpen && lastImportMeta.tab) {
        $('#importPreview', container).classList.add('hidden');
        resetSingleImportInput(lastImportMeta.tab);
        container.querySelector(`.tab[data-tab="${lastImportMeta.tab}"]`)?.click();
      } else {
        window.location.hash = '#overview';
      }
    } catch (err) {
      showToast(t('import.saveError', err.message), 'error');
    }
  });

  $('#btnCancel', container).addEventListener('click', () => {
    currentData = null;
    $('#importPreview', container).classList.add('hidden');
  });

  // Image search for import preview
  $('#btnImgSearch', container).addEventListener('click', async () => {
    const btn = $('#btnImgSearch', container);
    const gallery = $('#previewImageGallery', container);
    if (!currentData) return;

    const origHTML = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = t('detail.aiImageSearching');
    gallery.classList.add('hidden');

    try {
      const token = getAuthToken();
      const resp = await fetch(`/api/ai/chefkoch?q=${encodeURIComponent(currentData.title || '')}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.error || resp.statusText);
      }
      const { hits } = await resp.json();
      if (!hits?.length) {
        showToast(t('detail.aiImageNoResults'), 'warning');
        return;
      }
      gallery.innerHTML = hits.map(h => `
        <button class="ai-image-thumb" data-webformat="${h.webformatURL}" type="button">
          <img src="${h.previewURL}" alt="" loading="lazy" />
        </button>
      `).join('');
      gallery.classList.remove('hidden');

      gallery.querySelectorAll('.ai-image-thumb').forEach(thumb => {
        thumb.addEventListener('click', async () => {
          gallery.querySelectorAll('.ai-image-thumb').forEach(b => b.classList.remove('ai-image-thumb--selected'));
          thumb.classList.add('ai-image-thumb--selected');
          thumb.disabled = true;
          try {
            const imgResp = await fetch(`/api/fetch-image?url=${encodeURIComponent(thumb.dataset.webformat)}`, {
              headers: { Authorization: `Bearer ${getAuthToken()}` },
            });
            if (!imgResp.ok) throw new Error('Bild konnte nicht geladen werden');
            const imgData = await imgResp.json();
            currentData._imageBlob = imgData.imageBlob;
            currentData._imageMimeType = imgData.imageMimeType;
            updateFormImage($('#previewForm', container), imgData.imageBlob, imgData.imageMimeType);
            showToast(t('detail.aiImageSelected'), 'success');
          } catch (e) {
            showToast(e.message, 'error');
          } finally {
            thumb.disabled = false;
          }
        });
      });
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = origHTML;
    }
  });

  // --- Multi-recipe review with accordion ---

  function showMultiReview(recipes, filteredCount) {
    const reviewEl = $('#multiReview', container);
    reviewEl.classList.remove('hidden');
    keepSessionWhileReviewOpen();

    const titleEl = $('#multiReviewTitle', container);
    titleEl.textContent = t('import.multiRecipesFound', recipes.length);

    const descEl = $('#multiReviewDesc', container);
    let desc = t('import.multiReviewDesc');
    if (filteredCount > 0) {
      desc += t('import.filteredNote', filteredCount);
    }
    descEl.textContent = desc;

    const listEl = $('#multiList', container);
    listEl.innerHTML = recipes.map((r, idx) => `
      <div class="review-card" data-review-idx="${idx}">
        <div class="review-card__header">
          <label class="review-card__select">
            <input type="checkbox" checked data-multi-idx="${idx}" />
          </label>
          <div class="review-card__summary" data-toggle-idx="${idx}">
            <strong class="review-card__title">${esc(r.title || t('pdf.unknownRecipe'))}</strong>
            <span class="review-card__meta">
              ${r.category ? `<span class="chip ${categoryChipClass(r.category)} chip--sm">${esc(r.category)}</span>` : ''}
              ${r.origin ? `<span class="chip chip--origin chip--sm">${esc(r.origin)}</span>` : ''}
              ${r.mainIngredient ? `<span class="chip chip--sm">${esc(r.mainIngredient)}</span>` : ''}
            </span>
          </div>
          <button class="review-card__toggle" data-toggle-idx="${idx}" title="Details ein-/ausklappen">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="20" height="20"><polyline points="6 9 12 15 18 9"/></svg>
          </button>
        </div>
        <div class="review-card__body hidden" id="reviewBody-${idx}">
          <div class="review-card__form" id="reviewForm-${idx}"></div>
        </div>
      </div>
    `).join('');

    // Initialize forms and toggle handlers
    recipes.forEach((r, idx) => {
      const formEl = $(`#reviewForm-${idx}`, container);
      renderRecipeForm(formEl, r);
    });

    // Sync .review-card--checked class (Safari :has() fallback)
    function syncReviewCardClass(cb) {
      cb.closest('.review-card')?.classList.toggle('review-card--checked', cb.checked);
    }
    container.querySelectorAll('#multiList input[type="checkbox"]').forEach(cb => {
      syncReviewCardClass(cb);
      cb.addEventListener('change', () => syncReviewCardClass(cb));
    });

    // Toggle accordion
    container.querySelectorAll('[data-toggle-idx]').forEach(el => {
      el.addEventListener('click', (e) => {
        // Don't toggle on checkbox click
        if (e.target.tagName === 'INPUT') return;
        const idx = el.dataset.toggleIdx;
        const body = $(`#reviewBody-${idx}`, container);
        const card = body.closest('.review-card');
        body.classList.toggle('hidden');
        card.classList.toggle('review-card--open');
      });
    });
  }

  // Select all / none
  $('#btnSelectAll', container).addEventListener('click', () => {
    container.querySelectorAll('#multiList input[type="checkbox"]').forEach(cb => cb.checked = true);
  });

  $('#btnSelectNone', container).addEventListener('click', () => {
    container.querySelectorAll('#multiList input[type="checkbox"]').forEach(cb => cb.checked = false);
  });

  $('#btnMultiCancel', container).addEventListener('click', () => {
    currentMultiData = null;
    $('#multiReview', container).classList.add('hidden');
  });

  $('#btnMultiImport', container).addEventListener('click', async () => {
    if (!currentMultiData) return;

    // Collect selected recipes with edited form data
    const checkboxes = container.querySelectorAll('#multiList input[type="checkbox"]');
    const selectedRecipes = [];
    checkboxes.forEach(cb => {
      if (cb.checked) {
        const idx = parseInt(cb.dataset.multiIdx, 10);
        const formEl = $(`#reviewForm-${idx}`, container);
        const edited = readRecipeForm(formEl);
        // Merge edited fields with original source data
        selectedRecipes.push({
          ...edited,
          recipeText: currentMultiData[idx].recipeText,
          sourceType: currentMultiData[idx].sourceType,
          sourceRef: currentMultiData[idx].sourceRef,
          // Titelbild(er) aus der Analyse (z.B. Foto aus dem PDF) nicht verlieren
          _imageBlob: currentMultiData[idx]._imageBlob || null,
          _imageMimeType: currentMultiData[idx]._imageMimeType || null,
          _allImages: currentMultiData[idx]._allImages
        });
      }
    });

    if (selectedRecipes.length === 0) {
      showToast(t('import.noRecipeSelected'), 'warning');
      return;
    }

    const extraCookbookIds = getSelectedImportCookbookIds(container);

    // Import all selected with progress
    $('#multiReview', container).classList.add('hidden');
    const progressEl = $('#multiProgress', container);
    progressEl.classList.remove('hidden');
    setImportRunning(true);

    const total = selectedRecipes.length;
    let success = 0;
    let failed = 0;
    const imported = [];
    const errors = [];

    for (let i = 0; i < selectedRecipes.length; i++) {
      const r = selectedRecipes[i];
      const pct = Math.round(((i + 1) / total) * 100);
      $('#multiBar', container).style.width = `${pct}%`;
      $('#multiProgressText', container).textContent = `${i + 1} / ${total}`;
      $('#multiCurrentRecipe', container).textContent = r.title || 'Unbekannt';

      try {
        const recipe = {
          title: r.title || t('pdf.unknownRecipe'),
          category: r.category || '',
          origin: r.origin || '',
          prepTime: r.prepTime || null,
          mainIngredient: r.mainIngredient || '',
          sides: r.sides || [],
          tags: r.tags || [],
          ingredients: r.ingredients || [],
          description: r.description || '',
          recipeText: r.recipeText || '',
          servings: r.servings || null,
          difficulty: r.difficulty || '',
          sourceType: r.sourceType || 'text',
          sourceRef: r.sourceRef || '',
          sourceNote: r.sourceNote || '',
          notes: r.importNotes
            ? [{ date: new Date().toISOString(), text: r.importNotes }]
            : [],
          cookedDates: [],
          cookedCount: 0
        };

        recipe.thumbnailBlob = null;
        recipe.imageBlob = r._imageBlob || null;
        recipe.imageMimeType = r._imageMimeType || null;

        const newId = await addRecipe(recipe, extraCookbookIds);
        if (Array.isArray(r._allImages) && r._allImages.length > 1) {
          for (let j = 1; j < r._allImages.length; j++) {
            const img = r._allImages[j];
            await addRecipeImageEntry(newId, img.blob, img.mimeType, 'user', false).catch(() => {});
          }
        }
        imported.push(recipe.title);
        success++;
      } catch (err) {
        errors.push({ title: r.title, reason: err.message });
        failed++;
      }
    }

    // Show results
    progressEl.classList.add('hidden');
    const resultsEl = $('#multiResults', container);
    resultsEl.classList.remove('hidden');

    const summaryEl = $('#multiSummary', container);
    let html = `<div class="batch__summary-grid">
      <div class="batch__summary-item batch__summary-item--success">
        <span class="batch__summary-value">${success}</span>
        <span class="batch__summary-label">${t('import.batchSuccessLabel')}</span>
      </div>
      <div class="batch__summary-item batch__summary-item--failed">
        <span class="batch__summary-value">${failed}</span>
        <span class="batch__summary-label">${t('import.batchFailedLabel')}</span>
      </div>
    </div>`;

    if (imported.length > 0) {
      html += `<div class="multi-results__list"><h4>${t('import.importedRecipes')}</h4><ul>${imported.map(title => `<li>${esc(title)}</li>`).join('')}</ul></div>`;
    }
    if (errors.length > 0) {
      html += `<div class="multi-results__list multi-results__list--errors"><h4>${t('import.errors')}</h4><ul>${errors.map(e => `<li><strong>${esc(e.title)}</strong>: ${esc(e.reason)}</li>`).join('')}</ul></div>`;
    }

    summaryEl.innerHTML = html;
    currentMultiData = null;
    setImportRunning(false);
  });

  $('#btnMultiDone', container).addEventListener('click', () => {
    window.location.hash = '#overview';
  });

  // --- Batch import ---

  // Auswahl kommt entweder aus „Dateien" oder aus „Ordner" – die zuletzt benutzte gilt
  let batchSelection = [];

  function onBatchSelectionChange(activeId, otherId) {
    const other = $(otherId, container);
    if (other) other.value = '';
    batchSelection = Array.from($(activeId, container).files || []);
    const files = getFilteredBatchFiles();
    const info = $('#batchFileInfo', container);
    info.classList.remove('hidden');
    if (files.length > 0) {
      $('#batchFileCount', container).textContent = t('import.filesFound', files.length, SUPPORTED_EXTENSIONS.join(', '));
    } else {
      $('#batchFileCount', container).textContent = t('import.noFilesInFolder');
    }
    renderResumeBox();
  }

  // Abgebrochene PDF-Läufe erkennen und Fortsetzen anbieten (Standard: fortsetzen)
  function renderResumeBox() {
    const box = $('#batchResumeBox', container);
    if (!box) return;
    const items = getFilteredBatchFiles()
      .filter(isPdfFile)
      .map(f => ({ file: f, cp: getImportCheckpoint(f) }))
      .filter(x => x.cp && (x.cp.nextChunk > 0 || (x.cp.failed || []).length > 0));
    if (items.length === 0) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const lines = items.map(({ file, cp }) => {
      const done = Math.max(0, cp.nextChunk - (cp.failed || []).length);
      return `<li>${escImport(file.name)}: ${t('import.resumeInfo', done, cp.totalChunks, cp.savedCount || 0, (cp.failed || []).length)}</li>`;
    }).join('');
    box.innerHTML = `
      <p>${t('import.resumeTitle')}</p>
      <ul>${lines}</ul>
      <label class="checkbox-label"><input type="checkbox" id="batchResume" checked /> ${t('import.resumeCheckbox')}</label>
      <p class="settings__hint">${t('import.resumeHint')}</p>`;
    box.classList.remove('hidden');
  }

  $('#batchFolder', container).addEventListener('change', () => onBatchSelectionChange('#batchFolder', '#batchFiles'));
  $('#batchFiles', container).addEventListener('change', () => onBatchSelectionChange('#batchFiles', '#batchFolder'));

  function getFilteredBatchFiles() {
    return batchSelection.filter(f => {
      const ext = getFileExtension(f.name);
      return SUPPORTED_EXTENSIONS.includes(ext) && f.size > 0;
    });
  }

  $('#btnStartBatch', container).addEventListener('click', async () => {
    if (batchJob && batchJob.status === 'running') {
      showToast(t('import.runningInBackground'), 'warning');
      return;
    }

    const apiKey = await getSetting('apiKey');
    if (!apiKey) {
      showToast(t('import.noApiKey'), 'warning');
      return;
    }

    const files = getFilteredBatchFiles();
    if (files.length === 0) {
      showToast(t('import.noFilesFound'), 'warning');
      return;
    }

    const resume = $('#batchResume', container)?.checked === true;
    const delay = Math.max(0, parseInt($('#batchDelay', container).value) || 2) * 1000;
    files.sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name));

    batchJob = {
      total: files.length,
      current: 0,
      currentFileName: '',
      results: { success: [], failed: [], skipped: [] },
      cancelled: false,
      startedAt: Date.now(),
      resume,
      status: 'running',
      importedIds: [],
      duplicates: [],
      sourceNote: $('#batchSourceNote', container).value.trim(),
      extraCookbookIds: getSelectedImportCookbookIds(container),
      delay,
    };

    $('#panel-batch', container).classList.add('hidden');
    $('#batchProgress', container).classList.remove('hidden');
    $('#batchResults', container).classList.add('hidden');
    setImportRunning(true);

    await processBatchFiles(files, delay);

    batchJob.status = batchJob.cancelled ? 'cancelled' : 'completed';
    setImportRunning(false);
    {
      const r = batchJob.results;
      const api = summarizeApiLog(batchJob.startedAt || 0);
      const apiErrors = Object.entries(api.errors).map(([k, v]) => `${k} ×${v}`).join(', ');
      const text = `Massen-Import ${batchJob.cancelled ? 'abgebrochen' : 'beendet'}: ${r.success.length} Rezepte gespeichert, ${r.failed.length} fehlgeschlagen, ${r.skipped.length} übersprungen. API: ${api.calls} Aufrufe${apiErrors ? `, Fehler: ${apiErrors}` : ''}.`;
      logNotification(text, r.failed.length > 0 || api.failed > 0 ? 'warning' : 'success');
    }

    try {
      const allRecipes = await getAllRecipes();
      batchJob.duplicates = findDuplicates(allRecipes, batchJob.importedIds);
    } catch { batchJob.duplicates = []; }

    if ($('#batchProgress', batchActiveContainer)) {
      showBatchResults(batchActiveContainer, batchJob.results, batchJob.total);
    }
  });

  $('#btnCancelBatch', container).addEventListener('click', () => {
    if (batchJob) batchJob.cancelled = true;
    $('#btnCancelBatch', container).disabled = true;
    $('#btnCancelBatch', container).textContent = t('import.batchCancelling');
  });

  $('#btnBatchDone', container).addEventListener('click', () => {
    batchJob = null;
    window.location.hash = '#overview';
  });

  // === Restore batch UI if an import is running in the background or just completed ===
  if (batchJob) {
    container.querySelectorAll('.tab').forEach(t => t.classList.remove('tab--active'));
    container.querySelectorAll('.import__panel').forEach(p => p.classList.add('hidden'));
    container.querySelector('[data-tab="batch"]').classList.add('tab--active');
    allHideables.forEach(sel => $(sel, container).classList.add('hidden'));

    if (batchJob.status === 'running') {
      $('#batchProgress', container).classList.remove('hidden');
      updateBatchProgressDOM();
    } else {
      showBatchResults(container, batchJob.results, batchJob.total);
    }
  }
}

async function saveBatchRecipe(analysisResult, file, filePath, index, total) {
  const recipe = {
    title: analysisResult.title || file.name,
    category: analysisResult.category || '',
    origin: analysisResult.origin || '',
    prepTime: analysisResult.prepTime || null,
    mainIngredient: analysisResult.mainIngredient || '',
    sides: analysisResult.sides || [],
    tags: analysisResult.tags || [],
    ingredients: analysisResult.ingredients || [],
    description: analysisResult.description || '',
    recipeText: analysisResult.recipeText || '',
    servings: analysisResult.servings || null,
    difficulty: analysisResult.difficulty || '',
    sourceType: analysisResult.sourceType || 'file',
    sourceRef: analysisResult.sourceRef || filePath,
    sourceNote: batchJob.sourceNote || '',
    notes: analysisResult.importNotes
      ? [{ date: new Date().toISOString(), text: analysisResult.importNotes }]
      : [],
    cookedDates: [],
    cookedCount: 0
  };
  recipe.thumbnailBlob = null;
  recipe.imageBlob = analysisResult._imageBlob || null;
  recipe.imageMimeType = analysisResult._imageMimeType || null;
  const newId = await addRecipe(recipe, batchJob.extraCookbookIds || []);
  if (Array.isArray(analysisResult._allImages) && analysisResult._allImages.length > 1) {
    for (let j = 1; j < analysisResult._allImages.length; j++) {
      const img = analysisResult._allImages[j];
      await addRecipeImageEntry(newId, img.blob, img.mimeType, 'user', false).catch(() => {});
    }
  }
  batchJob.results.success.push({ file: filePath, title: recipe.title, id: newId });
  batchJob.importedIds.push(newId);
  appendLiveLog('success', `${index}/${total}: ${recipe.title} (${filePath})`);
}

async function processBatchFiles(files, delay) {
  const total = files.length;
  batchJob.total = total;
  batchJob.current = 0;

  for (let i = 0; i < files.length; i++) {
    if (batchJob.cancelled) {
      for (let j = i; j < files.length; j++) {
        batchJob.results.skipped.push({ file: files[j].webkitRelativePath || files[j].name, reason: 'Abgebrochen' });
      }
      break;
    }

    const file = files[i];
    const filePath = file.webkitRelativePath || file.name;

    batchJob.current = i + 1;
    batchJob.currentFileName = filePath;
    updateBatchProgressDOM();

    console.log(`[Batch] ${i + 1}/${total} Starte: ${filePath}`);
    appendLiveLog('pending', `${i + 1}/${total}: ${filePath}`);

    try {
      let analysisResults;

      if (isPdfFile(file)) {
        analysisResults = await processPDF(file, {
          resume: batchJob.resume === true,
          isCancelled: () => batchJob.cancelled,
          onProgress: ({ index, total: chunkTotal, label, found, resumed }) => {
            batchJob.currentFileName = `${filePath} – ${label} (${index}/${chunkTotal}), ${found} Rezepte${resumed ? ' · ' + t('import.resumeRunning') : ''}`;
            updateBatchProgressDOM();
            appendLiveLog('pending', `${filePath}: ${label} (${index}/${chunkTotal})`);
          },
          onChunkRecipes: async (recipes) => {
            for (const r of recipes) await saveBatchRecipe(r, file, filePath, i + 1, total);
          },
          onChunkError: (label, err) => {
            appendLiveLog('failed', `${filePath}: ${label} fehlgeschlagen – ${err.detail || err.message}`);
            logNotification(`Import ${file.name}: ${label} fehlgeschlagen – ${err.detail || err.message}`, 'error');
          },
          onChunkRetry: ({ label, err, attempt, pauseMs }) => {
            const wait = pauseMs ? `, Pause ${Math.round(pauseMs / 1000)}s` : '';
            appendLiveLog('ratelimit', `${label}: ${err.detail || err.message} – Versuch ${attempt}${wait}`);
          },
        });
      } else if (isImageFile(file)) {
        analysisResults = await processImage(file);
      } else if (isTextFile(file)) {
        const text = await file.text();
        if (text.trim().length < 20) {
          batchJob.results.skipped.push({ file: filePath, reason: 'Zu wenig Text' });
          appendLiveLog('skipped', `${i + 1}/${total}: ${filePath} – Zu wenig Text`);
          continue;
        }
        analysisResults = await processText(text);
        for (const r of analysisResults) r.sourceRef = file.name;
      } else {
        batchJob.results.skipped.push({ file: filePath, reason: 'Nicht unterstütztes Format' });
        appendLiveLog('skipped', `${i + 1}/${total}: ${filePath} – Nicht unterstützt`);
        continue;
      }

      // Einzelne PDF-Abschnitte können fehlgeschlagen sein – sichtbar machen, Rest trotzdem importieren
      for (const w of analysisResults._warnings || []) {
        batchJob.results.skipped.push({ file: `${filePath} (${w})`, reason: 'Abschnitt fehlgeschlagen' });
        appendLiveLog('skipped', `${i + 1}/${total}: ${filePath} – ${w} fehlgeschlagen`);
      }

      // Als inhaltliche Duplikate ausgelassene Rezepte nicht stillschweigend verschwinden lassen
      for (const title of analysisResults._skippedDuplicates || []) {
        batchJob.results.skipped.push({ file: `${filePath} („${title}")`, reason: 'Als Duplikat ausgelassen' });
        appendLiveLog('skipped', `${i + 1}/${total}: ${filePath} – „${title}" als Duplikat ausgelassen`);
      }

      if (analysisResults.length === 0) {
        const filtered = analysisResults._filtered || 0;
        const skipReason = filtered > 0 ? `${filtered} ungültige Einträge gefiltert` : 'Kein Rezept erkannt';
        const skippedEntry = { file: filePath, reason: skipReason };
        if (skipReason === 'Kein Rezept erkannt') skippedEntry.fileObj = file;
        batchJob.results.skipped.push(skippedEntry);
        appendLiveLog('skipped', `${i + 1}/${total}: ${filePath} – ${skipReason}`);
        continue;
      }

      // Bei abschnittsweise analysierten PDFs sind die Rezepte schon gespeichert
      if (!analysisResults._streamed) {
        for (const analysisResult of analysisResults) {
          await saveBatchRecipe(analysisResult, file, filePath, i + 1, total);
        }
      }
    } catch (err) {
      const isRateLimit = err.isRateLimit === true || err.status === 429 || err.status === 529;
      const apiDetail = err.detail || describeApiEntry(getLastApiError(batchJob.startedAt || 0));
      const reasonBase = err.message?.replace(/<[^>]+>/g, '') || 'Unbekannter Fehler';
      const reason = apiDetail && !reasonBase.includes(apiDetail) ? `${reasonBase} [${apiDetail}]` : reasonBase;
      console.error(`[Batch] ${i + 1}/${total} Fehler (HTTP ${err.status ?? '–'}):`, filePath, reason);
      batchJob.results.failed.push({ file: filePath, fileObj: file, reason });
      logNotification(`Import ${filePath} fehlgeschlagen: ${reason}`, 'error');
      appendLiveLog('failed', `${i + 1}/${total}: ${filePath} – ${reason}`);

      if (isRateLimit) {
        console.warn('[Batch] Rate-Limit erkannt – warte 60 Sekunden vor dem nächsten Versuch...');
        appendLiveLog('ratelimit', 'Rate-Limit – 60s Pause vor dem nächsten Versuch...');
        batchJob.currentFileName = `⏸ Rate-Limit – 60s Pause... (${filePath})`;
        updateBatchProgressDOM();
        await new Promise(resolve => setTimeout(resolve, 60_000));
        batchJob.currentFileName = filePath;
      }
    }

    if (i < files.length - 1 && !batchJob.cancelled && delay > 0) {
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

/** API-Protokoll-Zusammenfassung dieses Laufs (Aufrufe, Fehler nach Typ, Tokens, Rate-Limit-Stand). */
function renderBatchApiLog(container) {
  const el = $('#batchApiLog', container);
  if (!el) return;
  const since = batchJob?.startedAt || 0;
  const sum = summarizeApiLog(since);
  if (sum.calls === 0) { el.innerHTML = ''; return; }

  const errList = Object.entries(sum.errors).map(([k, v]) => `${esc(k)} × ${v}`).join(', ');
  const rl = sum.lastRateLimit;
  const rlText = rl && Object.values(rl).some(v => v != null)
    ? ` · ${t('import.apiLogRateLimit')}: ${rl.requestsRemaining ?? '?'} / ${rl.inputTokensRemaining ?? '?'} / ${rl.outputTokensRemaining ?? '?'}`
    : '';
  el.innerHTML = `
    <details class="batch__api-details" ${sum.failed > 0 ? 'open' : ''}>
      <summary>${t('import.apiLogTitle')}: ${t('import.apiLogCalls', sum.calls, sum.ok, sum.failed)}</summary>
      <p>${t('import.apiLogTokens', sum.inTokens.toLocaleString('de-DE'), sum.outTokens.toLocaleString('de-DE'), Math.round(sum.avgMs / 1000))}${rlText}</p>
      ${sum.failed > 0 ? `<p class="batch__api-errors">${t('import.apiLogErrors')}: ${errList}</p>` : ''}
      ${sum.truncated > 0 ? `<p class="batch__api-errors">${t('import.apiLogTruncated', sum.truncated)}</p>` : ''}
      <button class="btn btn--ghost btn--sm" id="btnCopyApiLog">${t('import.apiLogCopy')}</button>
    </details>`;
  $('#btnCopyApiLog', container).addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(formatApiLog(since));
      showToast(t('import.apiLogCopied'), 'success');
    } catch {
      showToast(t('import.apiLogCopyFailed'), 'warning');
    }
  });
}

function showBatchResults(container, results, total) {
  $('#batchProgress', container).classList.add('hidden');
  const resultsEl = $('#batchResults', container);
  resultsEl.classList.remove('hidden');

  const summaryEl = $('#batchSummary', container);
  summaryEl.innerHTML = `
    <div class="batch__summary-grid">
      <div class="batch__summary-item batch__summary-item--success">
        <span class="batch__summary-value">${results.success.length}</span>
        <span class="batch__summary-label">${t('import.batchSuccessLabel')}</span>
      </div>
      <div class="batch__summary-item batch__summary-item--failed">
        <span class="batch__summary-value">${results.failed.length}</span>
        <span class="batch__summary-label">${t('import.batchFailedLabel')}</span>
      </div>
      <div class="batch__summary-item batch__summary-item--skipped">
        <span class="batch__summary-value">${results.skipped.length}</span>
        <span class="batch__summary-label">${t('import.batchSkippedLabel')}</span>
      </div>
      <div class="batch__summary-item">
        <span class="batch__summary-value">${total}</span>
        <span class="batch__summary-label">${t('import.batchTotalLabel')}</span>
      </div>
    </div>
  `;

  renderBatchApiLog(container);

  const logEl = $('#batchLog', container);
  let logHtml = '';

  if (results.success.length > 0) {
    logHtml += `<details open><summary class="batch__log-heading batch__log-heading--success">${t('import.batchSuccessLabel')}</summary><ul class="batch__log-list">`;
    results.success.forEach(r => {
      logHtml += `<li class="batch__log-item batch__log-item--success"><strong>${esc(r.title)}</strong><br><small>${esc(r.file)}</small></li>`;
    });
    logHtml += '</ul></details>';
  }

  if (results.failed.length > 0) {
    logHtml += `<details open><summary class="batch__log-heading batch__log-heading--failed">${t('import.batchFailedLabel')}</summary><ul class="batch__log-list">`;
    results.failed.forEach(r => {
      logHtml += `<li class="batch__log-item batch__log-item--failed"><strong>${esc(r.file)}</strong><br><small>${esc(r.reason)}</small></li>`;
    });
    logHtml += '</ul></details>';
  }

  if (results.skipped.length > 0) {
    logHtml += `<details><summary class="batch__log-heading batch__log-heading--skipped">${t('import.batchSkippedLabel')}</summary><ul class="batch__log-list">`;
    results.skipped.forEach(r => {
      logHtml += `<li class="batch__log-item batch__log-item--skipped"><strong>${esc(r.file)}</strong><br><small>${esc(r.reason)}</small></li>`;
    });
    logHtml += '</ul></details>';
  }

  logEl.innerHTML = logHtml;

  if (batchJob?.duplicates?.length > 0) {
    showDuplicates(container);
  }

  // --- Retry section ---
  const failedRetryable = results.failed.filter(r => r.fileObj);
  const noRecipeRetryable = results.skipped.filter(r => r.fileObj && r.reason === 'Kein Rezept erkannt');

  if (failedRetryable.length > 0 || noRecipeRetryable.length > 0) {
    const retrySection = $('#batchRetry', container);
    const retryList = $('#batchRetryList', container);
    retrySection.classList.remove('hidden');

    let listHtml = '';

    if (failedRetryable.length > 0) {
      listHtml += `<p class="batch__retry-group-label">${t('import.retryGroupFailed', failedRetryable.length)}</p>`;
      failedRetryable.forEach((r, idx) => {
        listHtml += `<label class="batch__retry-item">
          <input type="checkbox" data-retry-idx="f${idx}" checked />
          <span class="batch__retry-file">${esc(r.file)}</span>
          <span class="batch__retry-reason">${esc(r.reason)}</span>
        </label>`;
      });
    }

    if (noRecipeRetryable.length > 0) {
      listHtml += `<p class="batch__retry-group-label">${t('import.retryGroupNoRecipe', noRecipeRetryable.length)}</p>`;
      noRecipeRetryable.forEach((r, idx) => {
        listHtml += `<label class="batch__retry-item">
          <input type="checkbox" data-retry-idx="s${idx}" />
          <span class="batch__retry-file">${esc(r.file)}</span>
        </label>`;
      });
    }

    retryList.innerHTML = listHtml;

    $('#btnBatchRetry', container).addEventListener('click', async () => {
      const selectedFiles = [];
      retryList.querySelectorAll('input[type="checkbox"]:checked').forEach(cb => {
        const idx = cb.dataset.retryIdx;
        if (idx.startsWith('f')) selectedFiles.push(failedRetryable[parseInt(idx.slice(1))].fileObj);
        else selectedFiles.push(noRecipeRetryable[parseInt(idx.slice(1))].fileObj);
      });

      if (selectedFiles.length === 0) {
        showToast(t('import.noFileSelected'), 'warning');
        return;
      }

      const delay = batchJob.delay ?? 2000;
      batchJob = {
        ...batchJob,
        total: selectedFiles.length,
        current: 0,
        currentFileName: '',
        results: { success: [], failed: [], skipped: [] },
        cancelled: false,
        status: 'running',
        importedIds: [],
        duplicates: [],
      };

      $('#batchResults', container).classList.add('hidden');
      const liveLog = $('#batchLiveLog', container);
      if (liveLog) liveLog.innerHTML = '';
      $('#batchProgress', container).classList.remove('hidden');
      setImportRunning(true);

      await processBatchFiles(selectedFiles, delay);

      batchJob.status = batchJob.cancelled ? 'cancelled' : 'completed';
      setImportRunning(false);

      try {
        const allRecipes = await getAllRecipes();
        batchJob.duplicates = findDuplicates(allRecipes, batchJob.importedIds);
      } catch { batchJob.duplicates = []; }

      if ($('#batchProgress', batchActiveContainer)) {
        showBatchResults(batchActiveContainer, batchJob.results, selectedFiles.length);
      }
    });
  }
}

function normTitle(s) { return (s || '').trim().toLowerCase(); }

function ingredientOverlap(a, b) {
  if (!a?.length || !b?.length) return 0;
  const na = a.map(s => s.trim().toLowerCase());
  const nb = b.map(s => s.trim().toLowerCase());
  const matches = na.filter(i => nb.some(j => j.includes(i) || i.includes(j))).length;
  return matches / Math.max(na.length, nb.length);
}

function areDuplicates(r1, r2) {
  if (normTitle(r1.title) !== normTitle(r2.title)) return false;
  return ingredientOverlap(r1.ingredients, r2.ingredients) >= 0.4;
}

function findDuplicates(allRecipes, importedIds) {
  const importedSet = new Set(importedIds);
  const newRecipes = allRecipes.filter(r => importedSet.has(r.id));
  const markedNew = new Set();
  const result = [];
  for (const newR of newRecipes) {
    if (markedNew.has(newR.id)) continue;
    for (const other of allRecipes) {
      if (other.id === newR.id) continue;
      const ov = ingredientOverlap(newR.ingredients, other.ingredients);
      if (areDuplicates(newR, other)) {
        result.push({ newRecipe: newR, existingRecipe: other, overlap: ov });
        markedNew.add(newR.id);
        break;
      }
    }
  }
  return result;
}

function showDuplicates(container) {
  const section = $('#dupSection', container);
  if (!section || !batchJob?.duplicates?.length) return;
  section.classList.remove('hidden');

  const count = batchJob.duplicates.length;
  let html = `<div class="dup-section__heading">${t('import.dupFound', count)}</div>`;

  batchJob.duplicates.forEach(({ newRecipe: newR, existingRecipe: existR, overlap: ov }, idx) => {
    html += `
    <div class="dup-card" data-dup-id="${idx}">
      <div class="dup-card__header">
        <span class="dup-card__title">„${esc(newR.title)}"</span>
        <span class="dup-card__overlap">${t('import.dupOverlap', Math.round(ov * 100))}</span>
      </div>
      <div class="dup-card__cols">
        <div class="dup-card__col">
          <div class="dup-card__col-label">${t('import.dupNewLabel')}</div>
          <div class="dup-card__col-title">${esc(newR.title)}</div>
          <div class="dup-card__col-meta">${esc(newR.category || '')} · ${esc(newR.origin || '')}</div>
          <div class="dup-card__col-ing">${esc((newR.ingredients || []).slice(0, 4).join(', '))}${(newR.ingredients || []).length > 4 ? ' …' : ''}</div>
        </div>
        <div class="dup-card__col">
          <div class="dup-card__col-label">${t('import.dupExistingLabel')}</div>
          <div class="dup-card__col-title">${esc(existR.title)}</div>
          <div class="dup-card__col-meta">${esc(existR.category || '')} · ${esc(existR.origin || '')}</div>
          <div class="dup-card__col-ing">${esc((existR.ingredients || []).slice(0, 4).join(', '))}${(existR.ingredients || []).length > 4 ? ' …' : ''}</div>
        </div>
      </div>
      <div class="dup-card__actions">
        <button class="btn btn--sm btn--secondary" data-dup-rename="${idx}">${t('import.dupRenameBtn')}</button>
        <button class="btn btn--sm btn--danger"    data-dup-del-old="${idx}">${t('import.dupDeleteOld')}</button>
        <button class="btn btn--sm btn--ghost"     data-dup-del-new="${idx}">${t('import.dupDeleteNew')}</button>
      </div>
      <div class="dup-card__rename hidden" id="dupRenameForm-${idx}">
        <input type="text" class="input" value="${esc(newR.title)}" id="dupRenameInput-${idx}" />
        <button class="btn btn--sm btn--primary" data-dup-rename-save="${idx}">${t('import.saveBtn')}</button>
        <button class="btn btn--sm btn--ghost"   data-dup-rename-cancel="${idx}">${t('import.cancelBtn')}</button>
      </div>
    </div>`;
  });

  section.innerHTML = html;

  section.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;

    if (btn.dataset.dupRename !== undefined) {
      const idx = parseInt(btn.dataset.dupRename, 10);
      section.querySelector(`#dupRenameForm-${idx}`)?.classList.remove('hidden');
      return;
    }

    if (btn.dataset.dupRenameCancel !== undefined) {
      const idx = parseInt(btn.dataset.dupRenameCancel, 10);
      section.querySelector(`#dupRenameForm-${idx}`)?.classList.add('hidden');
      return;
    }

    if (btn.dataset.dupRenameSave !== undefined) {
      const idx = parseInt(btn.dataset.dupRenameSave, 10);
      const dup = batchJob.duplicates[idx];
      const input = section.querySelector(`#dupRenameInput-${idx}`);
      const newTitle = input?.value.trim();
      if (!newTitle) { showToast(t('import.dupNameRequired'), 'warning'); return; }
      try {
        await updateRecipe({ ...dup.newRecipe, title: newTitle });
        removeDupCard(section, idx);
      } catch (err) {
        showToast(`Fehler: ${err.message}`, 'error');
      }
      return;
    }

    if (btn.dataset.dupDelOld !== undefined) {
      const idx = parseInt(btn.dataset.dupDelOld, 10);
      const dup = batchJob.duplicates[idx];
      try {
        await deleteRecipe(dup.existingRecipe.id);
        removeDupCard(section, idx);
      } catch (err) {
        showToast(`Fehler: ${err.message}`, 'error');
      }
      return;
    }

    if (btn.dataset.dupDelNew !== undefined) {
      const idx = parseInt(btn.dataset.dupDelNew, 10);
      const dup = batchJob.duplicates[idx];
      try {
        await deleteRecipe(dup.newRecipe.id);
        removeDupCard(section, idx);
      } catch (err) {
        showToast(`Fehler: ${err.message}`, 'error');
      }
      return;
    }
  });
}

function removeDupCard(section, idx) {
  const card = section.querySelector(`[data-dup-id="${idx}"]`);
  if (card) card.remove();
  if (!section.querySelector('.dup-card')) {
    section.innerHTML += `<p class="dup-section__done">${t('import.dupAllResolved')}</p>`;
  }
}

function esc(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
