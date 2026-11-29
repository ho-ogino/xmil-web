//----------------------------------------------------------------------------
// state_save.cpp — Save/Load state orchestration
// Calls per-device helpers in the correct order (§1.4 of plan)
//----------------------------------------------------------------------------

#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>
#include "COMMON.H"
#include "X1.H"
#include "X1_CRTC.H"
#include "X1_8255.H"
#include "X1_SCPU.H"
#include "X1_EMM.H"
#include "X1_SASI.H"
#include "X1_PCG.H"
#include "X1_FDC.H"
#include "state_save.h"

// Draw.cpp / PALETTES.CPP の関数（C++ linkage）
// state_save.h の extern "C" ブロックより前に宣言する必要がある
void textdrawproc_renewal(void);
void reflesh_palette(void);

WORD state_load_version = 0;

// --- Section helpers ---

static void write_section(BYTE *buf, int &pos, const char tag[4],
                          const BYTE *data, int datalen)
{
    memcpy(buf + pos, tag, 4);  pos += 4;
    DWORD len = (DWORD)datalen;
    memcpy(buf + pos, &len, 4); pos += 4;
    if (datalen > 0) {
        memcpy(buf + pos, data, datalen);
        pos += datalen;
    }
}

static void write_end(BYTE *buf, int &pos)
{
    memcpy(buf + pos, "END!", 4); pos += 4;
    DWORD zero = 0;
    memcpy(buf + pos, &zero, 4); pos += 4;
}

// find_section: scan from startpos for a section with matching tag.
// Returns pointer to section data, sets out_len. NULL if not found.
static const BYTE* find_section(const BYTE *buf, int size, int startpos,
                                const char *want_tag, int &out_len)
{
    int pos = startpos;
    while (pos + 8 <= size) {
        char tag[4];
        memcpy(tag, buf + pos, 4); pos += 4;
        DWORD len;
        memcpy(&len, buf + pos, 4); pos += 4;
        if (pos + (int)len > size) return NULL;
        if (memcmp(tag, "END!", 4) == 0) return NULL;
        if (memcmp(tag, want_tag, 4) == 0) {
            out_len = (int)len;
            return buf + pos;
        }
        pos += (int)len;
    }
    return NULL;
}

// --- Externs ---

extern BYTE mMAIN[0x10000];
extern BYTE mBANK[16][0x8000];
extern BYTE GRP_RAM[0x20000];
extern BYTE TXT_RAM[0x01800];
extern BYTE scrnallflash;
extern BYTE palandply;

// --- Scratch buffer ---

#define SECTION_BUF_SIZE  (0x100000)  // 1MB

// --- Save ---

