// Publish a rendered image or video Story. No automatic republish after an
// ambiguous network error: creating another container could duplicate a post.
//
// 2026-12-23 P0+P1 hardening:
// - media URL reachability/content verification before container creation
// - error-classified container retry (auth/permission/restriction stop at once)
// - container FINISHED polling before publish (existing)
// - publish-result reconciliation against the live stories list when the
//   publish response is lost, so a successful post is never duplicated
// - JST posting deadline (default 08:45) as a safety net behind the workflow
//   guard; ALLOW_LATE_POST=1 overrides for deliberate manual recovery
// - token-expiry warning when IG_TOKEN_EXPIRES_AT is provided (Instagram
//   Login long-lived tokens last 60 days and expose no expiry read API;
//   refreshing rotates the token, so we never refresh just to check)
// - schedule.json validation mode: node src/post.mjs --validate-schedule <path>
// - structured failure detail (stage/code/next action) to log and, when
//   FAILURE_DETAIL_PATH is set, to that file for the failure notification
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const RETRYABLE_SUBCODES = new Set([2207052, 2207027, 2207032, 2207006]); // media fetch/processing
const FATAL_CODES = new Set([190, 10, 200, 368, 463, 467]); // token, permission, restriction

export function isRetryableApiError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.networkError) return true;
  const { status, code, subcode } = error;
  if (FATAL_CODES.has(code)) return false;
  if (RETRYABLE_SUBCODES.has(subcode)) return true;
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  if (code === 2 || code === 613 || code === 9007) return true; // temporary / rate limit / media not ready
  return false;
}

export function nextActionFor(error) {
  if (error?.code === 190 || error?.code === 463 || error?.code === 467) {
    return 'Instagramトークンを再発行してSecretsを更新してください';
  }
  if (error?.code === 10 || error?.code === 200) return 'Instagramアプリの権限設定を確認してください';
  if (error?.code === 368) return 'アカウント制限の可能性があります。アプリのアカウントステータスを確認し、連打しないでください';
  if (RETRYABLE_SUBCODES.has(error?.subcode) || error?.code === 9007) {
    return '画像URLの到達性を確認してください。次回実行で自動再試行されます';
  }
  if (error?.stage === 'deadline') return '締切を過ぎたため投稿していません。必要なら手動投稿してください';
  if (error?.stage === 'schedule-validation') return 'schedule.jsonを修正してください';
  return 'Instagramとpublishedのpending_post.txtを確認してください。結果不明のまま記録を消して再実行しないでください';
}

