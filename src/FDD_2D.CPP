#include	<windows.h>
#include	<stdio.h>
#include	<string.h>
#include	"X1.H"
#include	"DOSIO.H"
#include	"X1_FDC.H"
#include	"FDD_MTR.H"
#include	"FDD_2D.H"
#include	"state_save.h"

#ifdef __EMSCRIPTEN__
#include	<emscripten.h>
#endif

extern	BYTE		WRITEPT[];
extern	BYTE		DISKNUM[];
static	WORD		sec_now[4] = {0, 0, 0, 0};
static	BYTE		sec_write[4] = {0, 0, 0, 0};
static	BYTE		sec_data[4][FDD2D_MAX_SECSIZE];
static	BYTE		hole = 0;
static	BYTE		addr_r[4] = {0, 0, 0, 0};		// READ ADDRESS で次に返すセクタ (回転のまね)
static	FDD2D_GEOMETRY	raw_geom[4] = {
	{40, 2, 16, 1, 0}, {40, 2, 16, 1, 0}, {40, 2, 16, 1, 0}, {40, 2, 16, 1, 0}
};

static const FDD2D_GEOMETRY	geom_2d = {40, 2, 16, 1, 0};

#define	GEOM_SECSIZE(g)		((WORD)(128 << (g).n))

static void set_default_geometry(short drv) {
	raw_geom[drv] = geom_2d;
}

static int geometry_equal(const FDD2D_GEOMETRY *a, const FDD2D_GEOMETRY *b) {
	return (a->cyl == b->cyl) && (a->heads == b->heads) && (a->spt == b->spt) &&
			(a->n == b->n) && (a->hd == b->hd);
}

static int geometry_valid(BYTE cyl, BYTE heads, BYTE spt, BYTE n, BYTE hd) {
	return (cyl >= 1 && cyl <= 84) && (heads >= 1 && heads <= 2) &&
			(spt >= 1 && spt <= 26) && (n <= 3) && (hd <= 1);
}

// 今の FDC.c/h/r がこのドライブのディスクの中のセクタを指しているか
static int sector_in_range(short drv) {
	const FDD2D_GEOMETRY *g = &raw_geom[drv];
	return (FDC.c < g->cyl) && (FDC.h < g->heads) && (FDC.r >= 1) && (FDC.r <= g->spt);
}

static DWORD sector_offset(short drv, WORD sec) {
	return (DWORD)sec * GEOM_SECSIZE(raw_geom[drv]);
}

// 写しに書きかけのセクタがあれば今の形のまま書き戻し、写しを空にする
static short flush_and_reset_cache(short drv) {
	short	ret = 0;

	if (sec_write[drv] && sec_now[drv] != (WORD)-1) {
		FILEH hdl;
		WORD secsize = GEOM_SECSIZE(raw_geom[drv]);
		DWORD seekp = sector_offset(drv, sec_now[drv]);
		if ((hdl = file_open(FDC_NAME[drv])) == (FILEH)-1) {
			ret = 1;
		}
		else {
			if ((file_seek(hdl, seekp, FSEEK_SET) != seekp) ||
				(file_write(hdl, sec_data[drv], secsize) != secsize)) {
				ret = 1;
			}
			if (file_close(hdl)) {
				ret = 1;
			}
		}
	}
	sec_now[drv] = -1;
	sec_write[drv] = 0;
	return(ret);
}


BYTE changesector2d(void) {

	FILEH	hdl;
	WORD	sec;
	DWORD	seekp;
	short	drv = FDC.drv;

	WORD	secsize;

	if (FDC.media != raw_geom[drv].hd) {
		return(1);
	}
	if (!sector_in_range(drv)) {
		return(1);
	}
	secsize = GEOM_SECSIZE(raw_geom[drv]);
	sec = (WORD)(((WORD)FDC.c * raw_geom[drv].heads + FDC.h) * raw_geom[drv].spt + FDC.r - 1);
	if (sec_now[drv] == sec) {
		return(0);
	}
	if ((hdl = file_open(FDC_NAME[drv])) == (FILEH)-1) {
		sec_now[drv] = -1;
		return(1);
	}
	if ((sec_write[drv]) && (sec_now[drv] != (WORD)-1)) {
		seekp = sector_offset(drv, sec_now[drv]);
		if ((file_seek(hdl, seekp, FSEEK_SET) != seekp) ||
			(file_write(hdl, sec_data[drv], secsize) != secsize)) {
			file_close(hdl);
			sec_now[drv] = -1;
			return(1);
		}
	}
	sec_write[drv] = 0;
	sec_now[drv] = sec;
	seekp = sector_offset(drv, sec);
	if ((file_seek(hdl, seekp, FSEEK_SET) != seekp) ||
		(file_read(hdl, sec_data[drv], secsize) != secsize)) {
		file_close(hdl);
		sec_now[drv] = -1;
		return(1);
	}
	file_close(hdl);
	return(0);
}

