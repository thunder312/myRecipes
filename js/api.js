import { getSetting } from './db.js';
import { t, getLanguage } from './i18n.js';
import { logApiCall, readDiagnosticHeaders, describeApiEntry } from './api-log.js';

const API_URL = 'https://api.anthropic.com/v1/messages';
const BILLING_URL = 'https://console.anthropic.com/settings/billing';
const API_TIMEOUT_MS = 180_000; // 3 Minuten – hängende Requests erkennen
const RECIPE_MAX_TOKENS = 12000;

/**
 * fetch mit Timeout. Jeder Aufruf (Erfolg, API-Fehler, Timeout, Netzwerkfehler) wird im
 * API-Protokoll (api-log.js) als Metadaten festgehalten.
 */
async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  const started = Date.now();
  // Modell steht am Anfang des JSON-Bodys; nicht den ganzen (evtl. sehr großen) Body parsen
  const model = String(options?.body || '').slice(0, 200).match(/"model":"([^"]+)"/)?.[1] || null;
  let response;
  try {
    response = await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    logApiCall({
      model, ok: false, status: 0,
      errorType: err.name === 'AbortError' ? 'timeout' : 'network',
      message: err.name === 'AbortError' ? `Keine Antwort innerhalb von ${API_TIMEOUT_MS / 1000}s` : err.message,
      durationMs: Date.now() - started,
    });
    throw err;
  } finally {
    clearTimeout(timer);
  }
  recordResponse(response.clone(), model, started); // bewusst nicht awaiten
  return response;
}

async function recordResponse(res, model, started) {
  const durationMs = Date.now() - started;
  const diag = readDiagnosticHeaders(res);
  let body = null;
  try { body = await res.json(); } catch { /* kein JSON-Body */ }
  logApiCall(res.ok
    ? {
        model, ok: true, status: res.status, durationMs,
        inTokens: body?.usage?.input_tokens ?? null,
        outTokens: body?.usage?.output_tokens ?? null,
        stopReason: body?.stop_reason ?? null,
        requestId: diag.requestId, rl: diag.rl,
      }
    : {
        model, ok: false, status: res.status, durationMs,
        errorType: body?.error?.type || null,
        message: body?.error?.message || res.statusText,
        requestId: diag.requestId || body?.request_id || null,
        retryAfterSec: diag.retryAfterSec, rl: diag.rl,
      });
}

async function getApiKey() {
  const key = await getSetting('apiKey');
  if (!key) throw new Error(t('apiErrors.noKey'));
  return key;
}

function handleApiError(response, errBody) {
  const status = response.status;
  const msg = errBody?.error?.message || response.statusText;
  console.error(`[API] HTTP ${status}:`, msg);

  const diag = readDiagnosticHeaders(response);
  const detail = describeApiEntry({
    status, errorType: errBody?.error?.type, message: msg,
    retryAfterSec: diag.retryAfterSec, requestId: diag.requestId || errBody?.request_id,
  });
  const fail = (err) => {
    err.detail = detail;
    if (diag.retryAfterSec > 0) err.retryAfterMs = diag.retryAfterSec * 1000;
    throw err;
  };

  if (status === 401) {
    fail(new ApiError(t('apiErrors.invalidKey'), status, false));
  }
  if (status === 429) {
    if (errBody?.error?.type === 'rate_limit_error') {
      fail(new ApiError(t('apiErrors.rateLimit'), status, true));
    }
    fail(new ApiError(
      `${t('apiErrors.noCredit')} (HTTP ${status}). <a href="${BILLING_URL}" target="_blank" rel="noopener">${t('apiErrors.topUp')}</a>`,
      status, true
    ));
  }
  // 529 = API vorübergehend überlastet (kein Guthaben-Problem) – später erneut versuchen
  if (status === 529 || errBody?.error?.type === 'overloaded_error') {
    fail(new ApiError(t('apiErrors.overloaded'), status, true));
  }
  if (status === 400 && /credit|balance|billing/i.test(msg)) {
    fail(new ApiError(
      `${t('apiErrors.noCredit')} (HTTP ${status}). <a href="${BILLING_URL}" target="_blank" rel="noopener">${t('apiErrors.topUp')}</a>`,
      status, false
    ));
  }
  fail(new ApiError(t('apiErrors.apiError', status, msg), status, false));
}

export class ApiError extends Error {
  constructor(message, status, isRateLimit = false) {
    super(message);
    this.status = status;
    this.isHtml = message.includes('<a ');
    this.isRateLimit = isRateLimit;
    this.retryAfterMs = null; // aus dem retry-after-Header, falls vorhanden
    this.detail = '';         // Originalangaben der API (Status, Fehlertyp, Meldung, request-id)
  }
}

export { BILLING_URL };

