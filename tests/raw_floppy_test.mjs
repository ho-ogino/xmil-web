import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

globalThis.window = globalThis;
const require = createRequire(import.meta.url);
require('../html/disk_container.js');
require('../html/disk_fs.js');

const { classifyFloppyImage, classifyWithStoredFormat, floppyFormatForLibrary, floppyBytesDigest, settleFloppyFormat, openContainer, insertFloppyImage,
  RawFloppyContainer, FDD_EXTENSIONS } = globalThis.XmilDiskContainer;

// ---------------------------------------------------------------------------
// 道具
// ---------------------------------------------------------------------------

// LSX-Dodgers の FORMAT.COM (cmd/format/FORMAT.ASM v1.22) と同じ BPB を書いたべたのディスク
function bpbImage({ bps, spc = 1, rsvd = 1, fats = 2, root = 112, totSec, media, fatSz = 2, spt, heads }, size) {
  const bytes = new Uint8Array(size ?? totSec * bps);
  bytes.set([0xEB, 0xFE, 0x90], 0);
  bytes.set([...'LD      '].map((c) => c.charCodeAt(0)), 3);
  const v = new DataView(bytes.buffer);
  v.setUint16(0x0B, bps, true);
  bytes[0x0D] = spc;
  v.setUint16(0x0E, rsvd, true);
  bytes[0x10] = fats;
  v.setUint16(0x11, root, true);
  v.setUint16(0x13, totSec, true);
  bytes[0x15] = media;
  v.setUint16(0x16, fatSz, true);
  v.setUint16(0x18, spt, true);
  v.setUint16(0x1A, heads, true);
  // FAT の先頭 (メディアバイト FF FF)
  bytes.set([media, 0xFF, 0xFF], rsvd * bps);
  bytes.set([media, 0xFF, 0xFF], (rsvd + fatSz) * bps);
  return bytes;
}

const LSX = {
  '2D':  { bps: 512,  spc: 2, root: 112, totSec: 720,  media: 0xFD, fatSz: 2, spt: 9,  heads: 2 },
  '2DD': { bps: 512,  spc: 2, root: 112, totSec: 1440, media: 0xF9, fatSz: 3, spt: 9,  heads: 2 },
  '2HD': { bps: 1024, spc: 1, root: 192, totSec: 1232, media: 0xFE, fatSz: 2, spt: 8,  heads: 2 },
  '2HC': { bps: 512,  spc: 1, root: 224, totSec: 2400, media: 0xF9, fatSz: 7, spt: 15, heads: 2 },
  '2HQ': { bps: 512,  spc: 1, root: 224, totSec: 2880, media: 0xF0, fatSz: 9, spt: 18, heads: 2 },
};