int fdd_flush_2d(void) {
	int ret = 0;
	for (int drv = 0; drv < 4; drv++) {
		if (sec_write[drv] && sec_now[drv] != (WORD)-1) {
			FILEH hdl;
			WORD secsize = GEOM_SECSIZE(raw_geom[drv]);
			DWORD seekp = sector_offset(drv, sec_now[drv]);
			if ((hdl = file_open(FDC_NAME[drv])) != (FILEH)-1) {
				int ok = (file_seek(hdl, seekp, FSEEK_SET) == seekp) &&
					(file_write(hdl, sec_data[drv], secsize) == secsize);
				if (file_close(hdl) != 0) ok = 0;
				if (ok) {
					sec_write[drv] = 0;
				} else {
					ret = -1;
				}
			} else {
				ret = -1;
			}
		}
	}
	return ret;
}


short fdd_eject_2d(short drv) {

	FILEH	hdl;
	DWORD	seekp;
	short	ret = 0;

	if (drv < 0 || drv > 3) {
		return(1);
	}
	while(1) {
		if ((!sec_write[drv]) || (sec_now[drv] == (WORD)-1)) {
			break;
		}
		seekp = sector_offset(drv, sec_now[drv]);
		if ((hdl = file_open(FDC_NAME[drv])) == (FILEH)-1) {
			ret = 1;
			break;
		}
		if ((file_seek(hdl, seekp, FSEEK_SET) != seekp) ||
			(file_write(hdl, sec_data[drv], GEOM_SECSIZE(raw_geom[drv])) != GEOM_SECSIZE(raw_geom[drv]))) {
			ret = 1;
		}
		if (file_close(hdl)) {
			ret = 1;
		}
		break;
	}
	FDC_NAME[drv][0] = '\0';
	DISKNUM[drv] = 0;
	sec_now[drv] = -1;
	sec_write[drv] = 0;
	set_default_geometry(drv);
	return(ret);
}


short fdd_set_2d(short drv, LPSTR fname) {

	WORD	attr;

	fdd_eject_2d(drv);
	if ((drv < 0 || drv > 3) ||
		((attr = file_attr(fname)) & 0x18)) {	// ｴﾗｰ･ﾃﾞｨﾚｸﾄﾘ･ﾗﾍﾞﾙ
		return(1);
	}
	DISKNUM[drv] = DRV_FMT2D;
	mx_strncpy(FDC_NAME[drv], fname, X1_MAX_PATH);
	WRITEPT[drv] = (BYTE)(attr & 1);
	set_default_geometry(drv);
	return(0);
}

// べたのディスクの形を決める (fdd_set_2d() のあとに呼ぶ)。
// 値が正しくなければディスクを出して 1 を返す。
short fdd_set_2d_geometry(short drv, BYTE cyl, BYTE heads, BYTE spt, BYTE n, BYTE hd) {

	if (drv < 0 || drv > 3) {
		return(1);
	}
	if ((DISKNUM[drv] != DRV_FMT2D) || !geometry_valid(cyl, heads, spt, n, hd)) {
		if (DISKNUM[drv] == DRV_FMT2D) {
			fdd_eject_2d(drv);
		}
		return(1);
	}
	flush_and_reset_cache(drv);
	raw_geom[drv].cyl = cyl;
	raw_geom[drv].heads = heads;
	raw_geom[drv].spt = spt;
	raw_geom[drv].n = n;
	raw_geom[drv].hd = hd;
	return(0);
}

const FDD2D_GEOMETRY *fdd_get_2d_geometry(short drv) {
	if (drv < 0 || drv > 3) {
		return(NULL);
	}
	return(&raw_geom[drv]);
}

//**********************************************************************

