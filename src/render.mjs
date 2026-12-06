// render.mjs
// schedule.json → 今日の状態を計算 → template.html に流し込み → 1080x1920 PNG を出力
//
//   node src/render.mjs                → 今日の分を out/story.png に出力
//   node src/render.mjs 2026-07-15     → 指定日でテスト出力
//
import { readFile, writeFile, readdir, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright';
import { getStatus } from './status.mjs';
import { chooseBackground, IMAGE_EXTENSIONS } from './background-selection.mjs';
import { VIDEO_EXT, composeVideo } from './video.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const HEIC_EXT = ['.heic', '.heif'];               // iPhone写真。内部でJPEGに変換して使う
// Video publication is enabled separately after approval; preview opts in.
const ALL_EXT = [...IMAGE_EXTENSIONS, ...(process.env.ENABLE_VIDEO === '1' ? VIDEO_EXT : [])];

// 指定日だけの画像を優先。使えないときは従来の日替わり順に戻る。
async function pickBackground(dateStr, requested) {
  const dir = path.join(ROOT, 'backgrounds');
  if (!existsSync(dir)) return { path: null, source: 'none' };

  const entries = await readdir(dir, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  const choice = chooseBackground(files, dateStr, requested, { rotationExtensions: ALL_EXT });
  if (requested != null && choice.source !== 'override') {
    console.warn('[bg] 指定画像が使えないため、通常のローテーションに戻します。');
  }
  if (!choice.file) {
    const others = files.filter((f) => !f.startsWith('.') && !f.endsWith('.txt'));
    if (others.length) {
      console.warn(`[bg] 対応外の形式のみ: ${others.join(', ')}  → .jpg / .png / .webp / .heic / .mp4 / .mov に対応`);
    }
    return { path: null, source: 'none' };
  }
  return { path: path.join(dir, choice.file), source: choice.source };
}

// ブラウザで読める画像ファイルのパスを返す。HEICはJPEGに変換して out/ に書き出す。
async function prepareBackground(filePath, outDir) {
  const ext = path.extname(filePath).toLowerCase();
  if (HEIC_EXT.includes(ext)) {
    const convert = (await import('heic-convert')).default;
    const jpeg = await convert({ buffer: await readFile(filePath), format: 'JPEG', quality: 0.9 });
    const dest = path.join(outDir, '_bg.jpg');
    await writeFile(dest, jpeg);
    return dest;
  }
  return path.resolve(filePath);
}

function fmt(t) { return t; } // "11:00" のまま。加工したければここで。

function pickDailyOpenFont(schedule, dateStr) {
  const configured = Array.isArray(schedule.openFontRotation) ? schedule.openFontRotation : [];
  const fonts = configured.filter((font) => typeof font === 'string' && /^[A-Za-z0-9 ]+$/.test(font.trim()));
  if (!fonts.length) return '';
  const dayIndex = Math.floor(Date.parse(`${dateStr}T00:00:00Z`) / 86400000);
  return fonts[((dayIndex % fonts.length) + fonts.length) % fonts.length].trim();
}


function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function fill(tpl, map) {
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => (map[k] ?? ''));
}

// ---- Googleスプレッドシート（公開CSV）から臨時休業/時間変更を読む ----
// 列: A=日付(YYYY-MM-DD) / B=営業時間(例 14:00-18:00) / C=備考(任意の一言)
//   営業時間が空 → 臨時休業 / 「14:00-18:00」→ 時間変更 / 備考はストーリーに表示
function parseCsv(text) {
  const rows = []; let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\r') { /* skip */ }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function normDate(s) {
  const m = String(s).trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (!m) return null;
  return `${m[1]}-${String(+m[2]).padStart(2, '0')}-${String(+m[3]).padStart(2, '0')}`;
}

async function fetchSheetOverrides(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rows = parseCsv(await res.text());
  const out = {};
  for (const r of rows) {
    const date = normDate(r[0] || '');
    if (!date) continue; // ヘッダーや空行はスキップ
    const hours = (r[1] || '').trim();
    const note = (r[2] || '').trim();
    if (!hours) {                                        // 空 → 臨時休業
      out[date] = note ? { closed: true, note } : null;
      continue;
    }
    const p = hours.split(/[-–—〜～~]/).map((x) => x.trim());
    const timeRe = /^\d{1,2}:\d{2}$/; // HH:MM
    if (p.length === 2 && timeRe.test(p[0]) && timeRe.test(p[1])) {
      out[date] = note ? { open: p[0], close: p[1], note } : { open: p[0], close: p[1] };
    } else {
      // 「-18:00」「18:00」「12-18」など不正な値 → 事故防止でこの行は無視（休業にしない）＋警告
      console.warn(`[sheet] ${date} の営業時間「${hours}」が不正 → 行を無視（休業にはしません）。休業にしたい場合は営業時間を空欄に、時間変更は「12:00-18:00」の形で。`);
    }
  }
  return out;
}

// Preview-only opt-in. Daily posting has no metadata output unless requested.
async function writePreviewMetadata(status, schedule, message, background) {
  const destination = process.env.PREVIEW_METADATA_PATH;
  if (!destination) return;
  const result = {
    date: status.date,
    state: status.isOpen ? 'open' : status.temporaryClosure ? 'temporary-closure' : 'regular-closed',
    hours: status.hours ? { open: status.hours.open, close: status.hours.close } : null,
    hoursSuffix: schedule.hoursSuffix || '',
    comment: message,
    note: status.note || '',
    background: background?.path ? path.basename(background.path) : null,
    backgroundSource: background?.source || 'none',
    nextOpen: status.nextOpen ?? null,
  };
  await writeFile(destination, `${JSON.stringify(result)}\n`, 'utf8');
}

async function main() {
  const arg = process.argv[2]; // 任意: YYYY-MM-DD
  const baseDate = arg ? new Date(`${arg}T12:00:00+09:00`) : new Date();

  const schedule = JSON.parse(await readFile(path.join(ROOT, 'schedule.json'), 'utf8'));

  // スプレッドシートの臨時休業/時間変更を取り込む（失敗してもJSONのoverridesで継続）
  if (schedule.overridesSheetCsvUrl) {
    try {
      const sheet = await fetchSheetOverrides(schedule.overridesSheetCsvUrl);
      schedule.overrides = { ...(schedule.overrides || {}), ...sheet };
      console.log(`[sheet] 臨時設定を読み込み: ${Object.keys(sheet).length}件`);
    } catch (e) {
      console.warn(`[sheet] 読み込み失敗（JSONのoverridesで継続）: ${e.message}`);
    }
  }

  const s = getStatus(schedule, baseDate);
  const rawMessage = schedule.messages?.[s.date];
  const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';

  const outDir = path.join(ROOT, 'out');
  await mkdir(outDir, { recursive: true });

  // Remove stale media so a failed/closed-day render cannot publish an older story.
  const outputBase = arg ? `story-${s.date}` : 'story';
  for (const ext of ['png', 'mp4', 'preview.png']) await rm(path.join(outDir, `${outputBase}.${ext}`), { force: true });

  // 定休日は投稿しない（postClosedDays=false）。ただし臨時休業は告知したいので投稿する。
  if (!s.isOpen && !s.temporaryClosure && schedule.postClosedDays === false) {
    const skipPath = path.join(outDir, arg ? `story-${s.date}.png` : 'story.png');
    await rm(skipPath, { force: true }).catch(() => {});
    console.log(`[skip] ${s.date}(${s.weekdayJa}) は定休日のため投稿しません`);
    await writePreviewMetadata(s, schedule, message, null);
    return null;
  }

  // 背景画像を用意して file:// URL にする
  const background = await pickBackground(s.date, schedule.backgroundsByDate?.[s.date]);
  const bgSrc = background.path;
  const isVideo = !!bgSrc && VIDEO_EXT.includes(path.extname(bgSrc).toLowerCase());
  let bodyStyle = '';
  if (bgSrc && !isVideo) {
    const bgFile = await prepareBackground(bgSrc, outDir);
    bodyStyle = `--bg-url: url('${pathToFileURL(bgFile).href}');`;
    console.log(`[bg] using ${path.basename(bgSrc)}`);
  } else if (isVideo) {
    console.log(`[bg] video: ${path.basename(bgSrc)}`);
  } else {
    console.log('[bg] 背景画像なし（黒背景）');
  }

  // theme（色）を :root 上書きCSSにする。設定が無ければ既定色のまま。
  const t = schedule.theme || {};
  const openFont = pickDailyOpenFont(schedule, s.date);
  const themeCss = `:root{${t.accent ? `--accent:${t.accent};` : ''}${t.background ? `--bg:${t.background};` : ''}${openFont ? `--font-open-daily:"${openFont}";` : ''}}`;
  if (openFont) console.log(`[font] OPEN: ${openFont}`);

  const map = {
    BODY_CLASS: s.isOpen ? 'is-open' : 'is-closed',
    BODY_STYLE: bodyStyle,
    THEME: themeCss,
    SHOP_NAME: schedule.shopName,
    LOCATION: schedule.location || '',
    DATE_LABEL: s.dateLabel,
    WEEKDAY: s.weekdayJa,
    // open
    OPEN: s.hours ? fmt(s.hours.open) : '',
    CLOSE: s.hours ? fmt(s.hours.close) : '',
    HOURS_SUFFIX: schedule.hoursSuffix || '',
    NOTE: s.note || '',
    MESSAGE: escapeHtml(message),
    // closed
    NEXT_DATE: s.nextOpen ? s.nextOpen.dateLabel : '',
    NEXT_WEEKDAY: s.nextOpen ? s.nextOpen.weekdayJa : '',
    NEXT_OPEN: s.nextOpen ? fmt(s.nextOpen.hours.open) : '',
    NEXT_CLOSE: s.nextOpen ? fmt(s.nextOpen.hours.close) : '',
  };

  let html = await readFile(path.join(__dirname, 'template.html'), 'utf8');
  html = fill(html, map);
  // 備考が無い日は空のnote要素を消す（余白が出ないように）
  if (!s.note) html = html.replace(/<div class="note[^"]*">\s*<\/div>/g, '');
  if (!message) html = html.replace(/<div class="message">\s*<\/div>/g, '');

  const outName = `${outputBase}.${isVideo ? 'mp4' : 'png'}`;
  const outPath = path.join(outDir, outName);

  // 差し込み後のHTMLを書き出し、そのファイルをブラウザで開く（file://origin なので画像が読める）
  const htmlPath = outPath.replace(/\.(png|mp4)$/, '.html');
  await writeFile(htmlPath, html, 'utf8');
  if (process.env.EMIT_ONLY === '1') { console.log(`[emit] ${htmlPath}`); return htmlPath; }

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
  await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });

  // Webフォントと背景画像の描画完了を待ってから撮影
  await page.evaluate(async () => {
    await document.fonts.ready;
    const el = document.querySelector('.bg');
    const bg = el && getComputedStyle(el).backgroundImage;
    const m = bg && bg.match(/url\(["']?(.+?)["']?\)/);
    if (m) { const img = new Image(); img.src = m[1]; try { await img.decode(); } catch {} }
  });
  await page.waitForTimeout(150);

  if (isVideo) {
    // Keep only the existing text and scrim, including their alpha channel.
    await page.addStyleTag({ content: 'html, body { background: transparent !important; } .bg { display: none !important; }' });
    const overlay = path.join(outDir, '_overlay.png');
    try {
      await page.screenshot({ path: overlay, omitBackground: true, clip: { x: 0, y: 0, width: 1080, height: 1920 } });
    } finally {
      await browser.close();
    }
    try {
      await composeVideo(bgSrc, overlay, outPath);
    } catch (error) {
      await rm(outPath, { force: true });
      throw error;
    } finally {
      await rm(overlay, { force: true });
    }
  } else {
    try {
      await page.screenshot({ path: outPath, clip: { x: 0, y: 0, width: 1080, height: 1920 } });
    } finally {
      await browser.close();
    }
  }

  console.log(`[render] ${s.isOpen ? 'OPEN' : 'CLOSED'}  ${s.date}(${s.weekdayJa}) -> ${outPath}`);
  if (!s.isOpen && s.nextOpen) {
    console.log(`         next open: ${s.nextOpen.dateLabel}(${s.nextOpen.weekdayJa}) ${s.nextOpen.hours.open}-${s.nextOpen.hours.close}`);
  }
  await writePreviewMetadata(s, schedule, message, background);
  return outPath;
}

main().catch((e) => { console.error(e); process.exit(1); });
