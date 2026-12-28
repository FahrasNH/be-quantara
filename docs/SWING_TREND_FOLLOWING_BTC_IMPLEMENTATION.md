# Spesifikasi Implementasi Swing Trend Following BTC

**Versi dokumen:** 1.0
**Tanggal:** 28 Desember 2026
**Status:** Riset dan spesifikasi untuk simulasi
**Backend yang ditinjau:** `4f2632cdfe4ef6c5e1e9d5101bc50a9d133251ea`

> **Keputusan saat ini**
> Siapkan profil Swing BTC dengan TP 5% dari harga entry, stop loss dinamis berbasis ATR, dan filter regime harian `TRANSITION`. Aktifkan lewat feature flag khusus yang mati secara default. Hasilnya menarik untuk forward simulation, tetapi sampel kecil dan parameter filter ditemukan setelah beberapa pengujian. Profil ini belum lolos validasi untuk penggunaan live.

## Ringkasan

Dokumen ini menerjemahkan hasil backtest BTC menjadi spesifikasi pengembangan backend, kontrak data, acceptance criteria, dan langkah rollout. Tujuan target 5% adalah pergerakan harga BTC dari entry. Pertumbuhan saldo bergantung pada ukuran posisi dan biaya.

| Profil | Entry | Stop awal | Target harga | Risiko dasar | Tujuan |
|---|---|---|---|---:|---|
| `BTC_SWING_TP5_TRANSITION_V1` | Swing 4H | 2,5 × ATR 4H, dibatasi 1–5% dari entry | 5% dari entry | 0,35% sebelum penyesuaian regime | Kandidat riset utama |
| `BTC_SWING_TP8_ATR1_REFERENCE` | Swing 4H | 1 × ATR 4H | 8% dari entry | 0,35% | Pembanding potensi profit |
| Swing bawaan | Swing 4H | 1,5 × ATR 4H | 3 × ATR 4H | Konfigurasi bawaan proyek | Kontrol kompatibilitas |
| Acuan stop tetap | Swing 4H | 4% dari entry | 8% dari entry | 0,35% | Pembanding historis |

TP 8% dengan stop 1 ATR menghasilkan saldo historis lebih tinggi pada perbandingan target yang diuji. TP 5% dengan filter transisi dan stop berbatas menghasilkan drawdown lebih kecil dengan 22 transaksi per bursa pada periode bersama. **Profil utama di dokumen ini mengikuti sasaran TP harga 5% yang diminta.** Profil TP 8% tetap diperlukan sebagai pembanding.

## Hasil riset yang menjadi acuan

### Kinerja 10 tahun Bitstamp

Periode mencakup 27 Desember 2016 sampai 26 Desember 2026 UTC. Return adalah perubahan saldo simulasi kumulatif setelah biaya asumsi.

| Strategi | Trade | Win rate | Profit factor | Return | CAGR | Max DD |
|---|---:|---:|---:|---:|---:|---:|
| Swing bawaan, 1,5 ATR / TP 2R, ADX 20 | 172 | 41,86% | 1,29 | +10,87% | +1,04% | 4,43% |
| Stop 4% / TP 8%, ADX 20 | 135 | 46,67% | 1,62 | +16,83% | +1,57% | 2,54% |
| TP 5%, stop 1 ATR, ADX 25 | 153 | 37,25% | 1,41 | +15,44% | +1,45% | 5,34% |
| TP 5%, transisi, stop 2,5 ATR berbatas | 42 | 57,14% | 1,83 | +4,15% | +0,41% | 1,01% |
| TP 8%, stop 1 ATR, ADX 25 | 138 | 33,33% | 1,87 | +34,60% | +3,02% | 3,45% |

Binance BTCUSDT memiliki arsip yang lebih pendek. TP 5%, stop 1 ATR menghasilkan 88 trade, +4,14% return dan 3,67% DD. Profil TP 5% transisi dengan stop berbatas menghasilkan 31 trade, +2,99% dan 1,11% DD. Binance dimulai pada Agustus 2017 dan tidak menjadi sampel independen dari Bitstamp karena keduanya mengikuti BTC.