short fdd_crc_2d(void) {

	// R はセクタのレジスタでなく、そのトラックに本当にあるセクタ (1〜spt を順に、D88 と同じく回転のまね)
	short drv = FDC.drv;
	BYTE spt = raw_geom[drv].spt ? raw_geom[drv].spt : 1;
	if ((FDC.c >= raw_geom[drv].cyl) || (FDC.h >= raw_geom[drv].heads) || (FDC.media != raw_geom[drv].hd)) {
		ZeroMemory(FDC.crc_dat, 6);
		return(1);					// そのトラック・密度に ID は無い
	}
	addr_r[drv] = (BYTE)((addr_r[drv] % spt) + 1);
	FDC.crc_dat[0] = FDC.c;
	FDC.crc_dat[1] = FDC.h;
	FDC.crc_dat[2] = addr_r[drv];
	FDC.crc_dat[3] = raw_geom[drv].n;
	FDC.crc_dat[4] = 0;			// CRC(Lo)
	FDC.crc_dat[5] = 0;			// CRC(Hi)
	FDC.rreg = FDC.c;			// ??? ﾒﾙﾍﾝｳﾞｪｰﾙ
	return(0);
}


BYTE fdd_stat_2d(void) {

	BYTE	type, cmnd;
	BYTE	ans = 0;

	// NOT READY
	if (DISKNUM[FDC.drv] != DRV_FMT2D) {
		return(0x80);
	}
	type = FDC.type;
	cmnd = (BYTE)(FDC.cmnd >> 4);

	if (type == 0 || type == 1 || type == 4 ||					// !!!
		cmnd == 0x0a || cmnd == 0x0b || cmnd == 0x0f) {
		if (WRITEPT[FDC.drv]) {				// WRITE PROTECT
			ans |= 0x40;
		}
	}
	{
		const FDD2D_GEOMETRY *g = &raw_geom[FDC.drv];
		if ((type == 1 || type == 2) &&
			((FDC.c >= g->cyl) || (FDC.h >= g->heads) || (FDC.media != g->hd))) {
			ans |= 0x10;					// SEEK ERROR / RECORD NOT FOUND
		}
		if ((type == 2) && ((FDC.r < 1) || (FDC.r > g->spt))) {
			ans |= 0x10;					// RECORD NOT FOUND (セクタ 0 も)
		}
		if ((cmnd == 0x0c) &&
			((FDC.c >= g->cyl) || (FDC.h >= g->heads) || (FDC.media != g->hd))) {
			ans |= 0x10;					// READ ADDRESS: そのトラック・密度に ID が無い
		}
	}

	if (type == 1 || type == 4) {
		if (type == 1) {
			ans |= 0x20;					// HEAD ENGAGED (X1 ﾃﾞﾊ ﾂﾈﾆ 1)
			if (FDC.c == 0) {
				ans |= 0x04;					// TRACK00
			}
		}
		if (++hole < 8) {
			ans |= 0x02;					// INDEX
		}
	}
	else if (!(ans & 0xf0)) {
		if (FDDMTR_BUSY) {
			ans |= 0x01;
		}
		if ((type == 2) && (FDC.r) && (FDC.off >= 0) && (FDC.off < (short)GEOM_SECSIZE(raw_geom[FDC.drv]))) {
			ans |= 0x03;					// DATA REQUEST / BUSY
		}
		else if ((cmnd == 0x0c) && (FDC.crc_off >= 0) && (FDC.crc_off < 6)) {
			ans |= 0x03;					// READ ADDRESS の 6 バイトが残っている (D88 と同じ)
		}
		else if (cmnd == 0x0f) {
			ans |= 0x04;					// error!
		}
	}
	return(ans);
}


//**********************************************************************

void fdd_read_2d(void) {

	if (((fdd_stat_2d() & 0xf3) == 3) && (!changesector2d())) {
		FDC.data = sec_data[FDC.drv][FDC.off];
	}
}


void fdd_write_2d(void) {

	if (((fdd_stat_2d() & 0xf3) == 3) && (!changesector2d())) {
		sec_data[FDC.drv][FDC.off] = FDC.data;
		sec_write[FDC.drv] = 1;
#ifdef __EMSCRIPTEN__
		EM_ASM({
			if (window.XMillennium && window.XMillennium.onFddWrite) {
				window.XMillennium.onFddWrite($0);
			}
		}, (int)FDC.drv);
#endif
	}
}


BYTE fdd_incoff_2d(void) {

	BYTE cmnd;
	short secsize = (short)GEOM_SECSIZE(raw_geom[FDC.drv]);

	// セクタの外 (読み書きを打ち切った後など) では進めない
	if ((FDC.off < 0) || (FDC.off >= secsize)) {
		FDC.off = secsize;
		return(1);
	}
	if (++FDC.off < secsize) {
		return(0);
	}
	cmnd = (BYTE)(FDC.cmnd >> 4);
	if (cmnd == 0x09 || cmnd == 0x0b) {
		if (FDC.r < raw_geom[FDC.drv].spt) {
			FDC.r++;
			FDC.rreg++;
			FDC.off = 0;
			return(0);
		}
		FDC.rreg = FDC.r + 1;
	}
	FDC.off = secsize;
	return(1);
}