BYTE* save_full_state(int *out_size, int save_flags)
{
    // Calculate buffer size: base 1MB + EMM data if Portable
    int alloc_size = 0x100000; // 1MB base
    if (save_flags & STATE_FLAG_PORTABLE_EMM) {
        // Add space for each EMM file + 128KB margin
        for (int i = 0; i < MAX_EMM; i++) {
            char path[32];
            sprintf(path, "/EMM%d.MEM", i);
            FILE *fp = fopen(path, "rb");
            if (fp) {
                fseek(fp, 0, SEEK_END);
                alloc_size += (int)ftell(fp);
                fclose(fp);
            }
        }
        alloc_size += 128 * 1024; // margin for headers, zlib overhead
    }
    BYTE *buf = (BYTE*)malloc(alloc_size);
    if (!buf) { *out_size = 0; return NULL; }

    BYTE *scratch = (BYTE*)malloc(SECTION_BUF_SIZE);
    if (!scratch) { free(buf); *out_size = 0; return NULL; }

    int pos = 0;
    int n;

    // Header: flags = ROM_TYPE(bit0-1) | PORTABLE_EMM(bit2)
    memcpy(buf + pos, STATE_MAGIC, 4); pos += 4;
    WORD ver = STATE_VERSION;
    memcpy(buf + pos, &ver, 2); pos += 2;
    WORD flags = (WORD)(x1flg.ROM_TYPE & 0x03);
    if (save_flags & STATE_FLAG_PORTABLE_EMM)
        flags |= STATE_FLAG_PORTABLE_EMM;
    memcpy(buf + pos, &flags, 2); pos += 2;

    // FLAG (x1flg, lastmem, v_cnt, flame, events)
    n = x1_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "FLAG", scratch, n);

    // Memory
    write_section(buf, pos, "MRAM", mMAIN, 0x10000);
    write_section(buf, pos, "BANK", (BYTE*)mBANK, sizeof(mBANK));
    write_section(buf, pos, "GVRA", GRP_RAM, 0x20000);
    write_section(buf, pos, "TVRA", TXT_RAM, 0x01800);

    // Event base
    n = event_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "EVNT", scratch, n);

    // Z80
    n = z80w_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "Z80C", scratch, n);

    // Devices
    n = ctc_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "CTC0", scratch, n);

    n = fdc_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "FDC0", scratch, n);

    n = fdd2d_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "FD2D", scratch, n);

    n = fddd88_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "FD88", scratch, n);

    n = dma_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "DMA0", scratch, n);

    n = cmt_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "CMT0", scratch, n);

    n = sio_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "SIO0", scratch, n);

    // Simple struct devices
    n = ppi_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "8255", scratch, n);
    write_section(buf, pos, "SCPU", (BYTE*)&scpu, sizeof(scpu));
    emm_flush_all_buffers();
    emm_close_handle();
    write_section(buf, pos, "EMM0", (BYTE*)&emm, sizeof(emm));
    sasi_close_handle();
    write_section(buf, pos, "SASI", (BYTE*)&sasi, sizeof(sasi));
    write_section(buf, pos, "PCG0", (BYTE*)&pcg, sizeof(pcg));

    // CRTC (struct + palettes)
    {
        int cp = 0;
        SS_WRITE(scratch, cp, &crtc, sizeof(crtc));
        SS_WRITE(scratch, cp, crtc_TEXTPAL, sizeof(crtc_TEXTPAL));
        SS_WRITE(scratch, cp, crtc_GRPHPAL, sizeof(crtc_GRPHPAL));
        SS_WRITE(scratch, cp, crtc_PAL4096, sizeof(crtc_PAL4096));
        write_section(buf, pos, "CRTC", scratch, cp);
    }

    // IRQ
    n = irq_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "IRQ0", scratch, n);

    // OPM
    n = opm_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "OPM0", scratch, n);

    // OPM timers
    n = opmcore_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "OPMC", scratch, n);

    // PSG
    n = psg_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "PSG0", scratch, n);

    // Sound I/O latches
    n = snd_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "SND0", scratch, n);

    // FDD motor
    n = fddmtr_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "FMTR", scratch, n);

    // Timer
    n = timer_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "TIMR", scratch, n);

    // VRAM control
    n = vram_save_state(scratch, SECTION_BUF_SIZE);
    write_section(buf, pos, "VRAM", scratch, n);

    // Portable EMM: compress EMM files into EMDn sections
    if (save_flags & STATE_FLAG_PORTABLE_EMM) {
        for (int i = 0; i < MAX_EMM; i++) {
            char path[32];
            sprintf(path, "/EMM%d.MEM", i);
            FILE *fp = fopen(path, "rb");
            if (!fp) continue;

            fseek(fp, 0, SEEK_END);
            long raw_size = ftell(fp);
            fseek(fp, 0, SEEK_SET);

            if (raw_size <= 0 || raw_size > 16 * 1024 * 1024) {
                fclose(fp);
                continue;
            }

            BYTE *raw = (BYTE*)malloc(raw_size);
            if (!raw) { fclose(fp); continue; }
            if ((long)fread(raw, 1, raw_size, fp) != raw_size) {
                free(raw);
                fclose(fp);
                continue;
            }
            fclose(fp);

            // Compress with zlib
            uLongf comp_size = compressBound((uLong)raw_size);
            BYTE *comp = (BYTE*)malloc(comp_size);
            if (!comp) { free(raw); continue; }

            if (compress2(comp, &comp_size, raw, (uLong)raw_size, Z_DEFAULT_COMPRESSION) != Z_OK) {
                free(comp);
                free(raw);
                continue;
            }
            free(raw);

            // Ensure buffer has room: section hdr(8) + raw_size(4) + comp_data
            int need = pos + 8 + 4 + (int)comp_size + 8; // +8 for END marker
            if (need > alloc_size) {
                alloc_size = need + 64 * 1024;
                BYTE *nbuf = (BYTE*)realloc(buf, alloc_size);
                if (!nbuf) { free(comp); continue; }
                buf = nbuf;
            }

            // Write EMDn section: tag(4) + len(4) + raw_size(4) + compressed_data
            char tag[5];
            sprintf(tag, "EMD%d", i);
            int section_data_len = 4 + (int)comp_size;
            memcpy(buf + pos, tag, 4); pos += 4;
            DWORD slen = (DWORD)section_data_len;
            memcpy(buf + pos, &slen, 4); pos += 4;
            DWORD rs = (DWORD)raw_size;
            memcpy(buf + pos, &rs, 4); pos += 4;
            memcpy(buf + pos, comp, (int)comp_size); pos += (int)comp_size;

            free(comp);
        }
    }

    // End marker
    write_end(buf, pos);

    free(scratch);

    // v3: zlib compress the body (everything after 8-byte header)
    int body_size = pos - 8;
    uLongf comp_bound = compressBound((uLong)body_size);
    BYTE *comp_buf = (BYTE*)malloc(8 + 4 + comp_bound);
    if (!comp_buf) {
        // Compression alloc failed — fall back to uncompressed v2
        WORD fallback_ver = 2;
        memcpy(buf + 4, &fallback_ver, 2);
        BYTE *result = (BYTE*)realloc(buf, pos);
        if (!result) result = buf;
        *out_size = pos;
        return result;
    }

    // Copy header (8B)
    memcpy(comp_buf, buf, 8);

    // Write uncompressed body size (4B LE)
    DWORD unc_size = (DWORD)body_size;
    memcpy(comp_buf + 8, &unc_size, 4);

    // Compress body
    uLongf comp_size = comp_bound;
    if (compress2(comp_buf + 12, &comp_size, buf + 8, (uLong)body_size, Z_DEFAULT_COMPRESSION) != Z_OK) {
        // Compression failed — fall back to uncompressed v2
        free(comp_buf);
        WORD fallback_ver = 2;
        memcpy(buf + 4, &fallback_ver, 2);
        BYTE *result = (BYTE*)realloc(buf, pos);
        if (!result) result = buf;
        *out_size = pos;
        return result;
    }

    free(buf);

    int total = 12 + (int)comp_size;
    BYTE *result = (BYTE*)realloc(comp_buf, total);
    if (!result) result = comp_buf;
    *out_size = total;
    return result;
}