function buf(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function geometryOf(result) {
  const g = result.geometry;
  return [g.cylinders, g.heads, g.sectorsPerTrack, g.sectorSize, g.hd];
}

function minimalD88(fdType = 0x00) {
  const bytes = new Uint8Array(0x2B0 + 16 + 256);
  bytes[0x1B] = fdType;
  const v = new DataView(bytes.buffer);
  v.setUint32(0x1C, bytes.length, true);
  v.setUint32(0x20, 0x2B0, true);
  bytes.set([0, 0, 1, 1, 1, 0], 0x2B0);
  v.setUint16(0x2B0 + 14, 256, true);
  return bytes;
}

// ---------------------------------------------------------------------------
// 分類
// ---------------------------------------------------------------------------

test('table sizes without a BPB get the documented geometry', () => {
  const cases = [
    [327680,  [40, 2, 16, 256, 0]],
    [368640,  [40, 2, 9, 512, 0]],
    [655360,  [80, 2, 16, 256, 0]],
    [737280,  [80, 2, 9, 512, 0]],
    [1025024, [77, 2, 26, 256, 1]],
    [1228800, [80, 2, 15, 512, 1]],
    [1261568, [77, 2, 8, 1024, 1]],
    [1474560, [80, 2, 18, 512, 1]],
  ];
  for (const [size, geometry] of cases) {
    const result = classifyFloppyImage(new ArrayBuffer(size));
    assert.equal(result.kind, 'raw', `${size}`);
    assert.deepEqual(geometryOf(result), geometry, `${size}`);
    assert.deepEqual(result.warnings, [], `${size}`);
  }
});

test('LSX-Dodgers BPB disks use the BPB geometry', () => {
  const expected = {
    '2D':  [40, 2, 9, 512, 0],
    '2DD': [80, 2, 9, 512, 0],
    '2HD': [77, 2, 8, 1024, 1],
    '2HC': [80, 2, 15, 512, 1],
    '2HQ': [80, 2, 18, 512, 1],
  };
  for (const [name, bpb] of Object.entries(LSX)) {
    const result = classifyFloppyImage(buf(bpbImage(bpb)));
    assert.equal(result.kind, 'raw', name);
    assert.deepEqual(geometryOf(result), expected[name], name);
    assert.deepEqual(result.warnings, [], name);
    assert.match(result.label, /^BPB /);
  }
});

test('a padded BPB keeps its geometry ahead of the size table and keeps the tail', () => {
  // 80×2×8×512 (PC-98 の 640KB) + 100 バイト。表の 80×2×16×256 にしてはいけない
  const bytes = bpbImage({ bps: 512, spc: 2, totSec: 1280, media: 0xFB, fatSz: 2, spt: 8, heads: 2 }, 655360 + 100);
  bytes.fill(0x77, 655360);
  const result = classifyFloppyImage(buf(bytes));
  assert.equal(result.kind, 'raw');
  assert.deepEqual(geometryOf(result), [80, 2, 8, 512, 0]);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /末尾に 100 バイト/);

  const container = new RawFloppyContainer(buf(bytes), result.geometry);
  container.writeSector(79, 1, 8, new Uint8Array(512).fill(0x11));
  const out = new Uint8Array(container.toArrayBuffer());
  assert.equal(out.length, 655360 + 100);
  assert.deepEqual([...out.slice(655360)], new Array(100).fill(0x77));
  assert.equal(out[655360 - 1], 0x11);
});

test('a single-sided BPB is accepted with an unlisted-size warning', () => {
  const bytes = bpbImage({ bps: 512, spc: 2, root: 64, totSec: 360, media: 0xFC, fatSz: 2, spt: 9, heads: 1 });
  assert.equal(bytes.length, 184320);
  const result = classifyFloppyImage(buf(bytes));
  assert.equal(result.kind, 'raw');
  assert.deepEqual(geometryOf(result), [40, 1, 9, 512, 0]);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /知っている大きさ/);
});

test('a BPB that disagrees with the size falls back to the size table', () => {
  // FORMAT で 2D の BPB を書いた 720KB のディスク
  const bytes = bpbImage(LSX['2D'], 737280);
  const result = classifyFloppyImage(buf(bytes));
  assert.equal(result.kind, 'raw');
  assert.deepEqual(geometryOf(result), [80, 2, 9, 512, 0]);
  assert.equal(result.label, '2DD (720KB)');
});

test('trailing bytes and truncation', () => {
  let result = classifyFloppyImage(new ArrayBuffer(737280 + 100));
  assert.equal(result.kind, 'raw');
  assert.deepEqual(geometryOf(result), [80, 2, 9, 512, 0]);
  assert.match(result.warnings[0], /末尾に 100 バイト/);

  result = classifyFloppyImage(new ArrayBuffer(737280 + 4608));
  assert.equal(result.kind, 'reject');
  assert.match(result.reason, /知りません/);
  assert.match(result.reason, /737,280/);

  result = classifyFloppyImage(new ArrayBuffer(737280 - 1));
  assert.equal(result.kind, 'reject');

  // BPB が言う大きさより短い
  const truncated = bpbImage(LSX['2DD'], 737279);
  result = classifyFloppyImage(buf(truncated));
  assert.equal(result.kind, 'reject');
  assert.match(result.reason, /途中で切れています/);

  // 切れた長さが表の別の形 (X1 2DD 640KB) と同じでも、切れていると判る
  result = classifyFloppyImage(buf(bpbImage(LSX['2DD'], 655360)));
  assert.equal(result.kind, 'reject');
  assert.match(result.reason, /途中で切れています/);
});