export function jstMinutes(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(now);
  const get = type => Number(parts.find(p => p.type === type)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}

export function isPastDeadline(deadline = '08:45', now = new Date()) {
  const match = /^([0-9]{1,2}):([0-9]{2})$/.exec(deadline ?? '');
  if (!match) return false;
  return jstMinutes(now) >= Number(match[1]) * 60 + Number(match[2]);
}

export function tokenExpiryStatus(expiresAt, now = new Date()) {
  if (!expiresAt) return { known: false };
  const expiry = new Date(expiresAt);
  if (Number.isNaN(expiry.getTime())) return { known: false, invalid: true };
  const daysLeft = Math.floor((expiry.getTime() - now.getTime()) / 86400000);
  return { known: true, daysLeft, warn: daysLeft <= 14 };
}

const TIME_RE = /^([0-9]|1[0-9]|2[0-3]):[0-5][0-9]$/;
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function checkHours(label, value, problems) {
  if (value === null || value === undefined) return;
  if (typeof value !== 'object') { problems.push(label + ': 営業時間の形式が不正です'); return; }
  if (value.closed === true) return;
  if (!TIME_RE.test(value.open ?? '') || !TIME_RE.test(value.close ?? '')) {
    problems.push(label + ': open/closeはH:MM形式で指定してください');
    return;
  }
  const toMin = t => Number(t.split(':')[0]) * 60 + Number(t.split(':')[1]);
  if (toMin(value.open) >= toMin(value.close)) problems.push(label + ': openがcloseより前になっていません');
}

export function validateSchedule(schedule) {
  const problems = [];
  if (!schedule || typeof schedule !== 'object') return ['schedule.jsonがオブジェクトではありません'];
  if (!schedule.regular || typeof schedule.regular !== 'object') {
    problems.push('regular（通常営業時間）がありません');
  } else {
    for (const key of Object.keys(schedule.regular)) {
      if (!WEEKDAYS.includes(key)) problems.push('regular.' + key + ': 曜日キーが不正です');
      else checkHours('regular.' + key, schedule.regular[key], problems);
    }
    for (const day of WEEKDAYS) {
      if (!(day in schedule.regular)) problems.push('regular.' + day + ': 曜日が欠けています');
    }
  }
  for (const [date, value] of Object.entries(schedule.overrides ?? {})) {
    if (!DATE_RE.test(date) || Number.isNaN(new Date(date + 'T00:00:00Z').getTime())) {
      problems.push('overrides.' + date + ': 日付が不正です');
      continue;
    }
    checkHours('overrides.' + date, value, problems);
  }
  for (const [date, message] of Object.entries(schedule.messages ?? {})) {
    if (!DATE_RE.test(date)) problems.push('messages.' + date + ': 日付が不正です');
    if (typeof message !== 'string' || message.length > 80) {
      problems.push('messages.' + date + ': メッセージは80文字以内の文字列にしてください');
    }
  }
  return problems;
}

async function verifyMediaUrl(url, { isVideo, fetchImpl, sleep, attempts = 6 }) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetchImpl(url, {
        method: isVideo ? 'HEAD' : 'GET',
        signal: AbortSignal.timeout(30000)
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const type = response.headers?.get?.('content-type') ?? '';
      const expected = isVideo ? 'video/' : 'image/';
      if (type && !type.startsWith(expected)) throw new Error('unexpected Content-Type: ' + type);
      const length = Number(response.headers?.get?.('content-length') ?? 0);
      if (length === 0 && response.headers?.get?.('content-length') !== null
          && response.headers?.get?.('content-length') !== undefined) {
        throw new Error('empty media (Content-Length: 0)');
      }
      let detail = 'content-type=' + (type || 'unknown') + ' bytes=' + (length || 'unknown');
      if (!isVideo && typeof response.arrayBuffer === 'function') {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > 0) {
          detail += ' sha256=' + createHash('sha256').update(bytes).digest('hex').slice(0, 12);
          // PNG IHDR width/height at bytes 16..24
          if (bytes.length >= 24 && bytes.toString('ascii', 1, 4) === 'PNG') {
            const width = bytes.readUInt32BE(16);
            const height = bytes.readUInt32BE(20);
            detail += ' size=' + width + 'x' + height;
            if (width !== 1080 || height !== 1920) {
              console.error('[post] warning: image size is ' + width + 'x' + height + ' (expected 1080x1920)');
            }
          }
        }
      }
      console.log('[post] media URL verified: ' + detail);
      return;
    } catch (error) {
      lastError = error;
      if (i < attempts - 1) {
        console.error('[post] media URL not ready (attempt ' + (i + 1) + '/' + attempts + '): ' + error.message);
        await sleep(5000);
      }
    }
  }
  const error = new Error('Media URL is not reachable: ' + (lastError?.message ?? 'unknown'));
  error.stage = 'media-url-verification';
  error.networkError = true;
  throw error;
}

