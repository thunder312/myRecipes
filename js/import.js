import { analyzeRecipeText, analyzeRecipeImages, analyzeRecipeImage, validateRecipeResults } from './api.js';
import { fetchImageByUrl } from './db.js';

const MAX_IMAGE_BYTES = 4.5 * 1024 * 1024; // stay well under API's 5 MB limit
const MAX_PDF_IMAGE_PAGES = 20;
const MAX_DISPLAY_PX = 1200; // max width/height for stored recipe image

// Text-PDFs mit vielen Seiten (Kochbücher) werden abschnittsweise analysiert,
// damit die KI-Antwort nicht an max_tokens scheitert.
const PDF_CHUNK_PAGES = 4;       // Seiten pro API-Aufruf
const PDF_CHUNK_OVERLAP = 1;     // Überlappung, damit Rezepte über Seitengrenzen vollständig in einem Abschnitt liegen
const PDF_MIN_PAGE_WORDS = 30;   // Seiten mit weniger Wörtern (Deckblatt, Kategorie-Trenner) werden übersprungen
const PDF_CHUNK_RETRIES = 4;     // Wiederholungen je Abschnitt bei Fehlern
const RATE_LIMIT_PAUSE_MS = 60_000;   // Standard-Pause bei Rate-Limit ohne retry-after-Header
const OVERLOAD_PAUSE_MS = 20_000;     // Basis-Pause bei überlasteter API (wächst je Versuch)
const DUPLICATE_MIN_INGREDIENTS = 5; // darunter (z.B. 3-Zutaten-Gerichte) ist Zutaten-Gleichheit kein verlässliches Duplikat-Merkmal: nur Titel zählt
const DUPLICATE_INGREDIENT_SIMILARITY = 0.8; // Zutaten-Übereinstimmung (Jaccard) ab der ein Rezept als doppelt gilt; echte Dubletten ~1,0, verschiedene Rezepte bisher max. 0,62

const SEARCH_RESULT_SKIP_PATHS = /\/(suche|search|kategorie|category|categories|tag|tags|login|register|account|profil|profile|user|newsletter|shop|forum|video|videos|autor|author)\b/i;

/**
 * Fetches a search-results page and returns up to `max` recipe links with titles.
 * Returns [{ url, title }] – filtered to same-domain recipe pages (not nav/categories).
 */
export async function extractSearchResults(searchUrl, max = 5) {
  let html;
  try {
    const resp = await fetch(`/api/fetch-url?url=${encodeURIComponent(searchUrl)}`);
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${resp.status}`);
    }
    html = await resp.text();
  } catch (err) {
    throw new Error(`Suchergebnisse konnten nicht geladen werden: ${err.message}`);
  }

  const doc = new DOMParser().parseFromString(html, 'text/html');
  const base = new URL(searchUrl);
  const seen = new Set();
  const results = [];

  for (const a of doc.querySelectorAll('a[href]')) {
    if (results.length >= max) break;

    let href;
    try { href = new URL(a.getAttribute('href'), base).href; } catch { continue; }

    const key = href.split('#')[0];
    if (seen.has(key)) continue;
    seen.add(key);

    const url = new URL(href);
    if (url.hostname !== base.hostname) continue;
    if (url.pathname === '/' || url.pathname === base.pathname) continue;
    if (SEARCH_RESULT_SKIP_PATHS.test(url.pathname)) continue;

    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length < 2) continue;

    const title = a.textContent.trim().replace(/\s+/g, ' ');
    if (title.length < 5) continue; // skip icon-only / empty links

    results.push({ url: key, title });
  }

  if (results.length === 0) throw new Error('Kein Rezept in den Suchergebnissen gefunden.');
  return results;
}

export async function processURL(url, { multiHint = false } = {}) {
  let html;
  try {
    const resp = await fetch(`/api/fetch-url?url=${encodeURIComponent(url)}`);
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${resp.status}`);
    }
    html = await resp.text();
  } catch (err) {
    throw new Error(`URL konnte nicht geladen werden: ${err.message}`);
  }

  const doc = new DOMParser().parseFromString(html, 'text/html');
  const imageUrl = extractRecipeImageUrl(doc, url);

  // Try JSON-LD structured data first (schema.org/Recipe – used by most modern recipe sites)
  if (!multiHint) {
    const jsonLdText = extractJsonLdAsText(doc);
    if (jsonLdText) {
      const results = await analyzeRecipeText(jsonLdText, { multiHint: false });
      const tagged = tagResults(results, 'url', url);
      if (imageUrl) await attachImageFromUrl(tagged, imageUrl);
      return applyFilter(tagged);
    }
  }

  // Fallback: plain text from full page
  const text = doc.body.innerText || doc.body.textContent || '';
  if (text.trim().length < 50) {
    throw new Error('Zu wenig Text auf der Seite gefunden. Bitte kopiere den Rezepttext manuell.');
  }

  const results = await analyzeRecipeText(text, { multiHint });
  const tagged = tagResults(results, 'url', url);
  if (imageUrl) await attachImageFromUrl(tagged, imageUrl);
  return applyFilter(tagged);
}