test('D88 headers: blank disks and old 0x2A0 headers are D88, out-of-range track pointers are not', () => {
  // ヘッダーだけの空のディスク (フォーマットで足される)
  const blank = new Uint8Array(0x2B0);
  new DataView(blank.buffer).setUint32(0x1C, 0x2B0, true);
  assert.equal(classifyFloppyImage(buf(blank)).kind, 'd88');
  assert.equal(openContainer(buf(blank), 'BLANK.D88', 'fdd').constructor.name, 'D88Container');

  // トラックの位置がディスクの外
  const bad = minimalD88(0x00);
  new DataView(bad.buffer).setUint32(0x20, bad.length + 16, true);
  assert.notEqual(classifyFloppyImage(buf(bad)).kind, 'd88');

  // ヘッダーが 0x2A0 バイトの古い D88 (トラックの表が 160 個、0x2A0 からトラック)
  const old = new Uint8Array(0x2A0 + 16 + 256);
  const v = new DataView(old.buffer);
  v.setUint32(0x1C, old.length, true);
  v.setUint32(0x20, 0x2A0, true);
  old.set([0, 0, 1, 1, 1, 0], 0x2A0);
  v.setUint16(0x2A0 + 14, 256, true);
  assert.equal(classifyFloppyImage(buf(old)).kind, 'd88');
});

test('other formats with headers are rejected, D88 under raw names stays D88', () => {
  const cpc = new Uint8Array(194816);
  cpc.set([...'MV - CPCEMU Disk-File\r\n'].map((c) => c.charCodeAt(0)));
  assert.equal(classifyFloppyImage(buf(cpc)).kind, 'reject');
  assert.match(classifyFloppyImage(buf(cpc)).reason, /Amstrad CPC/);

  const ext = new Uint8Array(737280);
  ext.set([...'EXTENDED CPC DSK File\r\nDisk-Info\r\n'].map((c) => c.charCodeAt(0)));
  assert.equal(classifyFloppyImage(buf(ext)).kind, 'reject');

  const dc42 = new Uint8Array(84 + 819200);
  dc42[0] = 8;
  dc42[0x52] = 0x01;
  dc42[0x53] = 0x00;
  assert.equal(classifyFloppyImage(buf(dc42)).kind, 'reject');
  assert.match(classifyFloppyImage(buf(dc42)).reason, /DiskCopy/);

  const d88 = minimalD88(0x20);
  assert.equal(classifyFloppyImage(buf(d88)).kind, 'd88');
  assert.equal(openContainer(buf(d88), 'DISK.2HD', 'fdd').constructor.name, 'D88Container');
});