### Periode bersama 2021–2026

Uji dimulai tanpa posisi terbuka pada 1 Januari 2021. Semua return di tabel adalah saldo kumulatif per bursa.

| Profil | Bitstamp | Binance | Stres Bitstamp | Stres Binance |
|---|---:|---:|---:|---:|
| Swing bawaan | −2,34% | −1,20% | −3,91% | −2,73% |
| Stop 4% / TP 8% | +4,50% | +4,79% | +3,27% | +3,87% |
| TP 5%, stop 1 ATR | +0,65% | +3,35% | −0,44% | +2,30% |
| **TP 5%, transisi, stop 2,5 ATR berbatas** | **+1,87%** | **+2,37%** | **+1,61%** | **+2,13%** |
| TP 8%, stop 1 ATR | +5,86% | +8,18% | +4,59% | +6,83% |

Profil TP 5% transisi mencatat 22 trade per bursa, win rate 54,55% di Bitstamp dan 59,09% di Binance. Profit factor masing-masing 1,68 dan 1,96. Maximum DD 1,01% dan 1,11%. Median RR aktual 1:1,38 dan 1:1,34. Filter stop 5% aktif pada 6 dari 22 posisi Bitstamp dan 5 dari 22 posisi Binance.

### Temuan rezim pasar

Untuk stop 2,5 ATR tanpa batas dengan TP 5% dan ADX mingguan minimal 25, hasil periode bersama dibagi berdasarkan regime harian D−1.

| Regime harian | Bitstamp | Binance |
|---|---:|---:|
| Strong trend | −1,55R | −0,54R |
| Transition | +7,65R | +9,29R |

Temuan ini mendukung uji filter `TRANSITION`, tetapi tidak membuktikan keunggulan yang bertahan. Filter transition dipilih setelah melihat hasil dan seluruh variasi memakai periode historis yang sama.

### Batas keyakinan

- Hanya ada 22 transaksi profil utama per bursa pada periode 2021–2026.
- Sebanyak 17 sinyal terjadi pada waktu dan arah yang sama di dua bursa.
- Bootstrap blok kuartal 10.000 iterasi memberikan rentang 95% rata-rata R sekitar −0,16 sampai +0,77 di Bitstamp dan −0,03 sampai +0,78 di Binance.
- Setelah koreksi perkiraan untuk pemilihan di antara 81 variasi TP 5%, batas bawah rentang tetap negatif.
- Filter transition ditemukan setelah memeriksa periode uji. Periode tersebut tidak dapat disebut out of sample yang bersih.
- TP 8% stop 1 ATR menunjukkan profit lebih tinggi pada enam kombinasi target yang diuji. Di Bitstamp, menghapus tiga trade dengan persentase laba terbesar mengubah return uji dari +5,86% menjadi −1,13%.

Karena itu, keputusan engineering adalah mengaktifkan kandidat secara terbatas untuk backtest dan forward simulation. Angka historis bukan sasaran return dan bukan jaminan hasil.

## Spesifikasi aturan profil utama

### Identitas dan eligibility

| Field usulan | Nilai |
|---|---|
| `profileId` | `BTC_SWING_TP5_TRANSITION_V1` |
| `profileVersion` | `1` |
| `status` | `RESEARCH_ONLY` |
| `enabled` | `false` secara default |
| `strategyKey` | `TREND_FOLLOWING` |
| `tradeType` | `Swing` |
| `symbolAllowList` | BTCUSD dan BTCUSDT dalam format kanonik aplikasi |
| `entryTimeframe` | `4h` |
| `middleTimeframe` | `4h` |
| `trendTimeframe` | `1w` |
| `entryMode` | Entry langsung sesuai model uji, tanpa retest baru |
| `exitMode` untuk replay parity | TP penuh atau SL penuh pada level awal |

Tolak aktivasi jika simbol bukan BTC yang didukung, tipe bukan Swing, tipe lain ikut dipilih, profil dinonaktifkan, atau data wajib belum tersedia. Tanpa `profileId`, strategi mengikuti perilaku lama. Simpan allowlist mengikuti normalisasi simbol backend, bukan string mentah dari UI.