/**
 * Extracts the best recipe image URL from a parsed HTML document.
 * Priority: JSON-LD image → og:image → twitter:image
 */
function extractRecipeImageUrl(doc, baseUrl) {
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(script.textContent);
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        const candidates = item['@graph'] ? [...item['@graph'], item] : [item];
        for (const c of candidates) {
          const types = Array.isArray(c['@type']) ? c['@type'] : [c['@type']];
          if (types.includes('Recipe') && c.image) {
            const raw = Array.isArray(c.image)
              ? (typeof c.image[0] === 'string' ? c.image[0] : c.image[0]?.url)
              : (typeof c.image === 'string' ? c.image : c.image?.url);
            if (raw) return resolveUrl(raw, baseUrl);
          }
        }
      }
    } catch { /* skip */ }
  }

  const ogImg = doc.querySelector('meta[property="og:image"]');
  if (ogImg?.getAttribute('content')) return resolveUrl(ogImg.getAttribute('content'), baseUrl);

  const twImg = doc.querySelector('meta[name="twitter:image"]');
  if (twImg?.getAttribute('content')) return resolveUrl(twImg.getAttribute('content'), baseUrl);

  return null;
}

function resolveUrl(url, base) {
  try { return new URL(url, base).href; } catch { return null; }
}

async function attachImageFromUrl(results, imageUrl) {
  try {
    const { imageBlob, imageMimeType } = await fetchImageByUrl(imageUrl);
    const displayImg = await compressForDisplay(imageBlob, imageMimeType);
    tagImageData(results, displayImg.base64, displayImg.mimeType);
  } catch { /* silently skip if image can't be loaded */ }
}

/** Parst eine ISO-8601-Dauer (PT1H30M) und gibt Minuten zurück. */
function parseIsoDuration(iso) {
  if (!iso) return 0;
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?/);
  if (!m) return 0;
  return parseInt(m[1] || 0) * 60 + parseInt(m[2] || 0);
}

/**
 * Sucht in allen JSON-LD-Blöcken nach einem schema.org/Recipe-Objekt und
 * formatiert es als lesbaren Text für die KI-Analyse.
 * Gibt null zurück, wenn kein Rezept gefunden wurde.
 */
function extractJsonLdAsText(doc) {
  const scripts = doc.querySelectorAll('script[type="application/ld+json"]');
  for (const script of scripts) {
    try {
      const data = JSON.parse(script.textContent);
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        const candidates = item['@graph'] ? [...item['@graph'], item] : [item];
        for (const candidate of candidates) {
          const types = Array.isArray(candidate['@type']) ? candidate['@type'] : [candidate['@type']];
          if (types.includes('Recipe')) {
            let text = formatLdJsonAsText(candidate);
            // Notizen stehen oft nur im HTML (z.B. WPRM-Plugin), nicht im JSON-LD
            const htmlNotes = extractHtmlNotes(doc);
            if (htmlNotes) text += `\n\nNotizen:\n${htmlNotes}`;
            return text;
          }
        }
      }
    } catch { /* ungültiges JSON-LD */ }
  }
  return null;
}

/**
 * Extrahiert Notizen/Tipps aus bekannten Rezept-Plugin-HTML-Strukturen.
 * Unterstützt: WP Recipe Maker (wprm), Tasty Recipes, Mediavine.
 */
function extractHtmlNotes(doc) {
  const selectors = [
    '.wprm-recipe-notes',
    '.tasty-recipes-notes',
    '.mv-recipe-notes',
    '.recipe-card-notes',
  ];
  for (const sel of selectors) {
    const el = doc.querySelector(sel);
    if (el) {
      const text = el.innerText || el.textContent || '';
      const cleaned = text.trim().replace(/\s{3,}/g, '\n').trim();
      if (cleaned.length > 5) return cleaned;
    }
  }
  return null;
}

