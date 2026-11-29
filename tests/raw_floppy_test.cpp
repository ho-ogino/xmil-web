// べたのフロッピーディスクの処理 (src/FDD_2D.CPP) と、ステートの読み込みの決め事
// (src/X1_fdc.cpp の FDC0、src/FDD_D88.CPP の FD88) の試験。
// tests/raw_floppy_native_test.mjs から、手元の C++ コンパイラで組んで走らせる。

#include <cstdio>
#include <cstring>
#include <map>
#include <set>
#include <string>
#include <vector>

#include "X1.H"
#include "DOSIO.H"
#include "X1_DMA.H"
#include "X1_FDC.H"
#include "FDD_2D.H"
#include "FDD_D88.H"
#include "state_save.h"

// ---------------------------------------------------------------------------
// 置き換え: ファイル (メモリの中)
// ---------------------------------------------------------------------------
static std::map<std::string, std::vector<BYTE>> g_files;

struct MemHandle {
    std::string name;
    long pos;
};

FILEH file_open(LPSTR filename) {
    auto it = g_files.find(filename);
    if (it == g_files.end()) return (FILEH)-1;
    return (FILEH) new MemHandle{filename, 0};
}

FILEH file_create(LPSTR filename) {
    g_files[filename].clear();
    return (FILEH) new MemHandle{filename, 0};
}

DWORD file_seek(FILEH handle, long pointer, short mode) {
    MemHandle* h = (MemHandle*)handle;
    long base = 0;
    if (mode == FSEEK_CUR) base = h->pos;
    if (mode == FSEEK_END) base = (long)g_files[h->name].size();
    h->pos = base + pointer;
    return (DWORD)h->pos;
}

WORD file_read(FILEH handle, void* data, WORD length) {
    MemHandle* h = (MemHandle*)handle;
    std::vector<BYTE>& f = g_files[h->name];
    long avail = (long)f.size() - h->pos;
    if (avail < 0) avail = 0;
    WORD n = (WORD)((long)length < avail ? length : avail);
    if (n) memcpy(data, f.data() + h->pos, n);
    h->pos += n;
    return n;
}

WORD file_write(FILEH handle, void* data, WORD length) {
    MemHandle* h = (MemHandle*)handle;
    std::vector<BYTE>& f = g_files[h->name];
    if ((long)f.size() < h->pos + length) f.resize(h->pos + length);
    memcpy(f.data() + h->pos, data, length);
    h->pos += length;
    return length;
}

DWORD file_lread(FILEH handle, void* data, DWORD length) { return file_read(handle, data, (WORD)length); }
DWORD file_lwrite(FILEH handle, void* data, DWORD length) { return file_write(handle, data, (WORD)length); }

short file_close(FILEH handle) {
    delete (MemHandle*)handle;
    return 0;
}

short file_attr(LPSTR filename) {
    return g_files.count(filename) ? 0 : -1;
}

void mx_strncpy(LPSTR dst, LPSTR src, int maxlen) {
    strncpy(dst, src, maxlen - 1);
    dst[maxlen - 1] = '\0';
}

// ---------------------------------------------------------------------------
// 置き換え: そのほかの部品
// ---------------------------------------------------------------------------
BYTE curevent = 0;
DMA_TABLE dma;
void drawinfo_fdd_led(int, int) {}
// 予約された事象 (FDC の読み書きの事象が残っているかを見るため)
static std::set<EVENT*> g_events;
EV_TIME event_enabled(EVENT* e) { return g_events.count(e) ? 1 : 0; }
void event_remove(EVENT* e) { g_events.erase(e); }
void event_set(EVENT* e, EV_TIME) { g_events.insert(e); }
EV_TIME event_timeleft(EVENT* e) { return g_events.count(e) ? 10 : 0; }
extern EVENT fdc_rw_event;
void fddmtr_drvset(void) {}
void fddmtr_init(void) {}
void fddmtr_motormove(void) {}
void fddmtr_waitsec(BYTE) {}

// ---------------------------------------------------------------------------
// 試験の道具
// ---------------------------------------------------------------------------
static int g_failures = 0;

