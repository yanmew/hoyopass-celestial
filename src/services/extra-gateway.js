// Fork additions: Arknights: Endfield (SKPORT) daily check-in and
// manual-redeem code lists scraped from a public code page.
import { md5Hex } from '../utils/md5.js';

const SKPORT = Object.freeze({
  ACCOUNT_TOKEN: 'https://web-api.gryphline.com/cookie_store/account_token',
  GRANT: 'https://as.gryphline.com/user/oauth2/v2/grant',
  GENERATE_CRED: 'https://zonai.skport.com/web/v1/user/auth/generate_cred_by_code',
  REFRESH: 'https://zonai.skport.com/web/v1/auth/refresh',
  BINDING: 'https://zonai.skport.com/api/v1/game/player/binding',
  ATTENDANCE: 'https://zonai.skport.com/web/v1/game/endfield/attendance',
  APP_CODE: '6eb76d4e13aa36e6',
  PLATFORM: '3',
  VNAME: '1.2.0'
});

const ALLOWED_HOSTS = new Set([
  'web-api.gryphline.com',
  'as.gryphline.com',
  'zonai.skport.com',
  'www.pockettactics.com',
  'hoyo-codes.seria.moe',
  'www.crimsonwitch.com'
]);

const TIMEOUT_MS = 15000;
const MAX_PAGE_BYTES = 3 * 1024 * 1024;

function guardedFetch(url, options = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !ALLOWED_HOSTS.has(parsed.hostname)) {
    throw new Error(`SECURITY_ERROR: Host ${parsed.hostname} is not allowed.`);
  }
  return fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

async function readJson(resp) {
  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch {
    return { __nonJson: true, httpStatus: resp.status, snippet: text.slice(0, 80) };
  }
}

