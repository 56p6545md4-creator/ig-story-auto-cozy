// Publish a rendered image or video Story. No automatic republish after an
// ambiguous network error: creating another container could duplicate a post.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export async function postStory({
  userId, token, imageUrl, videoUrl, version = 'v25.0',
  fetchImpl = fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  attempts = 60, containerAttempts = 4, beforePublish = async () => {}
}) {
  if (!userId || !token) throw new Error('Missing IG_USER_ID or IG_ACCESS_TOKEN');
  if ((!imageUrl && !videoUrl) || (imageUrl && videoUrl)) throw new Error('Provide exactly one IMAGE_URL or VIDEO_URL');
  if (new URL(videoUrl || imageUrl).protocol !== 'https:') throw new Error('Media URL must use HTTPS');
  const graph = 'https://graph.instagram.com/' + version;
  async function request(path, params, method = 'POST') {
    const url = new URL(graph + '/' + path);
    const init = { method, headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30000) };
    if (method === 'POST') init.body = new URLSearchParams(params);
    else for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await fetchImpl(url, init);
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
      throw new Error('Instagram API request failed (HTTP ' + response.status + ', code ' + (e.code ?? 'unknown') + (detail ? ', ' + detail : '') + ')');
    }
    return data;
  }
  // Container creation happens before any claim/publish, so retrying it after
  // a transient rejection (e.g. Instagram fetching the just-pushed media URL
  // before it is reachable) cannot duplicate a post: only the container that
  // reaches FINISHED is claimed and published, exactly once.
  let container;
  for (let i = 0; ; i++) {
    try {
      container = await request(userId + '/media', {
        media_type: 'STORIES',
        ...(videoUrl ? { video_url: videoUrl } : { image_url: imageUrl })
      });
      break;
    } catch (error) {
      if (i >= containerAttempts - 1) throw error;
      console.error('[post] container creation failed (attempt ' + (i + 1) + '/' + containerAttempts + '): ' + error.message);
      await sleep(10000 * (i + 1));
    }
  }
  if (!container.id) throw new Error('Instagram did not return a container ID');
  let ready = false;
  for (let i = 0; i < attempts; i++) {
    const state = await request(container.id, { fields: 'status_code' }, 'GET');
    if (state.status_code === 'FINISHED') { ready = true; break; }
    if (['ERROR', 'EXPIRED'].includes(state.status_code)) throw new Error('Instagram container status: ' + state.status_code);
    if (state.status_code === 'PUBLISHED') return { alreadyPublished: true };
    if (i < attempts - 1) await sleep(5000);
  }
  if (!ready) throw new Error('Instagram processing timed out; no publish request was sent');
  await beforePublish(container.id);
  const result = await request(userId + '/media_publish', { creation_id: container.id });
  if (!result.id) throw new Error('Instagram did not confirm publication; check Instagram before retrying');
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  postStory({
    userId: process.env.IG_USER_ID,
    token: process.env.IG_ACCESS_TOKEN,
    imageUrl: process.env.IMAGE_URL,
    videoUrl: process.env.VIDEO_URL,
    version: process.env.IG_GRAPH_VERSION || 'v25.0',
    beforePublish: async () => {
      if (process.env.CLAIM_SCRIPT) execFileSync('bash', [process.env.CLAIM_SCRIPT], { stdio: 'inherit' });
    }
  }).then(result => console.log('[post] published:', result.id || 'already published'))
    .catch(error => { console.error('[post]', error.message); process.exitCode = 1; });
}