#define CHECK(cond) do { \
    if (!(cond)) { std::printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); g_failures++; } \
} while (0)

static std::vector<BYTE> make_image(int cyl, int heads, int spt, int secsize) {
    std::vector<BYTE> img((size_t)cyl * heads * spt * secsize);
    for (size_t i = 0; i < img.size(); i++) {
        size_t sec = i / secsize;
        img[i] = (BYTE)((sec * 7 + (i % secsize)) & 0xff);
    }
    return img;
}

static size_t offset_of(int c, int h, int r, int heads, int spt, int secsize) {
    return (((size_t)c * heads + h) * spt + (r - 1)) * secsize;
}

static void select_sector(short drv, BYTE c, BYTE h, BYTE r, BYTE cmnd, BYTE media) {
    FDC.drv = drv;
    FDC.c = c;
    FDC.h = h;
    FDC.r = r;
    FDC.cmnd = cmnd;
    FDC.type = 2;
    FDC.media = media;
    FDC.off = 0;
}

static BYTE read_byte_at(short drv, BYTE c, BYTE h, BYTE r, int off, BYTE media) {
    select_sector(drv, c, h, r, 0x80, media);
    FDC.off = (short)off;
    FDC.data = 0x5a;
    fdd_read_2d();
    return FDC.data;
}

static void write_byte_at(short drv, BYTE c, BYTE h, BYTE r, int off, BYTE value, BYTE media) {
    select_sector(drv, c, h, r, 0xa0, media);
    FDC.off = (short)off;
    FDC.data = value;
    fdd_write_2d();
}

static void reset_drives(void) {
    for (short d = 0; d < 4; d++) x1_eject_fd(d);
    g_files.clear();
    memset(&FDC, 0, sizeof(FDC));
}

static void mount_raw(short drv, const char* name, const std::vector<BYTE>& img,
                      BYTE cyl, BYTE heads, BYTE spt, BYTE n, BYTE hd) {
    g_files[name] = img;
    CHECK(x1_set_fd(drv, 0, (LPSTR)name) == 0);
    CHECK(DISKNUM[drv] == DRV_FMT2D);
    CHECK(fdd_set_2d_geometry(drv, cyl, heads, spt, n, hd) == 0);
}

// 最小の D88 (fd_type, 1 トラックに 1 セクタ, 256 バイト)
static std::vector<BYTE> make_d88(BYTE fd_type, BYTE protect) {
    std::vector<BYTE> img(0x2b0 + 16 + 256, 0);
    img[0x1a] = protect;
    img[0x1b] = fd_type;
    DWORD size = (DWORD)img.size();
    memcpy(&img[0x1c], &size, 4);
    DWORD trk0 = 0x2b0;
    memcpy(&img[0x20], &trk0, 4);
    BYTE* sec = &img[0x2b0];
    sec[0] = 0; sec[1] = 0; sec[2] = 1; sec[3] = 1;
    sec[4] = 1; sec[5] = 0;
    sec[14] = 0x00; sec[15] = 0x01;  // 256
    return img;
}

// ---------------------------------------------------------------------------
// 試験
// ---------------------------------------------------------------------------
static void test_default_geometry_is_x1_2d(void) {
    reset_drives();
    std::vector<BYTE> img = make_image(40, 2, 16, 256);
    g_files["/fdd0.2d"] = img;
    CHECK(x1_set_fd(0, 0, (LPSTR)"/fdd0.2d") == 0);
    const FDD2D_GEOMETRY* g = fdd_get_2d_geometry(0);
    CHECK(g->cyl == 40 && g->heads == 2 && g->spt == 16 && g->n == 1 && g->hd == 0);
    // 今までと同じ位置: (c << 5) + (h << 4) + r - 1 を 256 倍
    CHECK(read_byte_at(0, 3, 1, 5, 17, 0) == img[(((3 << 5) + (1 << 4) + 5 - 1) << 8) + 17]);
    CHECK(read_byte_at(0, 39, 1, 16, 255, 0) == img[img.size() - 1]);
    select_sector(0, 40, 0, 1, 0x80, 0);
    CHECK(fdd_stat_2d() & 0x10);
}