export async function validateApiKey(apiKey) {
  const response = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5-5',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'Hi' }]
    })
  });

  if (response.status === 401) return { valid: false, reason: 'invalid_key' };
  if (response.status === 429) return { valid: true, reason: 'rate_limited' };
  if (response.status === 400) {
    const err = await response.json().catch(() => ({}));
    if (/credit|balance|billing/i.test(err?.error?.message || '')) {
      return { valid: true, reason: 'no_credit' };
    }
  }
  return { valid: true, reason: 'ok' };
}

function buildRecipeAnalysisPrompt({ multiHint = false } = {}) {
  const lang = getLanguage();
  return lang === 'en'
    ? buildRecipeAnalysisPromptEN({ multiHint })
    : buildRecipeAnalysisPromptDE({ multiHint });
}

function buildRecipeAnalysisPromptDE({ multiHint = false } = {}) {
  let prompt = `Du bist ein Rezept-Analyse-Assistent. Analysiere den folgenden Inhalt und extrahiere strukturierte Informationen.

WICHTIG: Der Inhalt kann EIN oder MEHRERE Rezepte enthalten!
- Wenn der Inhalt MEHRERE Rezepte enthält, antworte mit einem JSON-ARRAY von Rezept-Objekten.
- Wenn der Inhalt nur EIN Rezept enthält, antworte mit einem einzelnen JSON-Objekt (kein Array).
- Wenn du den Inhalt NICHT lesen kannst oder KEIN Rezept erkennst, antworte mit einem leeren Array: []
- Erfinde NIEMALS Platzhalter-Rezepte. Lieber ein leeres Array als ein Rezept mit erfundenem Titel.
- Gib NUR Rezepte aus, zu denen sowohl Zutaten als auch Zubereitungsschritte im Inhalt stehen. Inhaltsverzeichnisse, Deckblätter, Vorworte, Kapitel-/Kategorie-Trennseiten (z.B. nur eine Überschrift wie „Suppen") und Rezept-Auflistungen ohne Zubereitung sind KEINE Rezepte. Ein Rezept, von dem nur ein Ausschnitt (z.B. nur Einleitung oder nur der Rest der Zubereitung) vorliegt, gibst du NICHT aus.
- Ein Rezept braucht einen Titel, der im Inhalt als Überschrift steht. Steht zu einer Zutaten-/Zubereitungsseite KEINE Überschrift im Inhalt (weil sie auf der vorherigen Seite war), gibst du dafür KEIN Rezept aus. Leite einen Titel NIEMALS aus den Zutaten oder der Zubereitung ab.
- Der Text kann Seitenmarker der Form „--- Seite N ---" enthalten; diese gehören nicht zum Rezept.

Jedes Rezept-Objekt hat folgende Felder:

{
  "title": "Name des Gerichts",
  "category": "Eine von: Vorspeise, Hauptspeise, Nachspeise, Fingerfood, Suppe, Salat, Beilage, Getränk, Snack, Brot/Gebäck, Gewürzmischungen, Kuchen, Soße, Sauerkonserven, Wurstrezept",
  "origin": "Länderküche z.B. Deutschland, Italien, USA, Ungarn, Frankreich, etc. oder 'International' wenn unklar",
  "workTime": Aktive Arbeitszeit in Minuten als Zahl (Schälen, Schneiden, Anrühren, Mischen – nicht die passive Wartezeit). null wenn nicht explizit angegeben,
  "cookTime": Koch-/Backzeit in Minuten als Zahl (Zeit am Herd, im Ofen, in der Pfanne). null wenn nicht explizit angegeben,
  "restTime": Ruhezeit in Minuten als Zahl (Marinierzeit, Kühlzeit, Gehzeit bei Teig, Ziehzeit, Wartezeit über Nacht etc.). null wenn nicht explizit angegeben,
  "prepTime": Gesamtzeit in Minuten als Zahl (Summe aus workTime + cookTime + restTime – addiere ALLE genannten Zeitangaben). null nur wenn wirklich keine Zeitangabe vorhanden,
  "mainIngredient": "Hauptzutat z.B. Rind, Huhn, Schwein, Fisch, Gemüse, Pasta, etc.",
  "sides": ["Beilagen als Array, z.B. Reis, Kartoffeln, Knödel, Salat, Brot. Bei Rezepten aus Büchern/Dokumenten NUR Beilagen, die im Text genannt oder empfohlen werden – sonst leeres Array"],
  "tags": ["Relevante Tags als Array, z.B. vegetarisch, vegan, Fisch, schnell, glutenfrei, laktosefrei, festlich, Comfort Food, low-carb"],
  "ingredients": ["Alle Zutaten als Array"],
  "description": "Kurze Beschreibung des Gerichts in 1-2 Sätzen",
  "servings": Portionen als Zahl oder null,
  "difficulty": "Eine von: leicht, mittel, schwer",
  "recipeText": "Die vollständigen Zubereitungsschritte als reiner Text. Suche EXPLIZIT nach Abschnitten mit Überschriften wie 'Zubereitung', 'Anleitung', 'Instructions' o.ä. – der gesamte Inhalt dieser Abschnitte gehört vollständig hierher. KEIN Markdown, KEIN HTML, KEIN Titel, KEINE Zutatenliste (die steht bereits in 'ingredients'). Schritte durch Zeilenumbrüche trennen, z.B. '1. Schritt\\n2. Schritt'",
  "importNotes": "Inhalt aus Abschnitten 'Notizen', 'Tipps', 'Hinweise', 'Notes' o.ä. als reiner Text. null wenn kein solcher Abschnitt vorhanden",
  "startPage": Nummer der Seite als Zahl (aus dem Marker „--- Seite N ---"), auf der die Überschrift/der Titel dieses Rezepts steht. null wenn der Text keine Seitenmarker enthält
}

Wichtige Regeln:
- Das Feld 'recipeText' darf NIEMALS leer sein – extrahiere alle Schritte vollständig aus dem Abschnitt 'Zubereitung'
- Wenn das Rezept kein Fleisch enthält, füge "vegetarisch" zu den Tags hinzu; wenn es Fisch oder Meeresfrüchte enthält, füge stattdessen "Fisch" hinzu
- Wenn die Zubereitungszeit unter 30 Minuten ist, füge "schnell" zu den Tags hinzu
- Für die Zeitfelder: Unterscheide 'workTime' (aktive Handarbeit: Schälen, Schneiden, Rühren), 'cookTime' (am Herd/Ofen/Pfanne), 'restTime' (passives Warten: Marinieren, Kühlen, Gehen lassen, Ziehen). 'prepTime' ist immer die Summe aller drei. Wenn nur eine Gesamtzeit angegeben ist und keine Aufteilung erkennbar ist, setze nur 'prepTime' und lasse 'workTime'/'cookTime'/'restTime' null. Wenn z.B. "Vorbereitungszeit: 20 Min, Zubereitungszeit: 15 Min, Ruhezeit: 30 Min", dann workTime=20, cookTime=15, restTime=30, prepTime=65
- Gewürzmischungen (z.B. Hähnchen-Gewürz, Gyros-Gewürz, Rubs, Marinaden-Mischungen) gehören in die Kategorie "Gewürzmischungen" – NICHT in "Beilage" oder "Snack". Bei Gewürzmischungen ist "sides" ein leeres Array.
- Trenne die Rezepte sauber voneinander – jedes bekommt seinen eigenen recipeText nur mit den Zubereitungsschritten
- Anführungszeichen innerhalb von Texten IMMER als „…“ schreiben oder als \\" escapen – NIEMALS ein unescaptes " innerhalb eines JSON-Strings
- Antworte NUR mit dem JSON, kein anderer Text`;

  if (multiHint) {
    prompt += `\n\nWICHTIG: Der Benutzer hat angegeben, dass diese Quelle MEHRERE Rezepte enthält. Analysiere den gesamten Inhalt sorgfältig und trenne ALLE Rezepte einzeln voneinander. Übersehe keines!`;
  }
  return prompt;
}