async function hmacSha256Hex(key, message) {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function signV2(path, timestamp, salt) {
  const headerJson = JSON.stringify({ platform: SKPORT.PLATFORM, timestamp, dId: '', vName: SKPORT.VNAME });
  return md5Hex(await hmacSha256Hex(salt, `${path}${timestamp}${headerJson}`));
}

function skportHeaders(cred, extra = {}) {
  return {
    'Content-Type': 'application/json',
    cred,
    platform: SKPORT.PLATFORM,
    vName: SKPORT.VNAME,
    timestamp: String(Math.floor(Date.now() / 1000)),
    'sk-language': 'en',
    ...extra
  };
}

/** Result shape mirrors the HoYo sign results used by the background runner. */
function fail(status, apiMessage, retcode = -1) {
  return { success: false, status, retcode, apiMessage: apiMessage || '' };
}

export async function endfieldCheckIn() {
  // 1. Long-lived account token from the user's Gryphline web session cookies.
  const tokenResp = await guardedFetch(SKPORT.ACCOUNT_TOKEN, { credentials: 'include' });
  const tokenJson = await readJson(tokenResp);
  const accountToken = tokenJson?.data?.content || tokenJson?.data?.token;
  if (!accountToken) {
    return fail('NOT_LOGGED_IN', tokenJson?.message || tokenJson?.msg || 'Gryphline login required', -100);
  }

  // 2. OAuth code -> SKPORT cred.
  const grantJson = await readJson(await guardedFetch(SKPORT.GRANT, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: accountToken, appCode: SKPORT.APP_CODE, type: 0 })
  }));
  const code = grantJson?.data?.code;
  if (grantJson?.status !== 0 || !code) {
    return fail('NOT_LOGGED_IN', grantJson?.msg || 'OAuth grant failed', -100);
  }

  const credJson = await readJson(await guardedFetch(SKPORT.GENERATE_CRED, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json', platform: SKPORT.PLATFORM },
    body: JSON.stringify({ code, kind: 1 })
  }));
  const cred = credJson?.data?.cred;
  if (credJson?.code !== 0 || !cred) {
    return fail('API_ERROR', credJson?.message || 'Could not create SKPORT credential', credJson?.code ?? -1);
  }

  // 3. Signing key.
  let salt = credJson?.data?.token || '';
  const refreshJson = await readJson(await guardedFetch(SKPORT.REFRESH, {
    method: 'GET', credentials: 'omit', headers: skportHeaders(cred)
  }));
  if (refreshJson?.code === 0 && refreshJson?.data?.token) {
    salt = refreshJson.data.token;
  }
  if (!salt) {
    return fail('API_ERROR', refreshJson?.message || 'Could not get signing token', refreshJson?.code ?? -1);
  }

  // 4. Game role.
  const bindingPath = '/api/v1/game/player/binding';
  let headers = skportHeaders(cred);
  headers.sign = await signV2(bindingPath, headers.timestamp, salt);
  const bindingJson = await readJson(await guardedFetch(SKPORT.BINDING, { method: 'GET', credentials: 'omit', headers }));
  if (bindingJson?.code !== 0) {
    return fail('API_ERROR', bindingJson?.message || 'Binding lookup failed', bindingJson?.code ?? -1);
  }
  let gameRole = null;
  for (const app of bindingJson?.data?.list || []) {
    if (app.appCode !== 'endfield') continue;
    for (const binding of app.bindingList || []) {
      const role = binding.defaultRole || binding.roles?.[0];
      if (role?.roleId) {
        gameRole = `3_${role.roleId}_${role.serverId}`;
        break;
      }
    }
    if (gameRole) break;
  }
  if (!gameRole) {
    return { success: false, status: 'NO_CHARACTER', retcode: -1, apiMessage: 'No Endfield character bound' };
  }

  // 5. Attendance.
  const attendancePath = '/web/v1/game/endfield/attendance';
  headers = skportHeaders(cred, { 'sk-game-role': gameRole, dId: '' });
  headers.sign = await signV2(attendancePath, headers.timestamp, salt);
  const attJson = await readJson(await guardedFetch(SKPORT.ATTENDANCE, { method: 'POST', credentials: 'omit', headers }));
  if (attJson?.code === 0) {
    const rewards = (attJson.data?.awardIds || [])
      .map(a => attJson.data?.resourceInfoMap?.[a.id])
      .filter(Boolean)
      .map(r => `${r.name} x${r.count}`);
    return {
      success: true,
      status: 'OK',
      retcode: 0,
      alreadySigned: false,
      rewards,
      totalSignDay: Number(attJson.data?.signInCount || 0)
    };
  }
  const msg = String(attJson?.message || '');
  if (attJson?.code === 10001 || attJson?.code === 1001 || /already|signed/i.test(msg)) {
    return { success: true, status: 'ALREADY_SIGNED', retcode: attJson.code, alreadySigned: true, apiMessage: msg };
  }
  if (attJson?.code === 10002) {
    return fail('NOT_LOGGED_IN', msg || 'SKPORT session expired', -100);
  }
  return fail('API_ERROR', msg || (attJson?.__nonJson ? `HTTP ${attJson.httpStatus}` : 'Attendance failed'), attJson?.code ?? -1);
}

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&#0?39;|&apos;|&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&#8211;|&ndash;/g, '-')
    .replace(/&#8217;|&rsquo;/g, "'");
}

/**
 * Parses a Pocket Tactics style code page: the active list is a <ul> whose items look like
 * <li><strong>CODE</strong> - reward</li>, placed before the "How do I redeem" section.
 * Returns [{ code, reward }].
 */
export function parseCodePage(html) {
  const stopMatch = html.search(/<h2[^>]*>\s*How (?:do I|to) redeem/i);
  const segment = stopMatch > 0 ? html.slice(0, stopMatch) : html;
  const out = [];
  const seen = new Set();
  const re = /<li[^>]*>\s*<strong[^>]*>\s*([A-Za-z0-9]{4,30})\s*<\/strong>([\s\S]{0,400}?)<\/li>/g;
  let m;
  while ((m = re.exec(segment))) {
    const code = m[1].toUpperCase();
    if (seen.has(code)) continue;
    seen.add(code);
    const reward = decodeEntities(m[2].replace(/<[^>]+>/g, '')).replace(/^\s*[-–:]\s*/, '').trim();
    out.push({ code, reward: reward.slice(0, 160) });
  }
  return out;
}

const CODE_RE = /^[A-Z0-9]{4,30}$/;