static void test_2dd_read_write_and_offsets(void) {
    reset_drives();
    std::vector<BYTE> img = make_image(80, 2, 9, 512);
    mount_raw(1, "/fdd1.2d", img, 80, 2, 9, 2, 0);
    CHECK(read_byte_at(1, 0, 0, 1, 0, 0) == img[0]);
    CHECK(read_byte_at(1, 41, 1, 9, 511, 0) == img[offset_of(41, 1, 9, 2, 9, 512) + 511]);
    CHECK(read_byte_at(1, 79, 1, 9, 511, 0) == img.back());

    write_byte_at(1, 12, 1, 3, 300, 0xc3, 0);
    // 別のセクタへ移ると書き戻される
    (void)read_byte_at(1, 0, 0, 1, 0, 0);
    CHECK(g_files["/fdd1.2d"][offset_of(12, 1, 3, 2, 9, 512) + 300] == 0xc3);
    // 書き戻しで大きさは変わらない
    CHECK(g_files["/fdd1.2d"].size() == img.size());

    // 範囲外
    select_sector(1, 80, 0, 1, 0x80, 0);
    CHECK(fdd_stat_2d() & 0x10);
    select_sector(1, 0, 0, 10, 0x80, 0);
    CHECK(fdd_stat_2d() & 0x10);
    // データの要求は 512 バイトまで
    select_sector(1, 0, 0, 1, 0x80, 0);
    FDC.off = 511;
    CHECK((fdd_stat_2d() & 0x03) == 0x03);
    FDC.off = 512;
    CHECK((fdd_stat_2d() & 0x02) == 0);
    // READ ADDRESS の N
    FDC.drv = 1;
    fdd_crc_2d();
    CHECK(FDC.crc_dat[3] == 2);
}

static void test_sector_zero_does_not_alias_previous_track(void) {
    reset_drives();
    std::vector<BYTE> img = make_image(80, 2, 9, 512);
    mount_raw(0, "/fdd0.2d", img, 80, 2, 9, 2, 0);
    size_t prev = offset_of(0, 1, 9, 2, 9, 512);
    select_sector(0, 1, 0, 0, 0xa0, 0);
    CHECK(fdd_stat_2d() & 0x10);
    write_byte_at(0, 1, 0, 0, 0, 0xee, 0);
    write_byte_at(0, 1, 0, 10, 0, 0xee, 0);
    fdd_flush_2d();
    CHECK(g_files["/fdd0.2d"][prev] == img[prev]);
    CHECK(g_files["/fdd0.2d"] == img);
}

static void test_2hd_needs_hd_media(void) {
    reset_drives();
    std::vector<BYTE> img = make_image(77, 2, 8, 1024);
    mount_raw(0, "/fdd0.2d", img, 77, 2, 8, 3, 1);
    select_sector(0, 0, 0, 1, 0x80, 0);
    CHECK(fdd_stat_2d() & 0x10);
    CHECK(read_byte_at(0, 76, 1, 8, 1023, 1) == img.back());
    FDC.drv = 0;
    fdd_crc_2d();
    CHECK(FDC.crc_dat[3] == 3);
}

static void test_multi_sector_stops_at_spt(void) {
    reset_drives();
    std::vector<BYTE> img = make_image(80, 2, 9, 512);
    mount_raw(0, "/fdd0.2d", img, 80, 2, 9, 2, 0);
    select_sector(0, 0, 0, 8, 0x90, 0);
    FDC.off = 511;
    CHECK(fdd_incoff_2d() == 0);
    CHECK(FDC.r == 9 && FDC.off == 0);
    FDC.off = 511;
    CHECK(fdd_incoff_2d() == 1);
    CHECK(FDC.r == 9 && FDC.off == 512);
}