### Pemeriksaan sinyal

Evaluasi setiap syarat memakai candle yang sudah tutup. Jangan memakai nilai candle mingguan atau harian yang masih terbentuk.

| Lapisan | Syarat |
|---|---|
| Arah mingguan | Long saat EMA9 > EMA21 > EMA50 dan close mingguan terakhir > EMA21. Short memakai urutan terbalik dan close < EMA21. |
| Kekuatan mingguan | ADX(14) pada candle mingguan tertutup minimal 25. |
| Regime harian D−1 | `S = abs(EMA9 − EMA21) / ATR14`. Terima hanya `0,50 ≤ S < 0,80`. |
| Breakout Swing | Fresh breakout Donchian 20 pada candle 4H sesuai arah mingguan. Gunakan kanal candle tertutup sebelumnya agar tidak terjadi lookahead. |
| Volume | Volume entry memenuhi `minVolRatio` proyek. Nilai uji 1,0 × SMA20 volume. |
| Volatilitas | ATR14 4H / close × 100 minimal 0,8%. Nilai `atrMinMult: 0.8` di konfigurasi dihitung dalam persen. |
| Regime lain | Tolak `CHOP`, `STRONG_TREND`, `UNKNOWN`, data stale dan data pemanasan yang belum lengkap. |

Regime harian saat ini dihitung di `dailyRegimeGate.js` sebagai `abs(EMA9−EMA21) / ATR14`. Ambang `CHOP` berada di bawah 0,50 dan `STRONG_TREND` mulai dari 0,80. Profil utama hanya mengizinkan `TRANSITION`. Global `applyRegimeGate` meloloskan `UNKNOWN`, jadi pemeriksaan khusus profil harus fail closed. Jangan mengubah perilaku gate global untuk strategi lain.

Pada backtest, pemeriksaan Trend Following mingguan menerima indeks candle tertutup melalui pointer timeframe. Ada gate ADX awal yang melunakkan ambang mingguan ke 20, kemudian sinyal trend tetap menggunakan ambang override. Profil harus memastikan nilai efektif yang dipakai sinyal adalah minimal 25. Simpan satu hasil pemeriksaan ADX sebagai metadata supaya dua gate tidak menerapkan ambang berbeda tanpa terlihat.

`tfRequireStrongTrend` menolak semua regime selain `STRONG_TREND`. Profil ini memerlukan mode regime khusus. Pastikan opsi tersebut tidak ikut memblokir `TRANSITION` sebelum planner dijalankan.

### Entry, stop, target dan RR

Misalkan `E` adalah harga entry aktual, `A` adalah ATR14 pada candle 4H sinyal tertutup, dan `s = +1` untuk LONG atau `−1` untuk SHORT.

```text
minStop = 0.01 × E
maxStop = 0.05 × E
stopDistance = min(maxStop, max(minStop, 2.5 × A))
stopLoss = E − s × stopDistance
takeProfit = E + s × 0.05 × E
plannedRR = (0.05 × E) / stopDistance
```

Rasio RR di atas menunjukkan reward dibagi risk dan ditampilkan sebagai `1:R`. Dengan stop berbatas, RR teoritis sebelum precision exchange berada pada rentang 1:1 sampai 1:5. Simpan level mentah dan level yang sudah dibulatkan ke tick bursa. Hitung ulang jarak SL, RR dan risiko menggunakan level final. Tolak rencana bila pembulatan membuat level tidak valid atau melanggar batas risiko.

Contoh long dengan entry 100.000 dan ATR 4H 1.000.

```text
2,5 × ATR = 2.500
stopDistance = 2.500
SL = 97.500
TP = 105.000
plannedRR = 5.000 / 2.500 = 2,00
```

Contoh short memakai entry 100.000 dan jarak stop 2.500.

```text
SL = 102.500
TP = 95.000
plannedRR = 2,00
```

Jika `2,5 × ATR` kurang dari 1% entry, gunakan jarak 1%. Jika melampaui 5%, gunakan 5%. Pengaruh biaya, spread, slippage dan gap dapat membuat risiko terealisasi melebihi anggaran. `plannedRR` adalah rasio harga sebelum biaya. Catat juga `netExpectedRR` bila kalkulasi biaya menghasilkan nilai yang cukup andal.

