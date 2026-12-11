// Fork: Code checker — pure logic (no DOM, no chrome.*), unit-tested in tests/code-checker.test.mjs.
// Finds redeem-code candidates in pasted text and classifies them against what the extension knows.
import { STATUS_MAP } from '../config/constants.js';

export const STATES = Object.freeze({
  REDEEMED: 'redeemed',
  MARKED: 'marked',
  ALREADY: 'already',
  EXPIRED: 'expired',
  INVALID: 'invalid',
  FAILED: 'failed',
  PENDING: 'pending',
  KNOWN: 'known',
  UNKNOWN: 'unknown'
});

export const STATE_LABELS = Object.freeze({
  redeemed: 'Redeemed',
  marked: 'Marked used',
  already: 'Already used',
  expired: 'Expired',
  invalid: 'Invalid',
  failed: 'Failed',
  pending: 'Pending retry',
  known: 'Known – not tried yet',
  unknown: 'Unknown'
});

// Colour family used by the UI: ok = lavender, info = crystal blue, bad = rose, none = dashed outline.
export const STATE_TONES = Object.freeze({
  redeemed: 'ok',
  marked: 'ok',
  already: 'ok',
  pending: 'info',
  known: 'info',
  failed: 'bad',
  expired: 'bad',
  invalid: 'bad',
  unknown: 'none'
});

// Which state wins when the same code shows up for several games (lower index = stronger).
const STATE_PRIORITY = ['redeemed', 'marked', 'already', 'known', 'pending', 'failed', 'expired', 'invalid'];

const MIN_LEN = 5;
const MAX_LEN = 24;

// All-caps words that are common in code-sharing posts and are never codes.
const NOISE_WORDS = new Set([
  'CODE', 'CODES', 'REDEEM', 'REDEEMED', 'REWARD', 'REWARDS', 'UPDATE', 'UPDATES', 'FREE', 'LIMITED',
  'GLOBAL', 'EXPIRES', 'EXPIRED', 'NEWS', 'ALERT', 'NOTE', 'EVENT', 'PATCH', 'LIVE', 'STREAM',
  'TODAY', 'GAMES', 'GAME', 'HURRY', 'ENJOY', 'THANKS', 'WARNING', 'PRIMOGEMS', 'STELLAR', 'JADE'
]);