static void test_invalid_geometry_ejects(void) {
    reset_drives();
    g_files["/fdd0.2d"] = make_image(40, 2, 16, 256);
    CHECK(x1_set_fd(0, 0, (LPSTR)"/fdd0.2d") == 0);
    CHECK(fdd_set_2d_geometry(0, 80, 2, 0, 2, 0) == 1);
    CHECK(DISKNUM[0] == DRV_EMPTY);
    // 短い D88 は入らない
    g_files["/fdd1.d88"] = std::vector<BYTE>(100, 0);
    CHECK(x1_set_fd(1, 0, (LPSTR)"/fdd1.d88") == 1);
    CHECK(DISKNUM[1] == DRV_EMPTY);
}

static void test_fd2d_state_new_layout(void) {
    static BYTE buf[16384];
    reset_drives();
    std::vector<BYTE> img = make_image(80, 2, 9, 512);
    mount_raw(1, "/fdd1.2d", img, 80, 2, 9, 2, 0);
    write_byte_at(1, 5, 0, 2, 7, 0x99, 0);  // 書きかけ (写しの中だけ)
    int n = fdd2d_save_state(buf, sizeof(buf));
    CHECK(n > 4096);

    // 同じ形・同じ処理: 写しが戻り、書き戻せる
    fdd_flush_2d();
    g_files["/fdd1.2d"] = img;
    fdc_begin_state_load();
    memcpy(fdc_saved_disknum, DISKNUM, 4);
    CHECK(fdd2d_load_state(buf, n) == 0);
    fdd_flush_2d();
    CHECK(g_files["/fdd1.2d"][offset_of(5, 0, 2, 2, 9, 512) + 7] == 0x99);

    // 形が違う: 写しを捨てる
    g_files["/fdd1.2d"] = img;
    CHECK(fdd_set_2d_geometry(1, 40, 2, 9, 2, 0) == 0);
    memcpy(fdc_saved_disknum, DISKNUM, 4);
    CHECK(fdd2d_load_state(buf, n) == 0);
    fdd_flush_2d();
    CHECK(g_files["/fdd1.2d"] == img);

    // ステートでは D88 だった: 写しを捨てる
    CHECK(fdd_set_2d_geometry(1, 80, 2, 9, 2, 0) == 0);
    memcpy(fdc_saved_disknum, DISKNUM, 4);
    fdc_saved_disknum[1] = DRV_FMT88;
    CHECK(fdd2d_load_state(buf, n) == 0);
    fdd_flush_2d();
    CHECK(g_files["/fdd1.2d"] == img);
}

static void test_fd2d_state_old_layout(void) {
    // 版 3 までの形: sec_now[4] (WORD) sec_write[4] sec_data[4][256] hole = 1,037 バイト
    BYTE buf[1037];
    memset(buf, 0, sizeof(buf));
    WORD now[4] = {5, 0xffff, 0xffff, 0xffff};
    memcpy(buf, now, 8);
    buf[8] = 1;
    memset(buf + 12, 0xab, 256);

    reset_drives();
    std::vector<BYTE> img = make_image(40, 2, 16, 256);
    g_files["/fdd0.2d"] = img;
    CHECK(x1_set_fd(0, 0, (LPSTR)"/fdd0.2d") == 0);
    fdc_begin_state_load();
    memcpy(fdc_saved_disknum, DISKNUM, 4);
    CHECK(fdd2d_load_state(buf, sizeof(buf)) == 0);
    fdd_flush_2d();
    CHECK(g_files["/fdd0.2d"][5 * 256] == 0xab);
    CHECK(g_files["/fdd0.2d"][5 * 256 + 255] == 0xab);

    // 今のディスクが 256 バイト×16 でなければ捨てる
    g_files["/fdd0.2d"] = make_image(80, 2, 9, 512);
    std::vector<BYTE> before = g_files["/fdd0.2d"];
    CHECK(fdd_set_2d_geometry(0, 80, 2, 9, 2, 0) == 0);
    CHECK(fdd2d_load_state(buf, sizeof(buf)) == 0);
    fdd_flush_2d();
    CHECK(g_files["/fdd0.2d"] == before);
}