### Penentuan risiko dan ukuran

Base risk profil dalam audit adalah 0,35% dari saldo sebelum entry. Regime transisi memakai multiplier 0,75 dari gate yang ada.

```text
baseRiskFraction = 0.0035
transitionMultiplier = 0.75
effectiveRiskFraction = 0.0035 × 0.75 = 0.002625
riskBudget = equity × effectiveRiskFraction
qtyByPriceRisk = riskBudget / stopDistance
```

Untuk saldo 1.000, anggaran risiko harga dasar transition adalah 2,625 unit kuotasi sebelum komisi dan slippage. Profil menghitung `effectiveRiskFraction` satu kali lalu memberikannya ke sizing. Jangan mengalikan 0,75 kembali di `BotEngine` setelah gate menerapkannya.

Di backtest `typeOverrides.Swing.riskPerTrade` adalah override absolut terhadap pembagian risk ladder. Setel ke 0,0035 untuk mereproduksi eksperimen. Jangan meletakkan 0,0035 hanya di cap global karena risk ladder dapat membaginya menurut bobot Scalping, Intraday dan Swing. Simpan `baseRiskFraction`, regime multiplier dan `effectiveRiskFraction` pada trade record.

Sebelum pengiriman order, gunakan `qtyByPriceRisk`, lalu terapkan batas saldo, eksposur, margin, batas akun, minimum notional dan aturan kuantitas bursa. Floor kuantitas ke `stepSize`, kemudian hitung ulang risiko setelah pembulatan. Bila `minQty` membuat risiko melebihi anggaran profil, lewati trade. Profil tidak boleh menaikkan order kecil ke minimum bursa tanpa validasi ulang risiko.

### Order, fill dan pengelolaan posisi

Model replay memakai entry pada harga close sinyal 4H, posisi tunggal, penilaian exit mulai candle berikutnya, dan SL didahulukan bila SL serta TP tersentuh dalam candle yang sama. Pertahankan guard riset yang sama, yaitu maksimum empat entry sehari, tiga kerugian beruntun sebelum cooldown lima menit, dan batas rugi harian 6%. Ini adalah konvensi historis, bukan simulasi tick.

Dalam live atau dry run, gunakan harga fill rata-rata aktual untuk menghitung level TP dan SL awal. Gunakan ATR snapshot dari candle sinyal tertutup. Catat harga close sinyal sebagai `referenceEntry`, lalu harga terisi sebagai `entryPrice`. Periksa kembali jumlah terisi, precision tick, biaya, batas risiko dan status perlindungan sebelum menandai posisi siap.

Trailing Stop dan Partial TP tetap dikelola oleh fitur posisi yang sudah ada. Planner profil hanya mengeluarkan level SL dan TP awal beserta metadata. Tidak boleh ada mesin trailing atau partial exit kedua di profil. Hasil audit di dokumen ini memakai exit penuh di target atau stop. Jika fitur manajemen posisi yang ada mengubah stop atau mengurangi ukuran, tandai hasil sebagai mode terpisah karena hasilnya tidak lagi identik dengan audit.

Hindari menetapkan `tpMode: fixed/full` secara diam-diam pada live jika konfigurasi akun memakai pengelola yang ada. Simpan `managementMode` aktual pada setiap backtest dan trade. Kegagalan memasang perlindungan setelah fill mengikuti fail-safe BotEngine yang sudah ada.

## Pemetaan kode yang disarankan

Backend ditinjau pada commit yang tercantum di kepala dokumen.

