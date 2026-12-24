function num(v, d) {
    if (v === undefined || v === null || v === "" || v === "null") return d;
    var x = Number(v);
    return isNaN(x) ? d : x;
}
function has(v) { return v !== undefined && v !== null && v !== "" && v !== "null"; }
function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }
function r(x, d) { return (x === null || isNaN(x)) ? null : Number(x.toFixed(d)); }

// Atribut server menentukan kapasitas (Ah) dan resistansi acuan (ohm).
var ARAH_ARUS   = num(metadata.ss_arah_arus, 1);
var C_NOM       = num(metadata.ss_kapasitas_ah, 7.2);
var R_BARU      = num(metadata.ss_r_baru, 0.070);
var R_EOL       = num(metadata.ss_r_eol, 0.140);
var ETA_C       = num(metadata.ss_eta_c, 0.95);
var SOH_TH      = 0;

var WIN_SIZE          = num(metadata.ss_win_size, 10);
var MIN_KONFIRMASI    = Math.ceil(WIN_SIZE * 0.8);
var BATAS_SUHU_MAX    = 49.0;
var BATAS_ARUS_PANEL  = 0.72;
var BATAS_TEG_PANEL   = 14.5;
var BATAS_SUHU_PANEL  = num(metadata.ss_suhu_panel_min, 30.0);
var BATAS_RUL_SIKLUS  = num(metadata.ss_batas_rul, 50.0);

var I_IDLE      = 0.05;
var TAU_REST    = num(metadata.ss_tau_rest_menit, 30) * 60000;
var V_FULL      = 13.4;
var I_TAIL      = 0.10;
var TAU_FULL    = 10 * 60000;
var DT_MAX      = 5 * 60000;
var DI_MIN      = 0.1;
var DT_R_MAX    = 0;  // Nilai nol menonaktifkan estimasi transien antar-pesan.
var R_MIN_OK    = 0.003, R_MAX_OK = 0.15;
var ALPHA_R     = 0.3;
var K_STEP_REG  = 1 / 24;

// Tegangan OCV (V) dan SoC (%).
var OCV_TABLE = [
    [11.36, 0], [11.51, 10], [11.66, 20], [11.81, 30], [11.96, 40], [12.10, 50],
    [12.24, 60], [12.37, 70], [12.50, 80], [12.62, 90], [12.73, 100]
];
function socDariOCV(v) {
    if (v <= OCV_TABLE[0][0]) return 0;
    var n = OCV_TABLE.length;
    if (v >= OCV_TABLE[n - 1][0]) return 100;
    for (var j = 1; j < n; j++) {
        if (v <= OCV_TABLE[j][0]) {
            var v0 = OCV_TABLE[j - 1][0], s0 = OCV_TABLE[j - 1][1];
            var v1 = OCV_TABLE[j][0],     s1 = OCV_TABLE[j][1];
            return s0 + (v - v0) * (s1 - s0) / (v1 - v0);
        }
    }
    return 100;
}

var Vb          = num(has(msg.tegangan_baterai) ? msg.tegangan_baterai : msg.voltage, NaN);
var Ib          = num(has(msg.arus_baterai)     ? msg.arus_baterai     : msg.current, NaN) * ARAH_ARUS;
var Vp          = num(has(msg.tegangan_panel)   ? msg.tegangan_panel   : msg.panel_voltage, 0);
var Ip          = num(has(msg.arus_panel)       ? msg.arus_panel       : msg.panel_current, 0);
var suhuBaterai = num(has(msg.suhu_baterai)     ? msg.suhu_baterai     : msg.temperature, 0);
var suhuBox     = num(has(msg.suhu_panel_box)   ? msg.suhu_panel_box   : msg.temperature_panel, 0);
var stFlasher   = num(msg.status_flasher, 0);
var ts          = num(metadata.ts, Date.now());

if (isNaN(Vb) || isNaN(Ib)) {
    return { msg: msg, metadata: metadata, msgType: msgType };
}