export async function postStory({
  userId, token, imageUrl, videoUrl, version = 'v25.0',
  fetchImpl = fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  attempts = 60, containerAttempts = 4, beforePublish = async () => {},
  deadline = null, allowLatePost = false, now = () => new Date(),
  tokenExpiresAt = null, verifyMedia = true
}) {
  if (!userId || !token) throw new Error('Missing IG_USER_ID or IG_ACCESS_TOKEN');
  if ((!imageUrl && !videoUrl) || (imageUrl && videoUrl)) throw new Error('Provide exactly one IMAGE_URL or VIDEO_URL');
  if (new URL(videoUrl || imageUrl).protocol !== 'https:') throw new Error('Media URL must use HTTPS');

  const expiry = tokenExpiryStatus(tokenExpiresAt, now());
  if (expiry.known) {
    console.log('[post] Instagram token days left: ' + expiry.daysLeft);
    if (expiry.warn) console.error('[post] WARNING: Instagram token expires in ' + expiry.daysLeft + ' day(s); reissue soon');
  } else {
    console.log('[post] Instagram token expiry unknown (set IG_TOKEN_EXPIRES_AT to enable warnings)');
  }

  if (deadline && !allowLatePost && isPastDeadline(deadline, now())) {
    const error = new Error('Posting deadline ' + deadline + ' JST has passed; not posting');
    error.stage = 'deadline';
    throw error;
  }

  const graph = 'https://graph.instagram.com/' + version;
  let stage = 'container-creation';
  async function request(path, params, method = 'POST') {
    const url = new URL(graph + '/' + path);
    const init = { method, headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30000) };
    if (method === 'POST') init.body = new URLSearchParams(params);
    else for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (cause) {
      const error = new Error('Instagram API network error: ' + cause.message);
      error.networkError = true;
      error.stage = stage;
      throw error;
    }
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { /* non-JSON error body */ }
    if (!response.ok || data.error) {
      // Keep the full API error detail for diagnosis, but never log secrets:
      // the token travels in the Authorization header only, and any token-like
      // value echoed back in a message is masked before it reaches the log.
      const mask = value => String(value)
        .split(token).join('[masked]')
        .replace(/access_token=[^&\s"']+/gi, 'access_token=[masked]');
      const e = data.error ?? {};
      const detail = [
        e.message ? 'message: ' + mask(e.message) : '',
        e.error_subcode != null ? 'subcode: ' + e.error_subcode : '',
        e.error_user_title ? 'user_title: ' + mask(e.error_user_title) : '',
        e.error_user_msg ? 'user_msg: ' + mask(e.error_user_msg) : '',
        e.fbtrace_id ? 'fbtrace_id: ' + e.fbtrace_id : '',
        !e.message && text ? 'body: ' + mask(text).slice(0, 500) : ''
      ].filter(Boolean).join('; ');
      const error = new Error('Instagram API request failed (HTTP ' + response.status + ', code ' + (e.code ?? 'unknown') + (detail ? ', ' + detail : '') + ')');
      error.status = response.status;
      error.code = e.code;
      error.subcode = e.error_subcode;
      error.stage = stage;
      throw error;
    }
    return data;
  }

  if (verifyMedia) {
    stage = 'media-url-verification';
    await verifyMediaUrl(videoUrl || imageUrl, { isVideo: Boolean(videoUrl), fetchImpl, sleep });
  }

  // Container creation happens before any claim/publish, so retrying it after
  // a transient rejection (e.g. Instagram fetching the just-pushed media URL
  // before it is reachable) cannot duplicate a post: only the container that
  // reaches FINISHED is claimed and published, exactly once. Fatal errors
  // (token/permission/restriction) are never retried.
  stage = 'container-creation';
  let container;
  for (let i = 0; ; i++) {
    try {
      container = await request(userId + '/media', {
        media_type: 'STORIES',
        ...(videoUrl ? { video_url: videoUrl } : { image_url: imageUrl })
      });
      break;
    } catch (error) {
      if (!isRetryableApiError(error)) {
        console.error('[post] container creation failed with a non-retryable error; stopping: ' + error.message);
        throw error;
      }
      if (i >= containerAttempts - 1) throw error;
      console.error('[post] container creation failed (attempt ' + (i + 1) + '/' + containerAttempts + '): ' + error.message);
      await sleep(10000 * (i + 1));
    }
  }
  if (!container.id) throw new Error('Instagram did not return a container ID');
  stage = 'container-processing';
  let ready = false;
  for (let i = 0; i < attempts; i++) {
    const state = await request(container.id, { fields: 'status_code' }, 'GET');
    if (state.status_code === 'FINISHED') { ready = true; break; }
    if (['ERROR', 'EXPIRED'].includes(state.status_code)) {
      const error = new Error('Instagram container status: ' + state.status_code);
      error.stage = stage;
      throw error;
    }
    if (state.status_code === 'PUBLISHED') return { alreadyPublished: true };
    if (i < attempts - 1) await sleep(5000);
  }
  if (!ready) throw new Error('Instagram processing timed out; no publish request was sent');
  stage = 'claim';
  await beforePublish(container.id);
  stage = 'publish';
  const publishStartedAt = now().getTime();
  try {
    const result = await request(userId + '/media_publish', { creation_id: container.id });
    if (!result.id) throw new Error('Instagram did not confirm publication; check Instagram before retrying');
    return result;
  } catch (error) {
    // The publish may have succeeded even though the response was lost.
    // Reconcile against the live stories list before declaring failure, so
    // the pending guard is not left blocking a post that actually went out
    // and a retry never duplicates it.
    try {
      const stories = await request(userId + '/stories', { fields: 'id,timestamp' }, 'GET');
      const fresh = (stories.data ?? []).find(item => {
        const ts = new Date(item.timestamp).getTime();
        return Number.isFinite(ts) && ts >= publishStartedAt - 60000;
      });
      if (fresh) {
        console.error('[post] publish response was lost but a fresh story exists; treating as published: ' + fresh.id);
        return { id: fresh.id, reconciled: true };
      }
    } catch { /* reconciliation unavailable; surface the original error */ }
    throw error;
  }
}

function writeFailureDetail(error) {
  const detail = {
    stage: error?.stage ?? 'unknown',
    code: error?.code ?? null,
    subcode: error?.subcode ?? null,
    message: String(error?.message ?? error),
    nextAction: nextActionFor(error)
  };
  console.error('[post][failure] stage=' + detail.stage
    + ' code=' + (detail.code ?? '-') + ' subcode=' + (detail.subcode ?? '-')
    + ' next=' + detail.nextAction);
  if (process.env.FAILURE_DETAIL_PATH) {
    try { writeFileSync(process.env.FAILURE_DETAIL_PATH, JSON.stringify(detail, null, 2)); } catch { /* log already has it */ }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--validate-schedule') {
    try {
      const schedule = JSON.parse(readFileSync(process.argv[3] ?? 'schedule.json', 'utf8'));
      const problems = validateSchedule(schedule);
      if (problems.length > 0) {
        const error = new Error('schedule.json validation failed: ' + problems.join(' / '));
        error.stage = 'schedule-validation';
        throw error;
      }
      console.log('[post] schedule.json is valid');
    } catch (error) {
      console.error('[post]', error.message);
      writeFailureDetail(error);
      process.exitCode = 1;
    }
  } else {
    postStory({
      userId: process.env.IG_USER_ID,
      token: process.env.IG_ACCESS_TOKEN,
      imageUrl: process.env.IMAGE_URL,
      videoUrl: process.env.VIDEO_URL,
      version: process.env.IG_GRAPH_VERSION || 'v25.0',
      deadline: process.env.POST_DEADLINE_JST || '08:45',
      allowLatePost: process.env.ALLOW_LATE_POST === '1',
      tokenExpiresAt: process.env.IG_TOKEN_EXPIRES_AT || null,
      beforePublish: async () => {
        if (process.env.CLAIM_SCRIPT) execFileSync('bash', [process.env.CLAIM_SCRIPT], { stdio: 'inherit' });
      }
    }).then(result => console.log('[post] published:', result.id || 'already published'))
      .catch(error => {
        console.error('[post]', error.message);
        writeFailureDetail(error);
        process.exitCode = 1;
      });
  }
}
