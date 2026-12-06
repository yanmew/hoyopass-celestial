import { ALARM_NAMES, MESSAGE_TYPES, STATUS_MAP, UNINSTALL_URL } from '../config/constants.js';
import { GAMES } from '../config/games.js';
import { resolveLanguage, getGameLocalized, t } from '../utils/i18n.js';
import {
  getHoyoTodayDateString,
  getNextHoyoDailySignTimestamp,
  computeJitteredDelayMs
} from '../services/state-store.js';
import { API_STATUS, ERROR_KIND, classifyGatewayError, isNotLoggedIn } from '../services/api-gateway.js';
import { formatApiFailureDetail } from '../utils/message-formatter.js';
import { toGaGameKey, toRedeemTrigger, toCheckinTrigger } from '../services/analytics-service.js';

const NOTIFICATION_PREFIXES = {
  REDEEM_LOGIN: 'login_required_',
  SIGN_LOGIN: 'sign_login_required_',
  SIGN_CAPTCHA: 'sign_captcha_',
  MANUAL_CODE: 'manual_code_'
};

const NOTIFICATION_ROUTES = [
  {
    prefix: NOTIFICATION_PREFIXES.REDEEM_LOGIN,
    resolveUrl: (gameKey, lang) => getGameLocalized(gameKey, lang)?.giftSiteUrl
  },
  {
    prefix: NOTIFICATION_PREFIXES.SIGN_LOGIN,
    resolveUrl: (gameKey) => GAMES[gameKey]?.checkInSiteUrl
  },
  {
    prefix: NOTIFICATION_PREFIXES.MANUAL_CODE,
    resolveUrl: () => chrome.runtime.getURL('src/popup/popup.html?view=codes')
  },
  {
    prefix: NOTIFICATION_PREFIXES.SIGN_CAPTCHA,
    resolveUrl: (gameKey) => GAMES[gameKey]?.checkInSiteUrl
  }
];

const ALARM_ROUTES = {
  [ALARM_NAMES.AUTO_REDEEM]: { kind: 'REDEEM', resetRetry: true, triggerSource: 'ALARM' },
  [ALARM_NAMES.RETRY]: { kind: 'REDEEM', resetRetry: false, triggerSource: 'RETRY_ALARM' },
  [ALARM_NAMES.DAILY_SIGN]: { kind: 'SIGN', resetRetry: true, triggerSource: 'DAILY_ALARM' },
  [ALARM_NAMES.SIGN_RETRY]: { kind: 'SIGN', resetRetry: false, triggerSource: 'SIGN_RETRY_ALARM' }
};

const FLOW_SPECS = {
  REDEEM: {
    settingFlag: 'autoRedeemEnabled',
    retryAlarmName: ALARM_NAMES.RETRY,
    retryLogKey: 'logRetryRedeem',
    retryExhaustedLogKey: 'logRetryExhaustedRedeem',
    category: 'CODE',
    countPropName: 'redeemedCount',
    checkStorage: true,
    logBackoffAbort: true,
    notifyStorageWriteFailure: true,
    skippedDelayMs: 500,
    getLockKey: (triggerSource) => triggerSource,
    getNormalDelayMs: (config, randomFn) => computeJitteredDelayMs(
      config.INTER_REQUEST_DELAY_MS,
      config.INTER_REQUEST_JITTER_MAX_MS,
      randomFn
    ),
    extractCount: (res) => (res.success && !res.skipped && res.redeemedCount ? res.redeemedCount : 0),
    recordSuccessTimestamp: true,
    exceptionLogKey: 'logExceptionRedeem'
  },
  SIGN: {
    settingFlag: 'autoSignEnabled',
    retryAlarmName: ALARM_NAMES.SIGN_RETRY,
    retryLogKey: 'logRetrySign',
    retryExhaustedLogKey: 'logRetryExhaustedSign',
    category: 'SIGN',
    countPropName: 'signedCount',
    checkStorage: false,
    logBackoffAbort: false,
    notifyStorageWriteFailure: false,
    skippedDelayMs: 200,
    getLockKey: (triggerSource) => `SIGN_${triggerSource}`,
    getNormalDelayMs: (config, randomFn) => computeJitteredDelayMs(
      config.SIGN_GAME_DELAY_MS,
      config.SIGN_GAME_JITTER_MAX_MS,
      randomFn
    ),
    extractCount: (res) => (res.success && res.signed ? 1 : 0),
    recordSuccessTimestamp: false,
    exceptionLogKey: 'logExceptionSign'
  }
};

const MANUAL_CODES_ALARM = 'fork_manual_codes_alarm';
const MANUAL_CODES_PERIOD_MINUTES = 15;

function resolveEnabledGames(settings) {
  return (settings && Array.isArray(settings.enabledGames) && settings.enabledGames.length > 0)
    ? settings.enabledGames
    : Object.keys(GAMES);
}

function classifyRedeemRetcode(retcode) {
  if (isNotLoggedIn(retcode)) {
    return { codeStatus: null, skipMarkStatus: true, gaStatus: 'failed', errorReason: 'not_logged_in_hoyoverse', shouldBreak: true };
  }
  switch (retcode) {
    case 0:
      return { codeStatus: 'SUCCESS', gaStatus: 'success', errorReason: 'none', shouldBreak: false, skipMarkStatus: false };
    case -2017:
      return { codeStatus: 'ALREADY_CLAIMED', gaStatus: 'already_claimed', errorReason: 'none', shouldBreak: false, skipMarkStatus: false };
    case -2001:
      return { codeStatus: 'EXPIRED', gaStatus: 'expired', errorReason: 'none', shouldBreak: false, skipMarkStatus: false };
    case -2018:
      return { codeStatus: 'EXPIRED', gaStatus: 'already_claimed', errorReason: 'none', shouldBreak: false, skipMarkStatus: false };
    case -2016:
      return { codeStatus: null, skipMarkStatus: true, gaStatus: 'cooldown', errorReason: 'cooldown', shouldBreak: true, triggerBackoff: true };
    default:
      return { codeStatus: 'RETRY', gaStatus: 'failed', errorReason: 'unknown', shouldBreak: false, skipMarkStatus: false };
  }
}