// Nilai dari atribut server tersedia di metadata dengan awalan ss_.
var adaState     = has(metadata.ss_ts_terakhir);
var socLama      = num(metadata.ss_soc_terakhir, NaN);
var tsLalu       = num(metadata.ss_ts_terakhir, ts);
var iLalu        = num(metadata.ss_i_terakhir, Ib);
var vLalu        = num(metadata.ss_v_terakhir, Vb);
var kLama        = num(metadata.ss_k_siklus, 0);
var rFilt        = num(metadata.ss_r_terakhir, R_BARU);
var tsMulaiIdle  = num(metadata.ss_ts_mulai_idle, 0);
var tsMulaiFull  = num(metadata.ss_ts_mulai_full, 0);
var nReg         = num(metadata.ss_reg_n, 0);
var sK           = num(metadata.ss_reg_sk, 0);
var sY           = num(metadata.ss_reg_sy, 0);
var sKK          = num(metadata.ss_reg_skk, 0);
var sKY          = num(metadata.ss_reg_sky, 0);
var sYY          = num(metadata.ss_reg_syy, 0);
var kRegLalu     = num(metadata.ss_reg_k_terakhir, -1);

var dt = adaState ? ts - tsLalu : 0;
if (dt < 0) dt = 0;
var dtJam = dt / 3600000;

// Pada operasi normal, k bertambah dalam hari. Pada mode uji, k mengikuti siklus_uji.
var modeUji = has(msg.siklus_uji);
var k = modeUji ? num(msg.siklus_uji, kLama) : kLama + dtJam / 24;

// SoC dihitung dari arus antar-pesan dan dikoreksi dari tegangan pada kondisi tertentu.
var soc, sumberSoc;
if (isNaN(socLama)) {
    soc = socDariOCV(Vb);
    sumberSoc = "INIT_OCV";
} else if (dt > DT_MAX) {
    soc = socDariOCV(Vb);
    sumberSoc = "GAP_OCV";
} else {
    var iRata = (Ib + iLalu) / 2;
    var dAh = iRata > 0 ? iRata * dtJam : ETA_C * iRata * dtJam;
    soc = socLama - (dAh / C_NOM) * 100;
    sumberSoc = "CC";
}

var istirahat = Math.abs(Ib) < I_IDLE;
if (istirahat) {
    if (tsMulaiIdle === 0) tsMulaiIdle = ts;
    if (ts - tsMulaiIdle >= TAU_REST) {
        soc = socDariOCV(Vb);
        sumberSoc = "OCV";
    }
} else {
    tsMulaiIdle = 0;
}

var penuh = Vb >= V_FULL && Math.abs(Ib) < I_TAIL;
if (penuh) {
    if (tsMulaiFull === 0) tsMulaiFull = ts;
    if (ts - tsMulaiFull >= TAU_FULL) {
        soc = 100;
        sumberSoc = "FULL";
    }
} else {
    tsMulaiFull = 0;
}
soc = clamp(soc, 0, 100);

// Prioritas sumber resistansi: nilai injeksi, transien ESP32, lalu selisih antar-pesan.
var dv = has(msg.delta_v_baterai) ? msg.delta_v_baterai : msg.delta_v;
var di = has(msg.delta_i_baterai) ? msg.delta_i_baterai : msg.delta_i;

var rBaruUkur = NaN, sumberR = "TETAP";
if (has(msg.internal_resistance)) {
    rBaruUkur = num(msg.internal_resistance, NaN);
    sumberR = "INJEKSI";
} else if (has(dv) && has(di) && Math.abs(num(di, 0)) >= DI_MIN) {
    rBaruUkur = Math.abs(num(dv, 0) / num(di, 1));
    sumberR = "TRANSIEN_ESP32";
} else if (adaState && dt > 0 && dt <= DT_R_MAX && Math.abs(Ib - iLalu) >= DI_MIN) {
    rBaruUkur = Math.abs((Vb - vLalu) / (Ib - iLalu));
    sumberR = "TRANSIEN_CLOUD";
}