| Lokasi | Peran dalam implementasi |
|---|---|
| `src/config/strategyResearchConfig.js` | Pastikan mapping Swing `4h / 4h / 1w` tetap konsisten. |
| `src/config/strategyDefaults.js` | Pertahankan konfigurasi Swing bawaan dan tambahkan referensi profil secara opt-in. Jangan mengganti default global. |
| `src/core/signal-engine/dailyRegimeGate.js` | Gunakan kalkulasi regime yang sama. Implementasikan eligibility khusus profil pada adapter/planner supaya `UNKNOWN` ditolak tanpa mengubah gate strategi lain. |
| `src/core/strategy-engine/ts/trendFollowingEntry.js` | Pertahankan evaluasi arah, ADX dan sinyal breakout. Pastikan input profil berasal dari candle tertutup. |
| `src/core/strategy-engine/ts/trendFollowingMtf.js` | Pertahankan pemetaan candle lengkap dan indeks terakhir yang causal. Swing memakai middle timeframe 4H sesuai konfigurasi riset. |
| `src/core/strategy-engine/implementations/TrendFollowingStrategy.js` | Saat ini `calculateRiskConfig` mengeluarkan SL/TP ATR tetap. Tambahkan adapter atau planner per profil, tanpa mengganti perhitungan default untuk jalur lama. |
| `src/modules/backtest/services/RealStrategyBacktestService.js` | Panggil planner setelah sinyal lolos regime dan sebelum fee gate, pending order atau sizing. Sertakan metadata profil dan model exit pada hasil. |
| `src/modules/trading/application/BotEngine.js` | Hubungkan profil khusus Swing, pass risiko efektif satu kali, dan gunakan pengelolaan posisi yang telah tersedia. Periksa `_resolveTrendFollowingLeg`, `_handleSignal` dan alur pending Trend Following. |
| `src/core/risk-engine/typeRiskLadder.js` | Hormati override absolut `typeOverrides.Swing.riskPerTrade` dan hindari scaling dua kali. |
| `prisma/schema.prisma` dan hasil backtest | Simpan metadata profil dengan cara aditif, idealnya dalam metadata JSON yang kompatibel atau kolom opsional. Tidak perlu migrasi yang mengubah data lama. |
| `src/modules/backtest/services/BacktestCsvService.js` dan ekspor trade | Tambahkan kolom baru di akhir, pertahankan urutan kolom lama. |
| `docs/TS_TF.md` | Perbarui dokumentasi kondisi aktual setelah perubahan lolos validasi. File ini mencatat perilaku yang berjalan. |

### API internal planner yang diusulkan

```ts
type SwingProfilePlanInput = {
  profileId: string;
  profileVersion: number;
  symbol: string;
  tradeType: "Swing";
  side: "LONG" | "SHORT";
  signalAt: number;
  signalClose: number;
  entryPrice: number;
  atr4h: number;
  weeklyAdx: number;
  weeklyClose: number;
  weeklyEma9: number;
  weeklyEma21: number;
  weeklyEma50: number;
  dailyStrengthD1: number | null;
  equity: number;
  effectiveRiskFraction: number;
  contract: ContractRules;
};

type SwingProfilePlanResult =
  | { status: "REJECTED"; reasonCode: string; profileId: string; profileVersion: number }
  | {
      status: "READY";
      profileId: string;
      profileVersion: number;
      side: "LONG" | "SHORT";
      referenceEntry: number;
      entryPrice: number;
      atr4h: number;
      dailyStrengthD1: number;
      weeklyAdx: number;
      stopDistance: number;
      initialStopLoss: number;
      initialTakeProfit: number;
      plannedRR: number;
      effectiveRiskFraction: number;
      riskBudget: number;
      quantity: number;
      expectedFees: number;
    };
```

Planner harus pure dan deterministik. Semua nilai yang dipakai untuk keputusan diambil dari input. Planner tidak mengambil harga pasar, tidak membaca state global dan tidak mengirim order. Adapter backtest dan live membangun snapshot serta menerapkan hasilnya.

Sediakan reason code yang terukur, sekurangnya `PROFILE_DISABLED`, `PROFILE_SYMBOL_UNSUPPORTED`, `PROFILE_TRADE_TYPE_CONFLICT`, `PROFILE_STALE_DATA`, `PROFILE_WARMUP`, `PROFILE_WEEKLY_TREND_MISMATCH`, `PROFILE_WEEKLY_ADX_LOW`, `PROFILE_REGIME_UNKNOWN`, `PROFILE_REGIME_NOT_TRANSITION`, `PROFILE_INVALID_ATR`, `PROFILE_INVALID_LEVELS`, `PROFILE_FEE_EDGE`, `PROFILE_POSITION_ALREADY_OPEN`, `PROFILE_BELOW_MINIMUM_SIZE` dan `PROFILE_RISK_LIMIT`.

