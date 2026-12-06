/** Package the exact production render, without publishing it anywhere. */
import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const defaultRoot = fileURLToPath(new URL('..', import.meta.url));
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function verifyInput({ date, requestId, sourceSha }) {
  const d = new Date(date + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(+d) || d.toISOString().slice(0, 10) !== date) throw new Error('Invalid date');
  if (!UUID.test(requestId) || !COMMIT.test(sourceSha)) throw new Error('Invalid preview identifiers');
}

async function existsFile(filename) {
  try { return (await stat(filename)).isFile(); }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

export async function makePreview({
  date, requestId, sourceSha,
  root = defaultRoot,
  temporary = process.env.RUNNER_TEMP,
  execute = run,
}) {
  verifyInput({ date, requestId, sourceSha });
  if (!temporary || !path.isAbsolute(temporary)) throw new Error('A runner temporary directory is required');
  const bundle = path.join(temporary, 'cozy-phone-preview');
  // A fresh directory prevents stale files from being archived on retry.
  await mkdir(bundle);
  const metadataPath = path.join(temporary, 'cozy-phone-render-metadata.json');
  const render = await execute(process.execPath, ['src/render.mjs', date], {
    cwd: root,
    env: { ...process.env, ENABLE_VIDEO: '1', EMIT_ONLY: '0', PREVIEW_METADATA_PATH: metadataPath },
  });
  if (render.stdout) process.stdout.write(render.stdout);
  if (render.stderr) process.stderr.write(render.stderr);

  const meta = JSON.parse(await readFile(metadataPath, 'utf8'));
  if (meta.date !== date || !['open', 'temporary-closure', 'regular-closed'].includes(meta.state)) {
    throw new Error('Production renderer emitted unexpected preview metadata');
  }

  const mediaBase = path.join(root, 'out', 'story-' + date);
  const png = mediaBase + '.png';
  const mp4 = mediaBase + '.mp4';
  const renderedImage = await existsFile(png);
  const renderedVideo = await existsFile(mp4);
  const preview = path.join(bundle, 'preview.png');
  if (renderedImage && renderedVideo) throw new Error('Ambiguous production render');
  if (renderedImage) await copyFile(png, preview);
  if (renderedVideo) {
    await execute('ffmpeg', ['-nostdin', '-v', 'error', '-i', mp4, '-frames:v', '1', preview], { cwd: root });
  }
  const media = renderedImage || renderedVideo ? 'preview.png' : null;
  if (!media && meta.state !== 'regular-closed') throw new Error('The renderer did not produce a preview');
  if (media) {
    const bytes = await readFile(preview);
    if (!bytes.subarray(0, 8).equals(PNG_MAGIC)) throw new Error('The preview is not a PNG');
  }

  const result = {
    date, requestId, sourceSha,
    state: meta.state,
    hours: meta.hours ?? null,
    note: meta.note ?? '',
    hoursSuffix: meta.hoursSuffix ?? '',
    comment: meta.comment ?? '',
    background: meta.background ?? null,
    backgroundSource: meta.backgroundSource ?? null,
    nextOpen: meta.nextOpen ?? null,
    media,
    mediaKind: renderedVideo ? 'video-poster' : media ? 'image' : null,
  };
  await writeFile(path.join(bundle, 'preview.json'), JSON.stringify(result) + '\n', { flag: 'wx' });
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { PREVIEW_DATE: date, PREVIEW_REQUEST_ID: requestId, PREVIEW_SOURCE_SHA: sourceSha } = process.env;
  await makePreview({ date, requestId, sourceSha });
}