/* ---- state save / load ----
 * 版 3 まで (1,037 バイト): sec_now[4] sec_write[4] sec_data[4][256] hole
 * 版 4 から: 'R' 1 sec_now[4] sec_write[4] raw_geom[4] (5 バイトずつ) sec_data[4][1024] hole
 * 形 (raw_geom) はステートから戻さない。今入っているディスクの形を正とし、
 * 形や処理が合わないドライブの写しは捨てる。
 */

#define	FD2D_OLD_STATE_SIZE		(8 + 4 + 4 * 256 + 1)
#define	FD2D_STATE_MAGIC		'R'
#define	FD2D_STATE_VER			1

int fdd2d_save_state(BYTE *buf, int maxlen) {
	int pos = 0;
	int drv;

	SS_WRITE_U8(buf, pos, FD2D_STATE_MAGIC);
	SS_WRITE_U8(buf, pos, FD2D_STATE_VER);
	SS_WRITE(buf, pos, sec_now, sizeof(sec_now));
	SS_WRITE(buf, pos, sec_write, sizeof(sec_write));
	for (drv = 0; drv < 4; drv++) {
		SS_WRITE_U8(buf, pos, raw_geom[drv].cyl);
		SS_WRITE_U8(buf, pos, raw_geom[drv].heads);
		SS_WRITE_U8(buf, pos, raw_geom[drv].spt);
		SS_WRITE_U8(buf, pos, raw_geom[drv].n);
		SS_WRITE_U8(buf, pos, raw_geom[drv].hd);
	}
	SS_WRITE(buf, pos, sec_data, sizeof(sec_data));
	SS_WRITE_U8(buf, pos, hole);

	return pos;
}

int fdd2d_load_state(const BYTE *buf, int len) {
	int pos = 0;
	int drv;
	WORD l_now[4];
	BYTE l_write[4];
	FDD2D_GEOMETRY l_geom[4];
	BYTE l_hole;

	if (len == FD2D_OLD_STATE_SIZE) {
		BYTE l_data[4][256];
		SS_READ(buf, pos, l_now, sizeof(l_now));
		SS_READ(buf, pos, l_write, sizeof(l_write));
		SS_READ(buf, pos, l_data, sizeof(l_data));
		SS_READ_U8(buf, pos, l_hole);
		for (drv = 0; drv < 4; drv++) {
			l_geom[drv] = geom_2d;
			memcpy(sec_data[drv], l_data[drv], 256);
		}
	}
	else {
		BYTE magic, ver;
		SS_READ_U8(buf, pos, magic);
		SS_READ_U8(buf, pos, ver);
		if (magic != FD2D_STATE_MAGIC || ver != FD2D_STATE_VER) {
			return -1;
		}
		SS_READ(buf, pos, l_now, sizeof(l_now));
		SS_READ(buf, pos, l_write, sizeof(l_write));
		for (drv = 0; drv < 4; drv++) {
			SS_READ_U8(buf, pos, l_geom[drv].cyl);
			SS_READ_U8(buf, pos, l_geom[drv].heads);
			SS_READ_U8(buf, pos, l_geom[drv].spt);
			SS_READ_U8(buf, pos, l_geom[drv].n);
			SS_READ_U8(buf, pos, l_geom[drv].hd);
		}
		SS_READ(buf, pos, sec_data, sizeof(sec_data));
		SS_READ_U8(buf, pos, l_hole);
	}

	for (drv = 0; drv < 4; drv++) {
		int both_raw = (DISKNUM[drv] == DRV_FMT2D) && (fdc_saved_disknum[drv] == DRV_FMT2D);
		if (both_raw && geometry_equal(&l_geom[drv], &raw_geom[drv])) {
			sec_now[drv] = l_now[drv];
			sec_write[drv] = l_write[drv];
		}
		else {
			sec_now[drv] = -1;
			sec_write[drv] = 0;
			// どちらもべただが形が違う: 処理が違うのと同じに扱う (途中の読み書きを打ち切る・注意を出す)
			if (both_raw) {
				fdc_state_mismatch |= (BYTE)(1 << drv);
			}
		}
	}
	hole = l_hole;

	return 0;
}