// --- Load ---

// Load a tagged section via device helper function.
// Returns 0 on success or section-not-found (forward compat), -1 on error.
static int load_section(const BYTE *buf, int size, int body,
                        const char *tag, int (*loader)(const BYTE*, int))
{
    int len = 0;
    const BYTE *data = find_section(buf, size, body, tag, len);
    if (!data) return 0;
    return loader(data, len);
}

// Load a tagged section as raw memory copy.
static void load_memory(const BYTE *buf, int size, int body,
                        const char *tag, void *dst, int dst_size)
{
    int len = 0;
    const BYTE *data = find_section(buf, size, body, tag, len);
    if (!data) return;
    int copy = (len < dst_size) ? len : dst_size;
    memcpy(dst, data, copy);
}

// Failed-section warning buffer (read by js_get_load_warnings)
static char s_load_warnings[256];

const char* get_load_warnings(void) { return s_load_warnings; }

// Helper: try load_section, on failure record tag and continue
static void load_section_warn(const BYTE *buf, int size, int body,
                              const char *tag, int (*loader)(const BYTE*, int),
                              char *warn, int warnmax)
{
    if (load_section(buf, size, body, tag, loader) < 0) {
        int wl = (int)strlen(warn);
        if (wl > 0 && wl + 1 < warnmax) { warn[wl] = ','; warn[wl+1] = '\0'; wl++; }
        int tl = (int)strlen(tag);
        if (wl + tl < warnmax) { memcpy(warn + wl, tag, tl); warn[wl + tl] = '\0'; }
    }
}