var rDiperbarui = false;
if (!isNaN(rBaruUkur) && rBaruUkur >= R_MIN_OK && rBaruUkur <= R_MAX_OK) {
    if (sumberR === "INJEKSI" || isNaN(rFilt)) {
        rFilt = rBaruUkur;
    } else {
        rFilt = ALPHA_R * rBaruUkur + (1 - ALPHA_R) * rFilt;
    }
    rDiperbarui = true;
} else if (!isNaN(rBaruUkur)) {
    sumberR = "DITOLAK";
}

var soh = null;
if (!isNaN(rFilt)) {
    soh = clamp((R_EOL - rFilt) / (R_EOL - R_BARU) * 100, 0, 100);
}

// Regresi SoH terhadap k. Jika kemiringan belum menunjukkan penurunan, gunakan skala siklus.
if (rDiperbarui && soh !== null && (kRegLalu < 0 || k - kRegLalu >= K_STEP_REG || modeUji)) {
    nReg += 1; sK += k; sY += soh; sKK += k * k; sKY += k * soh; sYY += soh * soh;
    kRegLalu = k;
}
var gamma = null, soh0 = null, kTh = null, rul = null, r2 = null;
var den = nReg * sKK - sK * sK;
if (nReg >= 3 && den > 1e-12) {
    var b1 = (nReg * sKY - sK * sY) / den;
    var b0 = (sY - b1 * sK) / nReg;
    soh0 = b0; gamma = -b1;
    var sst = sYY - sY * sY / nReg;
    var sse = sYY - b0 * sY - b1 * sKY;
    r2 = sst > 1e-12 ? clamp(1 - sse / sst, 0, 1) : null;
    if (gamma > 1e-6) {
        kTh = (soh0 - SOH_TH) / gamma;
        rul = Math.max(0, kTh - k);
    }
}
if (rul === null && soh !== null) {
    var maxSiklusEst = num(metadata.ss_max_siklus, 350);
    rul = Math.max(0, (soh / 100.0) * maxSiklusEst);
}

// Konfirmasi notifikasi memakai riwayat pesan untuk setiap kondisi.
var count_overheat = 0, count_panel = 0, count_rul = 0, count_flasher = 0;
var hist_ovh = [], hist_pnl = [], hist_rul = [], hist_fls = [];

try { hist_ovh = JSON.parse(metadata.ss_hist_ovh || "[]"); } catch(e) { hist_ovh = []; }
try { hist_pnl = JSON.parse(metadata.ss_hist_pnl || "[]"); } catch(e) { hist_pnl = []; }
try { hist_rul = JSON.parse(metadata.ss_hist_rul || "[]"); } catch(e) { hist_rul = []; }
try { hist_fls = JSON.parse(metadata.ss_hist_fls || "[]"); } catch(e) { hist_fls = []; }

var cond1 = (suhuBaterai > suhuBox && suhuBaterai > BATAS_SUHU_MAX) ? 1 : 0;
var cond2 = (suhuBox > BATAS_SUHU_PANEL && Ip < BATAS_ARUS_PANEL && soc < 90) ? 1 : 0;
var cond3 = (rul !== null && rul < BATAS_RUL_SIKLUS) ? 1 : 0;
var cond4 = (stFlasher === 1) ? 1 : 0;

hist_ovh.push(cond1); if (hist_ovh.length > WIN_SIZE) hist_ovh.shift();
hist_pnl.push(cond2); if (hist_pnl.length > WIN_SIZE) hist_pnl.shift();
hist_rul.push(cond3); if (hist_rul.length > WIN_SIZE) hist_rul.shift();
hist_fls.push(cond4); if (hist_fls.length > WIN_SIZE) hist_fls.shift();

var jmlSampel = hist_ovh.length;
for (var m = 0; m < jmlSampel; m++) {
    count_overheat += hist_ovh[m];
    count_panel    += hist_pnl[m];
    count_rul      += hist_rul[m];
    count_flasher  += hist_fls[m];
}

var notif_overheat = "Normal";
var notif_panel    = "Normal";
var notif_rul      = "Normal";
var notif_flasher  = "Mode Normal";