const URL_RE = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S*/gi;
const TAG_RE = /[#@][\p{L}\p{N}_]+/gu;
const TOKEN_RE = /[A-Za-z0-9]+/g;

/** Replaces URLs, #hashtags and @mentions with spaces of the same length (offsets stay valid). */
export function maskNonCandidates(text) {
  const blank = (m) => ' '.repeat(m.length);
  return String(text ?? '').replace(URL_RE, blank).replace(TAG_RE, blank);
}

/**
 * Finds candidate tokens in `text`.
 * Candidate = token of 5..24 [A-Za-z0-9] that is ALL-CAPS/digits (with at least one letter) in the
 * original text, OR any token that case-insensitively equals a known code (`knownUpper`: Set of UPPERCASE codes).
 * @returns {{code:string,text:string,start:number,end:number,viaKnown:boolean}[]} occurrences in text order
 */
export function extractOccurrences(text, knownUpper = new Set()) {
  const src = String(text ?? '');
  const masked = maskNonCandidates(src);
  const out = [];
  for (const m of masked.matchAll(TOKEN_RE)) {
    const token = m[0];
    const upper = token.toUpperCase();
    const isKnown = knownUpper.has(upper);
    let ok = isKnown;
    if (!ok && token.length >= MIN_LEN && token.length <= MAX_LEN) {
      ok = token === upper && /[A-Z]/.test(token) && !NOISE_WORDS.has(upper);
    }
    if (ok) out.push({ code: upper, text: token, start: m.index, end: m.index + token.length, viaKnown: isKnown && token !== upper });
  }
  return out;
}

/** Unique candidate codes (uppercase) in order of first appearance. */
export function extractCandidates(text, knownUpper = new Set()) {
  const seen = new Set();
  const codes = [];
  for (const o of extractOccurrences(text, knownUpper)) {
    if (!seen.has(o.code)) {
      seen.add(o.code);
      codes.push(o.code);
    }
  }
  return codes;
}

/** Maps a redeemed_<gameBiz> entry to one of STATES. */
export function stateFromEntry(entry) {
  switch (entry?.s) {
    case STATUS_MAP.SUCCESS: return entry.manual ? STATES.MARKED : STATES.REDEEMED;
    case STATUS_MAP.ALREADY_CLAIMED: return STATES.ALREADY;
    case STATUS_MAP.EXPIRED: return STATES.EXPIRED;
    case STATUS_MAP.INVALID: return STATES.INVALID;
    case STATUS_MAP.PENDING_RETRY: return STATES.PENDING;
    default: return STATES.FAILED;
  }
}

/**
 * Builds a lookup of everything the extension knows.
 * @param {{gameBiz:string,name:string}[]} games
 * @param {Record<string,any>} storage values of chrome.storage.local (redeemed_*, active_codes_*, manual_codes_*)
 * @returns {Map<string,{gameBiz:string,game:string,state:string,t:number|null,tKind:'redeemed'|'seen'|null}[]>}
 */
export function buildIndex(games, storage = {}) {
  const index = new Map();
  const add = (code, entry) => {
    const key = String(code).toUpperCase();
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(entry);
  };
  for (const g of games) {
    const redeemed = storage[`redeemed_${g.gameBiz}`] || {};
    const manual = storage[`manual_codes_${g.gameBiz}`] || {};
    const active = new Set([...(storage[`active_codes_${g.gameBiz}`] || []), ...(manual.active || [])]);
    const redeemedUpper = new Set();
    for (const [code, entry] of Object.entries(redeemed)) {
      redeemedUpper.add(code.toUpperCase());
      add(code, {
        gameBiz: g.gameBiz,
        game: g.name,
        state: stateFromEntry(entry),
        t: Number.isFinite(entry?.t) ? entry.t : null,
        tKind: Number.isFinite(entry?.t) ? 'redeemed' : null
      });
    }
    for (const code of active) {
      if (redeemedUpper.has(String(code).toUpperCase())) continue;
      const seenMs = manual.firstSeen?.[code];
      add(code, {
        gameBiz: g.gameBiz,
        game: g.name,
        state: STATES.KNOWN,
        t: Number.isFinite(seenMs) ? Math.floor(seenMs / 1000) : null,
        tKind: Number.isFinite(seenMs) ? 'seen' : null
      });
    }
  }
  return index;
}

/** Strongest state among a code's per-game entries. */
export function bestState(entries) {
  let best = null;
  let bestRank = Infinity;
  for (const e of entries) {
    const rank = STATE_PRIORITY.indexOf(e.state);
    if (rank !== -1 && rank < bestRank) {
      best = e.state;
      bestRank = rank;
    }
  }
  return best || STATES.UNKNOWN;
}

/**
 * Analyses pasted text against the index.
 * @returns {{
 *   items: {code:string,state:string,label:string,tone:string,known:boolean,entries:object[],t:number|null}[],
 *   segments: {text:string,code?:string,state?:string,tone?:string}[],
 *   total:number, knownCount:number
 * }}
 */
export function analyzeText(text, index) {
  const src = String(text ?? '');
  const knownUpper = new Set(index.keys());
  const occurrences = extractOccurrences(src, knownUpper);

  const itemByCode = new Map();
  for (const o of occurrences) {
    if (itemByCode.has(o.code)) continue;
    const entries = index.get(o.code) || [];
    const state = entries.length ? bestState(entries) : STATES.UNKNOWN;
    const dated = entries.filter((e) => e.t != null).sort((a, b) => b.t - a.t)[0];
    itemByCode.set(o.code, {
      code: o.code,
      state,
      label: STATE_LABELS[state],
      tone: STATE_TONES[state],
      known: entries.length > 0,
      entries,
      t: dated ? dated.t : null
    });
  }

  const segments = [];
  let pos = 0;
  for (const o of occurrences) {
    if (o.start > pos) segments.push({ text: src.slice(pos, o.start) });
    const item = itemByCode.get(o.code);
    segments.push({ text: src.slice(o.start, o.end), code: o.code, state: item.state, tone: item.tone });
    pos = o.end;
  }
  if (pos < src.length) segments.push({ text: src.slice(pos) });

  const items = [...itemByCode.values()];
  return { items, segments, total: items.length, knownCount: items.filter((i) => i.known).length };
}

/**
 * Per-game redemption history from redeemed_<gameBiz>, newest first. Games with no entries are omitted.
 * @returns {{gameBiz:string,game:string,entries:{code:string,state:string,label:string,tone:string,t:number|null}[]}[]}
 */
export function buildHistory(games, storage = {}) {
  const groups = [];
  for (const g of games) {
    const redeemed = storage[`redeemed_${g.gameBiz}`] || {};
    const entries = Object.entries(redeemed).map(([code, entry]) => {
      const state = stateFromEntry(entry);
      return {
        code,
        state,
        label: STATE_LABELS[state],
        tone: STATE_TONES[state],
        t: Number.isFinite(entry?.t) ? entry.t : null
      };
    });
    if (!entries.length) continue;
    entries.sort((a, b) => (b.t ?? -1) - (a.t ?? -1) || a.code.localeCompare(b.code));
    groups.push({ gameBiz: g.gameBiz, game: g.name, entries });
  }
  return groups;
}

/** Storage keys the checker reads for the given games. */
export function storageKeysFor(games) {
  return games.flatMap((g) => [`redeemed_${g.gameBiz}`, `active_codes_${g.gameBiz}`, `manual_codes_${g.gameBiz}`]);
}