int load_full_state(const BYTE *data, int size)
{
    s_load_warnings[0] = '\0';

    if (size < 8) return -1;

    // --- Header ---
    if (memcmp(data, STATE_MAGIC, 4) != 0) return -1;
    WORD ver;
    memcpy(&ver, data + 4, 2);
    if (ver > STATE_VERSION) return -1;
    // flags bit0-1 = ROM_TYPE
    WORD flags;
    memcpy(&flags, data + 6, 2);
    int rom_type_mismatch = ((flags & 0x03) != (x1flg.ROM_TYPE & 0x03)) ? 1 : 0;

    state_load_version = ver;

    // v3+: body is zlib compressed — decompress first
    const BYTE *parse_data = data;
    int parse_size = size;
    BYTE *decompressed = NULL;

    if (ver >= 3) {
        if (size < 12) return -1;  // need uncompressed_size field
        DWORD unc_size;
        memcpy(&unc_size, data + 8, 4);
        // 256MB: base ~1MB + up to 10 EMM slots × 16MB each
        if (unc_size == 0 || unc_size > 256 * 1024 * 1024) return -1;

        decompressed = (BYTE*)malloc(8 + unc_size);
        if (!decompressed) return -1;

        // Copy header
        memcpy(decompressed, data, 8);

        // Decompress body
        uLongf dest_len = (uLongf)unc_size;
        if (uncompress(decompressed + 8, &dest_len, data + 12, (uLong)(size - 12)) != Z_OK) {
            free(decompressed);
            return -1;
        }

        parse_data = decompressed;
        parse_size = 8 + (int)dest_len;
    }

    int body = 8;
    char *warn = s_load_warnings;
    int wmax = (int)sizeof(s_load_warnings);

    // ====================================================================
    // Restore order:
    //
    //  1. Memory (MRAM, BANK, GVRA, TVRA) — raw memcpy, no dependencies
    //  2. Event base (event_load_state)
    //       → event_init(1), event_setup_cpu(), restore base_time/time/global_count
    //       → MUST be before any event_set() calls from device loaders
    //  3. Z80 CPU → restore Z80_ICount BEFORE any event_set()
    //       → event_set() uses absolutetime() = cpu.time + Z80_ICount * icount_time
    //       → if Z80_ICount is stale, all event expire times will be wrong
    //  4. FLAG + X1 core events (x1_load_state)
    //       → restores x1flg, lastmem, rebuilds RAM0r/RAM0w
    //       → re-registers V_SYNC_event, DISP_event, scpu_event
    //  5. Devices with events (CTC, FDC, CMT, DMA)
    //  6. Simple struct devices (FD2D, FD88, SIO, 8255, SCPU, EMM, SASI, PCG)
    //  7. CRTC (struct + palettes)
    //  8. IRQ → irq_update_int_pin()
    //  9. OPM (REGS mirror replay)
    // 10. OPM timers
    // 11. PSG
    // 12. Sound I/O latches
    // 13. FDD motor (delta-based)
    // 14. Timer (delta-based)
    // 15. VRAM control (curvram pointer rebuild)
    // 16. Force full screen redraw
    // ====================================================================

    // 1. Memory
    load_memory(parse_data, parse_size, body, "MRAM", mMAIN, 0x10000);
    load_memory(parse_data, parse_size, body, "BANK", mBANK, sizeof(mBANK));
    load_memory(parse_data, parse_size, body, "GVRA", GRP_RAM, 0x20000);
    load_memory(parse_data, parse_size, body, "TVRA", TXT_RAM, 0x01800);

    // 2. Event base
    load_section_warn(parse_data, parse_size, body, "EVNT", event_load_state, warn, wmax);

    // 3. Z80 CPU — MUST be before any event_set() calls (FLAG, CTC, FDC, etc.)
    //    because event_set() uses absolutetime() which reads Z80_ICount.
    //    If Z80_ICount is stale, all event expire times will be wrong.
    load_section_warn(parse_data, parse_size, body, "Z80C", z80w_load_state, warn, wmax);

    // 4. FLAG + X1 core events (called AFTER event base + Z80 so event_set works)
    load_section_warn(parse_data, parse_size, body, "FLAG", x1_load_state, warn, wmax);

    // 5. Devices with events
    load_section_warn(parse_data, parse_size, body, "CTC0", ctc_load_state, warn, wmax);
    fdc_begin_state_load();
    load_section_warn(parse_data, parse_size, body, "FDC0", fdc_load_state, warn, wmax);
    load_section_warn(parse_data, parse_size, body, "CMT0", cmt_load_state, warn, wmax);
    load_section_warn(parse_data, parse_size, body, "DMA0", dma_load_state, warn, wmax);

    // 6. Simple struct devices
    load_section_warn(parse_data, parse_size, body, "FD2D", fdd2d_load_state, warn, wmax);
    load_section_warn(parse_data, parse_size, body, "FD88", fddd88_load_state, warn, wmax);
    fdc_finish_state_load();
    load_section_warn(parse_data, parse_size, body, "SIO0", sio_load_state, warn, wmax);
    load_section_warn(parse_data, parse_size, body, "8255", ppi_load_state, warn, wmax);
    load_memory(parse_data, parse_size, body, "SCPU", &scpu, sizeof(scpu));

    // EMM0: safe load with zero-init for backward compat (dirty_slots field)
    emm_close_handle();
    {
        int emm0_len = 0;
        const BYTE* emm0_sec = find_section(parse_data, parse_size, body, "EMM0", emm0_len);
        if (emm0_sec && emm0_len > 0) {
            EMM_TABLE tmp;
            ZeroMemory(&tmp, sizeof(tmp));
            tmp.sel = 0xff;
            int copy_len = (emm0_len < (int)sizeof(tmp)) ? emm0_len : (int)sizeof(tmp);
            memcpy(&tmp, emm0_sec, copy_len);
            emm = tmp;
        } else {
            init_emm();
        }
    }
    emm.cached_hdr = INVALID_HANDLE_VALUE;
    emm.cached_filename[0] = '\0';

    sasi_close_handle();
    load_memory(parse_data, parse_size, body, "SASI", &sasi, sizeof(sasi));
    sasi.cached_hdr = INVALID_HANDLE_VALUE;
    sasi.cached_filename[0] = '\0';
    load_memory(parse_data, parse_size, body, "PCG0", &pcg, sizeof(pcg));

    // 7. CRTC
    {
        int len = 0;
        const BYTE *sec = find_section(parse_data, parse_size, body, "CRTC", len);
        if (sec) {
            int cp = 0;
            int expected = (int)(sizeof(crtc) + sizeof(crtc_TEXTPAL) +
                                 sizeof(crtc_GRPHPAL) + sizeof(crtc_PAL4096));
            if (len >= expected) {
                SS_READ(sec, cp, &crtc, sizeof(crtc));
                SS_READ(sec, cp, crtc_TEXTPAL, sizeof(crtc_TEXTPAL));
                SS_READ(sec, cp, crtc_GRPHPAL, sizeof(crtc_GRPHPAL));
                SS_READ(sec, cp, crtc_PAL4096, sizeof(crtc_PAL4096));
            }
        }
    }

    // 8. IRQ
    load_section_warn(parse_data, parse_size, body, "IRQ0", irq_load_state, warn, wmax);

    // 9. OPM (REGS mirror replay via OPMWriteReg)
    load_section_warn(parse_data, parse_size, body, "OPM0", opm_load_state, warn, wmax);

    // 10. OPM timers
    load_section_warn(parse_data, parse_size, body, "OPMC", opmcore_load_state, warn, wmax);

    // 11. PSG
    load_section_warn(parse_data, parse_size, body, "PSG0", psg_load_state, warn, wmax);

    // 12. Sound I/O latches
    load_section_warn(parse_data, parse_size, body, "SND0", snd_load_state, warn, wmax);

    // 13. FDD motor (delta-based GetTickCount)
    load_section_warn(parse_data, parse_size, body, "FMTR", fddmtr_load_state, warn, wmax);

    // 14. Timer (delta-based GetTickCount)
    load_section_warn(parse_data, parse_size, body, "TIMR", timer_load_state, warn, wmax);

    // 15. VRAM control
    load_section_warn(parse_data, parse_size, body, "VRAM", vram_load_state, warn, wmax);

    // 15.5. Portable EMM: decompress EMDn sections → VFS files
    //       Only for v2+ states with PORTABLE_EMM flag
    if (ver >= 2 && (flags & STATE_FLAG_PORTABLE_EMM)) {
        for (int i = 0; i < MAX_EMM; i++) {
            char tag[5];
            sprintf(tag, "EMD%d", i);
            int sec_len = 0;
            const BYTE *sec = find_section(parse_data, parse_size, body, tag, sec_len);
            if (!sec || sec_len < 4) continue;

            DWORD raw_size;
            memcpy(&raw_size, sec, 4);
            if (raw_size == 0 || raw_size > 16 * 1024 * 1024) continue;

            int comp_len = sec_len - 4;
            if (comp_len <= 0) continue;

            BYTE *raw = (BYTE*)malloc(raw_size);
            if (!raw) continue;

            uLongf dest_len = (uLongf)raw_size;
            if (uncompress(raw, &dest_len, sec + 4, (uLong)comp_len) != Z_OK) {
                free(raw);
                int wl = (int)strlen(warn);
                if (wl > 0 && wl + 1 < wmax) { warn[wl] = ','; warn[wl+1] = '\0'; wl++; }
                if (wl + 4 < wmax) { memcpy(warn + wl, tag, 4); warn[wl + 4] = '\0'; }
                continue;
            }

            // Write decompressed data to VFS
            char path[32];
            sprintf(path, "/EMM%d.MEM", i);
            FILE *fp = fopen(path, "wb");
            if (fp) {
                fwrite(raw, 1, (size_t)dest_len, fp);
                fclose(fp);
            }
            free(raw);

            // Clear error flag and page cache for this slot
            emm_reset_slot(i);
        }
    }

    // 16. Recalculate derived display mode from restored CRTC registers.
    //     dispmode, pal_bank, pal_disp are globals in X1_CRTC.CPP that
    //     are NOT part of the crtc struct — they must be recomputed here.
    vrambank_patch();

    // 17. Rebuild font type selection from restored CRTC state
    textdrawproc_renewal();

    // 18. Rebuild display palette tables from restored palette data
    reflesh_palette();

    // 19. Force full screen redraw + palette recalculation
    scrnallflash = 1;
    palandply = 1;  // crtc.PLY 復元値をパレットテーブルに反映

    // Free decompressed buffer if allocated
    if (decompressed) free(decompressed);

    // 0 = success, 1 = success but ROM_TYPE mismatch (warning)
    return rom_type_mismatch;
}
