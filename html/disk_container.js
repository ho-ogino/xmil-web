// disk_container.js - D88 / べた (2D・2DD・2HD) ディスクイメージコンテナパーサ
// X millennium Web - ディスク編集ツール (コンテナ層)
(function() {
    'use strict';

    // ================================================================
    // Shift_JIS 最小デコーダ (ディスク名表示用)
    // ================================================================
    function decodeShiftJIS(bytes) {
        var result = '';
        for (var i = 0; i < bytes.length; i++) {
            var b = bytes[i];
            if (b === 0x00) break;
            if (b >= 0x20 && b <= 0x7E) {
                result += String.fromCharCode(b);
            } else if (b >= 0xA1 && b <= 0xDF) {
                // 半角カナ
                result += String.fromCharCode(0xFF61 + (b - 0xA1));
            } else if ((b >= 0x81 && b <= 0x9F) || (b >= 0xE0 && b <= 0xFC)) {
                // 2バイト文字
                if (i + 1 < bytes.length) {
                    var b2 = bytes[++i];
                    // Shift_JIS → JIS 変換
                    var hi = b, lo = b2;
                    if (hi >= 0xE0) hi -= 0x40;
                    hi -= 0x81;
                    hi *= 2;
                    if (lo >= 0x80) lo--;
                    if (lo >= 0x9E) { hi++; lo -= 0x9E; } else { lo -= 0x40; }
                    var jis = ((hi + 0x21) << 8) | (lo + 0x21);
                    // JIS → Unicode (簡易: 未変換時はフォールバック)
                    try {
                        var decoded = new TextDecoder('shift_jis').decode(new Uint8Array([b, b2]));
                        result += decoded;
                    } catch(e) {
                        result += '\\x' + b.toString(16).padStart(2, '0')
                                + '\\x' + b2.toString(16).padStart(2, '0');
                    }
                } else {
                    result += '\\x' + b.toString(16).padStart(2, '0');
                }
            } else {
                result += '\\x' + b.toString(16).padStart(2, '0');
            }
        }
        return result;
    }

    // TextDecoder('shift_jis') が使えるかチェック
    var hasShiftJISDecoder = false;
    try {
        new TextDecoder('shift_jis');
        hasShiftJISDecoder = true;
    } catch(e) {}

    // Shift_JIS バイト列をデコード (TextDecoder 利用版)
    function decodeSJIS(bytes, offset, len) {
        var sub = bytes.slice(offset, offset + len);
        // 末尾の 0x00 と 0x20 パディングを除去
        var end = sub.length;
        while (end > 0 && (sub[end - 1] === 0x00 || sub[end - 1] === 0x20)) end--;
        if (end === 0) return '';
        sub = sub.slice(0, end);

        if (hasShiftJISDecoder) {
            try {
                return new TextDecoder('shift_jis').decode(sub);
            } catch(e) {}
        }
        return decodeShiftJIS(sub);
    }

    // ================================================================
    // RawFloppyContainer - ヘッダーの無い「べた」のフロッピーディスク
    // ================================================================
    // geometry: { cylinders, heads, sectorsPerTrack, sectorSize, hd }
    // セクタは (c, h, r) の順に並ぶ: offset = ((c * heads + h) * spt + (r - 1)) * sectorSize
    // ファイルの末尾の余り (表の大きさより後ろ) は読み書きに使わず、そのまま残す。

    var SECTOR_SIZE_TO_N = { 128: 0, 256: 1, 512: 2, 1024: 3 };

    function RawFloppyContainer(arrayBuffer, geometry) {
        var g = geometry || RAW_GEOMETRY_X1_2D;
        this._buf = new Uint8Array(arrayBuffer);
        this._geom = {
            cylinders: g.cylinders,
            heads: g.heads,
            sectorsPerTrack: g.sectorsPerTrack,
            sectorSize: g.sectorSize,
            hd: g.hd ? 1 : 0
        };
        var need = g.cylinders * g.heads * g.sectorsPerTrack * g.sectorSize;
        if (this._buf.length < need) {
            throw new Error('Raw floppy image too small: ' + this._buf.length + ' bytes (need ' + need + ')');
        }
        this.name = '';
        this.protect = 0;
        this.fdType = rawFdType(this._geom);
        this.isMultiDisk = false;
    }

    RawFloppyContainer.prototype._offset = function(c, h, r) {
        var g = this._geom;
        if (c < 0 || c >= g.cylinders || h < 0 || h >= g.heads || r < 1 || r > g.sectorsPerTrack) return -1;
        return ((c * g.heads + h) * g.sectorsPerTrack + (r - 1)) * g.sectorSize;
    };

    RawFloppyContainer.prototype.readSector = function(c, h, r) {
        var offset = this._offset(c, h, r);
        if (offset < 0) return null;
        return this._buf.slice(offset, offset + this._geom.sectorSize);
    };

    RawFloppyContainer.prototype.writeSector = function(c, h, r, data) {
        var offset = this._offset(c, h, r);
        if (offset < 0) {
            throw new Error('Sector out of range: C=' + c + ' H=' + h + ' R=' + r);
        }
        if (data.length !== this._geom.sectorSize) {
            throw new Error('Sector size mismatch: expected ' + this._geom.sectorSize + ', got ' + data.length);
        }
        this._buf.set(data, offset);
    };

    RawFloppyContainer.prototype.toArrayBuffer = function() {
        return this._buf.buffer.slice(this._buf.byteOffset, this._buf.byteOffset + this._buf.byteLength);
    };

    RawFloppyContainer.prototype.getGeometry = function() {
        var g = this._geom;
        return {
            cylinders: g.cylinders,
            heads: g.heads,
            sectorsPerTrack: g.sectorsPerTrack,
            sectorSize: g.sectorSize,
            hd: g.hd,
            fdType: this.fdType
        };
    };

    // 今までの名前 (X1 の 2D、327,680 バイト) も残す
    function Raw2DContainer(arrayBuffer) {
        RawFloppyContainer.call(this, arrayBuffer, RAW_GEOMETRY_X1_2D);
    }
    Raw2DContainer.prototype = Object.create(RawFloppyContainer.prototype);
    Raw2DContainer.prototype.constructor = Raw2DContainer;

    // D88 の disk type に合わせた値 (0x00=2D, 0x10=2DD, 0x20=2HD)
    function rawFdType(g) {
        if (g.hd) return 0x20;
        return (g.cylinders > 42) ? 0x10 : 0x00;
    }

    // ================================================================
    // べたのディスクの見分け方
    // ================================================================
    // 大きさの表 (BPB が無い・大きさと合わない時に使う)
    var RAW_GEOMETRY_X1_2D = { cylinders: 40, heads: 2, sectorsPerTrack: 16, sectorSize: 256, hd: 0, label: 'X1 2D (320KB)' };
    var RAW_FLOPPY_SIZES = [
        RAW_GEOMETRY_X1_2D,
        { cylinders: 40, heads: 2, sectorsPerTrack: 9,  sectorSize: 512,  hd: 0, label: '2D (360KB)' },
        { cylinders: 80, heads: 2, sectorsPerTrack: 16, sectorSize: 256,  hd: 0, label: 'X1 2DD (640KB)' },
        { cylinders: 80, heads: 2, sectorsPerTrack: 9,  sectorSize: 512,  hd: 0, label: '2DD (720KB)' },
        { cylinders: 77, heads: 2, sectorsPerTrack: 26, sectorSize: 256,  hd: 1, label: 'Hu-BASIC 2HD (1MB)' },
        { cylinders: 80, heads: 2, sectorsPerTrack: 15, sectorSize: 512,  hd: 1, label: '2HC (1.2MB)' },
        { cylinders: 77, heads: 2, sectorsPerTrack: 8,  sectorSize: 1024, hd: 1, label: '2HD (1.23MB)' },
        { cylinders: 80, heads: 2, sectorsPerTrack: 18, sectorSize: 512,  hd: 1, label: '2HQ (1.44MB)' }
    ];
    // 2HD 系かどうかの境目 (1 トラックのバイト数)。2D/2DD 系は 4,096〜4,608、2HD 系は 6,656〜9,216
    var HD_TRACK_BYTES = 6656;
    // 受け付けるべたの拡張子 (D88 は d88/88d)
    var FDD_EXTENSIONS = ['d88', '88d', '2d', 'dsk', '2dd', '2hd', 'hdm', 'img'];

    function geometryBytes(g) {
        return g.cylinders * g.heads * g.sectorsPerTrack * g.sectorSize;
    }

    function trackBytes(g) {
        return g.sectorsPerTrack * g.sectorSize;
    }

    function formatSize(n) {
        return n.toLocaleString('en-US');
    }

    function knownSizesText() {
        return RAW_FLOPPY_SIZES.map(function(g) {
            return formatSize(geometryBytes(g)) + ' (' + g.label + ')';
        }).join(', ');
    }

    function findTableGeometry(size) {
        for (var i = 0; i < RAW_FLOPPY_SIZES.length; i++) {
            if (geometryBytes(RAW_FLOPPY_SIZES[i]) === size) return RAW_FLOPPY_SIZES[i];
        }
        return null;
    }

    // D88 のヘッダーとして正しいか。
    // - 大きさ (0x1C) はヘッダー以上・ファイル以下 (ヘッダーだけの空のディスクも D88)
    // - トラックの位置は、0 か、ヘッダーの後ろでディスクの中。ヘッダーが 0x2A0 バイトの古い D88 は
    //   トラックの表が 160 個なので、最初のトラックより前にある項目だけを見る
    var D88_MIN_HEADER_SIZE = 0x2A0;
    function isValidD88Header(buf, view, byteLength) {
        if (byteLength < D88_HEADER_SIZE) return false;
        var fdSize = view.getUint32(0x1C, true);
        var fdType = buf[0x1B];
        if (D88_VALID_FD_TYPES.indexOf(fdType) < 0) return false;
        if (fdSize < D88_HEADER_SIZE || fdSize > byteLength) return false;
        // トラックの表は、最初のトラックの位置 (いちばん小さい位置) の手前まで
        var tableEnd = D88_HEADER_SIZE;
        for (var t = 0; t < D88_TRACK_COUNT && 0x20 + t * 4 < tableEnd; t++) {
            var p = view.getUint32(0x20 + t * 4, true);
            if (p === 0) continue;
            if (p < D88_MIN_HEADER_SIZE || p >= fdSize) return false;
            if (p < tableEnd) tableEnd = p;
        }
        return true;
    }

    // D88 の印: disk type が正しく、大きさの欄がヘッダー以上で、最初に使われているトラックの位置が
    // ヘッダーの直後 (0x2A0 か 0x2B0)。トラック 0 が空の D88 もある
    function looksLikeD88(buf, view) {
        if (buf.length < D88_HEADER_SIZE) return false;
        if (D88_VALID_FD_TYPES.indexOf(buf[0x1B]) < 0) return false;
        if (view.getUint32(0x1C, true) < D88_MIN_HEADER_SIZE) return false;
        for (var t = 0; t < D88_TRACK_COUNT && 0x20 + t * 4 < D88_MIN_HEADER_SIZE; t++) {
            var p = view.getUint32(0x20 + t * 4, true);
            if (p === 0) continue;
            return p === D88_HEADER_SIZE || p === D88_MIN_HEADER_SIZE;
        }
        return false;
    }

    function startsWithAscii(buf, text) {
        if (buf.length < text.length) return false;
        for (var i = 0; i < text.length; i++) {
            if (buf[i] !== text.charCodeAt(i)) return false;
        }
        return true;
    }

    // ヘッダーの付いた別の形式 (べたではない物)
    function detectForeignFormat(buf) {
        if (startsWithAscii(buf, 'MV - CPC') || startsWithAscii(buf, 'EXTENDED')) {
            return 'Amstrad CPC の DSK 形式';
        }
        // Apple DiskCopy 4.2: [0] 名前の長さ (1〜63), [0x52-0x53] = 0x01 0x00, 本体は 84 バイトの後ろ
        if (buf.length > 84 && buf[0] >= 1 && buf[0] <= 63 && buf[0x52] === 0x01 && buf[0x53] === 0x00) {
            var body = buf.length - 84;
            if (body === 409600 || body === 819200 || body === 737280 || body === 1474560) {
                return 'Apple DiskCopy 4.2 形式';
            }
        }
        return null;
    }

    // ブートセクタの BPB から形を読む。形として正しくなければ null
    function parseBpbGeometry(buf) {
        if (buf.length < 0x20) return null;
        if (buf[0] !== 0xEB && buf[0] !== 0xE9) return null;
        var bps = buf[0x0B] | (buf[0x0C] << 8);
        var totSec = buf[0x13] | (buf[0x14] << 8);
        var media = buf[0x15];
        var spt = buf[0x18] | (buf[0x19] << 8);
        var heads = buf[0x1A] | (buf[0x1B] << 8);
        if (bps !== 256 && bps !== 512 && bps !== 1024) return null;
        if (spt < 1 || spt > 26) return null;
        if (heads < 1 || heads > 2) return null;
        if (totSec <= 0 || totSec % (spt * heads) !== 0) return null;
        var cylinders = totSec / (spt * heads);
        if (cylinders < 35 || cylinders > 84) return null;
        if (media < 0xF0) return null;
        var g = { cylinders: cylinders, heads: heads, sectorsPerTrack: spt, sectorSize: bps };
        g.hd = (trackBytes(g) >= HD_TRACK_BYTES) ? 1 : 0;
        g.label = 'BPB ' + cylinders + '×' + heads + '×' + spt + '×' + bps;
        return g;
    }

    function rawResult(geometry, warnings) {
        var g = {
            cylinders: geometry.cylinders,
            heads: geometry.heads,
            sectorsPerTrack: geometry.sectorsPerTrack,
            sectorSize: geometry.sectorSize,
            hd: geometry.hd ? 1 : 0
        };
        g.n = SECTOR_SIZE_TO_N[g.sectorSize];
        return { kind: 'raw', geometry: g, label: geometry.label, warnings: warnings };
    }

    function extOf(filename) {
        if (!filename) return '';
        var dotIdx = filename.lastIndexOf('.');
        return dotIdx >= 0 ? filename.substring(dotIdx + 1).toLowerCase() : '';
    }

    // フロッピーディスクのイメージがどの形かを中身と大きさで決める。
    // 返り値: { kind: 'd88' } | { kind: 'raw', geometry, label, warnings: [] } | { kind: 'reject', reason }
    function classifyFloppyImage(arrayBuffer) {
        if (!arrayBuffer || arrayBuffer.byteLength < 256) {
            return { kind: 'reject', reason: 'ファイルが小さすぎます (' + (arrayBuffer ? arrayBuffer.byteLength : 0) + ' バイト)' };
        }
        var buf = new Uint8Array(arrayBuffer);
        var view = new DataView(arrayBuffer);
        var size = buf.length;

        // 1. D88
        if (isValidD88Header(buf, view, size)) return { kind: 'd88' };
        // 1.5. D88 の形をしているのに正しくない (途中で切れた・壊れた D88) なら、べたとして読まない
        if (looksLikeD88(buf, view)) {
            var declared = view.getUint32(0x1C, true);
            return { kind: 'reject', reason: (declared > size)
                ? 'D88 のディスクイメージが途中で切れています (' + formatSize(size) + ' バイト。ヘッダーでは ' + formatSize(declared) + ' バイト)'
                : 'D88 のディスクイメージのヘッダーが壊れています' };
        }

        // 2. ヘッダーの付いた別の形式
        var foreign = detectForeignFormat(buf);
        if (foreign) {
            return { kind: 'reject', reason: foreign + 'のファイルです。べたのディスクイメージではないので読めません' };
        }

        // 3. BPB (余りが 1 トラック分より小さければ、表より先に効く)。
        //    BPB が言う大きさよりファイルが短ければ、途中で切れている (表の別の形と同じ大きさでも)
        var bpb = parseBpbGeometry(buf);
        if (bpb && geometryBytes(bpb) > size) {
            return { kind: 'reject', reason: 'ディスクイメージが途中で切れています (' + formatSize(size) + ' バイト。ブートセクタの BPB では ' +
                formatSize(geometryBytes(bpb)) + ' バイト)' };
        }
        if (bpb) {
            var bpbBytes = geometryBytes(bpb);
            var tail = size - bpbBytes;
            if (tail >= 0 && tail < trackBytes(bpb)) {
                var warnings = [];
                if (tail > 0) warnings.push(tailWarning(tail));
                if (!findTableGeometry(bpbBytes)) {
                    warnings.push('知っている大きさ (' + formatSize(bpbBytes) + ' バイト) ではありません。ブートセクタの BPB (' +
                        bpb.cylinders + ' シリンダ×' + bpb.heads + ' 面×' + bpb.sectorsPerTrack + ' セクタ×' + bpb.sectorSize + ' バイト) に従って読みます');
                }
                return rawResult(bpb, warnings);
            }
        }

        // 4. 表の大きさちょうど
        var exact = findTableGeometry(size);
        if (exact) return rawResult(exact, []);

        // 5. 表の大きさ + 1 トラック分より小さい余り
        for (var i = 0; i < RAW_FLOPPY_SIZES.length; i++) {
            var g = RAW_FLOPPY_SIZES[i];
            var extra = size - geometryBytes(g);
            if (extra > 0 && extra < trackBytes(g)) return rawResult(g, [tailWarning(extra)]);
        }

        // 6. 断る
        return { kind: 'reject', reason: 'この大きさ (' + formatSize(size) + ' バイト) のべたのディスクイメージは知りません。' +
            '読める大きさ: ' + knownSizesText() };
    }

    // ライブラリに覚えておく形 ({ kind: 'd88' } か { kind: 'raw', geometry })。JSON にできる値だけ
    function floppyFormatForLibrary(cls) {
        if (!cls) return null;
        if (cls.kind === 'd88') return { kind: 'd88' };
        if (cls.kind === 'raw') {
            var g = cls.geometry;
            return { kind: 'raw', geometry: { cylinders: g.cylinders, heads: g.heads, sectorsPerTrack: g.sectorsPerTrack,
                                               sectorSize: g.sectorSize, hd: g.hd ? 1 : 0 }, label: cls.label };
        }
        return null;
    }

    // 中身の見分け (FNV-1a 32 ビット + 大きさ)。入れ替えが済んだか (新しい中身か古い中身か) を見分けるだけに使う
    function floppyBytesDigest(data) {
        var buf = (data instanceof Uint8Array) ? data : new Uint8Array(data);
        var h = 0x811c9dc5;
        for (var i = 0; i < buf.length; i++) {
            h ^= buf[i];
            h = Math.imul(h, 0x01000193) >>> 0;
        }
        return buf.length + ':' + ('0000000' + h.toString(16)).slice(-8);
    }

    // 入れ替えの途中の形 (pending) を、今ある中身に合わせて決める。
    // 新しい中身が入っていれば新しい形、そうでなければ前の形 (前の形も無ければ null = 中身から決める)
    function resolvePendingFloppyFormat(arrayBuffer, stored) {
        var pending = stored.pending;
        if (pending && typeof pending === 'object' && pending.digest === floppyBytesDigest(arrayBuffer)) {
            var settled = {};
            for (var k in stored) if (k !== 'pending') settled[k] = stored[k];
            return settled;
        }
        return (pending && typeof pending === 'object' && pending.previous) ? pending.previous : null;
    }

    // 入れ替えの途中の形 (pending) を、今ある中身で確かな形にする (pending でなければそのまま)。
    // 読めない中身なら null (次は中身から決める)
    function settleFloppyFormat(arrayBuffer, stored) {
        if (!stored || !stored.pending) return stored || null;
        var cls = classifyWithStoredFormat(arrayBuffer, stored);
        return (cls && cls.kind !== 'reject') ? floppyFormatForLibrary(cls) : null;
    }

    // ライブラリに覚えておいた形で読む (中身から決め直さない。ゲストがブートセクタを書き換えても形は変わらない)。
    // 覚えた形が無ければ中身から決める。返り値は classifyFloppyImage と同じ形
    function classifyWithStoredFormat(arrayBuffer, stored) {
        // pending: 中身の入れ替えが済んだと確かめる前の形。入れ替えが途中で止まったかもしれないので、中身で見分ける
        if (stored && stored.pending) return classifyWithStoredFormat(arrayBuffer, resolvePendingFloppyFormat(arrayBuffer, stored));
        if (!stored || (stored.kind !== 'd88' && stored.kind !== 'raw')) return classifyFloppyImage(arrayBuffer);
        if (!arrayBuffer || arrayBuffer.byteLength < 256) {
            return { kind: 'reject', reason: 'ファイルが小さすぎます (' + (arrayBuffer ? arrayBuffer.byteLength : 0) + ' バイト)' };
        }
        var buf = new Uint8Array(arrayBuffer);
        var view = new DataView(arrayBuffer);
        if (stored.kind === 'd88') {
            if (isValidD88Header(buf, view, buf.length)) return { kind: 'd88' };
            return { kind: 'reject', reason: 'D88 として登録したディスクイメージが、D88 として読めなくなっています' };
        }
        var g = stored.geometry || {};
        var n = SECTOR_SIZE_TO_N[g.sectorSize];
        var valid = n !== undefined && g.cylinders >= 1 && g.cylinders <= 84 && (g.heads === 1 || g.heads === 2) &&
            g.sectorsPerTrack >= 1 && g.sectorsPerTrack <= 26;
        if (!valid) return classifyFloppyImage(arrayBuffer);
        var extra = buf.length - geometryBytes(g);
        if (extra < 0 || extra >= trackBytes(g)) {
            return { kind: 'reject', reason: 'ディスクイメージの大きさが、登録した時の形 (' + formatSize(geometryBytes(g)) + ' バイト) と合いません' };
        }
        return rawResult({ cylinders: g.cylinders, heads: g.heads, sectorsPerTrack: g.sectorsPerTrack, sectorSize: g.sectorSize,
                           hd: g.hd ? 1 : 0, label: stored.label || 'raw' }, []);
    }

    function tailWarning(bytes) {
        return '末尾に ' + formatSize(bytes) + ' バイトの余分があります。読み書きには使いません (ファイルには残します)';
    }

    // ================================================================
    // D88Container - D88 ディスクイメージ
    // ================================================================
    // ヘッダ: 0x2B0 bytes
    //   [0x00-0x10] disk name (17 bytes, null-terminated)
    //   [0x11-0x19] reserved (9 bytes)
    //   [0x1A]      write protect
    //   [0x1B]      disk type (0x00=2D, 0x10=2DD, 0x20=2HD, 0x30=1DD, 0x40=1D)
    //   [0x1C-0x1F] disk size (uint32 LE)
    //   [0x20-0x2AF] track pointers (164 × uint32 LE)
    // セクタヘッダ: 16 bytes
    //   [0] c, [1] h, [2] r, [3] n, [4-5] sectors count,
    //   [6] mfm, [7] del, [8] stat, [9-13] reserved, [14-15] data size

    var D88_HEADER_SIZE = 0x2B0;
    var D88_SECTOR_HEADER_SIZE = 16;
    var D88_TRACK_COUNT = 164;
    var D88_VALID_FD_TYPES = [0x00, 0x10, 0x20, 0x30, 0x40];

    function D88Container(arrayBuffer, diskOffset) {
        diskOffset = diskOffset || 0;
        this._fullBuf = new Uint8Array(arrayBuffer);
        this._diskOffset = diskOffset;
        this._view = new DataView(arrayBuffer);

        // ヘッダ解析
        var off = diskOffset;
        this.name = decodeSJIS(this._fullBuf, off, 17);
        this.protect = this._fullBuf[off + 0x1A];
        this.fdType = this._fullBuf[off + 0x1B];
        this.fdSize = this._view.getUint32(off + 0x1C, true);

        // マルチディスク検出
        this.isMultiDisk = (this.fdSize > 0 && this.fdSize < (this._fullBuf.length - diskOffset));

        // トラックポインタ
        this.trackPtrs = new Array(D88_TRACK_COUNT);
        for (var i = 0; i < D88_TRACK_COUNT; i++) {
            this.trackPtrs[i] = this._view.getUint32(off + 0x20 + i * 4, true);
        }

        // セクタインデックス構築
        this._sectorIndex = {};
        this._buildSectorIndex();
    }

    D88Container.prototype._buildSectorIndex = function() {
        var off = this._diskOffset;
        var diskEnd = off + this.fdSize;

        // 使用中のトラックポインタをソート (次トラックの開始位置特定用)
        var usedPtrs = [];
        for (var t = 0; t < D88_TRACK_COUNT; t++) {
            if (this.trackPtrs[t] > 0) {
                usedPtrs.push(this.trackPtrs[t]);
            }
        }
        usedPtrs.sort(function(a, b) { return a - b; });

        for (var t = 0; t < D88_TRACK_COUNT; t++) {
            var trkPtr = this.trackPtrs[t];
            if (trkPtr === 0) continue;

            var absPtr = off + trkPtr;
            if (absPtr + D88_SECTOR_HEADER_SIZE > this._fullBuf.length) continue;

            // 次トラックの開始位置を特定
            var nextTrkEnd = diskEnd;
            for (var p = 0; p < usedPtrs.length; p++) {
                if (usedPtrs[p] > trkPtr) {
                    nextTrkEnd = off + usedPtrs[p];
                    break;
                }
            }

            // トラック内のセクタを走査
            var pos = absPtr;
            var safeguard = 256; // 無限ループ防止
            while (pos + D88_SECTOR_HEADER_SIZE <= nextTrkEnd && safeguard-- > 0) {
                var c = this._fullBuf[pos];
                var h = this._fullBuf[pos + 1];
                var r = this._fullBuf[pos + 2];
                var dataSize = this._fullBuf[pos + 14] | (this._fullBuf[pos + 15] << 8);

                if (pos + D88_SECTOR_HEADER_SIZE + dataSize > this._fullBuf.length) break;

                var key = c + '-' + h + '-' + r;
                // 同じ C-H-R が複数回出現する場合は最初のものを使用
                if (!this._sectorIndex[key]) {
                    this._sectorIndex[key] = {
                        dataOffset: pos + D88_SECTOR_HEADER_SIZE,
                        dataSize: dataSize
                    };
                }

                pos += D88_SECTOR_HEADER_SIZE + dataSize;
            }
        }
    };

    D88Container.prototype.readSector = function(c, h, r) {
        var key = c + '-' + h + '-' + r;
        var info = this._sectorIndex[key];
        if (!info) return null;
        return this._fullBuf.slice(info.dataOffset, info.dataOffset + info.dataSize);
    };

    D88Container.prototype.writeSector = function(c, h, r, data) {
        var key = c + '-' + h + '-' + r;
        var info = this._sectorIndex[key];
        if (!info) throw new Error('Sector not found: C=' + c + ' H=' + h + ' R=' + r);
        if (data.length !== info.dataSize) {
            throw new Error('Sector size mismatch: expected ' + info.dataSize + ', got ' + data.length);
        }
        this._fullBuf.set(data, info.dataOffset);
    };

    D88Container.prototype.toArrayBuffer = function() {
        // _fullBuf 全体を返す (マルチディスク時の後続ディスクも保持)
        return this._fullBuf.buffer.slice(0);
    };

    D88Container.prototype.getGeometry = function() {
        var type = this.fdType;
        var geom = { fdType: type };

        if (type === 0x20) {
            // 2HD
            geom.cylinders = 77;
            geom.heads = 2;
            geom.sectorsPerTrack = 26;
            geom.sectorSize = 256;
        } else if (type === 0x10) {
            // 2DD
            geom.cylinders = 80;
            geom.heads = 2;
            geom.sectorsPerTrack = 16;
            geom.sectorSize = 256;
        } else {
            // 2D (default)
            geom.cylinders = 40;
            geom.heads = 2;
            geom.sectorsPerTrack = 16;
            geom.sectorSize = 256;
        }

        // 実際のセクタサイズをインデックスから推定
        for (var key in this._sectorIndex) {
            geom.sectorSize = this._sectorIndex[key].dataSize;
            break;
        }

        return geom;
    };

    // ================================================================
    // RawHddContainer - HDD/EMM RAW ベタフォーマット (LBA アクセス)
    // ================================================================
    // RAW バイト列。MBR パーティション検出 + 可変セクタサイズ (256B/512B)。

    // FAT12/16 系パーティションタイプ (優先)
    // FAT32 (0x0B, 0x0C) は現 FS 実装が FAT12/16 のみのため除外
    var FAT_PTYPES = [0x01, 0x04, 0x06, 0x0E];
    // 拡張パーティション (スキップ対象: 将来 EBR 対応時に分離)
    var EXTENDED_PTYPES = [0x05, 0x0F, 0x85];

    // entryType: 'hdd' or 'emm' (openContainer から渡される)
    function RawHddContainer(arrayBuffer, entryType) {
        if (arrayBuffer.byteLength % 256 !== 0) {
            throw new Error('HDD/EMM image size must be a multiple of 256 bytes');
        }
        this._buf = new Uint8Array(arrayBuffer);
        this.sectorSize = 256;
        this._partitionOffset = 0;
        this._partitionSize = this._buf.length;
        this.name = '';
        this.protect = 0;
        this.fdType = -1;
        this.isMultiDisk = false;
        this._mediaType = entryType || 'hdd';

        // MBR パーティションテーブル検出 (HDD のみ。EMM は MBR を持たない)
        if (entryType !== 'emm' && this._detectMBR()) {
            this._detectSectorSize();
        } else {
            // MBR なし (EMM / non-MBR HDD): 既知オフセットから VBR (BPB) を探索
            // EMM は先頭 512B がシステム予約で BPB が 0x200 に配置される場合がある
            this._detectVBR();
        }
    }

    // MBR パーティションテーブル検出
    // 4 エントリを走査し、最初の有効パーティションを選択 (FAT 系優先)
    RawHddContainer.prototype._detectMBR = function() {
        if (this._buf.length < 512) return false;
        if (this._buf[0x1FE] !== 0x55 || this._buf[0x1FF] !== 0xAA) return false;

        var bestEntry = null;
        for (var i = 0; i < 4; i++) {
            var pe = 0x1BE + i * 16;
            var ptype = this._buf[pe + 4];
            if (ptype === 0) continue;
            if (EXTENDED_PTYPES.indexOf(ptype) >= 0) continue;

            var lbaStart = ((this._buf[pe + 8]  | (this._buf[pe + 9] << 8) |
                             (this._buf[pe + 10] << 16) | (this._buf[pe + 11] << 24)) >>> 0);
            var lbaSize  = ((this._buf[pe + 12] | (this._buf[pe + 13] << 8) |
                             (this._buf[pe + 14] << 16) | (this._buf[pe + 15] << 24)) >>> 0);

            if (lbaStart === 0 || lbaSize === 0) continue;
            // パーティション範囲がファイル内に収まるか検証 (MBR LBA は 512B ベース)
            var partEnd = (lbaStart + lbaSize) * 512;
            if (partEnd > this._buf.length) continue;

            var isFAT = FAT_PTYPES.indexOf(ptype) >= 0;
            if (!bestEntry || (isFAT && !bestEntry.isFAT)) {
                bestEntry = { offset: lbaStart * 512, size: lbaSize * 512, isFAT: isFAT };
                if (isFAT) break;
            }
        }

        if (!bestEntry) return false;
        this._partitionOffset = bestEntry.offset;
        this._partitionSize = bestEntry.size;
        return true;
    };

    // MBR なし時: VBR (BPB) を既知オフセットから探索
    // EMM (LSX-Dodgers) は先頭 512B をシステム予約とし BPB を 0x200 に配置する
    // HDD は 0x000 のみ (0x200 まで探すと非 FAT データを誤検出するリスク)
    RawHddContainer.prototype._detectVBR = function() {
        var offsets = (this._mediaType === 'emm') ? [0x000, 0x200] : [0x000];
        for (var i = 0; i < offsets.length; i++) {
            var off = offsets[i];
            if (off + 32 > this._buf.length) continue;

            // JMP 命令チェック (FAT BPB の必須シグネチャ)
            var b0 = this._buf[off];
            if (b0 !== 0xEB && b0 !== 0xE9) continue;

            var bps = this._buf[off + 0x0B] | (this._buf[off + 0x0C] << 8);
            if (bps !== 256 && bps !== 512) continue;

            // BPB 発見 — パーティションオフセットとセクタサイズを設定
            if (off > 0) {
                this._partitionOffset = off;
                this._partitionSize = this._buf.length - off;
            }
            this.sectorSize = bps;
            return;
        }
    };

    // パーティション先頭の BPB から論理セクタサイズを検出
    RawHddContainer.prototype._detectSectorSize = function() {
        var off = this._partitionOffset;
        if (off + 32 > this._buf.length) return;
        var b0 = this._buf[off];
        if (b0 !== 0xEB && b0 !== 0xE9) return;
        var bps = this._buf[off + 0x0B] | (this._buf[off + 0x0C] << 8);
        if (bps === 256 || bps === 512) {
            this.sectorSize = bps;
        }
    };

    RawHddContainer.prototype.readSectorLBA = function(lba) {
        if (lba < 0) return null;
        var localOffset = lba * this.sectorSize;
        if (localOffset + this.sectorSize > this._partitionSize) return null;
        var absOffset = this._partitionOffset + localOffset;
        return this._buf.slice(absOffset, absOffset + this.sectorSize);
    };

    RawHddContainer.prototype.writeSectorLBA = function(lba, data) {
        if (lba < 0 || data.length !== this.sectorSize) {
            throw new Error('Invalid LBA write: lba=' + lba +
                ' data.length=' + data.length + ' expected=' + this.sectorSize);
        }
        var localOffset = lba * this.sectorSize;
        if (localOffset + this.sectorSize > this._partitionSize) {
            throw new Error('Sector out of range: LBA ' + lba +
                ' (partition limit: ' + Math.floor(this._partitionSize / this.sectorSize) + ')');
        }
        this._buf.set(data, this._partitionOffset + localOffset);
    };

    // CHS は提供しない
    RawHddContainer.prototype.readSector = function(c, h, r) {
        return null;
    };

    RawHddContainer.prototype.writeSector = function(c, h, r, data) {
        throw new Error('CHS access not supported on HDD/EMM container');
    };

    RawHddContainer.prototype.toArrayBuffer = function() {
        return this._buf.buffer.slice(0);
    };

    RawHddContainer.prototype.getGeometry = function() {
        return {
            sectorSize: this.sectorSize,
            fdType: -1,
            isHdd: this._mediaType === 'hdd',
            isEmm: this._mediaType === 'emm',
            totalSectors: Math.floor(this._partitionSize / this.sectorSize)
        };
    };

    // ================================================================
    // コンテナ自動検出 (内容優先、拡張子補助)
    // ================================================================
    // entryType: ライブラリの entry.type ('fdd', 'hdd', 'emm') — 省略可
    // storedFloppy: ライブラリに覚えておいた形 (floppyFormatForLibrary の値)。省略時は中身から決める
    function openContainer(arrayBuffer, filename, entryType, storedFloppy) {
        if (!arrayBuffer || arrayBuffer.byteLength < 256) return null;

        var ext = extOf(filename);

        // 0. entryType による最優先判定 (HDD/EMM)
        if (entryType === 'hdd' || entryType === 'emm') {
            try { return new RawHddContainer(arrayBuffer, entryType); } catch(e) { return null; }
        }

        // 0.5. HDD/EMM の拡張子 (フロッピーの大きさの表と取り違えないよう先に見る)
        if (ext === 'hdd' || ext === 'hd') {
            try { return new RawHddContainer(arrayBuffer, 'hdd'); } catch(e) { return null; }
        }
        if (ext === 'mem') {
            try { return new RawHddContainer(arrayBuffer, 'emm'); } catch(e) { return null; }
        }

        // 1. フロッピー: 中身と大きさで形を決める (D88 / べた)
        var cls = classifyWithStoredFormat(arrayBuffer, storedFloppy);
        if (cls.kind === 'd88') {
            return new D88Container(arrayBuffer, 0);
        }
        if (cls.kind === 'raw') {
            return new RawFloppyContainer(arrayBuffer, cls.geometry);
        }
        // 断られた物は、拡張子が .d88 でも開かない (ドライブに入れる時と同じ決め事)

        return null; // 不明コンテナ
    }

    // ================================================================
    // エミュレーターのドライブにフロッピーを入れる
    // ================================================================
    var floppyMountSerial = 0;
    // insertFloppyImage が作るパスか (/fdd<n>-<連番>.d88 / .2d)。取り出して書き戻した後に消してよい
    function isFloppyMountPath(path) {
        return /^\/fdd\d-\d+\.(d88|2d)$/.test(path || '');
    }
    // ランプの色 ('2d' / '2hd')
    function floppyLampType(bytes, cls) {
        if (cls && cls.kind === 'raw') return cls.geometry.hd ? '2hd' : '2d';
        var arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        return (arr.length > 0x1C && arr[0x1B] === 0x20) ? '2hd' : '2d';
    }

    // 前提: このドライブの前のディスクは、取り出し (C の写しを VFS に書き戻す) → 保存領域への
    // 書き戻し → スロットを空にする、まで済んでいること。
    // 成功: { vfsPath, fddType, classification } を返す。失敗: ドライブを空にして Error を投げる。
    // storedFloppy: ライブラリに覚えておいた形 (省略時は中身から決める)
    function insertFloppyImage(module, driveIndex, bytes, displayName, storedFloppy) {
        if (!module || !module.FS || !module._js_eject_disk || !module.ccall) {
            throw new Error('エミュレーターの準備ができていません');
        }
        var arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        var buffer = arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength);
        var cls = classifyWithStoredFormat(buffer, storedFloppy);
        var name = displayName || 'disk';
        if (cls.kind === 'reject') {
            throw new Error(name + ': ' + cls.reason);
        }
        // 入れるたびに別のパス: 前のディスクのファイルは、書き戻しが済むまで VFS に残る
        var vfsPath = '/fdd' + driveIndex + '-' + (++floppyMountSerial) + (cls.kind === 'd88' ? '.d88' : '.2d');
        // 決め事が破れた時の守り: 前のディスクの写しが、これから書くファイルへ書き戻されないように
        module._js_eject_disk(driveIndex);
        module.FS.writeFile(vfsPath, arr);
        var rc;
        if (cls.kind === 'd88') {
            rc = module.ccall('js_insert_disk', 'number', ['string', 'number'], [vfsPath, driveIndex]);
        } else {
            var g = cls.geometry;
            rc = module.ccall('js_insert_raw_disk', 'number',
                ['string', 'number', 'number', 'number', 'number', 'number', 'number'],
                [vfsPath, driveIndex, g.cylinders, g.heads, g.sectorsPerTrack, g.n, g.hd]);
        }
        if (rc !== 0) {
            module._js_eject_disk(driveIndex);
            throw new Error(name + ': ディスクイメージをドライブに入れられませんでした');
        }
        return { vfsPath: vfsPath, fddType: floppyLampType(arr, cls), classification: cls,
                 floppy: floppyFormatForLibrary(cls) };
    }

    // ================================================================
    // 公開 API
    // ================================================================
    window.XmilDiskContainer = {
        D88Container: D88Container,
        Raw2DContainer: Raw2DContainer,
        RawFloppyContainer: RawFloppyContainer,
        RawHddContainer: RawHddContainer,
        openContainer: openContainer,
        classifyFloppyImage: classifyFloppyImage,
        classifyWithStoredFormat: classifyWithStoredFormat,
        floppyFormatForLibrary: floppyFormatForLibrary,
        floppyBytesDigest: floppyBytesDigest,
        settleFloppyFormat: settleFloppyFormat,
        insertFloppyImage: insertFloppyImage,
        isFloppyMountPath: isFloppyMountPath,
        floppyLampType: floppyLampType,
        FDD_EXTENSIONS: FDD_EXTENSIONS.slice(),
        RAW_FLOPPY_SIZES: RAW_FLOPPY_SIZES.map(function(g) {
            return { cylinders: g.cylinders, heads: g.heads, sectorsPerTrack: g.sectorsPerTrack,
                     sectorSize: g.sectorSize, hd: g.hd, label: g.label, bytes: geometryBytes(g) };
        }),
        decodeSJIS: decodeSJIS
    };

})();