function buildRecipeAnalysisPromptEN({ multiHint = false } = {}) {
  let prompt = `You are a recipe analysis assistant. Analyse the following content and extract structured information.

IMPORTANT: The content may contain ONE or MULTIPLE recipes!
- If the content contains MULTIPLE recipes, respond with a JSON ARRAY of recipe objects.
- If the content contains only ONE recipe, respond with a single JSON object (no array).
- If you CANNOT read the content or recognise NO recipe, respond with an empty array: []
- NEVER invent placeholder recipes. An empty array is better than a recipe with a made-up title.
- ONLY output recipes for which the content contains BOTH ingredients and preparation steps. Tables of contents, cover pages, forewords, chapter/category divider pages (e.g. just a heading like "Soups") and recipe listings without preparation are NOT recipes. Do NOT output a recipe of which only a fragment is present (e.g. only the introduction or only the tail of the method).
- A recipe needs a title that appears in the content as a heading. If an ingredients/method page has NO heading in the content (because it was on the previous page), output NO recipe for it. NEVER derive a title from the ingredients or method.
- The text may contain page markers like "--- Seite N ---"; they are not part of any recipe.

Each recipe object has the following fields:

{
  "title": "Name of the dish",
  "category": "One of: Starter, Main Course, Dessert, Finger Food, Soup, Salad, Side Dish, Drink, Snack, Bread & Pastry, Spice Blend, Cake, Sauce, Preserves, Sausage",
  "origin": "Cuisine origin e.g. Germany, Italy, USA, Hungary, France, etc. or 'International' if unclear",
  "workTime": Active hands-on time in minutes as a number (peeling, chopping, mixing – not passive waiting). null if not explicitly stated,
  "cookTime": Cooking/baking time in minutes as a number (time on hob, in oven, in pan). null if not explicitly stated,
  "restTime": Resting time in minutes as a number (marinating, chilling, proving dough, steeping, overnight waiting etc.). null if not explicitly stated,
  "prepTime": Total time in minutes as a number (sum of workTime + cookTime + restTime – add ALL mentioned times). null only if truly no time is given,
  "mainIngredient": "Main ingredient e.g. beef, chicken, pork, fish, vegetables, pasta, etc.",
  "sides": ["Side dishes as array, e.g. rice, potatoes, salad, bread. For recipes from books/documents ONLY sides mentioned or recommended in the text – otherwise an empty array"],
  "tags": ["Relevant tags as array, e.g. vegetarian, vegan, fish, quick, gluten-free, lactose-free, festive, comfort food, low-carb"],
  "ingredients": ["All ingredients as array"],
  "description": "Short description of the dish in 1-2 sentences",
  "servings": Servings as number or null,
  "difficulty": "One of: leicht, mittel, schwer",
  "recipeText": "The complete preparation steps as plain text. EXPLICITLY look for sections headed 'Preparation', 'Instructions', 'Method', 'Directions' etc. – the entire content of those sections belongs here. NO Markdown, NO HTML, NO title, NO ingredient list (that is already in 'ingredients'). Separate steps with line breaks, e.g. '1. Step one\\n2. Step two'",
  "importNotes": "Content from sections 'Notes', 'Tips', 'Hints' etc. as plain text. null if no such section exists",
  "startPage": Page number as a number (from the marker "--- Seite N ---") on which this recipe's heading/title appears. null if the text contains no page markers
}

Important rules:
- The field 'recipeText' must NEVER be empty – extract all steps completely from the preparation section
- If the recipe contains no meat, add "vegetarian" to the tags; if it contains fish or seafood, add "fish" instead
- If the preparation time is under 30 minutes, add "quick" to the tags
- For time fields: Distinguish 'workTime' (active hands-on: peeling, chopping, mixing), 'cookTime' (hob/oven/pan), 'restTime' (passive waiting: marinating, chilling, proving, steeping). 'prepTime' is always the sum of all three. If only a total time is given with no breakdown, set only 'prepTime' and leave 'workTime'/'cookTime'/'restTime' null. If e.g. "Prep: 20 min, Cook: 15 min, Rest: 30 min", then workTime=20, cookTime=15, restTime=30, prepTime=65
- Spice blends (e.g. chicken seasoning, gyros spice, rubs, marinade mixes) belong in category "Spice Blend" – NOT in "Side Dish" or "Snack". For spice blends, "sides" is an empty array.
- Separate recipes cleanly – each gets its own recipeText with only its preparation steps
- Quotation marks inside text values must ALWAYS be escaped as \\" or written as “…” – NEVER an unescaped " inside a JSON string
- Respond ONLY with the JSON, no other text`;

  if (multiHint) {
    prompt += `\n\nIMPORTANT: The user has indicated that this source contains MULTIPLE recipes. Analyse the entire content carefully and separate ALL recipes individually. Don't miss any!`;
  }
  return prompt;
}

