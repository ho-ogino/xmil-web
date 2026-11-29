import assert from 'node:assert/strict';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

// The smallest readable D88 (one 256-byte sector). The library refuses images it cannot read,
// so tests that only need distinct bytes put a marker into the disk name.
function minimalD88(marker = 0) {
  const bytes = new Uint8Array(0x2b0 + 16 + 256);
  bytes[0] = marker;
  const view = new DataView(bytes.buffer);
  view.setUint32(0x1c, bytes.length, true);
  view.setUint32(0x20, 0x2b0, true);
  bytes.set([0, 0, 1, 1, 1, 0], 0x2b0);
  view.setUint16(0x2b0 + 14, 256, true);
  return Array.from(bytes);
}
const distDir = join(projectRoot, 'dist');
const htmlDir = join(projectRoot, 'html');
const hasBuiltApp = existsSync(join(distDir, 'xmillennium.html'))
  && existsSync(join(distDir, 'url-builder.html'));
const staticRoot = hasBuiltApp ? distDir : htmlDir;
const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
};

let server;
let browser;
let page;
let baseUrl;

function startStaticServer() {
  return new Promise((resolve, reject) => {
    server = createServer((request, response) => {
      const pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
      const relativePath = normalize(pathname).replace(/^[/\\]+/, '');
      const filePath = join(staticRoot, relativePath || 'url-builder.html');
      if (!filePath.startsWith(staticRoot) || !existsSync(filePath) || !statSync(filePath).isFile()) {
        response.writeHead(404).end('Not found');
        return;
      }
      response.setHeader('Content-Type', mimeTypes[extname(filePath)] || 'application/octet-stream');
      createReadStream(filePath).pipe(response);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

async function launchChromium() {
  const executablePath = process.env.X1PEN_BROWSER_EXECUTABLE;
  if (executablePath) return chromium.launch({ executablePath, headless: true });
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    if (process.platform !== 'darwin') throw error;
    return chromium.launch({ channel: 'chrome', headless: true });
  }
}

before(async () => {
  await startStaticServer();
  browser = await launchChromium();
  page = await browser.newPage();
});

after(async () => {
  await page?.close();
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
});

test('URL Builder validates inputs and emits a fragment-only launch intent', async () => {
  await page.goto(`${baseUrl}/url-builder.html`);
  assert.equal(await page.title(), 'X millennium Web URL Builder');
  assert.equal(await page.locator('h1').textContent(), 'X millennium Web URL Builder');
  assert.equal(await page.locator('#model').inputValue(), 'x1');
  assert.match(await page.locator('#model + .hint').textContent(), /生成URLには選択したMODEL.*保存設定.*指定なし/s);
  assert.equal(await page.locator('#model').evaluate((element) => (
    element.closest('.field').previousElementSibling.id === 'emm-config'
      && element.closest('.field').previousElementSibling.previousElementSibling.querySelector('#cmt') === document.querySelector('#cmt')
  )), true);

  const libraryState = await page.locator('#library').evaluate((element) => {
    element.focus();
    return {
      value: element.value,
      display: getComputedStyle(element.closest('.field')).display,
      focused: document.activeElement === element,
      offsetParent: element.offsetParent,
    };
  });
  assert.deepEqual(libraryState, { value: '', display: 'none', focused: false, offsetParent: null });
  const visibleText = await page.locator('body').innerText();
  assert.doesNotMatch(visibleText, /外部メディアとして保存のみ|EXTERNAL/);
  assert.match(visibleText, /EMM（一時・任意）/);
  assert.equal(await page.locator('#emm-config input[type="url"]').count(), 0);
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('外部メディアURLまたはEMM'));
  assert.equal(await page.locator('#result').inputValue(), '');
  assert.equal(await page.locator('#copy').isDisabled(), true);

  await page.locator('#add-emm').click();
  assert.equal(await page.locator('.emm-row').count(), 1);
  assert.equal(await page.locator('.emm-slot').inputValue(), 'emm0');
  assert.equal(await page.locator('.emm-size').inputValue(), String(1024 * 1024));
  await page.waitForFunction(() => document.querySelector('#result').value.includes('#media='));
  const emmOnlyUrl = new URL(await page.locator('#result').inputValue());
  const emmOnlyIntent = await page.evaluate((encoded) => window.XmilRemoteMedia.decodeIntent(encoded),
    emmOnlyUrl.hash.slice('#media='.length));
  assert.equal(JSON.stringify(emmOnlyIntent.items), '[]');
  assert.equal(JSON.stringify(emmOnlyIntent.emms), JSON.stringify([{ slot: 'emm0', size: 1024 * 1024 }]));
  assert.match(await page.locator('#status').textContent(), /再読み込みするとゼロ/);
  await page.locator('.remove-emm').click();

  const source = 'https://www.dropbox.com/scl/fi/AbCdEf123456/DISK.D88?rlkey=Key_123&dl=0';
  await page.locator('#library').evaluate((element) => {
    element.value = 'https://drive.google.com/file/d/HiddenLibrary123456/view';
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForTimeout(250);
  assert.equal(await page.locator('#result').inputValue(), '');
  await page.locator('#drive0').fill(source);
  await assert.doesNotReject(() => page.locator('#result').waitFor({ state: 'visible' }));
  await page.waitForFunction(() => document.querySelector('#result').value.includes('#media='));

  const x1Url = await page.locator('#result').inputValue();
  const x1Parsed = new URL(x1Url);
  assert.equal(x1Parsed.searchParams.get('model'), 'x1');
  const x1Intent = await page.evaluate((encoded) => window.XmilRemoteMedia.decodeIntent(encoded),
    x1Parsed.hash.slice('#media='.length));
  assert.equal(JSON.stringify(x1Intent.items), JSON.stringify([{ url: source, slot: 'drive0' }]));
  assert.equal(JSON.stringify(x1Intent.emms), '[]');

  await page.locator('#model').selectOption('');
  await page.waitForFunction(() => !new URL(document.querySelector('#result').value).searchParams.has('model'));
  await page.locator('#model').selectOption('x1turboz');
  await page.waitForFunction(() => new URL(document.querySelector('#result').value).searchParams.get('model') === 'x1turboz');
  const launchUrl = await page.locator('#result').inputValue();
  const parsed = new URL(launchUrl);
  assert.equal(parsed.pathname, '/xmillennium.html');
  assert.equal(parsed.searchParams.get('model'), 'x1turboz');
  assert.deepEqual(parsed.searchParams.getAll('model'), ['x1turboz']);
  assert.doesNotMatch(parsed.search, /dropbox|rlkey/);
  assert.match(parsed.hash, /^#media=[A-Za-z0-9_-]+$/);

  const intent = await page.evaluate((encoded) => window.XmilRemoteMedia.decodeIntent(encoded),
    parsed.hash.slice('#media='.length));
  assert.equal(JSON.stringify(intent.items), JSON.stringify([{ url: source, slot: 'drive0' }]));
  assert.match(await page.locator('#status').textContent(), /MODEL: X1turboZ.*このタブのみ/s);
  assert.equal(await page.locator('#copy').isEnabled(), true);
  assert.equal(await page.locator('#open').getAttribute('href'), launchUrl);

  await page.locator('#drive0').fill('https://drive.google.com/file/d/short/view');
  await page.waitForFunction(() => document.querySelector('#error').textContent.length > 0);
  assert.match(await page.locator('#error').textContent(), /Google Drive/);
  assert.equal(await page.locator('#copy').isDisabled(), true);

  await page.setViewportSize({ width: 390, height: 844 });
  const dimensions = await page.evaluate(() => ({ body: document.body.scrollWidth, viewport: innerWidth }));
  assert.ok(dimensions.body <= dimensions.viewport + 1, `horizontal overflow: ${dimensions.body} > ${dimensions.viewport}`);
});

test('URL Builder rejects duplicate EMM slots and caps remote plus EMM at six', async () => {
  await page.goto(`${baseUrl}/url-builder.html`);
  await page.locator('#add-emm').click();
  await page.locator('#add-emm').click();
  await page.locator('.emm-slot').nth(1).selectOption('emm0');
  await page.waitForFunction(() => document.querySelector('#error').textContent.includes('同じ挿入先'));
  assert.equal(await page.locator('#copy').isDisabled(), true);

  await page.locator('.emm-slot').nth(1).selectOption('emm1');
  for (let index = 0; index < 4; index += 1) await page.locator('#add-emm').click();
  assert.equal(await page.locator('.emm-row').count(), 6);
  assert.equal(await page.locator('#add-emm').isDisabled(), true);
  assert.equal(await page.locator('#copy').isEnabled(), true);
});

test('URL MODEL is temporary across first boot, settings saves, reset, and normal navigation', { skip: !hasBuiltApp, timeout: 120_000 }, async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${baseUrl}/url-builder.html`);
  await page.evaluate(() => localStorage.clear());
  await page.evaluate(() => localStorage.setItem('xmil_settings', JSON.stringify({ romType: 1, motorSound: true })));
  const source = 'https://drive.google.com/file/d/ModelOverride123456/view';
  const launchUrl = await page.evaluate(({ target, mediaUrl }) => window.XmilRemoteMedia.buildLaunchUrl(target, [
    { url: mediaUrl, slot: null },
  ], 'x1turboz'), { target: `${baseUrl}/xmillennium.html`, mediaUrl: source });

  await page.unroute('**/api/disk-relay');
  await page.route('**/api/disk-relay', (route) => route.fulfill({
    status: 200,
    contentType: 'application/octet-stream',
    headers: { 'X-Disk-Filename': encodeURIComponent('MODELTEST.D88') },
    body: Buffer.from(minimalD88(1)),
  }));
  await page.goto(launchUrl);
  await page.waitForFunction(() => window.Module?._js_get_rom_type?.() === 3, null, { timeout: 30_000 });
  assert.equal(new URL(page.url()).searchParams.get('model'), 'x1turboz');
  assert.equal(await page.locator('input[name="rom-type"]:checked').getAttribute('value'), '3');
  assert.equal(await page.locator('input[name="rom-type"][value="3"]').isDisabled(), true);
  assert.match(await page.locator('.cfg-model-note').textContent(), /URL指定.*保存設定は変更しません.*modelを外して/);
  assert.deepEqual(await page.evaluate(() => {
    const descriptor = Object.getOwnPropertyDescriptor(window, '__XMIL_LAUNCH_MODEL');
    return { value: descriptor.value, writable: descriptor.writable, configurable: descriptor.configurable };
  }), { value: 3, writable: false, configurable: false });
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('xmil_settings')).romType), 1);

  await page.locator('#cfg-motor-item').click();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('xmil_settings')).romType), 1);
  await page.evaluate(() => window.XmilControls.setRomType(1));
  await page.evaluate(() => window.XmilControls.iplReset());
  await page.waitForFunction(() => window.Module._js_get_rom_type() === 3);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('xmil_settings')).romType), 1);

  await page.goto(`${baseUrl}/xmillennium.html`);
  await page.waitForFunction(() => window.Module?._js_get_rom_type?.() === 1, null, { timeout: 30_000 });
  assert.equal(await page.locator('input[name="rom-type"]:checked').getAttribute('value'), '1');
  assert.equal(await page.locator('input[name="rom-type"][value="1"]').isDisabled(), false);

  await page.goto(`${baseUrl}/url-builder.html`);
  await page.evaluate(() => localStorage.clear());
  const firstVisitUrl = await page.evaluate(({ target, mediaUrl }) => window.XmilRemoteMedia.buildLaunchUrl(target, [
    { url: mediaUrl, slot: null },
  ], 'x1turbo'), { target: `${baseUrl}/xmillennium.html`, mediaUrl: source });
  await page.goto(firstVisitUrl);
  await page.waitForFunction(() => window.Module?._js_get_rom_type?.() === 2, null, { timeout: 30_000 });
  await page.locator('#cfg-motor-item').click();
  const firstVisitSettings = await page.evaluate(() => JSON.parse(localStorage.getItem('xmil_settings')));
  assert.equal(Object.hasOwn(firstVisitSettings, 'romType'), false);
  await page.evaluate(() => localStorage.clear());
  await page.unroute('**/api/disk-relay');
});

test('media URL starts clean, preserves mount state and fragment, and recreates temporary EMM as zero', { skip: !hasBuiltApp, timeout: 120_000 }, async () => {
  await page.goto(`${baseUrl}/url-builder.html`);
  await page.evaluate(() => localStorage.clear());
  const savedMountState = JSON.stringify({ drive0: 'normal-disk-key', emm4: 'EMM4.MEM' });
  await page.evaluate((value) => localStorage.setItem('xmil_mount_state', value), savedMountState);
  const launchUrl = await page.evaluate((target) => window.XmilRemoteMedia.buildLaunchUrl(
    target, [], 'x1', [{ slot: 'emm2', size: 320 * 1024 }],
  ), `${baseUrl}/xmillennium.html`);
  const launchHash = new URL(launchUrl).hash;

  await page.goto(launchUrl);
  await page.waitForFunction(() => window.XmilCore?.getSlotState?.().emm2 === '__remote_temp_emm__', null, { timeout: 30_000 });
  const first = await page.evaluate(() => {
    const notice = document.querySelector('#remote-session-notice');
    return {
      state: window.XmilCore.getSlotState(),
      ephemeral: window.XmilCore.getSlotEphemeral(),
      mountState: localStorage.getItem('xmil_mount_state'),
      hash: location.hash,
      bytes: Array.from(window.Module.FS.readFile('/EMM2.MEM').slice(0, 4)),
      notice: notice.textContent,
      noticeTitle: notice.getAttribute('title'),
      noticeAriaLabel: notice.getAttribute('aria-label'),
      noticeHidden: notice.classList.contains('hidden'),
      noticeWidth: notice.getBoundingClientRect().width,
      mainContentWidth: document.querySelector('#main-content').getBoundingClientRect().width,
    };
  });
  assert.equal(first.state.emm2, '__remote_temp_emm__');
  assert.equal(Object.entries(first.state).filter(([, value]) => value).length, 1);
  assert.equal(first.ephemeral.emm2, true);
  assert.equal(first.mountState, savedMountState);
  assert.equal(first.hash, launchHash);
  assert.deepEqual(first.bytes, [0, 0, 0, 0]);
  assert.equal(first.noticeHidden, false);
  assert.equal(first.notice, 'External Session');
  const noticeDetail = '共有URLの一時セッションです。通常のマウント設定は変更しません。URLはアドレスバーと履歴に残ります。外部メディアの変更はこのブラウザへ保存されますが、EMMは一時メモリのためイジェクトまたは再読み込みで消去されます。再読み込みするとURLの初期構成へ戻ります。';
  assert.equal(first.noticeTitle, noticeDetail);
  assert.equal(first.noticeAriaLabel, `External Session。${noticeDetail}`);
  assert.ok(first.noticeWidth < first.mainContentWidth / 2);

  const manual = await page.evaluate(async ({ mountState, disk }) => {
    const entry = await window.XmilLibrary.addToLibrary(new File([
      new Uint8Array(disk),
    ], 'MANUAL.D88', { type: 'application/octet-stream' }));
    await window.XmilCore.mountFromLibrary(entry.key, 'drive0');
    const mounted = window.XmilCore.getSlotState().drive0;
    const unchangedAfterMount = localStorage.getItem('xmil_mount_state') === mountState;
    await window.XmilCore.ejectSlot('drive0');
    return {
      mounted,
      key: entry.key,
      unchangedAfterMount,
      unchangedAfterEject: localStorage.getItem('xmil_mount_state') === mountState,
    };
  }, { mountState: savedMountState, disk: minimalD88() });
  assert.equal(manual.mounted, manual.key);
  assert.equal(manual.unchangedAfterMount, true);
  assert.equal(manual.unchangedAfterEject, true);

  const rollback = await page.evaluate(async (mountState) => {
    const originalWriteFile = window.Module.FS.writeFile;
    window.Module.FS.writeFile = function(path, bytes) {
      originalWriteFile.call(this, path, bytes.slice(0, 256));
      throw new Error('injected VFS failure');
    };
    let message = '';
    try {
      await window.XmilCore.mountTemporaryEmm('emm3', 512 * 1024);
    } catch (error) {
      message = error.message;
    } finally {
      window.Module.FS.writeFile = originalWriteFile;
    }
    return {
      message,
      state: window.XmilCore.getSlotState().emm3,
      ephemeral: window.XmilCore.getSlotEphemeral().emm3,
      fileExists: window.Module.FS.analyzePath('/EMM3.MEM').exists,
      libraryHasEmm3: window.XmilCore.getLibrary().some((entry) => entry.name === 'EMM3.MEM'),
      mountStateUnchanged: localStorage.getItem('xmil_mount_state') === mountState,
    };
  }, savedMountState);
  assert.match(rollback.message, /容量を確保できません/);
  assert.deepEqual(rollback, {
    message: rollback.message,
    state: null,
    ephemeral: false,
    fileExists: false,
    libraryHasEmm3: false,
    mountStateUnchanged: true,
  });

  await page.evaluate(() => {
    const bytes = window.Module.FS.readFile('/EMM2.MEM');
    bytes[0] = 127;
    window.Module.FS.writeFile('/EMM2.MEM', bytes);
  });
  assert.equal(await page.evaluate(() => window.Module.FS.readFile('/EMM2.MEM')[0]), 127);
  await page.reload();
  await page.waitForFunction(() => window.XmilCore?.getSlotState?.().emm2 === '__remote_temp_emm__', null, { timeout: 30_000 });
  assert.equal(await page.evaluate(() => window.Module.FS.readFile('/EMM2.MEM')[0]), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('xmil_mount_state')), savedMountState);
  assert.equal(new URL(page.url()).hash, launchHash);
  await page.evaluate(() => localStorage.clear());
});

test('Relay-derived HTML-like filenames remain text in the real library DOM', { skip: !hasBuiltApp }, async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${baseUrl}/url-builder.html`);
  const source = 'https://www.dropbox.com/scl/fi/AbCdEf123456/%3Cimg%20src%3Dx%20onerror%3Dalert%281%29%3E.D88?rlkey=Key_123&dl=0';
  const launchUrl = await page.evaluate(({ target, mediaUrl }) => window.XmilRemoteMedia.buildLaunchUrl(target, [
    { url: mediaUrl, slot: null },
  ]), { target: `${baseUrl}/xmillennium.html`, mediaUrl: source });

  await page.route('**/api/disk-relay', (route) => route.fulfill({
    status: 200,
    contentType: 'application/octet-stream',
    headers: {
      'Cache-Control': 'private, no-store',
      'X-Disk-Filename': encodeURIComponent('<img src=x onerror=alert(1)>.D88'),
    },
    body: Buffer.from(minimalD88()),
  }));

  await page.goto(launchUrl);
  await page.waitForFunction(() => {
    try { return JSON.parse(localStorage.getItem('xmil_library') || '[]').length === 1; } catch (_) { return false; }
  }, null, { timeout: 30_000 });
  await page.evaluate(() => document.querySelector('.lib-filter[data-type="external"]').click());

  assert.equal(await page.locator('#library-list img').count(), 0);
  assert.equal(await page.locator('#library-list [onerror]').count(), 0);
  assert.equal(await page.locator('.lib-file-name').textContent(), '_img src=x onerror=alert(1)_.D88');
});

test('floppy mounts into one drive run one at a time', { skip: !hasBuiltApp }, async () => {
  await page.goto(`${baseUrl}/xmillennium.html`);
  // The core attaches the emulator only after start-up finishes (the main content is shown then)
  await page.waitForFunction(() => window.Module?._js_insert_raw_disk && window.XmilCore
    && !document.getElementById('main-content').classList.contains('hidden'), null, { timeout: 30_000 });
  const result = await page.evaluate(async () => {
    const a = new Uint8Array(327680).fill(0x11);
    const b = new Uint8Array(327680).fill(0x22);
    const keyA = (await window.XmilLibrary.addToLibrary(new File([a], 'A.2D'))).key;
    const keyB = (await window.XmilLibrary.addToLibrary(new File([b], 'B.2D'))).key;
    const log = [];
    const originalRead = window.XmilStorage.read;
    window.XmilStorage.read = async function(key) {
      log.push('read ' + key);
      const value = await originalRead.call(this, key);
      await new Promise((resolve) => setTimeout(resolve, 50));
      return value;
    };
    const originalInsert = window.XmilDiskContainer.insertFloppyImage;
    window.XmilDiskContainer.insertFloppyImage = function(module, drive, bytes, name, stored) {
      log.push('insert ' + name);
      return originalInsert.call(this, module, drive, bytes, name, stored);
    };
    try {
      const results = await Promise.all([
        window.XmilCore.mountFromLibrary(keyA, 'drive1'),
        window.XmilCore.mountFromLibrary(keyB, 'drive1'),
      ]);
      const mounted = window.Module.FS.readFile(window.XmilCore.getSlotVfsPath().drive1);
      return {
        results, log, keyA, keyB,
        slot: window.XmilCore.getSlotState().drive1,
        mountedFirstByte: mounted[0],
        storedA: Array.from(new Uint8Array(await originalRead.call(window.XmilStorage, keyA)).slice(0, 2)),
        floppy: window.XmilCore.getLibrary().find((e) => e.key === keyA).floppy,
      };
    } finally {
      window.XmilStorage.read = originalRead;
      window.XmilDiskContainer.insertFloppyImage = originalInsert;
      await window.XmilCore.ejectSlot('drive1');
      localStorage.clear();
    }
  });
  assert.deepEqual(result.results, [true, true]);
  assert.deepEqual(result.log, ['read ' + result.keyA, 'insert A.2D', 'read ' + result.keyB, 'insert B.2D']);
  assert.equal(result.slot, result.keyB);
  assert.equal(result.mountedFirstByte, 0x22);
  assert.deepEqual(result.storedA, [0x11, 0x11]);
  assert.equal(result.floppy.kind, 'raw');
  assert.equal(result.floppy.geometry.sectorsPerTrack, 16);
});

test('replacing a floppy keeps writes made while a write-back was already running', { skip: !hasBuiltApp }, async () => {
  await page.goto(`${baseUrl}/xmillennium.html`);
  await page.waitForFunction(() => window.Module?._js_insert_raw_disk && window.XmilCore
    && !document.getElementById('main-content').classList.contains('hidden'), null, { timeout: 30_000 });
  const result = await page.evaluate(async () => {
    const keyA = (await window.XmilLibrary.addToLibrary(new File([new Uint8Array(327680)], 'A.2D'))).key;
    const keyB = (await window.XmilLibrary.addToLibrary(new File([new Uint8Array(327680).fill(0x22)], 'B.2D'))).key;
    await window.XmilCore.mountFromLibrary(keyA, 'drive1');
    const pathA = window.XmilCore.getSlotVfsPath().drive1;
    const poke = (offset, value) => {
      const fd = window.Module.FS.open(pathA, 'r+');
      window.Module.FS.write(fd, new Uint8Array([value]), 0, 1, offset);
      window.Module.FS.close(fd);
      window.XMillennium.onFddWrite(1);
    };
    // 1 回目の書き込み → 書き戻しを始め、最初の塊を読んだところで止める
    poke(10, 0x41);
    let release;
    let firstChunkRead;
    const gate = new Promise((resolve) => { release = resolve; });
    const firstChunk = new Promise((resolve) => { firstChunkRead = resolve; });
    const originalWriteStream = window.XmilStorage.writeStream;
    window.XmilStorage.writeStream = function(key, nextChunk) {
      let first = true;
      return originalWriteStream.call(this, key, async () => {
        const chunk = await nextChunk();
        if (first) { first = false; firstChunkRead(); await gate; }
        return chunk;
      });
    };
    const inFlight = window.XmilCore.flushSlot('drive1');
    await firstChunk;  // 書き戻しが最初の塊 (offset 10・20 を含む) を読み終えた
    // 書き戻しが読んだ後に、同じ塊へ 2 回目の書き込み
    poke(20, 0x42);
    const replacing = window.XmilCore.mountFromLibrary(keyB, 'drive1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await inFlight;
    const mountedB = await replacing;
    window.XmilStorage.writeStream = originalWriteStream;
    const stored = new Uint8Array(await window.XmilStorage.read(keyA));
    const out = {
      mountedB,
      slot: window.XmilCore.getSlotState().drive1 === keyB,
      first: stored[10], second: stored[20],
      oldFileRemoved: !window.Module.FS.analyzePath(pathA).exists,
    };
    // 入っている項目を消すと、取り出してから消える。同じ名前で入れ直すと、取り出してから中身が替わる
    window.confirm = () => true;
    await window.XmilLibrary.addToLibrary(new File([new Uint8Array(327680).fill(0x33)], 'B.2D'));
    out.replaceEjected = window.XmilCore.getSlotState().drive1 === null;
    out.replacedFirst = new Uint8Array(await window.XmilStorage.read(keyB))[0];
    // 項目の保存に失敗したら、中身も替えない (中身と形を一緒に替える)
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function(name, value) {
      if (name === 'xmil_library') throw new DOMException('quota', 'QuotaExceededError');
      return originalSetItem.call(this, name, value);
    };
    try {
      out.failedReplace = await window.XmilLibrary.addToLibrary(new File([new Uint8Array(327680).fill(0x44)], 'B.2D'));
    } finally {
      Storage.prototype.setItem = originalSetItem;
    }
    out.bytesKept = new Uint8Array(await window.XmilStorage.read(keyB))[0];
    await window.XmilCore.mountFromLibrary(keyB, 'drive1');
    await window.XmilLibrary.deleteFromLibrary(keyB);
    out.deleteEjected = window.XmilCore.getSlotState().drive1 === null;
    out.deleted = !window.XmilCore.getLibrary().some((e) => e.key === keyB);
    localStorage.clear();
    return out;
  });
  assert.deepEqual(result, {
    mountedB: true, slot: true, first: 0x41, second: 0x42, oldFileRemoved: true,
    replaceEjected: true, replacedFirst: 0x33, failedReplace: null, bytesKept: 0x33,
    deleteEjected: true, deleted: true,
  });
});

test('a failed floppy replace restores only its own library entry', { skip: !hasBuiltApp }, async () => {
  await page.goto(`${baseUrl}/xmillennium.html`);
  await page.waitForFunction(() => window.Module?._js_insert_raw_disk && window.XmilCore
    && !document.getElementById('main-content').classList.contains('hidden'), null, { timeout: 30_000 });
  const result = await page.evaluate(async () => {
    window.confirm = () => true;
    const keyA = (await window.XmilLibrary.addToLibrary(new File([new Uint8Array(327680).fill(0x11)], 'A.2D'))).key;
    const before = window.XmilCore.getLibrary().find((e) => e.key === keyA);
    const keyB = (await window.XmilLibrary.addToLibrary(new File([new Uint8Array(327680).fill(0x22)], 'B.2D'))).key;
    // B を入れる操作を、中身を読むところで止めておく (後の追加は、その後ろで待つ)
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const originalRead = window.XmilStorage.read;
    window.XmilStorage.read = async function(key) {
      await gate;
      return originalRead.call(this, key);
    };
    const originalWrite = window.XmilStorage.write;
    window.XmilStorage.write = async function(key, data) {
      if (key === keyA) throw new Error('write failed');
      return originalWrite.call(this, key, data);
    };
    try {
      const mounting = window.XmilCore.mountFromLibrary(keyB, 'drive1');
      const addingC = window.XmilLibrary.addToLibrary(new File([new Uint8Array(327680).fill(0x33)], 'C.2D'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const replacingA = window.XmilLibrary.addToLibrary(new File([new Uint8Array(327680).fill(0x44)], 'A.2D'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      const [mounted, c, failed] = await Promise.all([mounting, addingC, replacingA]);
      const library = window.XmilCore.getLibrary();
      return {
        mounted,
        cAdded: !!c,
        failed,
        hasC: library.some((e) => e.key === c?.key),
        aRestored: JSON.stringify(library.find((e) => e.key === keyA)) === JSON.stringify(before),
        aOrder: library.findIndex((e) => e.key === keyA),
        aBytes: new Uint8Array(await originalRead.call(window.XmilStorage, keyA))[0],
      };
    } finally {
      window.XmilStorage.read = originalRead;
      window.XmilStorage.write = originalWrite;
      await window.XmilCore.ejectSlot('drive1');
      localStorage.clear();
    }
  });
  assert.deepEqual(result, {
    mounted: true, cAdded: true, failed: null, hasC: true, aRestored: true, aOrder: 0, aBytes: 0x11,
  });
});

const FLOPPY_8X512_SETUP = `
  window.makeBpb8x512 = () => {
    const old = new Uint8Array(655360);
    const v = new DataView(old.buffer);
    old.set([0xEB, 0xFE, 0x90], 0);
    v.setUint16(0x0B, 512, true); old[0x0D] = 2; v.setUint16(0x0E, 1, true); old[0x10] = 2;
    v.setUint16(0x11, 112, true); v.setUint16(0x13, 1280, true); old[0x15] = 0xFB;
    v.setUint16(0x16, 2, true); v.setUint16(0x18, 8, true); v.setUint16(0x1A, 2, true);
    old.set([0xFB, 0xFF, 0xFF], 512); old.set([0xFB, 0xFF, 0xFF], 1536);
    return old;
  };
`;

async function waitForEmulator() {
  await page.waitForFunction(() => window.Module?._js_insert_raw_disk && window.XmilCore
    && !document.getElementById('main-content').classList.contains('hidden'), null, { timeout: 30_000 });
  await page.evaluate(FLOPPY_8X512_SETUP);
}

// 同じ名前のディスクへの入れ替えを始め、中身を書き終える前に止める (形が pending になるまで待つ)
async function startCutOffReplace(key, fill) {
  return page.evaluate(async ({ key, fill }) => {
    window.confirm = () => true;
    const before = JSON.stringify(window.XmilCore.getLibrary().find((e) => e.key === key).floppy);
    window.XmilStorage.write = () => new Promise(() => {});
    window.XmilLibrary.addToLibrary(new File([new Uint8Array(655360).fill(fill)], 'A.IMG'));
    for (let i = 0; i < 100; i++) {
      const entry = window.XmilCore.getLibrary().find((e) => e.key === key);
      if (entry?.floppy?.pending && JSON.stringify(entry.floppy) !== before) {
        return entry.floppy.geometry.sectorsPerTrack;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return null;
  }, { key, fill });
}

test('floppy replaces cut off before their bytes are written keep the format of the stored bytes', { skip: !hasBuiltApp }, async () => {
  await page.goto(`${baseUrl}/xmillennium.html`);
  await waitForEmulator();
  // 元は BPB が 80×2×8×512 と言う 655,360 バイト。ゲストがブートセクタを消して書き戻した (中身から決めると 16×256)
  const key = await page.evaluate(async () => {
    window.confirm = () => true;
    const old = window.makeBpb8x512();
    const key = (await window.XmilLibrary.addToLibrary(new File([old], 'A.IMG'))).key;
    old.fill(0, 0, 512);
    await window.XmilStorage.write(key, old.buffer);
    return key;
  });
  // BPB の無い同じ大きさのディスクへの入れ替えが、2 回続けて途中で止まる (間にマウントしない)
  for (const fill of [0x5a, 0x6b]) {
    assert.equal(await startCutOffReplace(key, fill), 16);
    await page.reload();
    await waitForEmulator();
  }
  const result = await page.evaluate(async (key) => {
    const mounted = await window.XmilCore.mountFromLibrary(key, 'drive1');
    const entry = window.XmilCore.getLibrary().find((e) => e.key === key);
    const out = { mounted, pending: !!entry.floppy.pending, spt: entry.floppy.geometry.sectorsPerTrack,
                  sectorSize: entry.floppy.geometry.sectorSize };
    await window.XmilCore.ejectSlot('drive1');
    localStorage.clear();
    return out;
  }, key);
  assert.deepEqual(result, { mounted: true, pending: false, spt: 8, sectorSize: 512 });
});

test('the disk editor settles a pending floppy format before the bytes change', { skip: !hasBuiltApp }, async () => {
  await page.goto(`${baseUrl}/xmillennium.html`);
  await waitForEmulator();
  const result = await page.evaluate(async () => {
    window.confirm = () => true;
    window.alert = () => {};
    const old = window.makeBpb8x512();
    const key = (await window.XmilLibrary.addToLibrary(new File([old], 'A.IMG'))).key;
    const previous = window.XmilCore.getLibrary().find((e) => e.key === key).floppy;
    // 新しい中身 (BPB 無し、16×256) は書き終えたが、形は pending のまま残った
    const next = new Uint8Array(655360);
    await window.XmilLibrary.addToLibrary(new File([next], 'A.IMG'));
    const lib = window.XmilCore.getLibrary();
    const entry = lib.find((e) => e.key === key);
    entry.floppy = { ...entry.floppy, pending: { digest: window.XmilDiskContainer.floppyBytesDigest(next), previous } };
    window.XmilCore.saveLibrary(lib);
    // エディタで開く → 形が確かなものになる。その後で中身を書き換えても、形は変わらない
    await window.XmilDiskEditor.openEditor(key);
    const settled = window.XmilCore.getLibrary().find((e) => e.key === key).floppy;
    const edited = next.slice();
    edited[1000] = 0x77;
    await window.XmilStorage.write(key, edited.buffer);
    const mounted = await window.XmilCore.mountFromLibrary(key, 'drive1');
    const after = window.XmilCore.getLibrary().find((e) => e.key === key).floppy;
    await window.XmilCore.ejectSlot('drive1');
    localStorage.clear();
    return { settledPending: !!settled.pending, settledSpt: settled.geometry.sectorsPerTrack, mounted,
             afterSpt: after.geometry.sectorsPerTrack, afterSize: after.geometry.sectorSize };
  });
  assert.deepEqual(result, { settledPending: false, settledSpt: 16, mounted: true, afterSpt: 16, afterSize: 256 });
});

test('remote same-name import preserves normal OPFS bytes in a separate external namespace', { skip: !hasBuiltApp }, async () => {
  await page.goto(`${baseUrl}/xmillennium.html`);
  const originalDisk = minimalD88(9);
  const original = await page.evaluate(async (disk) => {
    const entry = await window.XmilLibrary.addToLibrary(
      new File([new Uint8Array(disk)], 'GAME.D88', { type: 'application/octet-stream' }),
    );
    return { key: entry.key, launchUrl: window.XmilRemoteMedia.buildLaunchUrl(location.href, [
      { url: 'https://drive.google.com/file/d/AbCdEf1234567890/view', slot: null },
    ]) };
  }, originalDisk);

  const unexpectedDialog = (dialog) => {
    throw new Error(`remote import unexpectedly opened a confirmation dialog: ${dialog.message()}`);
  };
  page.on('dialog', unexpectedDialog);
  await page.route('**/api/disk-relay', (route) => route.fulfill({
    status: 200,
    contentType: 'application/octet-stream',
    headers: { 'X-Disk-Filename': encodeURIComponent('GAME.D88') },
    body: Buffer.from(minimalD88(1)),
  }));
  await page.goto(original.launchUrl);
  await page.waitForFunction(() => {
    const library = window.XmilCore.getLibrary();
    return library.some((entry) => entry.originKind === 'external' && entry.name === 'GAME.D88');
  }, null, { timeout: 30_000 });
  page.off('dialog', unexpectedDialog);

  const evidence = await page.evaluate(async (key) => ({
    originalBytes: Array.from(new Uint8Array(await window.XmilStorage.read(key))),
    entries: window.XmilCore.getLibrary().map((entry) => ({
      key: entry.key, name: entry.name, originKind: entry.originKind || null,
      sourceId: entry.externalSource?.sourceId || null,
    })),
  }), original.key);
  assert.deepEqual(evidence.originalBytes, originalDisk);
  assert.equal(evidence.entries.filter((entry) => entry.name === 'GAME.D88').length, 2);
  assert.ok(evidence.entries.some((entry) => entry.key === original.key && entry.originKind === null));
  assert.ok(evidence.entries.some((entry) => entry.key.startsWith('remote_') && entry.originKind === 'external'));

  await page.evaluate(() => window.XmilCore.renderLibraryList());
  assert.equal(await page.locator('.lib-row').count(), 1, 'ALL hides the external entry');
  await page.evaluate(() => document.querySelector('.lib-filter[data-type="external"]').click());
  assert.equal(await page.locator('.lib-row').count(), evidence.entries.filter((entry) => entry.originKind === 'external').length);
  assert.ok((await page.locator('.lib-external-meta').allTextContents()).some((text) => /Google Drive/.test(text)));

  const remoteEntry = evidence.entries.find((entry) => entry.name === 'GAME.D88' && entry.originKind === 'external');
  const remoteKey = remoteEntry.key;
  const resized = await page.evaluate(async ({ key, sourceId }) => {
    await window.XmilStorage.write(key, new Uint8Array([5, 4, 3, 2, 1]).buffer);
    await window.XmilCore.syncExternalLibraryEntrySize(key);
    const inspection = await window.XmilCore.inspectRemoteLibraryEntry(sourceId);
    return { state: inspection.state, size: inspection.entry.size, bytes: Array.from(new Uint8Array(await window.XmilStorage.read(key))) };
  }, remoteEntry);
  assert.deepEqual(resized, { state: 'ready', size: 5, bytes: [5, 4, 3, 2, 1] });
  let deleteWarning = '';
  page.once('dialog', async (dialog) => {
    deleteWarning = dialog.message();
    await dialog.dismiss();
  });
  await page.evaluate((key) => window.XmilLibrary.deleteFromLibrary(key), remoteKey);
  assert.match(deleteWarning, /ゲーム内セーブ[\s\S]*削除すると復元できません/);
  assert.ok(await page.evaluate(async (key) => !!(await window.XmilStorage.read(key)), remoteKey));
});