// Community-maintained list (same API the stock games use). Pocket Tactics lags
// behind (e.g. 4 of 13 Petit Planet codes on 2026-12-06), so both are merged.
async function fetchHoyoCodesApi(param) {
  const resp = await guardedFetch(`https://hoyo-codes.seria.moe/codes?game=${encodeURIComponent(param)}`, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store'
  });
  if (!resp.ok) throw new Error(`HTTP_ERROR_${resp.status}`);
  const text = await resp.text();
  if (text.length > MAX_PAGE_BYTES) throw new Error('SECURITY_ERROR: Code list too large.');
  const data = JSON.parse(text);
  const raw = Array.isArray(data) ? data : (Array.isArray(data?.codes) ? data.codes : []);
  const out = [];
  for (const item of raw) {
    const code = String(typeof item === 'string' ? item : item?.code || '').trim().toUpperCase();
    const status = typeof item === 'object' && item?.status ? String(item.status).toLowerCase() : 'ok';
    if (!CODE_RE.test(code) || !['ok', 'active', 'valid'].includes(status)) continue;
    const reward = typeof item?.rewards === 'string' ? item.rewards.trim().slice(0, 160) : '';
    out.push({ code, reward });
  }
  return out;
}

// Crimson Witch (Next.js) embeds the full list as `initialCodes` in the RSC flight
// payload (self.__next_f.push([1,"..."])); the static HTML says "no active codes".
function sliceJsonArray(text, start) {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

export function parseCrimsonWitchPage(html, nowMs = Date.now()) {
  let flight = '';
  const pushRe = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  while ((m = pushRe.exec(html))) {
    try { flight += JSON.parse(m[1]); } catch { /* skip malformed chunk */ }
  }
  let list = null;
  for (const text of [flight, html]) {
    const at = text.indexOf('"initialCodes":[');
    if (at < 0) continue;
    const arr = sliceJsonArray(text, at + '"initialCodes":'.length);
    if (!arr) continue;
    try { list = JSON.parse(arr); break; } catch { /* try next */ }
  }
  if (!Array.isArray(list)) throw new Error('PARSE_ERROR: Crimson Witch code list not found.');

  const out = [];
  for (const item of list) {
    const code = String(item?.code || '').trim().toUpperCase();
    if (!CODE_RE.test(code)) continue;
    const expires = item?.expires ? Date.parse(item.expires) : NaN;
    const starts = item?.start_date ? Date.parse(item.start_date) : NaN;
    if (Number.isFinite(expires) && expires <= nowMs) continue;
    if (Number.isFinite(starts) && starts > nowMs) continue;
    const reward = Array.isArray(item?.rewards)
      ? item.rewards.map(r => `${r?.item ?? ''}${r?.qty ? ` x${r.qty}` : ''}`.trim()).filter(Boolean).join(', ')
      : '';
    out.push({ code, reward: reward.slice(0, 160) });
  }
  return out;
}

async function fetchCrimsonWitch(slug) {
  const resp = await guardedFetch(`https://www.crimsonwitch.com/codes/${encodeURIComponent(slug)}`, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store'
  });
  if (!resp.ok) throw new Error(`HTTP_ERROR_${resp.status}`);
  const text = await resp.text();
  if (text.length > MAX_PAGE_BYTES) throw new Error('SECURITY_ERROR: Code page too large.');
  return parseCrimsonWitchPage(text);
}

async function fetchCodePage(url) {
  const resp = await guardedFetch(url, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store'
  });
  if (!resp.ok) {
    throw new Error(`HTTP_ERROR_${resp.status}`);
  }
  const text = await resp.text();
  if (text.length > MAX_PAGE_BYTES) {
    throw new Error('SECURITY_ERROR: Code page too large.');
  }
  return parseCodePage(text);
}

export async function fetchManualCodeDetails(gameConfig) {
  const sources = [];
  if (gameConfig?.hoyoCodesParam) sources.push(fetchHoyoCodesApi(gameConfig.hoyoCodesParam));
  if (gameConfig?.crimsonWitchSlug) sources.push(fetchCrimsonWitch(gameConfig.crimsonWitchSlug));
  if (gameConfig?.codeSourceUrl) sources.push(fetchCodePage(gameConfig.codeSourceUrl));
  if (sources.length === 0) return [];

  const results = await Promise.allSettled(sources);
  const ok = results.filter(r => r.status === 'fulfilled');
  if (ok.length === 0) throw results[0].reason;

  const byCode = new Map();
  for (const r of ok) {
    for (const d of r.value) {
      const prev = byCode.get(d.code);
      if (!prev) byCode.set(d.code, { ...d });
      else if (!prev.reward && d.reward) prev.reward = d.reward;
    }
  }
  const list = [...byCode.values()];
  if (list.length > 60) {
    throw new Error('SECURITY_ERROR: Too many codes parsed.');
  }
  return list;
}