test('a truncated or broken D88 is not read as a raw disk of the same size', async () => {
  const boot = new Uint8Array(await readFile(new URL('../assets/lsxdodgers_boot.v1.d88', import.meta.url)));
  assert.equal(classifyFloppyImage(buf(boot)).kind, 'd88');
  const cut = boot.slice(0, 368640);  // LSX の 2D (360KB) と同じ大きさ
  const result = classifyFloppyImage(buf(cut));
  assert.equal(result.kind, 'reject');
  assert.match(result.reason, /D88 のディスクイメージが途中で切れています/);

  const broken = boot.slice();
  new DataView(broken.buffer).setUint32(0x24, boot.length + 1000, true);  // 2 つ目のトラックの位置がディスクの外
  assert.equal(classifyFloppyImage(buf(broken)).kind, 'reject');

  // トラック 0 が空の D88 が切れていて、残りがべたの 2D (360KB) と同じ大きさ
  const sparse = boot.slice();
  const sv = new DataView(sparse.buffer);
  const track1 = sv.getUint32(0x24, true);
  sv.setUint32(0x20, 0, true);
  for (let t = 1; t < 164; t++) {
    const p = sv.getUint32(0x20 + t * 4, true);
    if (p) sv.setUint32(0x20 + t * 4, p - track1 + 0x2B0, true);
  }
  const compact = new Uint8Array(0x2B0 + (sparse.length - track1));
  compact.set(sparse.slice(0, 0x2B0));
  compact.set(sparse.slice(track1), 0x2B0);
  new DataView(compact.buffer).setUint32(0x1C, compact.length, true);
  assert.equal(classifyFloppyImage(buf(compact)).kind, 'd88');
  const sparseCut = compact.slice(0, 368640);
  const sparseResult = classifyFloppyImage(buf(sparseCut));
  assert.equal(sparseResult.kind, 'reject');
  assert.match(sparseResult.reason, /D88/);
});

test('the disk editor does not reopen a rejected image as D88 because of its name', async () => {
  const boot = new Uint8Array(await readFile(new URL('../assets/lsxdodgers_boot.v1.d88', import.meta.url)));
  const cut = boot.slice(0, 368640);
  assert.equal(openContainer(buf(cut), 'CUT.D88', 'fdd'), null);
  // 覚えた形 (べた) と大きさが合わない物も開かない
  assert.equal(openContainer(new ArrayBuffer(327680 + 9000), 'X.D88', 'fdd',
    { kind: 'raw', geometry: { cylinders: 40, heads: 2, sectorsPerTrack: 16, sectorSize: 256, hd: 0 } }), null);
});

test('the stored library format wins over the current boot sector', () => {
  // 80×2×8×512 の BPB + 100 バイトの余り。入れた時の形を覚える
  const bytes = bpbImage({ bps: 512, spc: 2, totSec: 1280, media: 0xFB, fatSz: 2, spt: 8, heads: 2 }, 655360 + 100);
  const stored = floppyFormatForLibrary(classifyFloppyImage(buf(bytes)));
  assert.deepEqual(stored.geometry, { cylinders: 80, heads: 2, sectorsPerTrack: 8, sectorSize: 512, hd: 0 });
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), stored);

  // ゲストがブートセクタを消した。中身から決めると 16×256 になるが、覚えた形は 8×512 のまま
  bytes.fill(0, 0, 512);
  assert.deepEqual(geometryOf(classifyFloppyImage(buf(bytes))), [80, 2, 16, 256, 0]);
  assert.deepEqual(geometryOf(classifyWithStoredFormat(buf(bytes), stored)), [80, 2, 8, 512, 0]);
  assert.equal(openContainer(buf(bytes), 'X.IMG', 'fdd', stored).getGeometry().sectorsPerTrack, 8);
  const module = fakeModule();
  const inserted = insertFloppyImage(module, 0, bytes, 'X.IMG', stored);
  assert.deepEqual(module.calls.at(-1), ['ccall', 'js_insert_raw_disk', inserted.vfsPath, 0, 80, 2, 8, 2, 0]);

  // 大きさが覚えた形と合わなくなった
  assert.equal(classifyWithStoredFormat(new ArrayBuffer(327680), stored).kind, 'reject');
  // D88 と覚えたのに D88 でなくなった
  assert.equal(classifyWithStoredFormat(new ArrayBuffer(327680), { kind: 'd88' }).kind, 'reject');
  // 覚えた形が無ければ中身から
  assert.equal(classifyWithStoredFormat(new ArrayBuffer(327680), null).kind, 'raw');
});