## Tahapan pengembangan

### Tahap 0 · Kunci konfigurasi replay

Buat manifest riset yang memuat versi backend, hash input candle, rentang waktu, sumber biaya, simbol, tipe Swing, feature flags, parameter profil dan mode pengelolaan posisi.

Konfigurasi audit yang direproduksi adalah:

```json
{
  "strategyKey": "TREND_FOLLOWING",
  "tradeType": "Swing",
  "symbol": "BTCUSDT",
  "selectedComponents": ["TREND_FOLLOWING"],
  "tpMode": "fixed",
  "pairSlMultiplier": 1,
  "minEdgeFeeMultiple": 0,
  "simulateFunding": false,
  "typeOverrides": {
    "Swing": {
      "riskPerTrade": 0.0035,
      "adxMinStrength": 25,
      "retestEntryEnabled": false,
      "makerEntry": false
    }
  }
}
```

Untuk profil utama, gunakan filter regime `TRANSITION`, stop `2.5 ATR` dengan cap `1–5%`, TP `5%`, biaya dasar, dan entry model yang sama dengan arsip audit. Jangan mengubah nilai global saat menjalankan eksperimen profil.

### Tahap 1 · Planner murni dan profil opt-in

Tambahkan katalog profil terpisah. Validasi rentang ATR, risiko, batas stop, simbol, timeframe, regime, versi schema dan mode exit. Feature flag nonaktif setelah deployment. Konfigurasi tanpa profil harus menghasilkan jalur lama yang sama.

### Tahap 2 · Backtest server parity

Integrasikan planner hanya pada leg Swing Trend Following dengan `profileId` eksplisit. Rekam semua rejection reason dan nilai plan. Jalankan baseline, `BTC_SWING_TP5_TRANSITION_V1`, `BTC_SWING_TP8_ATR1_REFERENCE`, dan acuan SL 4% / TP 8% pada input candle dan biaya yang sama. Bedakan mode exit penuh dari mode yang memakai fitur trailing atau partial yang sudah tersedia.

### Tahap 3 · Integrasi dry run dan keselamatan order

Pastikan BotEngine menggunakan snapshot candle tertutup dan `entryPrice` aktual. Terapkan aturan quantization, min notional, max risk, margin, duplicate intent dan idempotency yang sudah digunakan platform. Uji restart saat ada pending order dan saat proteksi stop/TP sedang direkonsiliasi. Profil baru tetap nonaktif untuk live.

### Tahap 4 · Forward simulation

Kunci versi parameter sebelum mulai. Jalankan catatan profil dan pembanding dengan biaya, funding dan fill kontrak yang benar-benar dipakai. Catat waktu keputusan, quote, order, partial fill, average fill, stop/TP aktual, funding, biaya dan slippage. Tetapkan tanggal evaluasi dan kriteria statistik sebelum periode dimulai. Hasil 22 trade historis per bursa belum cukup untuk mengubah profil menjadi live eligible.

## Acceptance criteria

### Planner dan regime

- Rumus long dan short simetris. Sebelum rounding, target mentah adalah tepat 5% dari `entryPrice`. Level final dan RR dihitung ulang sesudah precision exchange diterapkan.
- Stop selalu berada di sisi rugi yang benar, berjarak sekurangnya 1% dan setinggi-tingginya 5% dari entry sebelum rounding. Jarak final dan RR dihitung ulang setelah rounding.
- Kasus `entry=100000`, `ATR=1000` menghasilkan SL long 97.500, TP long 105.000 dan RR 2,00. Kasus short menghasilkan SL 102.500 dan TP 95.000.
- Jika `2,5 × ATR < 1% entry`, stop memakai 1% dan RR teoritis 5. Jika `2,5 × ATR > 5% entry`, stop memakai 5% dan RR teoritis 1.
- Regime strength 0,50 diterima dan 0,80 ditolak untuk profil transition. Nilai di bawah 0,50, regime unknown, data stale, missing ATR dan indikator mingguan yang belum tertutup ditolak.
- ADX mingguan efektif minimal 25. Sinyal tidak memakai close atau EMA minggu berjalan.
- Risiko dasar profil 0,0035 diterapkan sebagai override absolut Swing. Multiplier transition 0,75 diterapkan sekali sehingga hasilnya 0,002625.