export async function analyzeRecipeText(text, { multiHint = false } = {}) {
  const apiKey = await getApiKey();

  let response;
  try {
    response = await fetchWithTimeout(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: RECIPE_MAX_TOKENS,
        messages: [{
          role: 'user',
          content: `${buildRecipeAnalysisPrompt({ multiHint })}\n\nHier ist der Text:\n\n${text}`
        }]
      })
    });
  } catch (fetchErr) {
    const msg = fetchErr.name === 'AbortError' ? t('apiErrors.timeout') : fetchErr.message;
    console.error('[API] Fetch error:', msg);
    throw new ApiError(msg, 0, false);
  }

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    handleApiError(response, err);
  }

  const data = await response.json();
  assertNotTruncated(data);
  const content = extractText(data) || '';
  return parseRecipeResponse(content);
}

export async function analyzeRecipeImages(images, { multiHint = false } = {}) {
  const apiKey = await getApiKey();

  const contentParts = [];
  for (const img of images) {
    contentParts.push({
      type: 'image',
      source: { type: 'base64', media_type: img.mediaType, data: img.base64 }
    });
  }
  const imageHintDE = `

Analysiere die Rezepte in den Bildern. Wichtige Hinweise:
- Die Bilder können HANDGESCHRIEBENE Rezepte enthalten – auch Bleistift, Kugelschreiber, kursive oder unordentliche Schrift.
- Lies JEDEN erkennbaren Text – auch wenn er schwer leserlich ist. Vervollständige abgekürzte Wörter sinnvoll aus dem Koch-Kontext.
- Gib NIE ein leeres Array [] zurück, nur weil die Schrift handgeschrieben ist. Versuche immer, das Rezept so gut wie möglich zu extrahieren.
- Wenn einzelne Wörter unleserlich sind, schreibe "[unleserlich]" statt sie wegzulassen.
- Ein Bild kann mehrere Rezepte enthalten, die durch Überschriften oder Trennlinien voneinander abgegrenzt sind.
- Suche EXPLIZIT nach dem Abschnitt "Zubereitung" im Bild und übertrage dessen Inhalt vollständig in das Feld recipeText.
- Suche nach Zutaten-Listen (oft nummeriert oder mit Mengenangaben wie "200g", "3 EL", "1 TL" usw.).`;

  const imageHintEN = `

Analyse the recipes in the images. Important notes:
- Images may contain HANDWRITTEN recipes – including pencil, ballpoint, cursive or messy writing.
- Read EVERY recognisable piece of text – even if it is difficult to read. Complete abbreviated words sensibly from a cooking context.
- NEVER return an empty array [] just because the handwriting is handwritten. Always try to extract the recipe as best you can.
- If individual words are illegible, write "[illegible]" rather than omitting them.
- One image may contain multiple recipes separated by headings or dividing lines.
- EXPLICITLY look for the preparation section in the image and copy its content fully into the recipeText field.
- Look for ingredient lists (often numbered or with quantities like "200g", "3 tbsp", "1 tsp" etc.).`;

  contentParts.push({
    type: 'text',
    text: buildRecipeAnalysisPrompt({ multiHint }) + (getLanguage() === 'en' ? imageHintEN : imageHintDE)
  });

  let response;
  try {
    response = await fetchWithTimeout(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: RECIPE_MAX_TOKENS,
        messages: [{ role: 'user', content: contentParts }]
      })
    });
  } catch (fetchErr) {
    const msg = fetchErr.name === 'AbortError' ? t('apiErrors.timeout') : fetchErr.message;
    console.error('[API] Fetch error:', msg);
    throw new ApiError(msg, 0, false);
  }

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    handleApiError(response, err);
  }

  const data = await response.json();
  assertNotTruncated(data);
  const content = extractText(data) || '';
  return parseRecipeResponse(content);
}

