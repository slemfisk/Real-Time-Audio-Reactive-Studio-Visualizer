import { expect, test, type Page } from '@playwright/test';
import { readMp4, synthWav } from './media';

const STEM_BPM = 120;
const STEM_SECONDS = 4; // two whole 4/4 bars at 120 BPM

/** Console errors and uncaught exceptions; the smoke test expects none. */
function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  return errors;
}

test.beforeEach(async ({ page }) => {
  // No database or Firebase project in CI: answer the preset API with an empty library
  await page.route('**/api/**', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
      : route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"signed out"}' })
  );
  // The native save dialog cannot be driven headlessly: hand out a file in the origin-private
  // file system instead, so the real direct-to-disk streaming path runs end to end
  await page.addInitScript(() => {
    const w = window as unknown as { __savedFiles: string[]; showSaveFilePicker: unknown };
    w.__savedFiles = [];
    w.showSaveFilePicker = async (options?: { suggestedName?: string }) => {
      const name = options?.suggestedName ?? 'render.mp4';
      w.__savedFiles.push(name);
      const root = await navigator.storage.getDirectory();
      return root.getFileHandle(name, { create: true });
    };
  });
});

test('loads a stem, plays it and renders a frame-exact offline MP4 without errors', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');

  const transport = page.getByRole('region', { name: 'Studio Transport and Audio Telemetry' }).or(
    page.locator('[aria-label="Studio Transport and Audio Telemetry"]')
  );
  await expect(page.locator('canvas').first()).toBeVisible();

  // ---- Load and play the stem --------------------------------------------------------------
  await transport.locator('input[type=file]').setInputFiles({
    name: 'smoke-120bpm.wav',
    mimeType: 'audio/wav',
    buffer: synthWav(STEM_BPM, STEM_SECONDS),
  });
  await expect(page.getByText('smoke-120bpm.wav').first()).toBeVisible();

  // A loaded stem starts playing on its own
  await expect(page.getByRole('button', { name: 'Pause audio' })).toBeVisible();
  await page.waitForTimeout(1_500);
  // A drawn frame compresses far worse than a blank canvas
  const frame = await page.locator('canvas').first().screenshot();
  expect(frame.byteLength, 'live preview looks blank').toBeGreaterThan(20_000);
  await page.getByRole('button', { name: 'Pause audio' }).click();

  // ---- Offline render ----------------------------------------------------------------------
  await page.getByRole('button', { name: 'Export Video' }).click();
  await page.getByRole('tab', { name: 'Offline 60 fps Render' }).click();
  await page.locator('[aria-label="Export format"]').getByRole('button', { name: /1:1/ }).click();
  await page.locator('[aria-label="Export resolution"]').getByRole('button', { name: /1080p/ }).click();

  const start = page.getByRole('button', { name: 'Start Offline Render' });
  await expect(start).toBeEnabled({ timeout: 30_000 });
  await start.click();

  // The toast ("Saved x.mp4 (2.6 MB): …"); the panel repeats it with a full stop instead
  const toast = page.getByText(/^Saved .+\.mp4 \([^)]+\): /);
  await expect(toast).toBeVisible({ timeout: 4 * 60_000 });
  const toastText = (await toast.textContent()) ?? '';
  const reported = /(\d+) frames \(([\d.]+) s/.exec(toastText);
  expect(reported, `unexpected toast: ${toastText}`).not.toBeNull();
  const frames = Number(reported![1]);

  // ---- Read the MP4 back from disk and check it ------------------------------------------
  const savedName = await page.evaluate(() => (window as unknown as { __savedFiles: string[] }).__savedFiles.at(-1));
  expect(savedName).toMatch(/\.mp4$/);
  const base64 = await page.evaluate(async (name) => {
    const root = await navigator.storage.getDirectory();
    const file = await (await root.getFileHandle(name!)).getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }, savedName);
  const mp4 = readMp4(Buffer.from(base64, 'base64'));

  const video = mp4.tracks.find((t) => t.handler === 'vide');
  const audio = mp4.tracks.find((t) => t.handler === 'soun');
  expect(video, 'video track').toBeDefined();
  expect(audio, 'audio track').toBeDefined();

  // The whole two-bar stem, every frame encoded once at exactly 60 fps
  expect(frames).toBe(STEM_SECONDS * 60);
  expect(video!.codec).toBe('avc1');
  expect([video!.width, video!.height]).toEqual([1080, 1080]);
  expect(video!.sampleCount).toBe(frames);
  expect(video!.timescale).toBe(60);
  expect(video!.sampleDeltas).toEqual([1]); // constant frame rate
  expect(video!.duration / video!.timescale).toBeCloseTo(STEM_SECONDS, 3);

  expect(audio!.codec).toBe('mp4a');
  expect(Math.abs(audio!.duration / audio!.timescale - STEM_SECONDS)).toBeLessThan(0.05);

  expect(errors).toEqual([]);
});
