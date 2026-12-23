import test from 'node:test';
import assert from 'node:assert/strict';
import { postStory, validateSchedule, tokenExpiryStatus, isPastDeadline } from '../src/post.mjs';
const base = { userId: 'user', token: 'dummy', imageUrl: 'https://example.com/story.png', sleep: async () => {} };
function mediaResponse(url) {
  const type = String(url).endsWith('.mp4') ? 'video/mp4' : 'image/png';
  return {ok: true, headers: {get: name => name === 'content-type' ? type : null},
    arrayBuffer: async () => new ArrayBuffer(0), text: async () => ''};
}
function api(states, publish = {id: 'story'}) {
  const calls = [];
  return {calls, fetchImpl: async (url, init) => {
    const parsed = new URL(url);
    if (parsed.hostname === 'example.com') return mediaResponse(url);
    const path = parsed.pathname;
    calls.push(path);
    if (path.endsWith('/media_publish')) {
      if (publish instanceof Error) throw publish;
      return {ok: true, text: async () => JSON.stringify(publish)};
    }
    return {ok: true, text: async () => JSON.stringify(path.endsWith('/media') ? {id: 'container'} : {status_code: states.shift()})};
  }};
}
test('claim is durable before publish; image and video work', async () => {
  for (const media of [{imageUrl: base.imageUrl}, {imageUrl: undefined, videoUrl: 'https://example.com/story.mp4'}]) {
    const mock = api(['IN_PROGRESS', 'FINISHED']);
    let claimed = false;
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith('/media_publish')) assert.equal(claimed, true);
      return mock.fetchImpl(url, init);
    };
    assert.equal((await postStory({...base, ...media, fetchImpl, beforePublish: async () => { claimed = true; }})).id, 'story');
  }
});
test('failed claim prevents publish request', async () => {
  const mock = api(['FINISHED']);
  await assert.rejects(postStory({...base, ...mock, beforePublish: async () => {throw Error('push failed');}}), /push failed/);
  assert.equal(mock.calls.some(x => x.endsWith('/media_publish')), false);
});
test('container failure or timeout does not claim; backup may retry', async () => {
  for (const state of ['ERROR', 'EXPIRED', 'IN_PROGRESS']) {
    const mock = api([state]);
    await assert.rejects(postStory({...base, ...mock, attempts: 1, beforePublish: async () => assert.fail('must not claim')}));
    assert.equal(mock.calls.length, 2);
  }
});
test('ambiguous publish failure is never retried', async () => {
  const mock = api(['FINISHED'], Error('connection lost'));
  let claims = 0;
  await assert.rejects(postStory({...base, ...mock, beforePublish: async () => {claims++;}}), /connection lost/);
  assert.equal(claims, 1);
  assert.equal(mock.calls.filter(x => x.endsWith('/media_publish')).length, 1);
});
test('missing publication confirmation fails', async () => {
  await assert.rejects(postStory({...base, ...api(['FINISHED'], {})}), /did not confirm/);
});
test('invalid input never contacts Instagram', async () => {
  await assert.rejects(postStory({...base, imageUrl: 'http://example.com/image', fetchImpl: () => assert.fail()}), /HTTPS/);
});

test('API error detail is logged with secrets masked', async () => {
  const fetchImpl = async (url) => {
    if (new URL(url).hostname === 'example.com') return mediaResponse(url);
    return {ok: false, status: 400, text: async () => JSON.stringify({error: {
    code: 9007, error_subcode: 2207027, message: 'Media download failed access_token=dummy',
    error_user_title: 'Download failed', error_user_msg: 'Try again', fbtrace_id: 'AbC123'}})};
  };
  await assert.rejects(postStory({...base, fetchImpl, containerAttempts: 1}),
    /HTTP 400, code 9007, message: Media download failed access_token=\[masked\]; subcode: 2207027; user_title: Download failed; user_msg: Try again; fbtrace_id: AbC123/);
});
test('container creation retries transient failure, then publishes once', async () => {
  let mediaCalls = 0, publishCalls = 0;
  const fetchImpl = async (url) => {
    if (new URL(url).hostname === 'example.com') return mediaResponse(url);
    const path = new URL(url).pathname;
    if (path.endsWith('/media_publish')) { publishCalls++; return {ok: true, text: async () => JSON.stringify({id: 'story'})}; }
    if (path.endsWith('/media')) {
      mediaCalls++;
      if (mediaCalls < 3) return {ok: false, status: 400, text: async () => JSON.stringify({error: {code: 9007, message: 'not ready'}})};
      return {ok: true, text: async () => JSON.stringify({id: 'container'})};
    }
    return {ok: true, text: async () => JSON.stringify({status_code: 'FINISHED'})};
  };
  assert.equal((await postStory({...base, fetchImpl})).id, 'story');
  assert.equal(mediaCalls, 3);
  assert.equal(publishCalls, 1);
});