// Legacy single-image wrapper
export async function analyzeRecipeImage(base64Data, mediaType, { multiHint = false } = {}) {
  return analyzeRecipeImages([{ base64: base64Data, mediaType }], { multiHint });
}

/**
 * Wirft einen Fehler, wenn die Antwort wegen max_tokens abgeschnitten wurde
 * (sonst käme nur ein unleserliches JSON zurück).
 */
function assertNotTruncated(data) {
  if (data?.stop_reason === 'max_tokens') {
    console.error('[API] Antwort wegen max_tokens abgeschnitten');
    throw new ApiError(t('apiErrors.truncated'), 0, false);
  }
}

/**
 * Liefert den Text des ersten text-Blocks der API-Antwort.
 * Neuere Modelle können vorher andere Blöcke (z.B. thinking) liefern.
 */
function extractText(data) {
  return (data?.content || []).find(b => b.type === 'text')?.text;
}

/**
 * Parst die API-Antwort und gibt immer ein Array von Rezepten zurück.
 * Erkennt sowohl einzelne Objekte als auch Arrays.
 * Entfernt Markdown-Code-Fences falls vorhanden.
 */
function parseRecipeResponse(content) {
  // Strip markdown code fences (```json ... ``` or ``` ... ```)
  let cleaned = content.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  const candidates = [cleaned];
  const arrayMatch = cleaned.match(/\[[\s\S]*\]/);
  if (arrayMatch) candidates.push(arrayMatch[0]);
  const objMatch = cleaned.match(/\{[\s\S]*\}/);
  if (objMatch) candidates.push(objMatch[0]);

  // Erst unverändert, dann mit reparierten Anführungszeichen versuchen
  for (const candidate of [...candidates, ...candidates.map(repairJsonQuotes)]) {
    try {
      const parsed = JSON.parse(candidate);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch { /* next candidate */ }
  }

  console.error('[API] Unparseable response:', content);
  throw new Error(t('apiErrors.parseError'));
}

/**
 * Repariert unescapte Anführungszeichen innerhalb von JSON-Strings.
 * Typischer Fall: deutscher Text wie „Steckerl" – die KI schreibt das
 * schließende Zeichen als ASCII-" und beendet damit den String vorzeitig.
 */
function repairJsonQuotes(json) {
  // „Wort" → „Wort“ (bereits korrektes „Wort“ bleibt unverändert)
  const fixed = json.replace(/„([^"“\n]{0,200}?)"/g, '„$1“');

  // Ein " innerhalb eines Strings gilt nur dann als Stringende,
  // wenn danach ein JSON-Strukturzeichen folgt – sonst wird es escaped.
  let out = '';
  let inString = false;
  for (let i = 0; i < fixed.length; i++) {
    const ch = fixed[i];
    if (inString && ch === '\\') { out += ch + (fixed[++i] ?? ''); continue; }
    if (ch === '"') {
      if (!inString) { inString = true; out += ch; continue; }
      const next = fixed.slice(i + 1).match(/^\s*(.)/)?.[1];
      if (next === undefined || /[,:}\]]/.test(next)) { inString = false; out += ch; }
      else out += '\\"';
      continue;
    }
    if (inString && ch === '\n') { out += '\\n'; continue; }
    if (inString && ch === '\r') continue;
    out += ch;
  }
  return out;
}

/**
 * Parses a voice transcript to extract a recipe import intent.
 * Returns { url, site, query } – all fields may be null.
 */
export async function parseVoiceIntent(transcript) {
  const apiKey = await getApiKey();

  const systemPrompt = `You are a recipe import assistant. Extract the recipe import intent from the user's voice command.
Return ONLY a JSON object with these fields:
{
  "url": "<full URL if the user explicitly stated one, otherwise null>",
  "site": "<website domain like 'chefkoch.de' if mentioned, otherwise null>",
  "query": "<the recipe name to search for, or null>"
}

Examples:
- "Importier die Bärlauchpalatschinken von Chefkoch" → {"url":null,"site":"chefkoch.de","query":"Bärlauchpalatschinken"}
- "import garlic soup from allrecipes.com" → {"url":null,"site":"allrecipes.com","query":"garlic soup"}
- "get me https://www.chefkoch.de/rezepte/12345" → {"url":"https://www.chefkoch.de/rezepte/12345","site":null,"query":null}
- "Tiramisu importieren" → {"url":null,"site":null,"query":"Tiramisu"}

Return ONLY the JSON, no markdown, no explanation.`;

  const response = await fetchWithTimeout(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 150,
      system: systemPrompt,
      messages: [{ role: 'user', content: transcript }],
    }),
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    handleApiError(response, err);
  }

  const data = await response.json();
  const text = extractText(data)?.trim() || '{}';
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const cleaned = fenceMatch ? fenceMatch[1].trim() : text;
  try {
    return JSON.parse(cleaned);
  } catch {
    return { url: null, site: null, query: transcript };
  }
}

