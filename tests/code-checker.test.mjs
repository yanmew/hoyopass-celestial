import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STATES, extractCandidates, extractOccurrences, buildIndex, analyzeText, buildHistory, stateFromEntry, bestState
} from '../src/popup/code-checker.js';

const SAMPLE = `Season of Snowfall waiting room ❄️
⭐Get #PetitPlanet http://hoyo.link/l1npVsD4E
PTPL1204 - 10 Curio Whistles
CUPTPL1204 - 1 Quartz, 10 Stone & 100 Dough
EB6BZW2FK4YV - 1 Sea Whistle & 60 Lucasprouts
PTPL1204COZY - 3 Quartz & 60 Lucasprouts
NEWCODE99 - test
#PetitPlanetCC #PTPLCreationEventS1
https://www.youtube.com/watch?v=Q24njStsD2Y`;

const GAMES = [
  { gameBiz: 'hk4e_global', name: 'Genshin Impact' },
  { gameBiz: 'hyg_global', name: 'Petit Planet' },
  { gameBiz: 'skport_endfield', name: 'Arknights: Endfield' }
];

const STORAGE = {
  redeemed_hyg_global: {
    CUPTPL1204: { manual: true, r: 0, s: 0, t: 1780000300 },
    PTPL1204MUFFIN: { r: 0, s: 1, t: 1780000200 },
    PTPL1204WINX: { r: 0, s: 0, t: 1780000100 },
    PTPL1204: { r: 0, s: 0, t: 1780000400 }
  },
  active_codes_hyg_global: ['PTPL1204', 'PTPL1204COZY'],
  manual_codes_skport_endfield: { active: ['EB6BZW2FK4YV'], firstSeen: { EB6BZW2FK4YV: 1780000500000 }, rewards: {} },
  redeemed_hk4e_global: { GENSHINGIFT: { r: 3, s: 2, t: 1770000000 } }
};

test('extracts only code-like tokens; URLs and hashtags never become candidates', () => {
  const codes = extractCandidates(SAMPLE);
  assert.deepEqual(codes, ['PTPL1204', 'CUPTPL1204', 'EB6BZW2FK4YV', 'PTPL1204COZY', 'NEWCODE99']);
  for (const bad of ['L1NPVSD4E', 'Q24NJSTSD2Y', 'PETITPLANETCC', 'PTPLCREATIONEVENTS1', 'PETITPLANET', 'HOYO', 'LINK']) {
    assert.ok(!codes.includes(bad), `${bad} must not be a candidate`);
  }
});

test('occurrence offsets point at the original text', () => {
  for (const o of extractOccurrences(SAMPLE)) {
    assert.equal(SAMPLE.slice(o.start, o.end), o.text);
  }
});

test('dedupes, ignores pure numbers, short tokens and noise words', () => {
  assert.deepEqual(extractCandidates('ABCDE12 abcde12x ABCDE12 123456 UID HSR ZZZ CODES REDEEM 99999'), ['ABCDE12']);
});

test('lowercase text matches a known code case-insensitively', () => {
  const idx = buildIndex(GAMES, STORAGE);
  const a = analyzeText('use ptpl1204cozy today', idx);
  assert.equal(a.total, 1);
  assert.equal(a.items[0].code, 'PTPL1204COZY');
  assert.equal(a.items[0].known, true);
});

test('classifies the sample against a synthetic index', () => {
  const idx = buildIndex(GAMES, STORAGE);
  const a = analyzeText(SAMPLE, idx);
  const byCode = Object.fromEntries(a.items.map((i) => [i.code, i]));

  assert.equal(a.total, 5);
  assert.equal(a.knownCount, 4);
  assert.equal(byCode.PTPL1204.state, STATES.REDEEMED);
  assert.equal(byCode.PTPL1204.entries[0].gameBiz, 'hyg_global');
  assert.equal(byCode.PTPL1204.t, 1780000400);
  assert.equal(byCode.CUPTPL1204.state, STATES.MARKED);
  assert.equal(byCode.EB6BZW2FK4YV.state, STATES.KNOWN);
  assert.equal(byCode.EB6BZW2FK4YV.entries[0].game, 'Arknights: Endfield');
  assert.equal(byCode.EB6BZW2FK4YV.t, 1780000500);
  assert.equal(byCode.PTPL1204COZY.state, STATES.KNOWN);
  assert.equal(byCode.NEWCODE99.state, STATES.UNKNOWN);
  assert.equal(byCode.NEWCODE99.known, false);
  assert.equal(byCode.NEWCODE99.tone, 'none');
});

test('segments rebuild the original text and flag only candidates', () => {
  const a = analyzeText(SAMPLE, buildIndex(GAMES, STORAGE));
  assert.equal(a.segments.map((s) => s.text).join(''), SAMPLE);
  const flagged = a.segments.filter((s) => s.code).map((s) => s.text);
  assert.deepEqual(flagged, ['PTPL1204', 'CUPTPL1204', 'EB6BZW2FK4YV', 'PTPL1204COZY', 'NEWCODE99']);
});

test('maps every STATUS_MAP value to a state', () => {
  assert.equal(stateFromEntry({ s: 0 }), STATES.REDEEMED);
  assert.equal(stateFromEntry({ s: 0, manual: true }), STATES.MARKED);
  assert.equal(stateFromEntry({ s: 1 }), STATES.ALREADY);
  assert.equal(stateFromEntry({ s: 2 }), STATES.EXPIRED);
  assert.equal(stateFromEntry({ s: 3 }), STATES.INVALID);
  assert.equal(stateFromEntry({ s: 4 }), STATES.FAILED);
  assert.equal(stateFromEntry({ s: 5 }), STATES.PENDING);
});

test('a code seen in several games keeps every game and the strongest state', () => {
  const idx = buildIndex(GAMES, {
    redeemed_hk4e_global: { SHARED123: { s: 2, t: 10 } },
    redeemed_hyg_global: { SHARED123: { s: 0, t: 20 } }
  });
  const entries = idx.get('SHARED123');
  assert.equal(entries.length, 2);
  assert.equal(bestState(entries), STATES.REDEEMED);
  assert.deepEqual(entries.map((e) => e.gameBiz).sort(), ['hk4e_global', 'hyg_global']);
});

test('active code already redeemed is reported once, as redeemed', () => {
  const idx = buildIndex(GAMES, STORAGE);
  assert.equal(idx.get('PTPL1204').length, 1);
});

test('history is grouped by game (games order), newest first, with readable states', () => {
  const h = buildHistory(GAMES, STORAGE);
  assert.deepEqual(h.map((g) => g.gameBiz), ['hk4e_global', 'hyg_global']);
  assert.deepEqual(h[1].entries.map((e) => e.code), ['PTPL1204', 'CUPTPL1204', 'PTPL1204MUFFIN', 'PTPL1204WINX']);
  assert.deepEqual(h[1].entries.map((e) => e.label), ['Redeemed', 'Marked used', 'Already used', 'Redeemed']);
  assert.equal(h[0].entries[0].label, 'Expired');
});

test('empty input is harmless', () => {
  const a = analyzeText('', buildIndex(GAMES, {}));
  assert.deepEqual(a, { items: [], segments: [], total: 0, knownCount: 0 });
});