static void test_fdc_state_keeps_mounted_backend(void) {
    static BYTE buf[4096];
    reset_drives();
    // ステートを作った時: FDD1 は D88 で書き込みの途中、FDD0 も D88
    g_files["/fdd1.d88"] = make_d88(0x00, 0x00);
    CHECK(x1_set_fd(1, 0, (LPSTR)"/fdd1.d88") == 0);
    DISKNUM[0] = DRV_FMT88;
    x1_fdc_w(0x0ffc, 0x81);         // FDD1, モーター
    FDC.c = 0; FDC.media = 0;
    x1_fdc_w(0x0ffa, 0x01);         // セクタ 1
    x1_fdc_w(0x0ff8, 0xa0);         // WRITE SECTOR
    CHECK(FDC.motor && (FDC.cmnd >> 4) == 0x0a && FDC.type == 2);
    CHECK(event_enabled(&fdc_rw_event));
    WRITEPT[1] = 1;
    int n = fdc_save_state(buf, sizeof(buf));
    CHECK(n > 0);

    // 読む時: FDD1 はべた、FDD0 は空 (入れ直しに失敗)
    reset_drives();
    std::vector<BYTE> mounted = make_image(80, 2, 9, 512);
    mount_raw(1, "/fdd1.2d", mounted, 80, 2, 9, 2, 0);
    CHECK(DISKNUM[0] == DRV_EMPTY);
    g_events.clear();
    fdc_begin_state_load();
    CHECK(fdc_load_state(buf, n) == 0);
    CHECK(event_enabled(&fdc_rw_event));   // ステートから戻った
    CHECK(DISKNUM[1] == DRV_FMT2D);
    CHECK(DISKNUM[0] == DRV_EMPTY);
    CHECK(WRITEPT[1] == 0);
    CHECK(fdc_saved_disknum[1] == DRV_FMT88);
    CHECK(fdc_state_mismatch == 0x03);
    // 選ばれていた FDD1 の読み書きは、全部の節を読んだあとに打ち切る (コマンド無しの状態)
    dma.DMA_REDY = 0;
    fdc_finish_state_load();
    CHECK(dma.DMA_REDY == 8);
    CHECK(FDC.cmnd == 0 && FDC.type == 0);
    CHECK(!event_enabled(&fdc_rw_event));  // 打ち切りで外れた
    // そのあとデータのポートを叩いても、セクタの外を読み書きしない (ASan が見る)
    for (int i = 0; i < 70000; i++) {
        (void)x1_fdc_r(0x0ffb);
        x1_fdc_w(0x0ffb, 0x55);
    }
    CHECK((fdd_stat_2d() & 0x02) == 0);
    fdd_flush_2d();
    CHECK(g_files["/fdd1.2d"] == mounted);

    // ステートでも今でも同じなら印は立たない
    reset_drives();
    mount_raw(1, "/fdd1.2d", make_image(80, 2, 9, 512), 80, 2, 9, 2, 0);
    FDC.drv = 0;
    n = fdc_save_state(buf, sizeof(buf));
    fdc_begin_state_load();
    CHECK(fdc_load_state(buf, n) == 0);
    CHECK(fdc_state_mismatch == 0);
    CHECK(fdc_saved_disknum[1] == DRV_FMT2D);
}

static void test_raw_offset_outside_sector_does_not_advance(void) {
    reset_drives();
    mount_raw(0, "/fdd0.2d", make_image(80, 2, 9, 512), 80, 2, 9, 2, 0);
    select_sector(0, 0, 0, 1, 0x80, 0);
    FDC.off = 0x7fff;
    CHECK(fdd_incoff_2d() == 1);
    CHECK(FDC.off == 512);
    FDC.off = -5;
    CHECK((fdd_stat_2d() & 0x02) == 0);
    CHECK(fdd_incoff_2d() == 1);
    CHECK(FDC.off == 512);
}