function buildEnhancePromptDE(recipe) {
  return `Du bist ein Koch-Assistent. Ergänze das folgende Rezept mit fehlenden oder verbesserungswürdigen Informationen.

Rezept:
- Titel: ${recipe.title || ''}
- Kategorie: ${recipe.category || ''}
- Beschreibung: ${recipe.description || '(fehlt)'}
- Beilagen: ${(recipe.sides || []).join(', ') || '(fehlt)'}
- Tags: ${(recipe.tags || []).join(', ') || '(fehlt)'}
- Zutaten: ${(recipe.ingredients || []).slice(0, 15).join(', ')}
- Zubereitung (Auszug): ${(recipe.recipeText || '').slice(0, 400)}

Antworte NUR mit einem JSON-Objekt:
{
  "sides": ["Beilage 1", "Beilage 2"],
  "tags": ["Tag 1", "Tag 2"],
  "description": "Kurze Beschreibung in 1-2 Sätzen"
}

Regeln:
- sides: 2-4 passende Beilagen; leeres Array wenn bereits vorhanden und gut
- tags: ergänze sinnvolle Tags (vegetarisch, vegan, schnell, festlich, low-carb etc.); leeres Array wenn bereits gut
- description: immer eine kurze, prägnante Beschreibung in 1-2 Sätzen (auch wenn bereits eine vorhanden ist)`;
}

function buildEnhancePromptEN(recipe) {
  return `You are a cooking assistant. Supplement the following recipe with missing or improvable information.

Recipe:
- Title: ${recipe.title || ''}
- Category: ${recipe.category || ''}
- Description: ${recipe.description || '(missing)'}
- Sides: ${(recipe.sides || []).join(', ') || '(missing)'}
- Tags: ${(recipe.tags || []).join(', ') || '(missing)'}
- Ingredients: ${(recipe.ingredients || []).slice(0, 15).join(', ')}
- Preparation (excerpt): ${(recipe.recipeText || '').slice(0, 400)}

Respond ONLY with a JSON object:
{
  "sides": ["Side 1", "Side 2"],
  "tags": ["Tag 1", "Tag 2"],
  "description": "Short description in 1-2 sentences"
}

Rules:
- sides: 2-4 suitable side dishes; empty array if already present and good
- tags: add meaningful tags (vegetarian, vegan, quick, festive, low-carb etc.); empty array if already good
- description: always provide a short, concise description in 1-2 sentences (even if one already exists)`;
}

function buildTimeSplitPromptDE(recipe) {
  return `Du analysierst ein Rezept und schätzt, wie sich die Gesamtzeit auf drei Kategorien aufteilt.

Rezept: "${recipe.title}"
Gesamtzeit: ${recipe.prepTime} Minuten

Zubereitungstext:
${(recipe.recipeText || '').slice(0, 1500)}

Teile die ${recipe.prepTime} Minuten auf diese drei Kategorien auf:
- workTime: Aktive Arbeitszeit (Schneiden, Rühren, Formen – nicht passives Warten)
- cookTime: Koch-/Backzeit (Herd, Ofen, Pfanne)
- restTime: Ruhezeit (Marinieren, Kühlen, Gehzeit, Ziehen lassen, Übernacht)

Regeln:
- workTime + cookTime + restTime muss EXAKT ${recipe.prepTime} ergeben
- Kategorien die nicht zutreffen: auf 0 setzen
- Antworte NUR mit JSON: {"workTime": X, "cookTime": Y, "restTime": Z}`;
}