### Backtest dan kompatibilitas

- Tanpa profil atau dengan feature flag mati, waktu, arah, entry, stop, target, jumlah trade dan return jalur lama tidak berubah pada fixture baseline.
- Profil hanya diproses untuk `TREND_FOLLOWING`, `Swing`, BTCUSD/BTCUSDT yang diizinkan, dan satu leg aktif.
- Saat memakai hash candle dan revisi backend dari laporan, profil utama harus mereproduksi 22 trade di setiap bursa dan urutan entry/exit yang sama. Return referensi periode test adalah +1,87% Bitstamp dan +2,37% Binance sebelum stres, serta +1,61% dan +2,13% pada stres. Batas deviasi agregat maksimum 0,05 percentage point. Perbedaan rounding harus dijelaskan melalui precision, library atau versi execution model.
- Uji stres memakai komisi dan slippage 1,5 kali, entry berikutnya bergeser merugikan 0,02%, gap stop dan beban 0,01% pada batas 8 jam. Ini skenario tambahan, bukan perkiraan funding historis.
- Pencatatan laporan mencakup `profileId`, `profileVersion`, regime D−1, weekly ADX, ATR 4H, entry referensi, entry fill, SL dan TP awal, RR rencana, risiko efektif, quantity, ukuran setelah rounding, fee, slippage, funding, exit mode dan reason code.
- Posisi dengan langkah quantity yang membuat risiko di atas cap ditolak. Tidak ada kenaikan minQty otomatis tanpa hitung risiko ulang.
- Pengelolaan trailing dan partial memakai satu pemilik posisi. Profil tidak membuka jalur exit kedua.

### Kasus unit yang perlu disiapkan

1. LONG dan SHORT dengan entry, ATR, weekly values dan risk yang valid.
2. Jarak SL tepat pada batas minimum, tepat di tengah, dan tepat pada batas maksimum.
3. Weekly bar yang belum selesai dan Daily regime yang belum valid.
4. Boundary nilai transition 0,50 dan 0,80.
5. ATR nol, NaN, negatif, harga entry tidak valid dan volume nol.
6. Quantity yang di-round ke bawah, di bawah minQty, dan minQty yang melampaui batas risiko.
7. Fee dan slippage membuat edge tidak memenuhi fee gate.
8. Candle yang menyentuh SL dan TP pada bar yang sama. Replay historical memakai precedence SL.
9. Candle gap melewati stop dan fill parsial pada exchange.
10. Retry order, restart bot, duplicate signal dan rekonsiliasi proteksi.
11. Snapshot `profileId` dan hash konfigurasi pada trade export.
12. Regresi Scalping, Intraday, Swing bawaan dan strategi non Trend Following.

## Logging dan observability

Pada setiap keputusan, simpan event terstruktur dengan `runId`, `botId`, `exchange`, `symbol`, `strategyKey`, `tradeType`, `profileId`, versi, `signalAt`, `decisionAt` dan reason code. Event entry plan memuat nilai indikator yang sudah dinormalisasi, regime, jarak stop, target, RR, risk budget dan quantity final.

Pantau metrik agregat berikut untuk setiap versi profil.

| Metrik | Cara penggunaan |
|---|---|
| Signal passed / rejected per reason | Temukan gate yang mematikan entry atau data tidak lengkap |
| Planned versus realized RR | Pisahkan rencana harga dengan biaya dan fill aktual |
| Initial risk versus realized loss | Audit sizing, gap, komisi, slippage dan kesalahan proteksi |
| Target hit / stop hit / manager exit | Bandingkan model full exit dengan pengelolaan posisi yang ada |
| Funding dan fee per notional | Ukur dampak biaya kontrak aktual |
| Duration, max adverse excursion, max favorable excursion | Evaluasi waktu menahan modal dan jalan harga selama posisi |
| Rejected minimum quantity | Ukur kendala exchange tanpa menambah lot secara diam-diam |