static void test_raw_geometry_change_cancels_restored_transfer(void) {
    static BYTE fdc_buf[4096];
    static BYTE fd2d_buf[16384];
    reset_drives();
    mount_raw(1, "/fdd1.2d", make_image(80, 2, 9, 512), 80, 2, 9, 2, 0);
    // 書き込みの途中で保存
    select_sector(1, 3, 0, 2, 0xa0, 0);
    FDC.off = 100;
    int n1 = fdc_save_state(fdc_buf, sizeof(fdc_buf));
    int n2 = fdd2d_save_state(fd2d_buf, sizeof(fd2d_buf));

    // 読む時は、同じべたの処理だが形が違う (2D 360KB)
    reset_drives();
    std::vector<BYTE> img = make_image(40, 2, 9, 512);
    mount_raw(1, "/fdd1.2d", img, 40, 2, 9, 2, 0);
    fdc_begin_state_load();
    CHECK(fdc_load_state(fdc_buf, n1) == 0);
    CHECK(fdc_state_mismatch == 0);
    CHECK(fdd2d_load_state(fd2d_buf, n2) == 0);
    CHECK(fdc_state_mismatch == 0x02);
    fdc_finish_state_load();
    CHECK(FDC.cmnd == 0 && FDC.type == 0);
    // 続けてデータを書いても、ディスクは変わらない
    for (int i = 0; i < 600; i++) x1_fdc_w(0x0ffb, 0x99);
    fdd_flush_2d();
    CHECK(g_files["/fdd1.2d"] == img);
}

static void test_fd88_state_keeps_mounted_header(void) {
    static BYTE buf[200000];
    reset_drives();
    // ステートを作った時の FDD1 の D88 は書き込み禁止
    g_files["/fdd1.d88"] = make_d88(0x00, 0x10);
    CHECK(x1_set_fd(1, 0, (LPSTR)"/fdd1.d88") == 0);
    int n = fddd88_save_state(buf, sizeof(buf));
    CHECK(n > 0);

    // 読む時の FDD1 の D88 は書き込みできる
    g_files["/fdd1.d88"] = make_d88(0x00, 0x00);
    CHECK(x1_set_fd(1, 0, (LPSTR)"/fdd1.d88") == 0);
    FDC.drv = 1; FDC.c = 0; FDC.h = 0; FDC.r = 1; FDC.cmnd = 0xa0; FDC.type = 2; FDC.media = 0;

    // ステートでは べた だった → ヘッダーは今のまま (書き込みできる)
    fdc_begin_state_load();
    memcpy(fdc_saved_disknum, DISKNUM, 4);
    fdc_saved_disknum[1] = DRV_FMT2D;
    CHECK(fddd88_load_state(buf, n) == 0);
    CHECK((fdd_stat_d88() & 0x40) == 0);

    // ステートでも今でも D88 でも、ヘッダーは今入っているディスクの物 (書き込み禁止にならない)。
    // ヘッダーが違うので別のディスクとして扱う
    fdc_begin_state_load();
    memcpy(fdc_saved_disknum, DISKNUM, 4);
    CHECK(fddd88_load_state(buf, n) == 0);
    CHECK((fdd_stat_d88() & 0x40) == 0);
    CHECK(fdc_state_mismatch & 0x02);

    // 同じヘッダーなら印は立たない
    n = fddd88_save_state(buf, sizeof(buf));
    fdc_begin_state_load();
    memcpy(fdc_saved_disknum, DISKNUM, 4);
    CHECK(fddd88_load_state(buf, n) == 0);
    CHECK(fdc_state_mismatch == 0);
}

static void test_d88_sector_outside_track_is_not_found(void) {
    reset_drives();
    // セクタの大きさの欄が、トラックより大きい (0x3000) と言っている
    std::vector<BYTE> img = make_d88(0x00, 0x00);
    img[0x2b0 + 14] = 0x00;
    img[0x2b0 + 15] = 0x30;
    g_files["/fdd0.d88"] = img;
    CHECK(x1_set_fd(0, 0, (LPSTR)"/fdd0.d88") == 0);
    FDC.drv = 0; FDC.c = 0; FDC.h = 0; FDC.r = 1; FDC.cmnd = 0x80; FDC.type = 2; FDC.media = 0; FDC.off = 0;
    CHECK(fdd_stat_d88() & 0x10);
    for (int i = 0; i < 0x3000; i++) {
        FDC.off = (short)i;
        fdd_read_d88();
        FDC.data = 0xaa;
        FDC.cmnd = 0xa0;
        fdd_write_d88();
        FDC.cmnd = 0x80;
    }
}