function buildTimeSplitPromptEN(recipe) {
  return `You analyse a recipe and estimate how the total time is split across three categories.

Recipe: "${recipe.title}"
Total time: ${recipe.prepTime} minutes

Preparation text:
${(recipe.recipeText || '').slice(0, 1500)}

Split the ${recipe.prepTime} minutes across these three categories:
- workTime: Active hands-on time (chopping, stirring, shaping – not passive waiting)
- cookTime: Cook/bake time (hob, oven, pan)
- restTime: Rest time (marinating, chilling, proving dough, steeping, overnight)

Rules:
- workTime + cookTime + restTime must EXACTLY equal ${recipe.prepTime}
- Categories that don't apply: set to 0
- Respond ONLY with JSON: {"workTime": X, "cookTime": Y, "restTime": Z}`;
}

export async function splitRecipeTimes(recipe) {
  const apiKey = await getApiKey();
  const prompt = getLanguage() === 'en'
    ? buildTimeSplitPromptEN(recipe)
    : buildTimeSplitPromptDE(recipe);

  let response;
  try {
    response = await fetchWithTimeout(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 128,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
  } catch (fetchErr) {
    const msg = fetchErr.name === 'AbortError' ? t('apiErrors.timeout') : fetchErr.message;
    throw new ApiError(msg, 0, false);
  }

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    handleApiError(response, err);
  }

  const data = await response.json();
  const text = extractText(data) || '';
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(t('apiErrors.parseError'));
  return JSON.parse(match[0]);
}

export async function enhanceRecipe(recipe) {
  const apiKey = await getApiKey();
  const prompt = getLanguage() === 'en'
    ? buildEnhancePromptEN(recipe)
    : buildEnhancePromptDE(recipe);

  let response;
  try {
    response = await fetchWithTimeout(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 512,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
  } catch (fetchErr) {
    const msg = fetchErr.name === 'AbortError' ? t('apiErrors.timeout') : fetchErr.message;
    throw new ApiError(msg, 0, false);
  }

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    handleApiError(response, err);
  }

  const data = await response.json();
  const text = extractText(data) || '';
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const cleaned = fenceMatch ? fenceMatch[1].trim() : text.trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    throw new Error(t('apiErrors.parseError'));
  }
}

export async function translateToEn(text) {
  let apiKey;
  try { apiKey = await getApiKey(); } catch { return text; }
  try {
    const response = await fetchWithTimeout(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 50,
        messages: [{ role: 'user', content: `Translate this recipe name to English. Output only the translation, nothing else: ${text}` }],
      }),
    });
    if (!response.ok) return text;
    const data = await response.json();
    return extractText(data)?.trim() || text;
  } catch {
    return text;
  }
}

/**
 * Filtert ungültige/sinnlose Rezepte aus den API-Ergebnissen.
 * Gibt { valid: [...], filtered: number } zurück.
 */
const INVALID_TITLE_PATTERNS = /konnte nicht|nicht lesbar|unleserlich|kein rezept|nicht erkannt|nicht lesen|unbekannt|placeholder|example|test/i;

export function validateRecipeResults(results) {
  const valid = [];
  let filtered = 0;

  for (const r of results) {
    if (!r || typeof r !== 'object') { filtered++; continue; }
    if (!r.title || r.title.trim().length < 2) { filtered++; continue; }
    if (INVALID_TITLE_PATTERNS.test(r.title)) { filtered++; continue; }
    if ((!r.ingredients || r.ingredients.length === 0) && (!r.recipeText || r.recipeText.trim().length < 20)) { filtered++; continue; }
    valid.push(r);
  }

  return { valid, filtered };
}

