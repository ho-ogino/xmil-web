#ifndef FDD_2D_H
#define FDD_2D_H

// べたのディスクの形 (シリンダ数・面の数・1 トラックのセクタ数・N・2HD か)
// セクタの大きさは 128 << n バイト。fdd_set_2d() は X1 の 2D (40/2/16/N=1/2D) を入れる。
typedef struct {
	BYTE	cyl;
	BYTE	heads;
	BYTE	spt;
	BYTE	n;
	BYTE	hd;
} FDD2D_GEOMETRY;

#define	FDD2D_MAX_SECSIZE	1024

int fdd_flush_2d(void);
short fdd_eject_2d(short drv);
short fdd_set_2d(short drv, LPSTR fname);
short fdd_set_2d_geometry(short drv, BYTE cyl, BYTE heads, BYTE spt, BYTE n, BYTE hd);
const FDD2D_GEOMETRY *fdd_get_2d_geometry(short drv);

short fdd_crc_2d(void);
BYTE fdd_stat_2d(void);

void fdd_read_2d(void);
void fdd_write_2d(void);

BYTE fdd_incoff_2d(void);

#endif