/** Wandelt ein schema.org/Recipe-Objekt in strukturierten Text um. */
function formatLdJsonAsText(ld) {
  const lines = [];

  if (ld.name) lines.push(`Titel: ${ld.name}`);
  if (ld.description) lines.push(`Beschreibung: ${ld.description}`);

  // Zeiten einzeln ausgeben – die KI summiert sie laut Prompt
  const prep = parseIsoDuration(ld.prepTime);
  const cook = parseIsoDuration(ld.cookTime);
  const total = parseIsoDuration(ld.totalTime);
  if (prep)  lines.push(`Arbeitszeit (aktive Vorbereitungszeit): ${prep} Minuten`);
  if (cook)  lines.push(`Koch-/Backzeit: ${cook} Minuten`);
  if (total) lines.push(`Gesamtzeit: ${total} Minuten`);

  const yield_ = ld.recipeYield;
  if (yield_) lines.push(`Portionen: ${Array.isArray(yield_) ? yield_[0] : yield_}`);
  if (ld.recipeCuisine) lines.push(`Küche: ${Array.isArray(ld.recipeCuisine) ? ld.recipeCuisine[0] : ld.recipeCuisine}`);
  if (ld.recipeCategory) lines.push(`Kategorie: ${Array.isArray(ld.recipeCategory) ? ld.recipeCategory[0] : ld.recipeCategory}`);

  if (ld.recipeIngredient?.length > 0) {
    lines.push('');
    lines.push('Zutaten:');
    ld.recipeIngredient.forEach(ing => lines.push(`- ${ing}`));
  }

  const instructions = ld.recipeInstructions;
  if (instructions) {
    lines.push('');
    lines.push('Anleitung:');
    const steps = Array.isArray(instructions) ? instructions : [instructions];
    let stepIndex = 1;
    for (const step of steps) {
      if (typeof step === 'string') {
        lines.push(`${stepIndex++}. ${step}`);
      } else if (step['@type'] === 'HowToSection') {
        if (step.name) lines.push(`\n${step.name}:`);
        const sectionSteps = Array.isArray(step.itemListElement) ? step.itemListElement : [];
        sectionSteps.forEach(s => {
          const t = typeof s === 'string' ? s : (s.text || '');
          lines.push(`${stepIndex++}. ${t}`);
        });
      } else {
        lines.push(`${stepIndex++}. ${step.text || ''}`);
      }
    }
  }

  // Notizen – verschiedene Plugin-Felder prüfen (WPRM, Tasty, etc.)
  const noteValue = ld.notes || ld.note || ld['wprm:notes'];
  if (noteValue) {
    lines.push('');
    lines.push('Notizen:');
    const noteText = Array.isArray(noteValue)
      ? noteValue.map(n => typeof n === 'string' ? n : (n.text || '')).join('\n')
      : String(noteValue);
    lines.push(noteText);
  }

  return lines.join('\n');
}

// --- Fortsetzen nach Abbruch (Checkpoints) ---
// Pro PDF (Name + Größe) wird nach jedem Abschnitt festgehalten, welche Abschnitte fertig sind
// und welche Titel/Zutaten schon gespeichert wurden (für die Duplikaterkennung an Überlappungsseiten).
// Nach einem Abbruch (Neuladen, Fehler, Abbrechen) kann dieselbe Datei ab dem Rest fortgesetzt werden.
const RESUME_KEY = 'myRecipes_importResume';
const RESUME_MAX_ENTRIES = 20;

function resumeKey(file) { return `${file.name}|${file.size}`; }

function loadResumeStore() {
  try { return JSON.parse(localStorage.getItem(RESUME_KEY) || '{}'); }
  catch { return {}; }
}