Jangan hanya mencatat `plannedRR`. Hitung `realizedR` dari net PnL dibagi anggaran risiko yang dicatat pada entry. Simpan nilai sebelum biaya dan sesudah biaya secara terpisah.

## Batasan simulasi dan perlakuan fitur yang sudah ada

- Data Bitstamp BTC/USD satu menit terverifikasi dan digunakan untuk mark-to-market. Data Binance BTCUSDT memberi pengecekan lintas venue, dengan candle 4H hilang di sejumlah waktu.
- Simulasi menggunakan harga spot sebagai proksi long dan short. Basis perpetual, funding historis, borrow, liquidation, spread dan antrean tidak direkonstruksi.
- Model dasar memakai komisi taker 0,04% per sisi dan slippage keluar 0,05%. Uji stres menambah biaya. Biaya exchange dan slippage live harus dicatat dari fill aktual.
- Entry audit menggunakan close candle sinyal. Live menggunakan fill aktual. Perbedaan ini perlu dinilai pada forward simulation.
- Aturan awal risiko harga 0,35% tidak memasukkan biaya, gap dan rounding. All-in loss dapat melewati risiko nominal.
- Audit memakai single-position mode dan target/stop penuh. Konfigurasi global trailing stop, partial TP atau max hold dapat mengubah hasil. Simpan mode yang berjalan dan jangan klaim parity bila berbeda.
- Pasangan data BTC/USD dan BTCUSDT bukan dua eksperimen independen. Periode Binance juga lebih pendek.
- Backtest yang mencoba banyak variasi berisiko memilih aturan yang kebetulan cocok dengan data lama. Profile transition dan cap stop tetap memerlukan validasi prospektif.

## Rollout checklist

- [ ] Profil ada di katalog dengan `enabled=false` dan status `RESEARCH_ONLY`.
- [ ] Jalur tanpa profil tetap kompatibel.
- [ ] Planner murni menghasilkan level dan RR yang konsisten untuk long dan short.
- [ ] Daily regime memakai D−1 dan menolak `UNKNOWN` khusus untuk profil ini.
- [ ] ADX mingguan dan arah memakai candle yang sudah tutup.
- [ ] Risk ladder tidak membagi ulang override absolut atau menerapkan multiplier regime dua kali.
- [ ] Tick, step, min notional, margin dan max risk dinilai dengan metadata exchange.
- [ ] Backtest mengulang control dan target dengan manifest yang sama.
- [ ] BotEngine memasang proteksi berbasis fill aktual melalui position manager yang ada.
- [ ] Hasil mode trailing/partial dicatat terpisah dari parity audit full exit.
- [ ] Log profil, keputusan, biaya dan alasan penolakan tersedia di riwayat/export.
- [ ] Forward simulation berjalan sebelum keputusan live eligibility.

## Berkas riset dan sumber

Audit pendukung yang merangkum analisis, transaction ledger, bootstrap, target sensitivity, input H4 Bitstamp, prototipe dan pemeriksaan parity adalah `Quantara_BTC_Swing_TP5_Audit.zip`. Ringkasan grafik dan keputusan adalah `Quantara_BTC_Swing_TP5.pdf`. Di dalam paket, gunakan `results/summary.csv`, `results/targets.csv`, `results/ledger.csv`, `results/targets_ledger.csv`, `results/bootstrap.csv` dan README untuk definisi kolom.

- [Bitstamp BTCUSD minute data](https://github.com/ff137/bitstamp-btcusd-minute-data)
- [Bitcoin Historical Data / Bitstamp](https://www.kaggle.com/datasets/mczielinski/bitcoin-historical-data)
- [Binance Public Data](https://github.com/binance/binance-public-data)
- [Bailey dkk., Backtest overfitting in financial markets](https://escholarship.org/content/qt4hn4t174/qt4hn4t174_noSplash_2bb6c5b6dbbb66bcadbc3d0a05e3af6b.pdf)
