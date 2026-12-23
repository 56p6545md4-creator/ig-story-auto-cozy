import test from 'node:test';
import assert from 'node:assert/strict';
import { postStory } from '../src/post.mjs';
const base = { userId: 'user', token: 'dummy', imageUrl: 'https://example.com/story.png', sleep: async () => {} };
function api(states, publish = {id: 'story'}) {
  const calls = [];
  return {calls, fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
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
  const fetchImpl = async () => ({ok: false, status: 400, text: async () => JSON.stringify({error: {
    code: 9007, error_subcode: 2207027, message: 'Media download failed access_token=dummy',
    error_user_title: 'Download failed', error_user_msg: 'Try again', fbtrace_id: 'AbC123'}})});
  await assert.rejects(postStory({...base, fetchImpl, containerAttempts: 1}),
    /HTTP 400, code 9007, message: Media download failed access_token=\[masked\]; subcode: 2207027; user_title: Download failed; user_msg: Try again; fbtrace_id: AbC123/);
});
test('container creation retries transient failure, then publishes once', async () => {
  let mediaCalls = 0, publishCalls = 0;
  const fetchImpl = async (url) => {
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