function saveResumeStore(store) {
  try {
    const entries = Object.entries(store).sort((a, b) => (b[1].updated || 0) - (a[1].updated || 0)).slice(0, RESUME_MAX_ENTRIES);
    localStorage.setItem(RESUME_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* localStorage nicht verfügbar oder voll – Fortsetzen ist optional */ }
}

/** Gespeicherter Stand eines abgebrochenen Laufs für diese Datei oder null. */
export function getImportCheckpoint(file) {
  const cp = loadResumeStore()[resumeKey(file)];
  return cp && cp.version === 1 ? cp : null;
}

export function clearImportCheckpoint(file) {
  const store = loadResumeStore();
  delete store[resumeKey(file)];
  saveResumeStore(store);
}

function writeImportCheckpoint(file, state) {
  const store = loadResumeStore();
  store[resumeKey(file)] = { ...state, version: 1, updated: Date.now() };
  saveResumeStore(store);
}

/**
 * Analysiert eine PDF-Datei.
 * Optionale Callbacks für lange Text-PDFs (abschnittsweise Analyse):
 *   onProgress({ index, total, label, found })  – vor jedem Abschnitt
 *   onChunkRecipes(recipes)                      – nach jedem Abschnitt mit den neuen (gefilterten) Rezepten;
 *                                                  der Aufrufer speichert sie sofort. Das Ergebnis enthält dann
 *                                                  nur noch die bereits übergebenen Rezepte (_streamed = true).
 *   onChunkError(label, err)                     – wenn ein Abschnitt endgültig fehlschlägt
 *   onChunkRetry({ label, err, attempt, pauseMs }) – vor einer Wiederholung (inkl. Wartezeit)
 *   isCancelled()                                – wird zwischen den Abschnitten geprüft
 *   resume                                       – true: an einem gespeicherten Checkpoint dieser Datei
 *                                                  fortsetzen (nur offene Abschnitte); false: Checkpoint verwerfen
 */
export async function processPDF(file, { multiHint = false, onProgress, onChunkRecipes, onChunkError, onChunkRetry, isCancelled, resume = false } = {}) {
  const pdfjsLib = await import('pdfjs-dist');
  const pdfjsVersion = pdfjsLib.version;
  pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${pdfjsVersion}/pdf.worker.min.mjs`;

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;

  const pageTexts = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    pageTexts.push(extractTextWithLineBreaks(content.items));
  }
  const fullText = pageTexts.join('\n') + '\n';

  // Use word count to detect image-based PDFs. Modern scan apps (Adobe Scan,
  // Microsoft Lens etc.) often add a garbled OCR layer that exceeds the old
  // 20-char threshold but is not real recipe text. Require at least 50 real
  // words before trusting the text layer.
  const wordCount = fullText.trim().split(/\s+/).filter(w => w.length > 1).length;
  if (wordCount < 50) {
    // Image-based PDF (or garbled OCR layer): render all pages as images
    const pageCount = Math.min(pdf.numPages, MAX_PDF_IMAGE_PAGES);
    const images = [];
    let firstDisplayImg = null;

    for (let i = 1; i <= pageCount; i++) {
      const page = await pdf.getPage(i);
      const raw = await renderPageToBase64(page);
      if (i === 1) firstDisplayImg = await compressForDisplay(raw, 'image/jpeg');
      const base64 = await enhanceForHandwriting(raw, 'image/jpeg');
      images.push({ base64, mediaType: 'image/jpeg' });
    }

    const results = await analyzeRecipeImages(images, { multiHint: multiHint || pageCount > 1 });
    const tagged = tagResults(results, 'pdf', file.name);
    if (firstDisplayImg) tagImageData(tagged, firstDisplayImg.base64, firstDisplayImg.mimeType);
    return applyFilter(tagged);
  }

  // Kurze PDFs (bis zu einem Abschnitt): wie bisher in einem Aufruf
  if (pdf.numPages <= PDF_CHUNK_PAGES) {
    const results = await analyzeRecipeText(fullText, { multiHint });
    const filtered = applyFilter(tagResults(results, 'pdf', file.name));
    const shortPages = pageTexts.map((text, idx) => ({ num: idx + 1, text }));
    await attachPdfImages(pdfjsLib, pdf, filtered, shortPages);
    return filtered;
  }

  // Lange PDFs: Seiten ohne nennenswerten Text überspringen, Rest in Abschnitten analysieren
  const pages = pageTexts
    .map((text, idx) => ({ num: idx + 1, text, words: countWords(text) }))
    .filter(p => p.words >= PDF_MIN_PAGE_WORDS);
  const skippedPages = pdf.numPages - pages.length;
  if (skippedPages > 0) console.log(`[PDF] ${skippedPages} Seite(n) ohne Rezepttext übersprungen`);
  if (pages.length === 0) return applyFilter([]);

  const chunks = buildPageChunks(pages);
  const all = [];
  const streamed = [];
  const warnings = [];
  const skippedDuplicates = [];
  let filteredCount = 0;

  // Fortsetzen: Stand des letzten Laufs übernehmen, sofern er zu dieser Abschnittsaufteilung passt
  const streaming = typeof onChunkRecipes === 'function';
  let state = { totalChunks: chunks.length, nextChunk: 0, failed: [], seenTitles: [], seenIngredients: [], seenPages: [], savedCount: 0 };
  let resumed = false;
  if (streaming) {
    const existing = getImportCheckpoint(file);
    if (existing && resume && existing.totalChunks === chunks.length) {
      state = { ...state, ...existing };
      resumed = true;
    } else if (existing) {
      clearImportCheckpoint(file); // bewusst neu gestartet oder Aufteilung hat sich geändert
    }
  }
  const seenTitles = new Set(state.seenTitles);
  const seenIngredients = state.seenIngredients.map(a => new Set(a));
  // Startseite je gemerktem Rezept (parallel zu seenIngredients); fehlt sie (alter Checkpoint) → null = kein Inhalts-Vergleich
  const seenPages = state.seenIngredients.map((_, i) => pageNumber(state.seenPages?.[i]));
  const order = [...state.failed];
  for (let c = state.nextChunk; c < chunks.length; c++) order.push(c);
  if (resumed) console.log(`[PDF] Fortsetzen: ${order.length} von ${chunks.length} Abschnitten offen`);

  const persist = () => {
    if (!streaming) return;
    writeImportCheckpoint(file, {
      ...state,
      seenTitles: [...seenTitles],
      seenIngredients: seenIngredients.map(set => [...set]),
      seenPages,
    });
  };

  let cancelled = false;
  // Fehlgeschlagene Abschnitte kommen einmal ans Ende der Warteschlange (zweiter Versuch), bevor sie als Fehler gelten
  const queue = [...order];
  const retried = new Set();
  for (let qi = 0; qi < queue.length; qi++) {
    const c = queue[qi];
    if (isCancelled?.()) { cancelled = true; break; }
    const chunk = chunks[c];
    const label = pageRangeLabel(chunk);
    const text = chunk.map(p => `--- Seite ${p.num} ---\n${p.text}`).join('\n\n');
    onProgress?.({ index: c + 1, total: chunks.length, label, found: state.savedCount, resumed });
    try {
      const part = await analyzeChunkWithRetry(text, label, onChunkRetry);
      if (!streaming) {
        all.push(...part);
        continue;
      }
      // Sofort speichern: durch die Überlappung doppelt erkannte Rezepte (gleicher Titel) auslassen
      const fresh = [];
      for (const r of part) {
        const key = normalizeTitle(r.title);
        if (key && seenTitles.has(key)) continue;
        // Gleiche Zutaten unter anderem Titel: dasselbe Rezept (z.B. abgeschnittene Überlappungsseite)
        const keys = ingredientKeys(r);
        const startPage = pageNumber(r.startPage);
        if (seenIngredients.some((k, i) => isContentDuplicate(k, keys, seenPages[i], startPage))) {
          console.log(`[PDF] ${label}: „${r.title}" ist inhaltlich ein Duplikat – ausgelassen`);
          skippedDuplicates.push(r.title);
          continue;
        }
        if (key) seenTitles.add(key);
        if (keys.size > 0) { seenIngredients.push(keys); seenPages.push(startPage); }
        fresh.push(r);
      }
      const valid = applyFilter(tagResults(fresh, 'pdf', file.name));
      filteredCount += valid._filtered || 0;
      if (valid.length > 0) {
        await attachPdfImages(pdfjsLib, pdf, valid, chunk);
        await onChunkRecipes(valid);
        streamed.push(...valid);
      }
      // Abschnitt fertig: Checkpoint fortschreiben (erst NACH dem Speichern der Rezepte)
      state.failed = state.failed.filter(i => i !== c);
      state.nextChunk = Math.max(state.nextChunk, c + 1);
      state.savedCount += valid.length;
      persist();
    } catch (err) {
      console.error(`[PDF] Abschnitt ${label} fehlgeschlagen:`, err);
      // Bei Abbruch-würdigen Fehlern (kein Key, kein Guthaben) nicht weitermachen; Checkpoint bleibt stehen
      if (err.status === 401 || err.isHtml) {
        err.message = `${err.message}${err.detail ? ` [${err.detail}]` : ''} – abgebrochen bei ${label}, ${state.savedCount} Rezepte bereits gespeichert`;
        throw err;
      }
      if (!retried.has(c)) {
        retried.add(c);
        queue.push(c);
        console.log(`[PDF] Abschnitt ${label}: zweiter Versuch am Ende`);
        continue;
      }
      warnings.push(label);
      if (streaming) {
        if (!state.failed.includes(c)) state.failed.push(c);
        state.nextChunk = Math.max(state.nextChunk, c + 1);
        persist();
      }
      onChunkError?.(label, err);
    }
  }
  if (streamed.length === 0 && all.length === 0 && order.length > 0 && warnings.length === order.length) {
    throw new Error(`Alle Abschnitte fehlgeschlagen (${warnings.join(', ')})`);
  }

  if (streaming) {
    // Komplett durch und nichts offen: Checkpoint nicht mehr nötig. Sonst bleibt er für „Fortsetzen" stehen.
    if (!cancelled && state.failed.length === 0 && state.nextChunk >= chunks.length) clearImportCheckpoint(file);
    streamed._filtered = filteredCount;
    streamed._warnings = warnings;
    streamed._skippedDuplicates = skippedDuplicates;
    streamed._streamed = true;
    streamed._resumed = resumed;
    return streamed;
  }
  const deduped = dedupeRecipes(all);
  const filtered = applyFilter(tagResults(deduped, 'pdf', file.name));
  await attachPdfImages(pdfjsLib, pdf, filtered, pages);
  filtered._warnings = warnings;
  return filtered;
}