test('a pending library format follows the bytes that are actually stored', () => {
  // 前の形: 80×2×8×512 (ゲストがブートセクタを消したので、中身から決めると 16×256 になる)
  const oldBytes = bpbImage({ bps: 512, spc: 2, totSec: 1280, media: 0xFB, fatSz: 2, spt: 8, heads: 2 }, 655360);
  const previous = floppyFormatForLibrary(classifyFloppyImage(buf(oldBytes)));
  oldBytes.fill(0, 0, 512);
  // 新しい中身: BPB の無い 655,360 バイト (X1 の 256 バイト×16)
  const newBytes = new Uint8Array(655360).fill(0x5a);
  const next = floppyFormatForLibrary(classifyFloppyImage(buf(newBytes)));
  assert.deepEqual(next.geometry, { cylinders: 80, heads: 2, sectorsPerTrack: 16, sectorSize: 256, hd: 0 });
  const pending = { ...next, pending: { digest: floppyBytesDigest(newBytes), previous } };
  assert.deepEqual(JSON.parse(JSON.stringify(pending)), pending);

  // 新しい中身が入っていれば新しい形
  assert.deepEqual(geometryOf(classifyWithStoredFormat(buf(newBytes), pending)), [80, 2, 16, 256, 0]);
  // 入れ替えが途中で止まって古い中身のままなら、前に覚えた形 (中身から決め直さない)
  assert.deepEqual(geometryOf(classifyWithStoredFormat(buf(oldBytes), pending)), [80, 2, 8, 512, 0]);
  const inserted = insertFloppyImage(fakeModule(), 0, oldBytes, 'X.IMG', pending);
  assert.equal(inserted.floppy.pending, undefined);
  assert.deepEqual(inserted.floppy.geometry, previous.geometry);
  // 前の形が無い (新しく足した項目) なら中身から
  const fresh = { ...next, pending: { digest: floppyBytesDigest(newBytes), previous: null } };
  assert.deepEqual(geometryOf(classifyWithStoredFormat(buf(oldBytes), fresh)), [80, 2, 16, 256, 0]);
  // 見分けは中身ごとに違う
  assert.notEqual(floppyBytesDigest(newBytes), floppyBytesDigest(oldBytes));
  assert.equal(floppyBytesDigest(newBytes), floppyBytesDigest(newBytes.buffer));

  // 確かな形にする: 中身に合う方を、pending の無い形で返す
  assert.deepEqual(settleFloppyFormat(buf(oldBytes), pending), previous);
  assert.deepEqual(settleFloppyFormat(buf(newBytes), pending), next);
  assert.equal(settleFloppyFormat(buf(oldBytes), previous), previous);
  assert.equal(settleFloppyFormat(buf(oldBytes), null), null);
  assert.equal(settleFloppyFormat(new ArrayBuffer(1000), { ...next, pending: { digest: 'x', previous: null } }), null);
});

test('FDD extensions cover the raw names', () => {
  for (const ext of ['d88', '88d', '2d', 'dsk', '2dd', '2hd', 'hdm', 'img']) {
    assert.ok(FDD_EXTENSIONS.includes(ext), ext);
  }
});

// ---------------------------------------------------------------------------
// 入れ物
// ---------------------------------------------------------------------------