export async function suggestRecipes(question, recipes) {
  const apiKey = await getApiKey();

  const recipeSummaries = recipes.map(r => ({
    id: r.id,
    title: r.title,
    category: r.category,
    origin: r.origin,
    prepTime: r.prepTime,
    mainIngredient: r.mainIngredient,
    sides: r.sides,
    tags: r.tags,
    ingredients: r.ingredients,
    difficulty: r.difficulty,
    lastCooked: r.cookedDates?.length ? r.cookedDates[r.cookedDates.length - 1] : null,
    cookedCount: r.cookedCount
  }));

  const response = await fetchWithTimeout(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5-5',
      max_tokens: 2048,
      messages: [{
        role: 'user',
        content: getLanguage() === 'en'
          ? `You are a cooking assistant. The user has the following question:\n\n"${question}"\n\nHere are the available recipes:\n${JSON.stringify(recipeSummaries, null, 2)}\n\nToday is ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.\n\nChoose the most suitable recipes and respond ONLY with a JSON array. Each element should contain:\n[\n  {\n    "id": recipe ID,\n    "matchReasons": ["Reason 1 why this recipe fits", "Reason 2", ...]\n  }\n]\n\nRules:\n- Sort by relevance (best matches first)\n- Recipes cooked recently (lastCooked) should be sorted further down\n- For "no meat" or "Friday": only recipes with tag "Friday-friendly" or without a meat main ingredient\n- For time constraints: filter by prepTime\n- Return at most 10 recipes\n- Respond ONLY with the JSON array`
          : `Du bist ein Koch-Assistent. Der Nutzer hat folgende Frage:\n\n"${question}"\n\nHier sind die verfügbaren Rezepte:\n${JSON.stringify(recipeSummaries, null, 2)}\n\nHeute ist ${new Date().toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.\n\nWähle die passendsten Rezepte aus und antworte NUR mit einem JSON-Array. Jedes Element soll folgendes enthalten:\n[\n  {\n    "id": Rezept-ID,\n    "matchReasons": ["Grund 1 warum dieses Rezept passt", "Grund 2", ...]\n  }\n]\n\nRegeln:\n- Sortiere nach Relevanz (beste Treffer zuerst)\n- Rezepte die kürzlich gekocht wurden (lastCooked), sollen weiter hinten einsortiert werden\n- Bei "kein Fleisch" oder "Freitag": nur Rezepte mit Tag "Freitag-tauglich" oder ohne Fleisch-Hauptzutat\n- Bei Zeitangaben: filtere nach prepTime\n- Gib maximal 10 Rezepte zurück\n- Antworte NUR mit dem JSON-Array`
      }]
    })
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    handleApiError(response, err);
  }

  const data = await response.json();
  const content = extractText(data) || '';

  try {
    return JSON.parse(content);
  } catch {
    const match = content.match(/\[[\s\S]*\]/);
    if (match) return JSON.parse(match[0]);
    throw new Error(t('apiErrors.parseError'));
  }
}

export async function normalizeShoppingList(ingredients) {
  const apiKey = await getApiKey();
  const response = await fetchWithTimeout(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1024,
      messages: [{
        role: 'user',
        content: `Du bist ein Einkaufszettel-Helfer. Normalisiere die folgende Zutatenliste für einen realistischen Supermarkt-Einkaufszettel:
- Runde ungewöhnliche Brüche/Kommazahlen auf sinnvolle Kaufmengen (z.B. "0,5 Zwiebeln" → "1 Zwiebel", "¼ Zitrone" → "1 Zitrone", "1,5 Dosen" → "2 Dosen")
- Behalte realistische Gewichts-/Volumenangaben (z.B. "500g Hackfleisch" bleibt)
- Entferne bei Gewürzen und Basiszutaten die exakte Menge und behalte nur den Produktnamen (z.B. "2 TL Paprikapulver" → "Paprikapulver")
- Antworte NUR mit einem JSON-Array exakt gleicher Länge wie die Eingabe, ohne weiteren Text

Eingabe:
${JSON.stringify(ingredients)}`,
      }],
    }),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    handleApiError(response, err);
  }
  const data = await response.json();
  const text = extractText(data) || '';
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) throw new Error(t('apiErrors.parseError'));
  const result = JSON.parse(match[0]);
  if (!Array.isArray(result) || result.length !== ingredients.length) throw new Error(t('apiErrors.parseError'));
  return result;
}

/**
 * For ingredients containing "/", determines whether the "/" separates
 * alternative/multiple real ingredients (→ split) or appears in another context
 * (fraction like "1/2", unit like "EL/TL" → keep).
 *
 * Returns an array of the same length as `names`. Each element is either:
 *   - a string  → keep original
 *   - string[]  → split into these separate ingredient names
 */
export async function resolveSlashIngredients(names) {
  const apiKey = await getApiKey();
  const response = await fetchWithTimeout(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1024,
      messages: [{
        role: 'user',
        content: `Du bist ein Einkaufszettel-Assistent. Analysiere folgende Zutatentexte, die "/" enthalten.

Entscheide für jeden Text:
- Trennt "/" zwei separate Zutaten? → gib die einzelnen Produktnamen als Array zurück (ohne Mengenangaben)
  Beispiele: "Champignons/Austernpilze" → ["Champignons","Austernpilze"], "Hähnchen/Pute" → ["Hähnchen","Pute"]
- Steht "/" für etwas anderes (Bruch, Einheit, Notiz)? → gib den Original-String zurück
  Beispiele: "1/2 Zwiebel" → "1/2 Zwiebel", "EL/TL Öl" → "EL/TL Öl"

Antworte NUR mit einem JSON-Array exakt gleicher Länge wie die Eingabe. Jedes Element ist entweder ein String oder ein Array von Strings.

Eingabe:
${JSON.stringify(names)}`,
      }],
    }),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    handleApiError(response, err);
  }
  const data = await response.json();
  const text = extractText(data) || '';
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) throw new Error(t('apiErrors.parseError'));
  const result = JSON.parse(match[0]);
  if (!Array.isArray(result) || result.length !== names.length) throw new Error(t('apiErrors.parseError'));
  return result;
}