test('past the JST deadline nothing is posted; override allows recovery', async () => {
  const late = () => new Date('2026-12-23T01:00:00Z'); // 10:00 JST
  await assert.rejects(
    postStory({...base, ...api(['FINISHED']), deadline: '08:45', now: late}),
    /deadline 08:45 JST has passed/);
  const mock = api(['FINISHED']);
  assert.equal((await postStory({...base, ...mock, deadline: '08:45', allowLatePost: true, now: late})).id, 'story');
  assert.equal(isPastDeadline('08:45', new Date('2026-12-22T23:44:00Z')), false); // 08:44 JST
  assert.equal(isPastDeadline('08:45', new Date('2026-12-22T23:45:00Z')), true); // 08:45 JST
});

test('media URL verification waits for reachability and fails before container creation', async () => {
  let mediaGets = 0;
  const mock = api(['FINISHED']);
  const fetchImpl = async (url, init) => {
    if (new URL(url).hostname === 'example.com') {
      mediaGets++;
      if (mediaGets < 3) return {ok: false, status: 404, headers: {get: () => null}, text: async () => ''};
      return mediaResponse(url);
    }
    return mock.fetchImpl(url, init);
  };
  assert.equal((await postStory({...base, fetchImpl})).id, 'story');
  assert.equal(mediaGets, 3);

  const down = async (url) => {
    if (new URL(url).hostname === 'example.com') {
      return {ok: false, status: 404, headers: {get: () => null}, text: async () => ''};
    }
    return assert.fail('must not contact Instagram');
  };
  await assert.rejects(postStory({...base, fetchImpl: down}), /Media URL is not reachable/);
});

test('fatal API errors (token) are never retried', async () => {
  let mediaCalls = 0;
  const fetchImpl = async (url) => {
    if (new URL(url).hostname === 'example.com') return mediaResponse(url);
    mediaCalls++;
    return {ok: false, status: 400, text: async () => JSON.stringify({error: {code: 190, message: 'token expired'}})};
  };
  await assert.rejects(postStory({...base, fetchImpl}), /code 190/);
  assert.equal(mediaCalls, 1);
});

test('lost publish response is reconciled against live stories', async () => {
  const now = () => new Date('2026-12-23T00:00:00Z');
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === 'example.com') return mediaResponse(url);
    if (parsed.pathname.endsWith('/media_publish')) throw new Error('connection lost');
    if (parsed.pathname.endsWith('/stories')) {
      return {ok: true, text: async () => JSON.stringify({data: [{id: 'live-story', timestamp: '2026-12-23T00:00:30Z'}]})};
    }
    if (parsed.pathname.endsWith('/media')) return {ok: true, text: async () => JSON.stringify({id: 'container'})};
    return {ok: true, text: async () => JSON.stringify({status_code: 'FINISHED'})};
  };
  const result = await postStory({...base, fetchImpl, now});
  assert.equal(result.id, 'live-story');
  assert.equal(result.reconciled, true);
});

test('schedule validation catches broken calendars', () => {
  const good = {
    regular: {sun: {open: '9:00', close: '16:00'}, mon: {open: '9:00', close: '16:00'},
      tue: null, wed: {open: '9:00', close: '16:00'}, thu: {open: '9:00', close: '16:00'},
      fri: {open: '9:00', close: '16:00'}, sat: {open: '9:00', close: '16:00'}},
    overrides: {'2026-12-29': {closed: true}}, messages: {}
  };
  assert.deepEqual(validateSchedule(good), []);
  const bad = structuredClone(good);
  bad.regular.tue = {open: '16:00', close: '9:00'};
  bad.overrides['2026-13-40'] = {closed: true};
  bad.messages['2026-12-24'] = 'x'.repeat(81);
  assert.equal(validateSchedule(bad).length, 3);
});

test('token expiry status warns within 14 days', () => {
  const now = new Date('2026-12-23T00:00:00Z');
  assert.deepEqual(tokenExpiryStatus(null, now), {known: false});
  assert.equal(tokenExpiryStatus('2027-02-01', now).warn, false);
  assert.equal(tokenExpiryStatus('2027-01-01', now).warn, true);
});