// --- Titelbild aus dem PDF ---
// Rezeptbücher betten ihre Fotos meist als Bild-Objekte auf der Seite ein, auf der das Rezept beginnt.
// Wir nehmen dort das größte Foto (ohne Seitenhintergründe und kleine Deko-Bilder).
const PDF_IMAGE_MIN_SIDE = 400;      // px: kleinere Bilder sind Icons/Deko
const PDF_IMAGE_MIN_AREA = 250000;   // px²
const PDF_IMAGE_FULLPAGE_TOLERANCE = 0.04; // Seitenverhältnis wie die Seite = Hintergrund/Cover, kein Foto

function getPdfObject(store, id, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    try { store.get(id, (obj) => { clearTimeout(timer); resolve(obj || null); }); }
    catch { clearTimeout(timer); resolve(null); }
  });
}

/**
 * Liefert das größte Foto einer PDF-Seite als { width, height, bitmap | rgba } oder null.
 * Reine Datenfunktion (ohne Canvas), damit sie auch außerhalb des Browsers testbar ist.
 */
export async function extractLargestPageImage(pdfjsLib, pdf, pageNum) {
  const page = await pdf.getPage(pageNum);
  const [x0, y0, x1, y1] = page.view;
  const pageAspect = (x1 - x0) / (y1 - y0);
  const ops = await page.getOperatorList();
  let best = null;
  for (let i = 0; i < ops.fnArray.length; i++) {
    if (ops.fnArray[i] !== pdfjsLib.OPS.paintImageXObject) continue;
    const id = ops.argsArray[i][0];
    const obj = await getPdfObject(id.startsWith('g_') ? page.commonObjs : page.objs, id);
    if (!obj || !obj.width || !obj.height) continue;
    const { width, height } = obj;
    if (Math.min(width, height) < PDF_IMAGE_MIN_SIDE || width * height < PDF_IMAGE_MIN_AREA) continue;
    if (Math.abs(width / height - pageAspect) / pageAspect < PDF_IMAGE_FULLPAGE_TOLERANCE) continue;
    if (best && best.width * best.height >= width * height) continue;
    if (obj.bitmap) { best = { width, height, bitmap: obj.bitmap }; continue; }
    if (!obj.data) continue;
    // pdf.js: kind 2 = RGB (3 Byte/Pixel), kind 3 = RGBA; 1-Bit-Masken sind keine Fotos
    let rgba;
    if (obj.kind === 3) rgba = new Uint8ClampedArray(obj.data);
    else if (obj.kind === 2) {
      rgba = new Uint8ClampedArray(width * height * 4);
      for (let p = 0, q = 0; p < width * height * 3; p += 3, q += 4) {
        rgba[q] = obj.data[p]; rgba[q + 1] = obj.data[p + 1]; rgba[q + 2] = obj.data[p + 2]; rgba[q + 3] = 255;
      }
    } else continue;
    best = { width, height, rgba };
  }
  return best;
}