test('RawFloppyContainer maps C/H/R to offsets and rejects out-of-range sectors', () => {
  const g = { cylinders: 80, heads: 2, sectorsPerTrack: 9, sectorSize: 512, hd: 0 };
  const bytes = new Uint8Array(737280);
  const container = new RawFloppyContainer(buf(bytes), g);
  const data = new Uint8Array(512).fill(0x42);
  container.writeSector(41, 1, 9, data);
  const out = new Uint8Array(container.toArrayBuffer());
  const offset = ((41 * 2 + 1) * 9 + 8) * 512;
  assert.equal(out[offset], 0x42);
  assert.equal(out[offset + 511], 0x42);
  assert.equal(out[offset - 1], 0);
  assert.equal(out[offset + 512], 0);
  assert.equal(container.readSector(0, 0, 0), null);
  assert.equal(container.readSector(0, 0, 10), null);
  assert.equal(container.readSector(80, 0, 1), null);
  assert.throws(() => container.writeSector(0, 2, 1, data), /out of range/);
  assert.throws(() => container.writeSector(0, 0, 1, new Uint8Array(256)), /size mismatch/);
  assert.equal(container.getGeometry().fdType, 0x10);
  assert.equal(new RawFloppyContainer(new ArrayBuffer(1261568),
    { cylinders: 77, heads: 2, sectorsPerTrack: 8, sectorSize: 1024, hd: 1 }).getGeometry().fdType, 0x20);
});

test('filesystems are detected on raw images', () => {
  // LSX-Dodgers 2DD (BPB 付き)
  const lsx = openContainer(buf(bpbImage(LSX['2DD'])), 'LSX-2DD.img', 'fdd');
  const lsxFs = XmilDiskFS.detectFilesystem(lsx);
  assert.equal(lsxFs.fsType, 'LSX-Dodgers');
  assert.equal(lsxFs.getInfo().freeBytes, 713 * 1024);

  // Hu-BASIC の X1 2D (327,680 バイト。FAT は論理セクタ 15 = C0 H0 R15)
  const hu = new Uint8Array(327680);
  hu.set([0x01, 0x8F], 14 * 256);
  hu.fill(0xFF, 16 * 256, 26 * 256);  // ディレクトリ (論理セクタ 17〜26) は空
  const huContainer = openContainer(buf(hu), 'HU.2D', 'fdd');
  const huFs = XmilDiskFS.detectFilesystem(huContainer);
  assert.equal(huFs.fsType, 'HuBASIC');
  huFs.addFile('HELLO', 'TXT', new TextEncoder().encode('HI\r'), { mode: 'asc' });
  const reread = XmilDiskFS.detectFilesystem(openContainer(huContainer.toArrayBuffer(), 'HU.2D', 'fdd'));
  assert.ok(reread.listDirectory().some((e) => e.name.trim() === 'HELLO'));
});

// ---------------------------------------------------------------------------
// ドライブに入れる (pre.js が使う)
// ---------------------------------------------------------------------------

function fakeModule(results = {}) {
  const calls = [];
  return {
    calls,
    FS: { writeFile(path, bytes) { calls.push(['write', path, bytes.length]); } },
    _js_eject_disk(drive) { calls.push(['eject', drive]); },
    ccall(name, ret, types, args) {
      calls.push(['ccall', name, ...args]);
      return results[name] ?? 0;
    },
  };
}

test('insertFloppyImage mounts raw images at /fddN.2d with the geometry', () => {
  const module = fakeModule();
  const result = insertFloppyImage(module, 1, bpbImage(LSX['2HD']), 'LSX.2HD');
  assert.match(result.vfsPath, /^\/fdd1-\d+\.2d$/);
  assert.ok(globalThis.XmilDiskContainer.isFloppyMountPath(result.vfsPath));
  assert.equal(result.fddType, '2hd');
  assert.deepEqual(module.calls, [
    ['eject', 1],
    ['write', result.vfsPath, 1261568],
    ['ccall', 'js_insert_raw_disk', result.vfsPath, 1, 77, 2, 8, 3, 1],
  ]);
  // 入れるたびに別のパス (前のディスクのファイルを上書きしない)
  const again = insertFloppyImage(fakeModule(), 1, bpbImage(LSX['2HD']), 'LSX.2HD');
  assert.notEqual(again.vfsPath, result.vfsPath);
  assert.equal(globalThis.XmilDiskContainer.isFloppyMountPath('/fdd0.d88'), false);
});