if (jmlSampel >= WIN_SIZE) {
    if (count_overheat >= MIN_KONFIRMASI) notif_overheat = "Baterai terindikasi overheat";
    if (count_panel    >= MIN_KONFIRMASI) notif_panel    = "Cek cuaca, terindikasi penurunan kinerja panel surya";
    if (count_rul      >= MIN_KONFIRMASI) notif_rul      = "Segera lakukan maintenance baterai";
    if (count_flasher  >= MIN_KONFIRMASI) notif_flasher  = "APILL sedang dalam mode flashing";
} else {
    var msgTunggu = "Mengumpulkan sampel (" + jmlSampel + "/" + WIN_SIZE + ")";
    notif_overheat = msgTunggu;
    notif_panel    = msgTunggu;
    notif_rul      = msgTunggu;
    notif_flasher  = msgTunggu;
}

var statusBaterai = "NORMAL";
if (Vb <= 11.36 || soc <= 5) {
    statusBaterai = "DARURAT_PRE_CUTOFF";
} else if (Vb <= 11.5 || soc <= 15) {
    statusBaterai = "KRITIS";
} else if (Vb <= 11.8 || soc <= 30) {
    statusBaterai = "WASPADA";
}

var rawTele = {
    tegangan_baterai: r(Vb, 3),
    arus_baterai:     r(Ib, 4),
    tegangan_panel:   r(Vp, 3),
    arus_panel:       r(Ip, 3),
    suhu_baterai:     r(suhuBaterai, 1),
    suhu_panel_box:   r(suhuBox, 1),
    status_flasher:   stFlasher,
    soc:              r(soc, 1),
    soc_sumber:       String(sumberSoc),
    siklus:           r(k, 3),
    status_baterai:   String(statusBaterai),
    notif_overheat:   notif_overheat,
    notif_panel:      notif_panel,
    notif_rul:        notif_rul,
    notif_flasher:    notif_flasher,
    skor_validasi:    "Ovh:" + count_overheat + " Pnl:" + count_panel + " RUL:" + count_rul + " Fls:" + count_flasher + " (/" + WIN_SIZE + ")"
};

if (!isNaN(rFilt)) {
    rawTele.r_internal_ohm  = r(rFilt, 4);
    rawTele.r_internal_mohm = r(rFilt * 1000, 2);
}
if (soh !== null) rawTele.soh = r(soh, 1);
if (rul !== null) rawTele.rul_siklus = r(rul, 1);
rawTele.dbg_r_sumber = sumberR;
rawTele.dbg_r_ukur   = isNaN(rBaruUkur) ? -1 : r(rBaruUkur, 5);
rawTele.dbg_di       = r(Ib - iLalu, 4);
rawTele.dbg_dv       = r(Vb - vLalu, 4);
rawTele.dbg_dt_ms    = dt;

var state = {
    soc_terakhir: Number(soc),
    ts_terakhir: Number(ts),
    i_terakhir: Number(Ib),
    v_terakhir: Number(Vb),
    k_siklus: Number(k),
    ts_mulai_idle: Number(tsMulaiIdle),
    ts_mulai_full: Number(tsMulaiFull),
    reg_n: Number(nReg),
    reg_sk: Number(sK),
    reg_sy: Number(sY),
    reg_skk: Number(sKK),
    reg_sky: Number(sKY),
    reg_syy: Number(sYY),
    reg_k_terakhir: Number(kRegLalu),
    hist_ovh: JSON.stringify(hist_ovh),
    hist_pnl: JSON.stringify(hist_pnl),
    hist_rul: JSON.stringify(hist_rul),
    hist_fls: JSON.stringify(hist_fls)
};
if (!isNaN(rFilt)) state.r_terakhir = Number(rFilt);

var metaTele = JSON.parse(JSON.stringify(metadata));
var metaAttr = JSON.parse(JSON.stringify(metadata));

return [
    { msg: rawTele, metadata: metaTele, msgType: "POST_TELEMETRY_REQUEST" },
    { msg: state,   metadata: metaAttr, msgType: "POST_ATTRIBUTES_REQUEST" }
];