/** Zeichnet ein extrahiertes Seitenbild auf ein Canvas (max. MAX_DISPLAY_PX) und gibt { base64, mimeType } zurück. */
function pageImageToDisplayJpeg(img) {
  const scale = Math.min(1, MAX_DISPLAY_PX / Math.max(img.width, img.height));
  const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
  if (img.bitmap) {
    ctx.drawImage(img.bitmap, 0, 0, w, h);
  } else {
    const full = document.createElement('canvas');
    full.width = img.width; full.height = img.height;
    full.getContext('2d').putImageData(new ImageData(img.rgba, img.width, img.height), 0, 0);
    ctx.drawImage(full, 0, 0, w, h);
  }
  return { base64: canvas.toDataURL('image/jpeg', 0.82).split(',')[1], mimeType: 'image/jpeg' };
}

/**
 * Hängt jedem Rezept das Foto seiner Startseite an (r._imageBlob). Fehler sind nie fatal.
 * pages: [{ num, text }] – Seiten, in denen die Rezepte gesucht werden.
 * Die Startseite kommt aus r.startPage (KI), sonst aus dem Titel im Seitentext.
 */
async function attachPdfImages(pdfjsLib, pdf, recipes, pages) {
  for (const r of recipes) {
    const claimed = Number(r.startPage);
    delete r.startPage;
    try {
      let page = Number.isInteger(claimed) ? pages.find(p => p.num === claimed) : null;
      if (!page) {
        const key = normalizeTitle(r.title);
        if (key) page = pages.find(p => normalizeTitle(p.text).includes(key));
      }
      if (!page) continue;
      const img = await extractLargestPageImage(pdfjsLib, pdf, page.num);
      if (!img) continue;
      const display = pageImageToDisplayJpeg(img);
      r._imageBlob = display.base64;
      r._imageMimeType = display.mimeType;
    } catch (err) {
      console.warn(`[PDF] Bild für „${r.title}" nicht extrahierbar:`, err);
    }
  }
}

function countWords(text) {
  return (text || '').trim().split(/\s+/).filter(w => w.length > 1).length;
}

/** Teilt die Seiten in überlappende Abschnitte (Größe PDF_CHUNK_PAGES, Überlappung PDF_CHUNK_OVERLAP). */
function buildPageChunks(pages) {
  const step = Math.max(1, PDF_CHUNK_PAGES - PDF_CHUNK_OVERLAP);
  const chunks = [];
  for (let i = 0; i < pages.length; i += step) {
    chunks.push(pages.slice(i, i + PDF_CHUNK_PAGES));
    if (i + PDF_CHUNK_PAGES >= pages.length) break;
  }
  return chunks;
}

function pageRangeLabel(chunk) {
  const first = chunk[0].num;
  const last = chunk[chunk.length - 1].num;
  return first === last ? `Seite ${first}` : `Seiten ${first}–${last}`;
}

/** Analysiert einen Abschnitt; wiederholt bei Fehlern, wartet bei Rate-Limit bzw. überlasteter API. */
async function analyzeChunkWithRetry(text, label, onRetry) {
  let lastErr;
  for (let attempt = 0; attempt <= PDF_CHUNK_RETRIES; attempt++) {
    try {
      return await analyzeRecipeText(text, { multiHint: true });
    } catch (err) {
      lastErr = err;
      // Ungültiger Key bzw. leeres Guthaben: Wiederholen hilft nicht
      if (err.status === 401 || err.isHtml) throw err;
      if (attempt === PDF_CHUNK_RETRIES) break;
      const transient = err.isRateLimit === true || err.status === 429 || err.status === 529;
      let pause = 0;
      if (transient) {
        pause = err.retryAfterMs
          ?? (err.status === 529 ? OVERLOAD_PAUSE_MS * (attempt + 1) : RATE_LIMIT_PAUSE_MS);
      }
      console.warn(`[PDF] ${label}: Versuch ${attempt + 1} fehlgeschlagen (${err.detail || err.message}) – wiederhole${pause ? ` in ${Math.round(pause / 1000)}s` : ''}`);
      onRetry?.({ label, err, attempt: attempt + 1, pauseMs: pause });
      if (pause) await new Promise(r => setTimeout(r, pause));
    }
  }
  throw lastErr;
}

