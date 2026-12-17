export function $(selector, parent = document) {
  return parent.querySelector(selector);
}

export function $$(selector, parent = document) {
  return Array.from(parent.querySelectorAll(selector));
}

export function createElement(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (key === 'className') el.className = val;
    else if (key === 'textContent') el.textContent = val;
    else if (key === 'innerHTML') el.innerHTML = val;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), val);
    else el.setAttribute(key, val);
  }
  for (const child of children) {
    if (typeof child === 'string') el.appendChild(document.createTextNode(child));
    else if (child) el.appendChild(child);
  }
  return el;
}

export function formatDate(isoString) {
  if (!isoString) return '–';
  const d = new Date(isoString);
  return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function formatDateTime(isoString) {
  if (!isoString) return '–';
  const d = new Date(isoString);
  return d.toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function todayISO() {
  return new Date().toISOString().split('T')[0];
}

const TOAST_LOG_KEY = 'myRecipes_toastLog';
const TOAST_LOG_MAX = 30;

export function showToast(message, type = 'info', { html = false, duration = 3000 } = {}) {
  const toast = createElement('div', { className: `toast toast--${type}` });
  if (html) {
    toast.innerHTML = message;
  } else {
    toast.textContent = message;
  }
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('toast--visible'));
  setTimeout(() => {
    toast.classList.remove('toast--visible');
    setTimeout(() => toast.remove(), 300);
  }, duration);

  // Persist to rolling log
  const plainText = html ? message.replace(/<[^>]*>/g, '') : message;
  addToToastLog(plainText, type);
}

function addToToastLog(message, type) {
  try {
    const log = JSON.parse(localStorage.getItem(TOAST_LOG_KEY) || '[]');
    log.push({ message, type, time: new Date().toISOString() });
    while (log.length > TOAST_LOG_MAX) log.shift();
    localStorage.setItem(TOAST_LOG_KEY, JSON.stringify(log));
  } catch { /* localStorage unavailable */ }
}

/**
 * Schreibt einen Eintrag nur ins Benachrichtigungs-Log (Einstellungen), ohne Toast.
 * Für wichtige Ereignisse wie Import-Abbrüche und -Zusammenfassungen, die nach dem Lauf noch
 * nachvollziehbar sein sollen. type: 'info' | 'success' | 'warning' | 'error'.
 */
export function logNotification(message, type = 'info') {
  addToToastLog(String(message).slice(0, 400), type);
}

export function getToastLog() {
  try {
    return JSON.parse(localStorage.getItem(TOAST_LOG_KEY) || '[]');
  } catch { return []; }
}

export function clearToastLog() {
  try { localStorage.removeItem(TOAST_LOG_KEY); } catch { /* */ }
}

const CATEGORY_CLASS_MAP = {
  'Vorspeise': 'chip--cat-vorspeise',
  'Hauptspeise': 'chip--cat-hauptspeise',
  'Nachspeise': 'chip--cat-nachspeise',
  'Fingerfood': 'chip--cat-fingerfood',
  'Suppe': 'chip--cat-suppe',
  'Salat': 'chip--cat-salat',
  'Beilage': 'chip--cat-beilage',
  'Getränk': 'chip--cat-getraenk',
  'Snack': 'chip--cat-snack',
  'Brot/Gebäck': 'chip--cat-brot',
  'Gewürzmischungen': 'chip--cat-gewuerz',
  'Kuchen': 'chip--cat-kuchen',
  'Soße': 'chip--cat-sosse',
  'Frühstück': 'chip--cat-fruehstueck',
  'Dip': 'chip--cat-dip',
  'Sauerkonserven': 'chip--cat-sauerkonserven',
  'Süßkonserven': 'chip--cat-suesskons',
  'Wurstrezept': 'chip--cat-wurst',
};

export function categoryChipClass(category) {
  return CATEGORY_CLASS_MAP[category] || 'chip--category';
}

export function debounce(fn, ms = 300) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}
