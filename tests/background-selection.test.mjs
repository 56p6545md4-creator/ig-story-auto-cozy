import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseBackground, IMAGE_EXTENSIONS } from '../src/background-selection.mjs';

const inputs = ['z.jpg', 'A.PNG', 'new.heic', 'README.txt', 'clip.mov'];
const options = { rotationExtensions: [...IMAGE_EXTENSIONS, '.mov'] };

test('eligible requested background wins for only its date; later rotation is unchanged', () => {
  const overrides = { '1970-01-01': 'new.heic' };
  const choose = (date) => chooseBackground(inputs, date, overrides[date], options);
  assert.deepEqual(choose('1970-01-01'), { file: 'new.heic', source: 'override' });
  assert.deepEqual(choose('1970-01-02'), { file: 'clip.mov', source: 'rotation' });
  assert.deepEqual(choose('1970-01-03'), { file: 'new.heic', source: 'rotation' });
  assert.deepEqual(choose('1970-01-05'), { file: 'A.PNG', source: 'rotation' });
});

test('missing, mismatched, unsafe, unsupported and video overrides fall back exactly', () => {
  for (const requested of [undefined, null, '', {}, 'gone.jpg', 'a.png', '../z.jpg',
    'nested/z.jpg', 'nested\\z.jpg', '.hidden.jpg', 'z.jpg\u0000', 'README.txt', 'clip.mov']) {
    assert.deepEqual(chooseBackground(inputs, '1970-01-01', requested, options), { file: 'A.PNG', source: 'rotation' });
  }
  assert.deepEqual(chooseBackground(['../bad.jpg', 'nested/bad.jpg', '.hidden.jpg'], '1970-01-01', 'bad.jpg'), { file: null, source: 'none' });
});

test('exact matching handles unicode, spaces and uppercase extensions', () => {
  const name = '明日の 写真.JPEG';
  assert.deepEqual(chooseBackground([name, 'other.jpg'], '1970-01-01', name), { file: name, source: 'override' });
});

test('default rotation still excludes videos, and supports pre-epoch dates', () => {
  assert.deepEqual(chooseBackground(inputs, '1969-12-31'), { file: 'z.jpg', source: 'rotation' });
  assert.deepEqual(chooseBackground(['clip.mov', 'README.txt'], '1970-01-01'), { file: null, source: 'none' });
});