static void test_d88_read_address_stays_in_track(void) {
    reset_drives();
    // 1 トラックに 2 セクタと言うのに 1 セクタしか無い。1 つ目の大きさはトラックの終わりまで
    std::vector<BYTE> img = make_d88(0x00, 0x00);
    img[0x2b0 + 4] = 2;
    g_files["/fdd0.d88"] = img;
    CHECK(x1_set_fd(0, 0, (LPSTR)"/fdd0.d88") == 0);
    FDC.drv = 0; FDC.c = 0; FDC.h = 0; FDC.r = 1; FDC.media = 0;
    CHECK(fdd_crc_d88() == 0);      // 1 つ目の ID は読める
    CHECK(FDC.crc_dat[2] == 1);
    CHECK(fdd_crc_d88() == 1);      // 2 つ目はトラックの外なので、読まずに失敗

    // コントローラーから: ID が無い時はデータを出さず、DMA も待たせない
    x1_fdc_w(0x0ffc, 0x80);
    FDC.c = 0; FDC.media = 0;
    g_events.clear();
    g_events.insert(&fdc_rw_event);  // 前のコマンドの転送の予約が残っている
    dma.DMA_REDY = 0;
    x1_fdc_w(0x0ff8, 0xc0);
    CHECK(FDC.crc_off == 6);
    CHECK(!event_enabled(&fdc_rw_event));
    CHECK(dma.DMA_REDY == 8);
    CHECK((fdd_stat_d88() & 0x02) == 0);
    x1_fdc_w(0x0ffc, 0x00);
}

static void test_raw_read_address_through_ports(void) {
    reset_drives();
    mount_raw(0, "/fdd0.2d", make_image(80, 2, 9, 512), 80, 2, 9, 2, 0);
    x1_fdc_w(0x0ffc, 0x90);         // FDD0, モーター, 裏面
    FDC.media = 0;
    FDC.c = 5;
    FDC.r = 0;                      // セクタのレジスタが 0 でも、返す ID は本当にあるセクタ
    for (int round = 0; round < 10; round++) {
        x1_fdc_w(0x0ff8, 0xc0);     // READ ADDRESS
        BYTE got[6];
        for (int i = 0; i < 6; i++) {
            CHECK((fdd_stat_2d() & 0x03) == 0x03);
            g_events.erase(&fdc_rw_event);  // 1 バイトの時間が過ぎた (事象が呼ばれた)
            got[i] = x1_fdc_r(0x0ffb);
        }
        CHECK((fdd_stat_2d() & 0x02) == 0);
        CHECK(got[0] == 5 && got[1] == 1 && got[2] >= 1 && got[2] <= 9 && got[3] == 2 && got[4] == 0 && got[5] == 0);
        // その ID のセクタは読める
        select_sector(0, 5, 1, got[2], 0x80, 0);
        CHECK((fdd_stat_2d() & 0x10) == 0);
        FDC.cmnd = 0;
    }
    x1_fdc_w(0x0ffc, 0x80);
    // 2HD の密度では ID が無い: データを出さず、事象も予約しない (残っていた予約も止める)
    FDC.media = 1;
    g_events.clear();
    g_events.insert(&fdc_rw_event);
    dma.DMA_REDY = 0;
    x1_fdc_w(0x0ff8, 0xc0);
    CHECK(fdd_stat_2d() & 0x10);
    CHECK((fdd_stat_2d() & 0x02) == 0);
    CHECK(FDC.crc_off == 6);
    CHECK(!event_enabled(&fdc_rw_event));
    CHECK(dma.DMA_REDY == 8);
    // トラックの外も同じ
    FDC.media = 0;
    FDC.c = 80;
    g_events.insert(&fdc_rw_event);
    x1_fdc_w(0x0ff8, 0xc0);
    CHECK(FDC.crc_off == 6 && !event_enabled(&fdc_rw_event));
}