test('insertFloppyImage mounts D88 at /fddN.d88 and lamps from the header', () => {
  const module = fakeModule();
  const result = insertFloppyImage(module, 0, minimalD88(0x00), 'DISK.2HD');
  assert.match(result.vfsPath, /^\/fdd0-\d+\.d88$/);
  assert.equal(result.fddType, '2d');
  assert.deepEqual(module.calls.at(-1), ['ccall', 'js_insert_disk', result.vfsPath, 0]);
});

test('raw 2D images do not get the 2HD lamp from byte 0x1B', () => {
  const bytes = new Uint8Array(327680);
  bytes[0x1B] = 0x20;
  const result = insertFloppyImage(fakeModule(), 0, bytes, 'X.2D');
  assert.equal(result.fddType, '2d');
});

test('insertFloppyImage leaves the drive empty when the core refuses the disk', () => {
  const module = fakeModule({ js_insert_disk: 1 });
  assert.throws(() => insertFloppyImage(module, 1, minimalD88(0x20), 'BROKEN.2HD'), /入れられませんでした/);
  assert.deepEqual(module.calls.at(-1), ['eject', 1]);

  const rejecting = fakeModule();
  assert.throws(() => insertFloppyImage(rejecting, 0, new Uint8Array(1000), 'ODD.IMG'), /知りません/);
  assert.equal(rejecting.calls.length, 0);
});

// ---------------------------------------------------------------------------
// 外部メディアの拡張子
// ---------------------------------------------------------------------------

test('URL launch reports a floppy that could not be mounted as a failure', async () => {
  const source = await readFile(new URL('../html/remote_media.js', import.meta.url), 'utf8');
  const location = { href: 'https://xmil.example/xmillennium.html', pathname: '/xmillennium.html', search: '', hash: '' };
  const context = { URL, URLSearchParams, TextEncoder, TextDecoder, Uint8Array, Response, Headers, crypto: globalThis.crypto, atob, btoa, location, history: { replaceState() { location.hash = ''; } }, setTimeout, clearTimeout };
  context.window = context;
  vm.runInNewContext(source, context, { filename: 'remote_media.js' });
  const api = context.XmilRemoteMedia;
  location.hash = '#media=' + api.encodeIntent([{ url: 'https://drive.google.com/file/d/AbCdEfGhIjKlMnOpQrStUv/view', slot: 'drive1' }]);
  class FakeFile {
    constructor(parts, name) { this.parts = parts; this.name = name; this.size = parts[0].byteLength; }
    async arrayBuffer() { return this.parts[0]; }
  }
  const core = {
    async addRemoteToLibrary(file) { return { key: 'remote-key', name: file.name }; },
    async mountFromLibrary() { return false; },
    getSlotState() { return { drive1: null }; },
    updateStatus() {},
  };
  const result = await api.consumeLaunchRequest(core, {
    location,
    FileCtor: FakeFile,
    fetchImpl: async () => new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'X-Disk-Filename': encodeURIComponent('BAD.IMG') },
    }),
  });
  assert.equal(result.successes.length, 0);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].error.message, /入れられませんでした/);
});

test('remote media treats raw floppy extensions as FDD', async () => {
  const source = await readFile(new URL('../html/remote_media.js', import.meta.url), 'utf8');
  const context = { URL, URLSearchParams, TextEncoder, TextDecoder, Uint8Array, location: { href: 'https://x/', pathname: '/', search: '', hash: '' }, history: { replaceState() {} }, setTimeout, clearTimeout };
  context.window = context;
  vm.runInNewContext(source, context, { filename: 'remote_media.js' });
  for (const name of ['A.2D', 'A.DSK', 'a.2dd', 'A.2HD', 'A.HDM', 'A.IMG', 'A.D88']) {
    assert.equal(context.XmilRemoteMedia.detectMediaType(name), 'fdd', name);
  }
  assert.equal(context.XmilRemoteMedia.detectMediaType('A.ZIP'), null);
});