function isTerminalCodeStatus(status) {
  return status === STATUS_MAP.SUCCESS ||
    status === STATUS_MAP.ALREADY_CLAIMED ||
    status === STATUS_MAP.EXPIRED ||
    status === STATUS_MAP.FAILED;
}

/**
 * Background の実行制御・スケジューリング・バックオフ・巡回ロジックを集約した深いモジュールを生成する。
 * 外部依存（MV3 API・時計・ストレージ・外部通信）は単一シーム（adapter）越しに注入する。
 */
export function createBackgroundRunner(adapter) {
  const { config, clock, runtime, alarms, notifications, tabs, store, gateway } = adapter;

  const resolveLang = (settings) => resolveLanguage(settings?.language, runtime.uiLanguage);

  const createBasicNotification = (id, title, message) => notifications.create(id, {
    type: 'basic',
    iconUrl: runtime.getURL('icons/icon128.png'),
    title,
    message
  });

  async function setupUninstallUrl() {
    if (!runtime.setUninstallURL) return;
    try {
      await runtime.setUninstallURL(UNINSTALL_URL);
    } catch (err) {
      console.warn('Failed to set uninstall URL:', err);
    }
  }

  async function setupRedeemAlarm() {
    const existing = await alarms.get(ALARM_NAMES.AUTO_REDEEM);
    if (!existing || existing.periodInMinutes !== config.REDEEM_INTERVAL_MINUTES) {
      await alarms.create(ALARM_NAMES.AUTO_REDEEM, {
        periodInMinutes: config.REDEEM_INTERVAL_MINUTES
      });
    }
  }

  async function setupDailySignAlarm() {
    const { minutes, created } = await store.getOrCreateDailySignJitterMinutes();
    const existing = await alarms.get(ALARM_NAMES.DAILY_SIGN);
    if (created || !existing || existing.periodInMinutes !== 1440) {
      await alarms.create(ALARM_NAMES.DAILY_SIGN, {
        when: getNextHoyoDailySignTimestamp(clock.now(), minutes),
        periodInMinutes: 1440
      });
    }
  }

  async function scheduleRetryAlarm(kind, explicitDelayMinutes = null) {
    const spec = FLOW_SPECS[kind];
    const existing = await alarms.get(spec.retryAlarmName);
    if (existing) {
      return { scheduled: false, exhausted: false, alreadyScheduled: true };
    }

    const slot = await store.consumeRetrySlot(kind, { explicitDelayMinutes });
    const settings = await store.getSettings();
    const lang = resolveLang(settings);

    if (!slot.allowed) {
      if (slot.shouldLogExhausted) {
        await store.addExecutionLog({
          type: 'WARN',
          category: spec.category,
          message: t(spec.retryExhaustedLogKey, [slot.maxAttempts], lang)
        });
      }
      return { scheduled: false, exhausted: true, attempt: slot.attempt };
    }

    await alarms.create(spec.retryAlarmName, { delayInMinutes: slot.delayMinutes });
    await store.addExecutionLog({
      type: 'INFO',
      category: spec.category,
      message: t(spec.retryLogKey, [slot.baseMinutes, slot.attempt, slot.maxAttempts], lang)
    });
    return {
      scheduled: true,
      exhausted: false,
      delayMinutes: slot.delayMinutes,
      attempt: slot.attempt
    };
  }

  async function waitCatchUpDelay() {
    const totalDelayMs = computeJitteredDelayMs(
      config.CATCH_UP_DELAY_MS,
      config.CATCH_UP_JITTER_MAX_MS,
      clock.random
    );
    if (!Number.isFinite(totalDelayMs) || totalDelayMs <= 0) {
      return;
    }

    const maxStepMs = config.CATCH_UP_KEEPALIVE_INTERVAL_MS;
    const stepLimit = (Number.isFinite(maxStepMs) && maxStepMs > 0) ? maxStepMs : totalDelayMs;
    let remainingMs = totalDelayMs;

    while (remainingMs > 0) {
      const chunkMs = Math.min(remainingMs, stepLimit);
      await clock.sleep(chunkMs);
      remainingMs -= chunkMs;
      if (remainingMs > 0) {
        try {
          await store.pingSessionKeepAlive();
        } catch {
          // keepalive ping の失敗でキャッチアップ本体を止めない
        }
      }
    }
  }

  async function handleHttpBackoff({
    category,
    gaEventName,
    gameKey,
    gameName,
    trigger,
    lang,
    res
  }) {
    const backoff = await store.recordBackoffFailure({ retryAfterMs: res.retryAfterMs });
    const errorReason = res.isRateLimited ? 'rate_limited' : 'server_error';
    await gateway.sendGAEvent(gaEventName, {
      game: toGaGameKey(gameKey),
      status: 'failed',
      error_reason: errorReason,
      trigger,
      lang
    });
    const boMsg = t('logHttpBackoff', [gameName, res.httpStatus, backoff.remainingMinutes], lang);
    await store.addExecutionLog({ type: 'WARN', category, gameKey, message: boMsg });
    return {
      success: false,
      skipped: false,
      backoffTriggered: true,
      status: res.status ?? (res.isRateLimited ? API_STATUS.RATE_LIMITED : API_STATUS.SERVER_ERROR),
      httpStatus: res.httpStatus,
      retcode: res.retcode,
      reason: boMsg,
      gameKey,
      gameName
    };
  }

  async function clearAuthAlertIfNeeded(kind) {
    const cleared = await store.clearNotLoggedIn(kind);
    if (cleared.changed) {
      await runtime.syncActionBadge();
    }
  }

  async function reportGameFailure({
    category,
    gaEvent,
    gameKey,
    gameName,
    trigger,
    lang,
    status,
    retcode,
    errorMessage,
    fallbackErrorReason = 'api_error',
    notLoggedInErrorReason = 'not_logged_in',
    shouldSendGa = true,
    notifPrefix,
    notifMsgKey
  }) {
    const notLoggedIn = status === API_STATUS.NOT_LOGGED_IN || isNotLoggedIn(retcode);
    const effectiveErrorReason = notLoggedIn ? notLoggedInErrorReason : fallbackErrorReason;
    if (shouldSendGa) {
      await gateway.sendGAEvent(gaEvent, {
        game: toGaGameKey(gameKey),
        status: 'failed',
        error_reason: effectiveErrorReason,
        trigger,
        lang
      });
    }

    await store.addExecutionLog({
      type: 'ERROR',
      category,
      gameKey,
      message: errorMessage
    });

    let shouldNotify = Boolean(notLoggedIn && notifPrefix && notifMsgKey);
    if (notLoggedIn) {
      const kind = category === 'SIGN' ? 'SIGN' : 'REDEEM';
      const alertRes = await store.recordNotLoggedIn(kind, { reason: effectiveErrorReason });
      await runtime.syncActionBadge();
      if (alertRes.shouldNotify === false) {
        shouldNotify = false;
      }
    }

    if (shouldNotify) {
      await createBasicNotification(
        `${notifPrefix}${gameKey}`,
        t('notifLoginTitle', [], lang),
        t(notifMsgKey, [gameName], lang)
      );
    }

    return {
      success: false,
      skipped: false,
      status: status ?? (notLoggedIn ? API_STATUS.NOT_LOGGED_IN : API_STATUS.API_ERROR),
      reason: errorMessage,
      retcode,
      gameKey,
      gameName
    };
  }

  async function reportHoyoverseRedeemNotLoggedIn({
    gameKey,
    gameName,
    trigger,
    lang,
    detailRes,
    shouldSendGa,
    redeemedCount = 0
  }) {
    const status = detailRes?.status ?? API_STATUS.NOT_LOGGED_IN;
    const retcode = detailRes?.retcode ?? -100;
    const failureRes = await reportGameFailure({
      category: 'CODE',
      gaEvent: 'code_redeem_result',
      gameKey,
      gameName,
      trigger,
      lang,
      status,
      retcode,
      errorMessage: t('logRedeemFailed', [gameName, formatApiFailureDetail(detailRes, lang), retcode], lang),
      fallbackErrorReason: 'unknown',
      notLoggedInErrorReason: 'not_logged_in_hoyoverse',
      shouldSendGa,
      notifPrefix: NOTIFICATION_PREFIXES.REDEEM_LOGIN,
      notifMsgKey: 'notifLoginMsgRedeem'
    });
    return { ...failureRes, redeemedCount };
  }

  // Fork: games whose codes can only be redeemed in-game. Fetch the public list,
  // remember when each code was first seen and notify about new ones.
  async function refreshManualCodes(gameKey, lang, { quiet = false } = {}) {
    const gameConfig = GAMES[gameKey];
    const gameName = getGameLocalized(gameKey, lang).name;
    const details = await gateway.fetchManualCodeDetails(gameConfig);
    const codes = details.map(d => d.code);
    await store.setActiveCodes(gameConfig.gameBiz, codes);

    const key = `manual_codes_${gameConfig.gameBiz}`;
    const data = await chrome.storage.local.get(key);
    const state = data?.[key] || { firstSeen: {}, rewards: {} };
    const nowMs = clock.now();
    const newCodes = codes.filter(code => !state.firstSeen[code]);
    for (const d of details) {
      if (!state.firstSeen[d.code]) state.firstSeen[d.code] = nowMs;
      if (d.reward) state.rewards[d.code] = d.reward;
    }
    state.active = codes;
    state.checkedAt = nowMs;
    await chrome.storage.local.set({ [key]: state });

    const redeemed = await store.getRedeemedCodes(gameConfig.gameBiz);
    const pending = codes.filter(code => !redeemed[code]);
    if (newCodes.length > 0) {
      const freshPending = newCodes.filter(code => !redeemed[code]);
      if (freshPending.length > 0) {
        await createBasicNotification(
          `${NOTIFICATION_PREFIXES.MANUAL_CODE}${gameKey}`,
          `${gameName}: ${freshPending.length === 1 ? 'new code' : `${freshPending.length} new codes`}`,
          `${freshPending.slice(0, 4).join(', ')}${freshPending.length > 4 ? '…' : ''}\nClick to open the list and copy.`
        );
      }
    }
    if (!quiet || newCodes.length > 0) await store.addExecutionLog({
      type: 'INFO',
      category: 'CODE',
      gameKey,
      message: `${gameName}: ${codes.length} active code(s), ${pending.length} not used yet${newCodes.length ? ` (${newCodes.length} new)` : ''}. Redeem in-game.`
    });
    return {
      success: true,
      skipped: true,
      reason: 'MANUAL_CODES',
      redeemedCount: 0,
      pendingCount: pending.length,
      gameKey,
      gameName
    };
  }

  async function pollManualCodes() {
    const settings = await store.getSettings();
    if (!settings.optInAccepted) return null;
    const lang = resolveLang(settings);
    const results = [];
    for (const gameKey of resolveEnabledGames(settings)) {
      if (GAMES[gameKey]?.redeemMode !== 'manual') continue;
      try {
        results.push(await refreshManualCodes(gameKey, lang, { quiet: true }));
      } catch (err) {
        results.push({ success: false, gameKey, reason: String(err?.message || err) });
      }
    }
    return results;
  }

  async function redeemForGame(gameKey, lang, triggerSource) {
    const gameConfig = GAMES[gameKey];
    if (!gameConfig) {
      return { success: false, reason: t('errUnknownGameKey', [gameKey], lang), gameKey };
    }

    const trigger = toRedeemTrigger(triggerSource);
    const gameName = getGameLocalized(gameKey, lang).name;

    if (gameConfig.redeemMode === 'manual') {
      return refreshManualCodes(gameKey, lang);
    }

    let activeCodes = [];
    try {
      activeCodes = await gateway.fetchValidCodes(gameKey);
      await store.setActiveCodes(gameConfig.gameBiz, activeCodes);
    } catch (fetchErr) {
      const { httpStatus, gaErrorType } = classifyGatewayError(fetchErr);
      await gateway.sendGAEvent('code_list_fetch_error', {
        game: toGaGameKey(gameKey),
        http_status: httpStatus,
        error_type: gaErrorType,
        lang
      });
      throw fetchErr;
    }

    const redeemed = await store.getRedeemedCodes(gameConfig.gameBiz);
    const pendingCodes = activeCodes.filter(cdkey => {
      const entry = redeemed[cdkey];
      return !(entry && isTerminalCodeStatus(entry.s));
    });

    // 未処理コード 0 件時は非公開 HoYoverse/HoYoLAB API を一切呼ばない
    if (pendingCodes.length === 0) {
      await store.pruneHistoryIfExceeded(gameConfig.gameBiz, activeCodes);
      await store.addExecutionLog({
        type: 'INFO',
        category: 'CODE',
        gameKey,
        message: t('logRedeemComplete', [gameName, 0], lang)
      });
      return {
        success: true,
        skipped: true,
        reason: 'NO_PENDING_CODES',
        redeemedCount: 0,
        gameKey,
        gameName
      };
    }

    const roleRes = await gateway.getUserGameRoles(gameConfig.gameBiz);
    if (!roleRes.success) {
      if (roleRes.shouldBackoff) {
        return handleHttpBackoff({
          category: 'CODE',
          gaEventName: 'code_redeem_result',
          gameKey,
          gameName,
          trigger,
          lang,
          res: roleRes
        });
      }
      if (
        roleRes.status === API_STATUS.NO_CHARACTER ||
        roleRes.status === API_STATUS.INVALID_ROLE ||
        roleRes.retcode === -1 ||
        roleRes.retcode === -2
      ) {
        if (!roleRes.hoyoverseNotLoggedIn) {
          await clearAuthAlertIfNeeded('REDEEM');
        }
        await store.addExecutionLog({
          type: 'INFO',
          category: 'CODE',
          gameKey,
          message: t('logNoCharSkip', [gameName], lang)
        });
        return {
          success: true,
          skipped: true,
          status: roleRes.status ?? API_STATUS.NO_CHARACTER,
          reason: 'NO_CHARACTER',
          gameKey,
          gameName
        };
      }

      return reportGameFailure({
        category: 'CODE',
        gaEvent: 'code_redeem_result',
        gameKey,
        gameName,
        trigger,
        lang,
        status: roleRes.status,
        retcode: roleRes.retcode,
        errorMessage: t('logRoleFetchFailedRedeem', [gameName, formatApiFailureDetail(roleRes, lang), roleRes.retcode], lang),
        fallbackErrorReason: 'unknown',
        notLoggedInErrorReason: 'not_logged_in',
        shouldSendGa: true,
        notifPrefix: NOTIFICATION_PREFIXES.REDEEM_LOGIN,
        notifMsgKey: 'notifLoginMsgRedeem'
      });
    }

    if (roleRes.hoyoverseNotLoggedIn) {
      return reportHoyoverseRedeemNotLoggedIn({
        gameKey,
        gameName,
        trigger,
        lang,
        detailRes: { status: API_STATUS.NOT_LOGGED_IN, retcode: -100 },
        shouldSendGa: true,
        redeemedCount: 0
      });
    }

    let redeemedCount = 0;
    let backoffTriggered = false;
    let notLoggedInRes = null;

    for (const cdkey of pendingCodes) {
      if (!redeemed[cdkey]) {
        const canAccept = await store.canAcceptNewCode(gameConfig.gameBiz);
        if (!canAccept) {
          await store.addExecutionLog({
            type: 'WARN',
            gameKey,
            message: t('logDailyLimit', [gameName], lang)
          });
          break;
        }
      }

      const delayMs = computeJitteredDelayMs(
        config.INTER_REQUEST_DELAY_MS,
        config.INTER_REQUEST_JITTER_MAX_MS,
        clock.random
      );
      if (delayMs > 0) {
        await clock.sleep(delayMs);
      }

      const res = await gateway.redeemCode({
        exchangeHost: gameConfig.exchangeHost,
        exchangePath: gameConfig.exchangePath,
        gameBiz: gameConfig.gameBiz,
        uid: roleRes.role.game_uid,
        region: roleRes.role.region,
        cdkey,
        lang
      });

      if (res?.shouldBackoff) {
        await handleHttpBackoff({
          category: 'CODE',
          gaEventName: 'code_redeem_result',
          gameKey,
          gameName,
          trigger,
          lang,
          res
        });
        backoffTriggered = true;
        break;
      }

      const outcome = classifyRedeemRetcode(res.retcode);
      if (isNotLoggedIn(res.retcode)) {
        notLoggedInRes = res;
      }
      if (outcome.triggerBackoff) {
        await store.recordBackoffFailure({ retryAfterMs: res.retryAfterMs });
        backoffTriggered = true;
      }
      if (!outcome.skipMarkStatus) {
        await store.markCodeStatus(gameConfig.gameBiz, cdkey, outcome.codeStatus);
      }
      if (outcome.codeStatus === 'SUCCESS') {
        redeemedCount++;
      } else if (outcome.codeStatus === 'RETRY') {
        // Fork: surface unexpected API answers instead of retrying silently.
        await store.addExecutionLog({
          type: 'WARN',
          category: 'CODE',
          gameKey,
          message: `${gameName}: ${cdkey} failed (${String(res.apiMessage || res.status || 'unknown').slice(0, 80)} [retcode: ${res.retcode}])`
        });
      }

      await gateway.sendGAEvent('code_redeem_result', {
        game: toGaGameKey(gameKey),
        status: outcome.gaStatus,
        error_reason: outcome.errorReason,
        trigger,
        lang
      });

      if (outcome.shouldBreak) {
        break;
      }
    }

    await store.pruneHistoryIfExceeded(gameConfig.gameBiz, activeCodes);
    if (backoffTriggered) {
      return {
        success: false,
        skipped: false,
        backoffTriggered: true,
        redeemedCount,
        gameKey,
        gameName
      };
    }

    if (notLoggedInRes) {
      return reportHoyoverseRedeemNotLoggedIn({
        gameKey,
        gameName,
        trigger,
        lang,
        detailRes: notLoggedInRes,
        shouldSendGa: false,
        redeemedCount
      });
    }

    await clearAuthAlertIfNeeded('REDEEM');
    await store.addExecutionLog({
      type: 'INFO',
      category: 'CODE',
      gameKey,
      message: t('logRedeemComplete', [gameName, redeemedCount], lang)
    });

    return { success: true, skipped: false, redeemedCount, gameKey, gameName };
  }

  async function signForGame(gameKey, options, lang, triggerSource) {
    const gameConfig = GAMES[gameKey];
    if (!gameConfig) {
      return { success: false, reason: t('errUnknownGameKey', [gameKey], lang), gameKey };
    }

    const trigger = toCheckinTrigger(triggerSource);
    const gameName = getGameLocalized(gameKey, lang).name;
    const abortWithBackoff = (res) => handleHttpBackoff({
      category: 'SIGN',
      gaEventName: 'daily_checkin_result',
      gameKey,
      gameName,
      trigger,
      lang,
      res
    });

    if (!options.forceCheck) {
      const skipReason = await store.getDailySignSkipReason(gameConfig.gameBiz);
      if (skipReason === 'ALREADY_SIGNED_TODAY') {
        return {
          success: true,
          skipped: true,
          alreadySigned: true,
          reason: 'ALREADY_SIGNED_TODAY',
          gameKey,
          gameName
        };
      }
      if (skipReason === 'CAPTCHA_BLOCKED_TODAY') {
        return {
          success: true,
          skipped: true,
          captchaBlocked: true,
          reason: 'CAPTCHA_BLOCKED_TODAY',
          gameKey,
          gameName
        };
      }
    }

    const roleRes = gameConfig.skipRoleCheck
      ? { success: true, status: API_STATUS.OK, retcode: 0 }
      : await gateway.getUserGameRoles(gameConfig.gameBiz);
    if (!roleRes.success) {
      if (roleRes.shouldBackoff) {
        return abortWithBackoff(roleRes);
      }
      if (
        roleRes.status === API_STATUS.NO_CHARACTER ||
        roleRes.status === API_STATUS.INVALID_ROLE ||
        roleRes.retcode === -1 ||
        roleRes.retcode === -2
      ) {
        await clearAuthAlertIfNeeded('SIGN');
        await store.setDailySignRecord(gameConfig.gameBiz, {
          date: getHoyoTodayDateString(clock.now()),
          isSigned: false,
          skippedNoChar: true
        });
        await store.addExecutionLog({
          type: 'INFO',
          category: 'SIGN',
          gameKey,
          message: t('logNoCharSkipSign', [gameName], lang)
        });
        return {
          success: true,
          skipped: true,
          status: roleRes.status ?? API_STATUS.NO_CHARACTER,
          reason: 'NO_CHARACTER',
          gameKey,
          gameName
        };
      }

      return reportGameFailure({
        category: 'SIGN',
        gaEvent: 'daily_checkin_result',
        gameKey,
        gameName,
        trigger,
        lang,
        status: roleRes.status,
        retcode: roleRes.retcode,
        errorMessage: t('logRoleFetchFailedSign', [gameName, formatApiFailureDetail(roleRes, lang), roleRes.retcode], lang),
        fallbackErrorReason: 'api_error',
        notifPrefix: NOTIFICATION_PREFIXES.SIGN_LOGIN,
        notifMsgKey: 'notifLoginMsgSign'
      });
    }

    const isSkport = gameConfig.provider === 'skport';
    const infoRes = isSkport
      ? { success: false }
      : await gateway.getDailySignInfo(gameConfig, lang);
    if (infoRes.shouldBackoff) {
      return abortWithBackoff(infoRes);
    }
    const todayStr = (infoRes.success && infoRes.today) ? infoRes.today : getHoyoTodayDateString(clock.now());

    if (infoRes.success && infoRes.isSigned) {
      await clearAuthAlertIfNeeded('SIGN');
      await store.setDailySignRecord(gameConfig.gameBiz, {
        date: todayStr,
        isSigned: true,
        totalSignDay: infoRes.totalSignDay,
        skippedNoChar: false
      });
      await gateway.sendGAEvent('daily_checkin_result', {
        game: toGaGameKey(gameKey),
        status: 'already_signed',
        error_reason: 'none',
        trigger,
        lang
      });
      const daysSuffix = infoRes.totalSignDay ? t('signStatusMonthDays', [infoRes.totalSignDay], lang) : '';
      await store.addExecutionLog({
        type: 'INFO',
        category: 'SIGN',
        gameKey,
        message: t('logSignAlready', [gameName, daysSuffix], lang)
      });
      return {
        success: true,
        skipped: false,
        signed: false,
        alreadySigned: true,
        totalSignDay: infoRes.totalSignDay,
        gameKey,
        gameName
      };
    }

    let claimRes;
    if (isSkport) {
      try {
        claimRes = await gateway.endfieldCheckIn();
      } catch (err) {
        claimRes = { success: false, status: API_STATUS.API_ERROR, retcode: -1, apiMessage: String(err?.message || err) };
      }
    } else {
      claimRes = await gateway.claimDailyBonus(gameConfig, lang);
    }
    if (claimRes.shouldBackoff) {
      return abortWithBackoff(claimRes);
    }

    if (claimRes.isRisk || claimRes.status === API_STATUS.CAPTCHA_REQUIRED) {
      await clearAuthAlertIfNeeded('SIGN');
      await store.setDailySignRecord(gameConfig.gameBiz, {
        date: todayStr,
        isSigned: false,
        skippedNoChar: false,
        captchaBlocked: true
      });
      await gateway.sendGAEvent('daily_checkin_result', {
        game: toGaGameKey(gameKey),
        status: 'failed',
        error_reason: 'captcha_required',
        trigger,
        lang
      });
      const riskMsg = t('logSignRisk', [gameName], lang);
      await store.addExecutionLog({ type: 'WARN', category: 'SIGN', gameKey, message: riskMsg });
      await createBasicNotification(
        `${NOTIFICATION_PREFIXES.SIGN_CAPTCHA}${gameKey}`,
        t('notifCaptchaTitle', [], lang),
        t('notifCaptchaMsg', [gameName], lang)
      );
      return {
        success: false,
        skipped: false,
        status: API_STATUS.CAPTCHA_REQUIRED,
        isRisk: true,
        retcode: claimRes.retcode,
        reason: formatApiFailureDetail(claimRes, lang),
        gameKey,
        gameName
      };
    }

    if (claimRes.success) {
      await clearAuthAlertIfNeeded('SIGN');
      const baseDays = infoRes.success ? infoRes.totalSignDay : 0;
      const totalSignDay = claimRes.alreadySigned ? baseDays : baseDays + 1;
      await store.setDailySignRecord(gameConfig.gameBiz, {
        date: todayStr,
        isSigned: true,
        totalSignDay,
        skippedNoChar: false
      });

      await gateway.sendGAEvent('daily_checkin_result', {
        game: toGaGameKey(gameKey),
        status: claimRes.alreadySigned ? 'already_signed' : 'success',
        error_reason: 'none',
        trigger,
        lang
      });

      const daysSuffix = totalSignDay ? t('signStatusMonthDays', [totalSignDay], lang) : '';
      const msg = t(claimRes.alreadySigned ? 'logSignAlready' : 'logSignDone', [gameName, daysSuffix], lang);
      await store.addExecutionLog({
        type: 'INFO',
        category: 'SIGN',
        gameKey,
        message: msg
      });

      return {
        success: true,
        skipped: false,
        signed: !claimRes.alreadySigned,
        alreadySigned: !!claimRes.alreadySigned,
        totalSignDay,
        gameKey,
        gameName
      };
    }

    return reportGameFailure({
      category: 'SIGN',
      gaEvent: 'daily_checkin_result',
      gameKey,
      gameName,
      trigger,
      lang,
      status: claimRes.status,
      retcode: claimRes.retcode,
      errorMessage: t('logSignClaimFailed', [gameName, formatApiFailureDetail(claimRes, lang), claimRes.retcode], lang),
      fallbackErrorReason: 'api_error',
      notifPrefix: NOTIFICATION_PREFIXES.SIGN_LOGIN,
      notifMsgKey: 'notifLoginMsgSign'
    });
  }

  async function runFlow(kind, triggerSource, targetGameKey = null) {
    const spec = FLOW_SPECS[kind];
    const lockAcquired = await store.acquireExecutionLock(spec.getLockKey(triggerSource));
    if (!lockAcquired) {
      return { success: false, reason: 'ALREADY_RUNNING' };
    }

    const settings = await store.getSettings();
    const lang = resolveLang(settings);

    try {
      const backoff = await store.getBackoffState();
      if (backoff.isActive) {
        return {
          success: false,
          reason: 'UNDER_BACKOFF',
          remainingMinutes: backoff.remainingMinutes
        };
      }

      if (targetGameKey && !GAMES[targetGameKey]) {
        return { success: false, reason: t('errUnknownGameKey', [targetGameKey], lang) };
      }

      if (triggerSource === 'MANUAL' && targetGameKey) {
        const manualCooldown = await store.checkManualCooldown(spec.category, targetGameKey);
        if (!manualCooldown.allowed) {
          return {
            success: false,
            reason: 'MANUAL_COOLDOWN',
            remainingSec: manualCooldown.remainingSec,
            gameKey: targetGameKey
          };
        }
      }

      if (spec.checkStorage) {
        const cap = await store.checkStorageCapacity();
        if (cap.isWarning) {
          await createBasicNotification(
            null,
            t('notifStorageWarningTitle', [], lang),
            t('notifStorageWarningMsg', [], lang)
          );
        }
      }

      const enabledGames = resolveEnabledGames(settings);
      if (targetGameKey && !enabledGames.includes(targetGameKey)) {
        return {
          success: false,
          reason: t('errDisabledGameKey', [targetGameKey], lang),
          gameKey: targetGameKey
        };
      }

      if (triggerSource === 'MANUAL' && targetGameKey) {
        await store.recordFlowStart(kind, {
          isManual: true,
          category: spec.category,
          gameKey: targetGameKey
        });
      } else if (!targetGameKey) {
        await store.recordFlowStart(kind, { isManual: false });
      }

      const gameKeys = targetGameKey ? [targetGameKey] : enabledGames;
      const results = {};
      let totalCount = 0;
      let hadBackoff = false;
      let hadNotLoggedIn = false;

      for (let i = 0; i < gameKeys.length; i++) {
        const gKey = gameKeys[i];
        const currentBackoff = await store.getBackoffState();
        if (currentBackoff.isActive) {
          hadBackoff = true;
          if (spec.logBackoffAbort) {
            const localized = getGameLocalized(gKey, lang);
            await store.addExecutionLog({
              type: 'WARN',
              category: spec.category,
              gameKey: gKey,
              message: t('logBackoffAbort', [localized.name], lang)
            });
          }
          break;
        }

        const res = kind === 'REDEEM'
          ? await redeemForGame(gKey, lang, triggerSource)
          : await signForGame(gKey, { forceCheck: !!targetGameKey }, lang, triggerSource);

        results[gKey] = res;
        totalCount += spec.extractCount(res);

        if (res?.backoffTriggered) {
          hadBackoff = true;
          break;
        }

        if (res?.status === API_STATUS.NOT_LOGGED_IN || isNotLoggedIn(res?.retcode)) {
          hadNotLoggedIn = true;
          if (!targetGameKey) {
            break;
          }
        }

        if (i < gameKeys.length - 1) {
          const delayMs = res.skipped ? spec.skippedDelayMs : spec.getNormalDelayMs(config, clock.random);
          if (delayMs > 0) {
            await clock.sleep(delayMs);
          }
        }
      }

      if (totalCount > 0) {
        await store.incrementReviewSuccessCount();
      }

      if (hadBackoff) {
        await alarms.clear(spec.retryAlarmName);
        const latestBackoff = await store.getBackoffState();
        return {
          success: false,
          reason: 'UNDER_BACKOFF',
          remainingMinutes: latestBackoff.remainingMinutes,
          [spec.countPropName]: totalCount,
          results,
          targetGameKey: targetGameKey || null
        };
      }

      await store.recordFlowSuccess(kind, {
        isManual: Boolean(targetGameKey),
        recordSuccessTimestamp: spec.recordSuccessTimestamp && !hadNotLoggedIn
      });
      if (!targetGameKey) {
        await alarms.clear(spec.retryAlarmName);
      }

      return {
        success: true,
        [spec.countPropName]: totalCount,
        results,
        targetGameKey: targetGameKey || null
      };
    } catch (err) {
      const { kind: errorKind, isRetryable: isNetErr } = classifyGatewayError(err);
      if (spec.notifyStorageWriteFailure && (errorKind === ERROR_KIND.STORAGE_ERROR || err?.message?.startsWith('STORAGE_WRITE_FAILURE'))) {
        await createBasicNotification(
          null,
          t('notifStorageErrorTitle', [], lang),
          t('notifStorageErrorMsg', [], lang)
        );
      }
      let retryExhausted = false;
      if (isNetErr) {
        const retryRes = await scheduleRetryAlarm(kind);
        retryExhausted = Boolean(retryRes?.exhausted);
      } else {
        await store.addExecutionLog({
          type: 'ERROR',
          category: spec.category,
          message: t(spec.exceptionLogKey, [err.message], lang)
        });
      }

      return {
        success: false,
        reason: isNetErr
          ? (retryExhausted ? 'NETWORK_RETRY_EXHAUSTED' : 'NETWORK_RETRY_SCHEDULED')
          : 'EXCEPTION',
        error: err.message
      };
    } finally {
      await store.releaseExecutionLock();
    }
  }

  async function runCatchUp(triggerSource = 'STARTUP', { skipDelay = false } = {}) {
    const settings = await store.getSettings();
    if (!settings.optInAccepted) return { signResult: false, redeemResult: false };
    if (await store.isUnderBackoff()) return { signResult: false, redeemResult: false };

    const enabledGames = resolveEnabledGames(settings);
    const gameBizList = enabledGames.map(k => GAMES[k]?.gameBiz).filter(Boolean);
    const signNotLoggedInCooldown = await store.getNotLoggedInCooldown('SIGN');
    const redeemNotLoggedInCooldown = await store.getNotLoggedInCooldown('REDEEM');
    const needSign = settings.autoSignEnabled &&
      !signNotLoggedInCooldown.isActive &&
      !(await store.isUnderAutoAttemptCooldown('SIGN')) &&
      (await store.shouldRunDailySign(gameBizList));
    const needRedeem = settings.autoRedeemEnabled &&
      !redeemNotLoggedInCooldown.isActive &&
      (await store.shouldRunRedeem(config.REDEEM_INTERVAL_MINUTES));

    if (!needSign && !needRedeem) {
      return { signResult: false, redeemResult: false };
    }

    if (!runtime.isOnline()) {
      if (needSign) await scheduleRetryAlarm('SIGN');
      if (needRedeem) await scheduleRetryAlarm('REDEEM');
      return { signResult: false, redeemResult: false };
    }

    if (!skipDelay) {
      await waitCatchUpDelay();
    }

    const signResult = needSign ? await runFlow('SIGN', triggerSource) : false;
    const redeemResult = needRedeem ? await runFlow('REDEEM', triggerSource) : false;
    return { signResult, redeemResult };
  }

  async function handleInstalled() {
    await setupUninstallUrl();
    await setupRedeemAlarm();
    await setupDailySignAlarm();
    await setupManualCodesAlarm();
    await runtime.syncActionBadge();
    await store.getOrCreateGaClientId();
    await store.initReviewPromptState();
    pollManualCodes().catch(() => {});
    // Fork: also catch up after install/update (onStartup does not fire when the extension version changes).
    return runCatchUp('INSTALLED');
  }

  async function handleStartup() {
    await setupUninstallUrl();
    await setupRedeemAlarm();
    await setupDailySignAlarm();
    await setupManualCodesAlarm();
    await runtime.syncActionBadge();
    await store.getOrCreateGaClientId();
    pollManualCodes().catch(() => {});
    return runCatchUp('STARTUP');
  }

  async function handleIdleStateChanged(newState) {
    if (newState !== 'active') return null;
    return runCatchUp('IDLE_ACTIVE');
  }

  // Fork: runs on every service-worker wake, because onStartup/onInstalled are not
  // reliably delivered to command-line loaded extensions.
  async function ensureForkSetup() {
    await setupRedeemAlarm();
    await setupDailySignAlarm();
    await setupManualCodesAlarm();
    await pollManualCodes().catch(() => {});
    // After an update, redeem once right away so new code paths take effect immediately.
    const version = chrome.runtime.getManifest().version;
    const { fork_last_version: lastVersion } = await chrome.storage.local.get('fork_last_version');
    if (lastVersion !== version) {
      await chrome.storage.local.set({ fork_last_version: version });
      // 1.4.5: Petit Planet codes failed against the wrong cdkey host; let them retry.
      const ppKey = 'redeemed_hyg_global';
      const { [ppKey]: ppRedeemed } = await chrome.storage.local.get(ppKey);
      if (ppRedeemed && typeof ppRedeemed === 'object') {
        for (const [code, entry] of Object.entries(ppRedeemed)) {
          if (entry && (entry.s === 4 || entry.s === 5)) delete ppRedeemed[code];
        }
        await chrome.storage.local.set({ [ppKey]: ppRedeemed });
      }
      const settings = await store.getSettings();
      if (settings.optInAccepted && settings.autoRedeemEnabled) {
        await runFlow('REDEEM', 'MANUAL').catch(() => {});
      }
    }
    return runCatchUp('WAKE');
  }

  async function setupManualCodesAlarm() {
    const existing = await alarms.get(MANUAL_CODES_ALARM);
    if (!existing || existing.periodInMinutes !== MANUAL_CODES_PERIOD_MINUTES) {
      await alarms.create(MANUAL_CODES_ALARM, { delayInMinutes: 1, periodInMinutes: MANUAL_CODES_PERIOD_MINUTES });
    }
  }

  async function handleAlarm(alarm) {
    if (alarm?.name === MANUAL_CODES_ALARM) {
      return pollManualCodes();
    }
    const route = ALARM_ROUTES[alarm?.name];
    if (!route) return null;

    const spec = FLOW_SPECS[route.kind];
    const settings = await store.getSettings();
    if (!settings.optInAccepted || !settings[spec.settingFlag]) return null;

    if (alarm?.name === ALARM_NAMES.AUTO_REDEEM) {
      const notLoggedInCooldown = await store.getNotLoggedInCooldown('REDEEM');
      if (notLoggedInCooldown.isActive) {
        return { skipped: true, reason: 'NOT_LOGGED_IN_COOLDOWN' };
      }
      if (await store.isUnderAlarmDedupeWindow()) {
        return { skipped: true, reason: 'RECENTLY_EXECUTED' };
      }
    } else if (alarm?.name === ALARM_NAMES.DAILY_SIGN) {
      const signCooldown = await store.getNotLoggedInCooldown('SIGN');
      if (signCooldown.isActive) {
        return { skipped: true, reason: 'NOT_LOGGED_IN_COOLDOWN' };
      }
    }

    if (route.resetRetry) {
      await store.resetRetryState(route.kind);
    }

    if (!runtime.isOnline()) {
      await scheduleRetryAlarm(route.kind);
      return { skipped: true, reason: 'OFFLINE' };
    }

    return runFlow(route.kind, route.triggerSource);
  }

  async function handleNotificationClick(notificationId) {
    if (typeof notificationId !== 'string') return false;
    const route = NOTIFICATION_ROUTES.find(r => notificationId.startsWith(r.prefix));
    if (!route) return false;

    const gameKey = notificationId.slice(route.prefix.length);
    const settings = await store.getSettings();
    const lang = resolveLang(settings);

    await gateway.sendGAEvent('ui_action', {
      action_type: 'notification_click',
      game: toGaGameKey(gameKey),
      lang
    });

    const targetUrl = route.resolveUrl(gameKey, lang);
    if (!targetUrl) return false;

    await tabs.create({ url: targetUrl });
    await notifications.clear(notificationId);
    return true;
  }

  function handleMessage(message, sender) {
    if (!message || sender?.id !== runtime.id) {
      return { handled: false };
    }

    const handlers = {
      [MESSAGE_TYPES.TRIGGER_MANUAL_REDEEM]: () => runFlow('REDEEM', 'MANUAL', message.gameKey),
      [MESSAGE_TYPES.TRIGGER_MANUAL_SIGN]: () => runFlow('SIGN', 'MANUAL', message.gameKey),
      [MESSAGE_TYPES.TRIGGER_INITIAL_CATCH_UP]: () => runCatchUp('INITIAL_RUN', { skipDelay: true }),
      [MESSAGE_TYPES.TRACK_GA_EVENT]: () => gateway.sendGAEvent(message.eventName, message.params),
      FORK_WAKE: () => Promise.resolve({ forkVersion: chrome.runtime.getManifest().version })
    };

    const handler = handlers[message.type];
    if (!handler) {
      return { handled: false };
    }
    return { handled: true, promise: handler() };
  }

  return {
    handleInstalled,
    handleStartup,
    ensureForkSetup,
    handleIdleStateChanged,
    handleAlarm,
    handleNotificationClick,
    handleMessage
  };
}
