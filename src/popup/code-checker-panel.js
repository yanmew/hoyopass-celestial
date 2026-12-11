// Fork: Code checker card — paste any text, see which codes the extension already knows; plus redemption history.
// All pasted text is rendered with textContent / text nodes only (never innerHTML).
import { GAMES } from '../config/games.js';
import { analyzeText, buildHistory, buildIndex, storageKeysFor } from './code-checker.js';

const card = document.getElementById('code-checker-card');
const input = document.getElementById('cc-input');
const clearBtn = document.getElementById('cc-clear');
const countEl = document.getElementById('cc-count');
const previewEl = document.getElementById('cc-preview');
const summaryEl = document.getElementById('cc-summary');
const historyWrap = document.getElementById('cc-history');
const historyCount = document.getElementById('cc-history-count');
const historyBody = document.getElementById('cc-history-body');

const GAME_LIST = Object.values(GAMES).map((g) => ({ gameBiz: g.gameBiz, name: g.locales?.en?.name || g.name }));
const STORAGE_KEYS = storageKeysFor(GAME_LIST);
const DEBOUNCE_MS = 120;

let storage = {};
let index = new Map();
let timer = null;

const dateFmt = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
function fmtDate(t) {
  return t == null ? '—' : dateFmt.format(new Date(t * 1000));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

async function copyCode(code, node) {
  try {
    await navigator.clipboard.writeText(code);
    node.classList.add('copied');
    node.title = 'Copied!';
  } catch {
    node.title = 'Copy failed';
  }
}

function chip(seg) {
  const known = seg.state !== 'unknown';
  const node = el(known ? 'span' : 'button', `cc-chip cc-${seg.tone}`, seg.text);
  node.dataset.state = seg.state;
  if (!known) {
    node.type = 'button';
    node.title = 'Not known to the extension — click to copy';
    node.addEventListener('click', () => copyCode(seg.code, node));
  } else {
    node.title = seg.code;
  }
  return node;
}

function renderPreview(analysis) {
  previewEl.replaceChildren(...analysis.segments.map((s) => (s.code ? chip(s) : document.createTextNode(s.text))));
}

function renderSummary(analysis) {
  if (!analysis.total) {
    countEl.textContent = input.value.trim() ? 'No codes found' : '';
    summaryEl.replaceChildren();
    return;
  }
  countEl.textContent = `${analysis.knownCount} of ${analysis.total} known`;
  const rows = analysis.items.map((item) => {
    const li = el('li', `cc-row cc-${item.tone}`);
    const code = el(item.known ? 'span' : 'button', 'cc-row-code', item.code);
    if (!item.known) {
      code.type = 'button';
      code.title = 'Click to copy';
      code.addEventListener('click', () => copyCode(item.code, code));
    }
    const games = item.entries.length ? [...new Set(item.entries.map((e) => e.game))].join(', ') : 'not in any game';
    const when = item.t != null ? `${item.entries.find((e) => e.t === item.t)?.tKind === 'seen' ? 'seen ' : ''}${fmtDate(item.t)}` : '';
    li.append(code, el('span', 'cc-row-state', item.label), el('span', 'cc-row-meta', [games, when].filter(Boolean).join(' · ')));
    return li;
  });
  summaryEl.replaceChildren(...rows);
}

function analyze() {
  const text = input.value;
  const hasText = text.trim().length > 0;
  clearBtn.hidden = !hasText;
  previewEl.hidden = !hasText;
  if (!hasText) {
    previewEl.replaceChildren();
    renderSummary({ total: 0 });
    return;
  }
  const analysis = analyzeText(text, index);
  renderPreview(analysis);
  renderSummary(analysis);
}

function renderHistory() {
  const groups = buildHistory(GAME_LIST, storage);
  const total = groups.reduce((n, g) => n + g.entries.length, 0);
  historyCount.textContent = String(total);
  if (!total) {
    historyBody.replaceChildren(el('p', 'cc-empty', 'No codes redeemed or marked yet.'));
    return;
  }
  historyBody.replaceChildren(...groups.map((g) => {
    const section = el('div', 'cc-hist-group');
    section.append(el('h3', 'cc-hist-game', `${g.game} (${g.entries.length})`));
    const ul = el('ul', 'cc-hist-list');
    for (const e of g.entries) {
      const li = el('li', `cc-hist-row cc-${e.tone}`);
      li.append(el('span', 'cc-hist-code', e.code), el('span', 'cc-hist-state', e.label), el('span', 'cc-hist-date', fmtDate(e.t)));
      ul.append(li);
    }
    section.append(ul);
    return section;
  }));
}

async function reload() {
  storage = (await chrome.storage.local.get(STORAGE_KEYS)) || {};
  index = buildIndex(GAME_LIST, storage);
  analyze();
  renderHistory();
}

if (card && input) {
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(analyze, DEBOUNCE_MS);
  });
  clearBtn.addEventListener('click', () => {
    input.value = '';
    analyze();
    input.focus();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (STORAGE_KEYS.some((k) => k in changes)) reload();
  });
  reload();
}