function ingredientKeys(r) {
  return new Set((r.ingredients || []).map(i => normalizeTitle(String(i))).filter(Boolean));
}

/** Anteil gemeinsamer Zutaten (Jaccard) zweier Rezepte. */
function pageNumber(v) {
  if (Number.isInteger(v)) return v;
  return typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : null;
}

/**
 * Gleiches Rezept unter anderem Titel? Nur wenn die Zutaten fast identisch sind UND die Startseiten
 * höchstens eine Seite auseinanderliegen (Überlappungs-Fragment desselben Rezepts). Verschiedene Gerichte
 * mit fast gleichen Zutaten (Linseneintopf / Erbsensuppe) liegen auf verschiedenen Seiten und zählen nicht.
 */
function isContentDuplicate(a, b, pageA, pageB) {
  if (pageA === null || pageB === null || pageA === undefined || pageB === undefined) return false;
  return Math.abs(pageA - pageB) <= 1
    && a.size >= DUPLICATE_MIN_INGREDIENTS && b.size >= DUPLICATE_MIN_INGREDIENTS
    && ingredientSimilarity(a, b) >= DUPLICATE_INGREDIENT_SIMILARITY;
}

function ingredientSimilarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const k of a) if (b.has(k)) shared++;
  return shared / (a.size + b.size - shared);
}

function normalizeTitle(title) {
  return (title || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
}

function recipeCompleteness(r) {
  return (r.recipeText?.length || 0) + (r.ingredients?.length || 0) * 40;
}

/** Entfernt durch die Abschnitts-Überlappung doppelt erkannte Rezepte (behält die vollständigere Variante). */
function dedupeRecipes(recipes) {
  const byTitle = new Map();
  const order = [];
  for (const r of recipes) {
    const key = normalizeTitle(r.title);
    if (!key) { order.push(r); continue; }
    let existing = byTitle.get(key);
    if (!existing) {
      // gleiche Zutaten unter anderem Titel gelten ebenfalls als dasselbe Rezept
      const keys = ingredientKeys(r);
      existing = order.find(o => isContentDuplicate(ingredientKeys(o), keys, pageNumber(o.startPage), pageNumber(r.startPage)));
      if (existing) {
        if (recipeCompleteness(r) > recipeCompleteness(existing)) order[order.indexOf(existing)] = r;
        continue;
      }
    }
    if (!existing) {
      byTitle.set(key, r);
      order.push(r);
    } else if (recipeCompleteness(r) > recipeCompleteness(existing)) {
      order[order.indexOf(existing)] = r;
      byTitle.set(key, r);
    }
  }
  return order;
}

export async function processImage(file, { multiHint = false } = {}) {
  let base64 = await fileToBase64(file);
  let mediaType = detectMediaType(base64) || file.type || 'image/jpeg';
  const byteSize = Math.ceil(base64.length * 3 / 4);

  if (byteSize > MAX_IMAGE_BYTES) {
    const img = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    canvas.getContext('2d').drawImage(img, 0, 0);

    let quality = 0.85;
    while (quality >= 0.4) {
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      base64 = dataUrl.split(',')[1];
      if (Math.ceil(base64.length * 3 / 4) <= MAX_IMAGE_BYTES) break;
      quality -= 0.15;
    }
    mediaType = 'image/jpeg';
  }

  // Capture display image before handwriting enhancement
  const displayImg = await compressForDisplay(base64, mediaType);

  base64 = await enhanceForHandwriting(base64, mediaType);
  mediaType = 'image/jpeg';

  const results = await analyzeRecipeImage(base64, mediaType, { multiHint });
  return applyFilter(tagImageData(tagResults(results, 'image', file.name), displayImg.base64, displayImg.mimeType));
}

export async function processImages(files, { multiHint = false } = {}) {
  const images = [];
  const displayImages = [];

  for (let fi = 0; fi < files.length; fi++) {
    const file = files[fi];
    let base64 = await fileToBase64(file);
    let mediaType = detectMediaType(base64) || file.type || 'image/jpeg';
    const byteSize = Math.ceil(base64.length * 3 / 4);

    if (byteSize > MAX_IMAGE_BYTES) {
      const img = await createImageBitmap(file);
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      canvas.getContext('2d').drawImage(img, 0, 0);

      let quality = 0.85;
      while (quality >= 0.4) {
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        base64 = dataUrl.split(',')[1];
        if (Math.ceil(base64.length * 3 / 4) <= MAX_IMAGE_BYTES) break;
        quality -= 0.15;
      }
      mediaType = 'image/jpeg';
    }

    // Capture display version of every file (before handwriting enhancement)
    const displayImg = await compressForDisplay(base64, mediaType);
    displayImages.push(displayImg);

    base64 = await enhanceForHandwriting(base64, mediaType);
    images.push({ base64, mediaType: 'image/jpeg' });
  }

  const results = await analyzeRecipeImages(images, { multiHint: multiHint || files.length > 1 });
  const tagged = tagResults(results, 'image', files.map(f => f.name).join(', '));
  // First image as primary display, all images stored for gallery
  if (displayImages.length > 0) {
    tagImageData(tagged, displayImages[0].base64, displayImages[0].mimeType);
    if (displayImages.length > 1) {
      for (const r of tagged) {
        r._allImages = displayImages.map((d, i) => ({ blob: d.base64, mimeType: d.mimeType, isDefault: i === 0 }));
      }
    }
  }
  return applyFilter(tagged);
}

export async function processText(text, { multiHint = false } = {}) {
  const results = await analyzeRecipeText(text, { multiHint });
  return applyFilter(tagResults(results, 'text', 'Manueller Text'));
}

/**
 * Setzt sourceType und sourceRef auf jedes Ergebnis im Array.
 */
function tagResults(results, sourceType, sourceRef) {
  for (const r of results) {
    r.sourceType = sourceType;
    r.sourceRef = sourceRef;
  }
  return results;
}

/**
 * Speichert ein Bild (base64) für die Anzeige auf jedem Ergebnis.
 */
function tagImageData(results, imageBlob, imageMimeType) {
  for (const r of results) {
    r._imageBlob = imageBlob;
    r._imageMimeType = imageMimeType;
  }
  return results;
}

/**
 * Komprimiert ein Bild auf MAX_DISPLAY_PX für die Anzeige (kein Handschrift-Enhance).
 * Gibt { base64, mimeType } zurück.
 */
async function compressForDisplay(base64, mediaType) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_DISPLAY_PX / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      resolve({ base64: dataUrl.split(',')[1], mimeType: 'image/jpeg' });
    };
    img.onerror = () => resolve({ base64, mimeType: mediaType });
    img.src = `data:${mediaType};base64,${base64}`;
  });
}

