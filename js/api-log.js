// API-Protokoll: zeichnet jeden Anthropic-API-Aufruf als Metadaten auf (Status, Fehlertyp,
// Originalmeldung, request-id, Rate-Limit-Header, Token-Verbrauch, Dauer).
// Es werden NIEMALS API-Key, Prompts oder Rezepttexte gespeichert.
// Der Verlauf liegt im sessionStorage des Tabs und übersteht damit ein Neuladen der Seite.

const LOG_KEY = 'myRecipes_apiLog';
const MAX_ENTRIES = 400;

function load() {
  try { return JSON.parse(sessionStorage.getItem(LOG_KEY) || '[]'); }
  catch { return []; }
}

function save(entries) {
  try { sessionStorage.setItem(LOG_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES))); }
  catch { /* Speicher voll oder nicht verfügbar – Protokoll ist nur Diagnose */ }
}

export function logApiCall(entry) {
  const entries = load();
  entries.push({ ts: Date.now(), ...entry });
  save(entries);
}

export function getApiLog(sinceTs = 0) {
  return load().filter(e => e.ts >= sinceTs);
}

export function clearApiLog() {
  try { sessionStorage.removeItem(LOG_KEY); } catch { /* ignorieren */ }
}

/** Letzter fehlgeschlagener Aufruf (optional ab einem Zeitpunkt). */
export function getLastApiError(sinceTs = 0) {
  const entries = getApiLog(sinceTs);
  for (let i = entries.length - 1; i >= 0; i--) {
    if (!entries[i].ok) return entries[i];
  }
  return null;
}

/** Kurzbeschreibung eines Eintrags für Anzeige/Log, z. B. „HTTP 529 overloaded_error – Overloaded (req_abc)". */
export function describeApiEntry(e) {
  if (!e) return '';
  const head = e.status ? `HTTP ${e.status}` : (e.errorType === 'timeout' ? 'Timeout' : 'Netzwerkfehler');
  const type = e.errorType && e.status ? ` ${e.errorType}` : '';
  const msg = e.message ? ` – ${String(e.message).slice(0, 200)}` : '';
  const retry = e.retryAfterSec ? `, retry-after ${e.retryAfterSec}s` : '';
  const req = e.requestId ? ` (${e.requestId})` : '';
  return `${head}${type}${msg}${retry}${req}`;
}

/** Zusammenfassung ab einem Zeitpunkt: Aufrufe, Fehler nach Typ, Tokens, Dauer, letzter Rate-Limit-Stand. */
export function summarizeApiLog(sinceTs = 0) {
  const entries = getApiLog(sinceTs);
  const errors = {};
  let inTokens = 0, outTokens = 0, totalMs = 0, okCount = 0, truncated = 0;
  let lastRateLimit = null;
  for (const e of entries) {
    totalMs += e.durationMs || 0;
    if (e.ok) {
      okCount++;
      inTokens += e.inTokens || 0;
      outTokens += e.outTokens || 0;
      if (e.stopReason === 'max_tokens') truncated++;
    } else {
      const key = e.status ? `${e.status} ${e.errorType || ''}`.trim() : (e.errorType || 'Netzwerk');
      errors[key] = (errors[key] || 0) + 1;
    }
    if (e.rl && Object.values(e.rl).some(v => v != null)) lastRateLimit = e.rl;
  }
  return {
    calls: entries.length,
    ok: okCount,
    failed: entries.length - okCount,
    errors,
    truncated,
    inTokens,
    outTokens,
    avgMs: entries.length ? Math.round(totalMs / entries.length) : 0,
    lastRateLimit,
  };
}

/** Das gesamte Protokoll als lesbarer Text (zum Kopieren für Support/Diagnose). */
export function formatApiLog(sinceTs = 0) {
  const entries = getApiLog(sinceTs);
  const lines = entries.map(e => {
    const time = new Date(e.ts).toLocaleTimeString('de-DE');
    const base = e.ok
      ? `OK   HTTP ${e.status} ${Math.round((e.durationMs || 0) / 1000)}s  in ${e.inTokens ?? '?'} / out ${e.outTokens ?? '?'} Tokens  stop=${e.stopReason || '?'}`
      : `FAIL ${describeApiEntry(e)} ${Math.round((e.durationMs || 0) / 1000)}s`;
    const rl = e.rl && Object.values(e.rl).some(v => v != null)
      ? `  [rate-limit: Anfragen ${e.rl.requestsRemaining ?? '?'}, Eingabe-Tokens ${e.rl.inputTokensRemaining ?? '?'}, Ausgabe-Tokens ${e.rl.outputTokensRemaining ?? '?'}]`
      : '';
    const req = e.ok && e.requestId ? `  ${e.requestId}` : '';
    return `${time}  ${e.model || ''}  ${base}${rl}${req}`;
  });
  return lines.join('\n');
}

/**
 * Liest die für die Diagnose relevanten Header einer Antwort.
 * Browser sehen nur Header, die die API per CORS freigibt – fehlende Werte bleiben null.
 */
export function readDiagnosticHeaders(response) {
  const h = name => response.headers?.get?.(name) ?? null;
  const num = v => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };
  return {
    requestId: h('request-id') || h('x-request-id'),
    retryAfterSec: num(h('retry-after')),
    rl: {
      requestsRemaining: num(h('anthropic-ratelimit-requests-remaining')),
      inputTokensRemaining: num(h('anthropic-ratelimit-input-tokens-remaining')),
      outputTokensRemaining: num(h('anthropic-ratelimit-output-tokens-remaining')),
      tokensRemaining: num(h('anthropic-ratelimit-tokens-remaining')),
      resetAt: h('anthropic-ratelimit-tokens-reset') || h('anthropic-ratelimit-input-tokens-reset'),
    },
  };
}