// 1 トラックに 2 セクタ (R=1, R=2) の D88
static std::vector<BYTE> make_d88_two_sectors(void) {
    std::vector<BYTE> img(0x2b0 + 2 * (16 + 256), 0);
    DWORD size = (DWORD)img.size();
    memcpy(&img[0x1c], &size, 4);
    DWORD trk0 = 0x2b0;
    memcpy(&img[0x20], &trk0, 4);
    for (int s = 0; s < 2; s++) {
        BYTE* sec = &img[0x2b0 + s * (16 + 256)];
        sec[0] = 0; sec[1] = 0; sec[2] = (BYTE)(s + 1); sec[3] = 1;
        sec[4] = 2; sec[5] = 0;
        sec[14] = 0x00; sec[15] = 0x01;  // 256
    }
    return img;
}

static void test_d88_read_address_wraps_around_track(void) {
    reset_drives();
    g_files["/fdd0.d88"] = make_d88_two_sectors();
    CHECK(x1_set_fd(0, 0, (LPSTR)"/fdd0.d88") == 0);
    FDC.drv = 0; FDC.c = 0; FDC.h = 0; FDC.r = 1; FDC.media = 0;
    // トラックを何周しても、ID が順に返る
    for (int i = 0; i < 7; i++) {
        CHECK(fdd_crc_d88() == 0);
        CHECK(FDC.crc_dat[2] == (BYTE)((i % 2) + 1));
    }

    // コントローラーから続けて読んでも、毎回データが出る
    x1_fdc_w(0x0ffc, 0x80);
    FDC.c = 0; FDC.media = 0;
    for (int round = 0; round < 5; round++) {
        g_events.clear();
        x1_fdc_w(0x0ff8, 0xc0);
        CHECK(FDC.crc_off == 0);
        CHECK(event_enabled(&fdc_rw_event));
        FDC.cmnd = 0;
    }
    x1_fdc_w(0x0ffc, 0x00);
}

static void test_d88_eject_after_failed_flush_drops_write(void) {
    reset_drives();
    g_files["/fdd0.d88"] = make_d88(0x00, 0x00);
    g_files["/fdd1.d88"] = make_d88(0x00, 0x00);
    CHECK(x1_set_fd(0, 0, (LPSTR)"/fdd0.d88") == 0);
    CHECK(x1_set_fd(1, 0, (LPSTR)"/fdd1.d88") == 0);
    // FDD0 のトラックの写しに書き込む
    FDC.drv = 0; FDC.c = 0; FDC.h = 0; FDC.r = 1; FDC.cmnd = 0xa0; FDC.type = 2; FDC.media = 0; FDC.off = 0;
    CHECK((fdd_stat_d88() & 0x10) == 0);
    FDC.data = 0x55;
    fdd_write_d88();
    // ファイルが無くなって書き戻せないまま取り出す
    g_files.erase("/fdd0.d88");
    x1_eject_fd(0);
    // 書き戻せなかった写しは捨てられ、次の書き戻しが別のドライブの名前を探しに行かない
    CHECK(fdd_flush_d88() == 0);
    FDC.drv = 1; FDC.cmnd = 0x80;
    CHECK((fdd_stat_d88() & 0x10) == 0);
    CHECK(fdd_flush_d88() == 0);
}

int main() {
    test_default_geometry_is_x1_2d();
    test_2dd_read_write_and_offsets();
    test_sector_zero_does_not_alias_previous_track();
    test_2hd_needs_hd_media();
    test_multi_sector_stops_at_spt();
    test_invalid_geometry_ejects();
    test_fd2d_state_new_layout();
    test_fd2d_state_old_layout();
    test_fdc_state_keeps_mounted_backend();
    test_raw_offset_outside_sector_does_not_advance();
    test_raw_geometry_change_cancels_restored_transfer();
    test_fd88_state_keeps_mounted_header();
    test_d88_sector_outside_track_is_not_found();
    test_d88_read_address_stays_in_track();
    test_raw_read_address_through_ports();
    test_d88_read_address_wraps_around_track();
    test_d88_eject_after_failed_flush_drops_write();
    if (g_failures) {
        std::printf("%d failure(s)\n", g_failures);
        return 1;
    }
    std::printf("raw floppy tests passed\n");
    return 0;
}