/**
 * Wendet den Qualitätsfilter an und hängt die Anzahl gefilterter Rezepte an.
 * Gibt das Array zurück mit ._filtered Property.
 */
function applyFilter(results) {
  const { valid, filtered } = validateRecipeResults(results);
  valid._filtered = filtered;
  return valid;
}

/**
 * Erkennt den tatsächlichen Bildtyp anhand der Magic Bytes im Base64-String.
 */
function detectMediaType(base64) {
  const prefix = base64.slice(0, 16);
  if (prefix.startsWith('/9j/'))           return 'image/jpeg';
  if (prefix.startsWith('iVBORw'))         return 'image/png';
  if (prefix.startsWith('R0lGOD'))         return 'image/gif';
  if (prefix.startsWith('UklGR'))          return 'image/webp';
  if (prefix.startsWith('Qk'))             return 'image/bmp';
  return null;
}

async function renderPageToBase64(page) {
  let scale = 2;
  let quality = 0.85;

  while (scale >= 1) {
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport }).promise;

    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const base64 = dataUrl.split(',')[1];
    const byteSize = Math.ceil(base64.length * 3 / 4);

    if (byteSize <= MAX_IMAGE_BYTES) return base64;

    if (quality > 0.5) {
      quality -= 0.15;
    } else {
      scale -= 0.5;
      quality = 0.85;
    }
  }

  const viewport = page.getViewport({ scale: 1 });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas.toDataURL('image/jpeg', 0.4).split(',')[1];
}

/**
 * Verbessert die Lesbarkeit von handgeschriebenem Text durch Kontrast- und
 * Helligkeitsanpassung. Gibt base64-JPEG zurück.
 */
async function enhanceForHandwriting(base64, mediaType) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      ctx.filter = 'contrast(200%) brightness(115%) saturate(0%)';
      ctx.drawImage(img, 0, 0);
      resolve(canvas.toDataURL('image/jpeg', 0.92).split(',')[1]);
    };
    img.src = `data:${mediaType};base64,${base64}`;
  });
}

/**
 * Rekonstruiert Zeilenumbrüche aus pdfjs-Textelementen anhand der Y-Position.
 * Elemente mit deutlich veränderter Y-Koordinate bekommen einen Zeilenumbruch vorangestellt.
 */
function extractTextWithLineBreaks(items) {
  if (!items || items.length === 0) return '';
  const LINE_THRESHOLD = 2; // mm – Y-Abstand gilt als neue Zeile
  let result = '';
  let lastY = null;
  for (const item of items) {
    if (!item.str) continue;
    const y = item.transform ? item.transform[5] : null;
    if (lastY !== null && y !== null && Math.abs(y - lastY) > LINE_THRESHOLD) {
      result += '\n';
    } else if (result && !result.endsWith('\n') && !result.endsWith(' ')) {
      result += ' ';
    }
    result += item.str;
    if (y !== null) lastY = y;
  }
  return result;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      resolve(dataUrl.split(',')[1]);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}
