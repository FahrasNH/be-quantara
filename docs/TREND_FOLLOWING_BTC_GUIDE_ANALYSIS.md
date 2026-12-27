# Analisis Panduan Implementasi Trend Following BTC

**Dokumen analisis (read-only) · 27 Desember 2026**

- Sumber analisis: `Quantara_Panduan_Implementasi_Trend_Following_BTC.md` (843 baris, spesifikasi v1.1).
- Backend: `be-bot-trading` @ `edbacde` (16 commit di depan revisi acuan panduan `733ccf29ebace78e0a9b8828fa6c9c0efea9432b`).
- Frontend: `fe-bot-trading` @ `941eff3` (10 commit di depan revisi acuan panduan `cb40396`).
- Tidak ada kode produksi yang diubah. Dokumen ini hanya memetakan isi panduan ke kode aktual, menemukan gap, dan mengusulkan rencana implementasi.

---

## 1. Ringkasan eksekutif

1. **Fondasi sinyal sudah ada dan cocok dengan deskripsi panduan.** `evaluateTrendFollowingEntry`, `buildTrendFollowingMtfContext`, `dailyRegimeGate`, `typeRiskLadder`, retest order di backtest (`pendingOrder`) dan bot (`_queueTrendFollowingRetest` / `_processTrendFollowingPending`) sudah berperilaku sesuai sebagian besar aturan reproduksi (`audit_v1`).
2. **Tidak ada satu pun fitur baru yang diusulkan panduan yang sudah ada di kode**: tidak ada `tfProfile`, katalog profil BTC, `tfMarketContext.js`, `tfTradePlan.js`, `tfPositionSize.js`, `scripts/research/tf-btc-replay.js`, model `paper_v1`, kode error `PROFILE_DISABLED` / `PROFILE_CONFLICT`, maupun kolom profil/versi di CSV/DB.
3. **Mesin saat ini hanya mendukung geometri SL/TP ATR dari harga close sinyal** (`TrendFollowingStrategy.calculateRiskConfig`). Stop persentase (`stop5`), pivot, target berbasis level 4h, target momentum, dan perhitungan rencana setelah harga retest diketahui **belum ada**.
4. **Ada dua gap paritas live ↔ backtest yang nyata** (dikonfirmasi panduan §14 dan kode): (a) BotEngine tidak mengisi `emaFastHTF/emaMidHTF/emaSlowHTF/adxHTF` sehingga evaluator live jatuh ke EMA entry-TF dan ADX `null` (fail-open); (b) `_handleSignal` memakai `riskPerTrade` induk (0,05), bukan pembagian risiko per tipe (`applyLegRiskShare` hanya dipakai jalur multi-AF).
5. **Model eksekusi dan pengukuran belum setara target panduan**: DD hanya dihitung dari equity trade tertutup (bukan mark-to-market per bar), `pendingOrder` bot menahan slot sementara backtest mengganti pending, tidak ada rekonsiliasi fill parsial / restart, dan job backtest disimpan in-memory (`jobStore = new Map()`).
6. **Alat reproduksi belum dapat dijalankan di mesin ini** karena paket audit eksternal (`Quantara_BTC_Audit.zip`, `Quantara_BTC_ATR_RR_Audit.zip`, `backtest.cjs`, `extract.py`, `analyse.py`, `prepare.py`, `verify.py`) tidak ada di workspace. Hash acuan `RealStrategyBacktestService.js` (`0499236…`) cocok dengan `git show 733ccf29:…`, sedangkan file lokal sudah berubah (`823e760…`), sehingga `extract.py` memang akan menolak salinan lokal.
7. **Hitungan §3.2, §6.4, dan §7.4 panduan konsisten secara aritmetika** (diperiksa ulang manual). Klaim §11.1 tentang hasil tes juga cocok dengan eksekusi lokal: 10 tes, 24 tes, defaults lulus, 7 tes.
8. **Satu bug laten di skrip riset repo**: `scripts/trend-following-10y-backtest.js:592,613` memanggil `lagDailyCandles(daily)` padahal engine sudah memetakan tanggal D ke indeks D−1 (`RealStrategyBacktestService.js:1572-1575`), sehingga run skrip ini memakai D−2 (double lag). Ini persis yang diperingatkan panduan §3.3.
9. Prioritas aman berikutnya: (1) amankan paket audit + fixture, (2) bangun modul murni `tfMarketContext`/`tfTradePlan` + harness replay di balik flag, (3) perbaiki konteks live (HTF EMA/ADX, jumlah candle) dan kunci breakout berbasis waktu, (4) integrasikan profil, (5) baru API/UI, validasi, observasi.

---

## 2. Ringkasan isi panduan per bagian

### Mulai di sini & ruang lingkup (baris 7–33)
- Tiga tipe trading (Scalping, Intraday, Swing) tetap ada; pengembangan BTC tahap ini hanya untuk **Intraday** (sinyal 15m). Tipe menentukan timeframe sinyal; profil risiko menentukan filter, stop awal, dan target.
- Trailing Stop dan Partial TP tetap dikelola fitur yang sudah ada, di luar lingkup.
- Tujuan pertama: reproduksi transaksi acuan (waktu, arah, harga, laba). Tujuan kedua: ukur apakah perubahan filter/stop/target menaikkan hasil neto per unit risiko dan menurunkan DD.
- Tugas pertama: reproduksi 170 trade `acuan` dan 143 trade `rr5` di Binance lewat §3. Definisi: **acuan audit** = simulasi historis Intraday risiko 0,35%/trade; **reproduksi** = aturan lama persis; **simulasi realistis** = batas order/biaya/eksekusi lebih ketat; **usulan** = belum diuji.

### §1 Keputusan dan bukti (34–80)
- Enam profil usulan (ID → nama CSV → perubahan):
  | ID | CSV | Perubahan | Keputusan |
  |---|---|---|---|
  | `BTC_ATR_2R` | `acuan` | Stop 1,5 ATR 15m, TP 2R, filter D1 kuat | Kontrol regresi |
  | `BTC_PCT5_2R` | `stop5` | Stop 5% dari limit retest, TP 10% | Prioritas uji DD & biaya tahan posisi |
  | `BTC_ATR_5R` | `rr5` | Stop 1,5 ATR 15m, TP 7,5 ATR | Pembanding tren panjang |
  | `BTC_ALIGN90_2R` | `searah90` | D1 kuat + momentum 90 hari ≥20% searah posisi | Uji filter terpisah |
  | `BTC_LEVELS` | `rrRuang` | Target terbesar yang muat sebelum level 4h | Diagnostik |
  | `BTC_PIVOT_2R` | `stopPivot` | Stop lewat pivot 15m + jarak min 1,5 ATR | Diagnostik |
- Semua profil dan 27 skenario memakai `tradeType = Intraday`.
- Metrik acuan: modal 1.000/seri, R = 0,35% ekuitas sebelum biaya, return kumulatif setelah komisi & slippage, DD termasuk posisi terbuka.
- Tabel hasil yang harus direproduksi (Bitstamp 2016-12-27..2026-12-26; Binance 2017-08-17..2026-10-01):
  - Bitstamp: `acuan` 191/+17,12%/DD 8,68%/PF 1,370/WR 43,98%/R +0,241; `stop5` 108/+11,40%/2,82%/1,504/43,52%/+0,290; `rr5` 163/+20,80%/9,43%/1,391/23,93%/+0,343; `searah90` 129/+15,26%/4,88%/1,526/46,51%/+0,319; `rrRuang` 177/+15,29%/6,81%/1,366/45,20%/+0,234; `stopPivot` 148/+3,68%/7,73%/1,106/37,16%/+0,074.
  - Binance: `acuan` 170/+6,03%/5,02%/1,147/39,41%/+0,102; `stop5` 94/+11,12%/2,50%/1,575/44,68%/+0,325; `rr5` 143/+10,33%/6,87%/1,229/21,68%/+0,207; `searah90` 113/+5,63%/3,70%/1,214/40,71%/+0,142; `rrRuang` 153/+0,93%/5,71%/1,025/38,56%/+0,021; `stopPivot` 125/+3,65%/7,61%/1,126/37,60%/+0,086.
- Keterbatasan: simulasi long+short dari data spot, asumsi limit terisi, tanpa funding/pinjam/likuidasi nyata; kedua bursa berkorelasi, bukan uji independen.
- Cara membaca: acuan bergantung periode awal (Bitstamp s.d. 2020 +16,94%, 2021+ hanya +0,16%); `stop5` menurunkan DD tapi rata-rata durasi naik 2,54→65,15 jam (Bitstamp) dan 2,64→73,28 jam (Binance), posisi terpanjang ~22 hari, CAGR ~1,09–1,16%; `rr5` memperpanjang rentetan rugi (Binance 15 rugi beruntun melintasi hari); RR dinamis jarang mencapai target tinggi (Bitstamp 142/177 dan Binance 122/153 memilih 2R; tidak ada yang 4,5R); menumpuk filter (stop5 + tren20 absolut) menurunkan hasil (+3,71%/+5,27%).
- Keyakinan reproduksi tinggi, keyakinan keunggulan ke depan rendah (CI bootstrap 95% selisih R `stop5` vs `acuan` mencakup nol; 27 skenario dieksplorasi pada data yang sama).

### §2 Peta kode (82–113)
- Acuan backend `733ccf29…`, frontend `cb40396`.
- Daftar berkas backend yang disentuh: `docs/TS_TF.md`; `strategyKeyNormalizer.js` + `strategyDefaults.js` + `strategyResearchConfig.js`; `TrendSurgeUmbrella.js`; `trendFollowingEntry.js` + `trendFollowingMtf.js`; `TrendFollowingStrategy.js`; `indicators.js` + `dailyRegimeGate.js`; `typeRiskLadder.js` + `entryRiskGates.js`; `RealStrategyBacktestService.js`; `routes/backtest.js` + `runBacktestJob.js`; `BotEngine.js`; `AccountCoordinator.js` + `liveTradeTypeGate.js`; `BacktestCsvService.js` + `tradeExportCsv.js`.
- Lima modul baru usulan: `src/config/trendFollowingBtcProfiles.js` (`resolveTfProfile`), `src/core/strategy-engine/ts/tfMarketContext.js` (`buildTfSnapshot`), `src/core/strategy-engine/ts/tfTradePlan.js` (`buildTfPlan`), `src/core/risk-engine/tfPositionSize.js` (`sizeTfPlan`), `scripts/research/tf-btc-replay.js`.
- Prinsip arsitektur: aturan harga/risiko = fungsi murni; adapter backtest/bot menerjemahkan hasil ke event; hanya adapter eksekusi yang bicara dengan bursa; state dipisah per `runId / botId / exchange / symbol / tradeType / profileVersion`.

### §3 Reproduksi (115–237)
- §3.1: Node 25.8.1 + Python 3.14.3 + NumPy/pandas; ekstrak dua ZIP (54 kombinasi bursa×aturan, 7.545 baris transaksi, 8 pembanding mesin) dan jalankan `verify.py`. Salinan acuan terisolasi via `git archive 733ccf29` + symlink `node_modules` & `backtest-reports`; hash SHA-256 acuan `RealStrategyBacktestService.js` = `04992365…23082`.
- §3.2: dua kontrol langsung via `backtest.cjs` dengan `PARAMS={"pairSlMultiplier":1,"tpMode":"fixed","typeOverrides":{"Intraday":{"riskPerTrade":0.0035,"slAtrMult":1.5,"tpAtrMult":3|7.5}}}` dari cache `BTCUSDT_{15m,4h,1d}.json` (319.390 / 19.980 / 3.333 candle), `LAG=0`. Verifikasi baris-demi-baris terhadap CSV referensi: `acuan` 170 trade, neto 60,289300 USDT, saldo 1.060,289300; `rr5` 143 trade, neto 103,319158, saldo 1.103,319158.
- §3.3: jalankan ulang seluruh riset (`prepare.py`, `analyse.py`, `extract.py`, `native_check.py`); peringatan jangan menyalakan `lagDailyCandles` pada jalur yang sudah D→D−1; izinkan pemanasan Bitstamp sejak 2015 tanpa order sebelum periode uji.

### §4 Waktu dan sinyal (239–270)
- §4.1 Waktu keputusan: `t` = open candle 15m, `decisionAt = t + 900000`; `signalUTC` di CSV = `t`. Aturan per sumber: 15m sampai candle sinyal tutup; 1h bucket terakhir yang sudah tutup (`indexByEntry[i]`); 4h EMA/ADX = `htfPtr[i] − 1` (candle 4h sebelum yang terbentuk); 4h pivot/ATR alternatif = indeks terakhir dengan `openTime + 4h ≤ decisionAt`; D1 = tanggal UTC dari `t` lalu D−1 sekali. Simpan terpisah `trend4hClosedAt` dan `level4hClosedAt`.
- §4.2 Persyaratan data: sort/unik/validasi OHLCV, satuan detik vs milidetik, candle belum tutup tidak boleh lolos; mode reproduksi mengikuti gap sumber (Bitstamp 5.258.880 menit penilaian, 152.377 menit datar volume nol); mode ketat menolak seri tidak lengkap/nonfinite/ATR≤0/volume nol/candle terlambat/data sintetis/bucket 1h tidak lengkap; warmup minimum 50 candle 4h tertutup (EMA50), 22 candle 1h (2 kanal Donchian), 20 candle 15m (volume), riwayat D1; profil level butuh 120 candle 4h tertutup.
- §4.3 Aturan entry: (1) 4h `EMA9>EMA21>EMA50` & `close>EMA21` (short dibalik) + `ADX(14) ≥ 35`; (2) 1h Donchian 20 breakout close (`close[k]>U[k]` dan `close[k−1]≤U[k−1]`); (3) 15m volume ≥ 1,0×SMA20(volume), gate volatilitas Intraday `0,4 ≤ 100×ATR14/close ≤ 8` (`atrMinMult=0.4` berarti 0,4%), `tfRequireFreshBreakout=true`, `tfMinBreakoutBodyAtr=0`, dua lapisan timeframe aktif; (4) kunci konsumsi breakout per breakout 1h, **pakai kunci stabil berbasis waktu buka 1h + arah**; (5) cek D1/risiko/ATR/biaya sebelum order; tanpa RSI/MACD/retest EMA baru; (6) limit = `close15m − s×0,5×ATR15m`; SL/TP dibentuk dari limit.

### §5 Regime (271–299)
- §5.1: `strength = |EMA9_D1[D−1] − EMA21_D1[D−1]| / ATR14_D1[D−1]`; `momentum90 = close_D1[D−1]/close_D1[D−91] − 1`; `aligned90 = s × momentum90`. Keadaan: `UNKNOWN` (tolak + catat sumber hilang), `CHOP` (<0,5 tolak), `TRANSITION` (0,5–0,8 tolak di profil utama), `STRONG_TREND` (≥0,8 lanjut). `BTC_ALIGN90_2R`: long hanya bila momentum90 ≥ +0,20, short hanya ≤ −0,20. Profil `tren20` memakai nilai absolut.
- §5.2 perilaku yang dijaga: `applyRegimeGate` bisa mengizinkan `UNKNOWN`; syarat `tfRequireStrongTrend && dailyTrendCache` bisa terlewati bila cache kosong; profil ketat harus cek D−1, indikator valid, status cache. Momentum butuh 91 penutupan harian (jika kurang → `MOMENTUM_NOT_READY`; 5 trade acuan Binance terdampak; bandingkan dengan `cukup90`). Kontrol `tanpaD1` menonaktifkan dua pembatas D1 dan menahan risiko 0,35%; `transisiBoleh` menjaga risiko tetap. Keputusan regime harus dibuat sebelum order retest diajukan (studi lama 139 trade/+17,06% vs kontrol benar 136 trade/+14,68%). Jangan hitung ulang momentum untuk pending di mode reproduksi.

### §6 Harga dan RR (300–368)
- Rumus: `TR[t]`, `ATR14[t] = (13·ATR14[t−1] + TR[t])/14` (seed SMA14, bar pertama `high−low`), `SL = E − s·d`, `TP = E + s·m·d`. Semua stop ditetapkan sebelum fill.
- §6.1 Stop: ATR Intraday `1,5×A`; persen tetap `E×p` (p=0,05; sensitivitas 0,04/0,06); ATR lambat `1,5×ATR14_4h` atau `1×ATR14_D1`; Pivot+ATR `max(1,5×A, s×(E−pivot) + 0,25×A)`. Aturan pivot audit: 20 candle 15m untuk stop, 120 candle 4h untuk target; scan `i−2` mundur sampai `i−n+3`; butuh 2 kiri dan ≥2 kanan yang sudah tutup; pakai pivot valid terbaru; fallback `1,5×A`; simpan `pivotAt`, `confirmedAt`, harga, alasan fallback; data kurang → hentikan sinyal.
- §6.2 Target: tetap (m = 1, 2, 3,5, 4,5, 5 → TP mult 1,5/3/5,25/6,75/7,5 ATR untuk stop 1,5 ATR); level 4h (`space = s×(level−E) − 0,25×A`, pilih m terbesar dengan `m×d ≤ space`, tolak bila `space < d`, fallback 2R + `NO_LEVEL_DEFAULT_2R` hanya bila jendela lengkap tanpa level); momentum (`rrMomentum`: 3,5R bila |mom90|≥20%, 1R bila <20%, 2R bila riwayat kurang — hanya varian audit, jangan diterapkan ke `BTC_ALIGN90_2R`).
- §6.3 Pseudocode `buildTfPlan(snapshot, side, profile)`: validasi snapshot → hitung E → validasi E>0 → gate D1/momentum (`REGIME`) → `resolveStopDistance` (`INVALID_STOP`) → `resolveTargetMultiple` (`INSUFFICIENT_ROOM`) → SL/TP → validasi arah, biaya, eksposur → rencana immutable. Jangan `pairSlMultiplier` dua kali; set = 1 untuk semua kontrol; hitung ulang setelah pembulatan.
- §6.4 Contoh uji: long close 100.500 ATR 1.000 → limit 100.000, SL 98.500, TP 103.000; short close 99.500 → limit 100.000, SL 101.500, TP 97.000; `stop5` long → SL 95.000, TP 110.000; short → SL 105.000, TP 90.000; pivot low 97.000 → SL 96.750, TP 106.500 (`d=3.250`); resistance 106.000 `rrRuang` → TP 105.250 (space 5.750, 3,5R); support 94.000 → TP 94.750.

### §7 Risiko (369–428)
- §7.1 Tiga persen berbeda: `riskPerTrade` induk 0,05 (cap gabungan dibagi bobot 1:2:2 → Intraday 0,02), `typeOverrides.Intraday.riskPerTrade` 0,0035, `stop.fraction` 0,05. `applyLegRiskShare` menerima override absolut; menaruh 0,0035 hanya di induk → 0,0014.
- §7.2 Perhitungan audit: `riskCash = B×f`; `qtyBTC = riskCash/d`; `net = s×(exitFill−E)×qty − feeEntry − feeExit − funding`; `Rnet = net/riskCash`. Komisi 0,02% entry & TP maker, stop keluar `SL×(1−s×0,0005)` taker 0,04%, funding nol untuk kontrol.
- §7.3 Simulasi ketat: `budget = min(B×f, sisaRisikoAkun, sisaRisikoHarian, sisaRisikoBTC)`; `lossPerBTC = |E_worst − SL_fill_worst| + fees + cadangan`; `qtyRisk = budget/lossPerBTC`; `qtyAllowed = min(qtyRisk, margin, batas nominal, qty maks bursa)`; floor ke `stepSize`; risiko diestimasi. Butuh metadata bursa (tickSize, stepSize, minQty, minNotional, contract size, margin, status simbol); leverage tidak mengalikan `qtyRisk`; tolak bila metadata hilang / di bawah minimum. Waspadai `TrendFollowingStrategy.calculatePositionSize` (mengalikan leverage), `calcPositionSize` di `indicators.js` (pembulatan 0,001), dan jalur `BotEngine._handleSignal` yang bisa menaikkan ukuran kecil. Reservasi risiko/margin atomik sebelum kirim; cek ulang pasca fill.
- §7.4 Contoh kelayakan: modal 1.000 USDT, long 100.000, SL 95.000, TP 110.000; anggaran 3,50; audit 0,0007 BTC (notional 70), laba neto TP 6,9706, rugi stop 3,57384; dengan harga stop 94.952,50 kerugian per BTC 5.105,481, qty sebelum bulat 0,00068554 → step 0,0001 → 0,0006 (risiko 3,06329); minimum 0,001 → **lewati**. Pada ledger `stop5`, 8/108 (Bitstamp) dan 9/94 (Binance) transaksi di bawah 0,001 BTC.
- §7.5 Pengendalian harian: satu posisi, maks 4 entry/hari UTC, maks 3 rugi beruntun per hari, batas rugi harian 6%, jeda 5 menit setelah rugi; reset harian tidak menghapus posisi/stop; simpan rentetan rugi lintas hari terpisah. Mode ketat: hitung rugi terealisasi + floating + risiko tersisa tanpa dobel hitung; batas lebih ketat antara bot/simbol/akun/portofolio; batas mingguan/bulanan/DD akun didefinisikan pemilik risiko.

### §8 Eksekusi (429–479)
- §8.1 Diagram Mermaid siklus per candle 15m: kelola posisi → cek risiko/cooldown → pending retest → sinyal & rencana → simpan retest. Di adapter bursa, event fill/proteksi/rekonsiliasi harus langsung, tidak menunggu candle berikutnya.
- §8.2 Dua model: `audit_v1` (sinyal baru valid mengganti pending; berlaku bar i+1..i+12 inklusif, cek kedaluwarsa sebelum sentuhan; fill di limit saat `low ≤ limit` / `high ≥ limit`; cek stop di bar fill, TP baru di bar berikutnya, tanpa sinyal baru di bar fill; SL didahulukan bila ambigu; setelah exit evaluasi sinyal baru di penutupan; posisi sisa akhir dilaporkan `END`) vs `paper_v1` (tahan satu pending sampai fill/batal/kedaluwarsa; TTL 12 interval 15m dari timestamp buka sinyal, tolak bila deviasi > 0,25 ATR atau quote basi; urutan event nyata/tick, `AMBIGUOUS_BAR`; tunggu konfirmasi flat & reservasi lepas; mark-to-market terpisah).
- §8.3 Invarian: bekukan `profileVersion`, arah, `signalAt`, `decisionAt`, `entryLimit`, ATR sinyal, pivot, `slInitial`, `tpInitial`, `plannedRR`, `riskFraction`, status D1, batas waktu; tanpa fallback ke entry close; idempotensi niat order (satu niat satu entry, bedakan fill ID vs order ID); untuk harga berbeda periksa ulang sisi SL/TP, ruang, drift, anggaran; fill parsial → proteksi kuantitas terisi, reservasi dihitung ulang; timeout status tidak Known → `RECONCILING`; setelah restart pulihkan jurnal & blokir entry bila ada selisih.

### §9 Tipe trading dan profil risiko (480–508)
- §9.1 Tiga tipe tetap: Scalping 5m/1h/4h (live diblokir di revisi acuan); Intraday 15m/1h/4h (fokus tahap ini); Swing 4h/4h/1w. `resolveStrategyTimeframe("TREND_FOLLOWING", tradeType)`. Tipe trading adalah label posisi, tidak berubah saat posisi melewati tengah malam.
- §9.2 Pembagian tanggung jawab: tipe trading (pilihan pengguna + timeframe) ≠ filter kondisi pasar (tidak pindah tipe otomatis) ≠ profil risiko (SL & RR awal; RR dinamis per sinyal) ≠ pengelolaan posisi (Trailing Stop & Partial TP yang ada; jangan tambah pengaturan exit kedua).
- §9.3 Aturan integrasi: tanpa `tfProfile` perilaku lama dipertahankan; profil + Scalping/Swing/campuran → `PROFILE_CONFLICT`; reproduksi pakai `tpMode="fixed"` di permintaan + `full` di mesin, satu exit penuh; bedakan partial fill vs Partial TP; tampilkan tipe, profil, durasi, mode exit di kolom terpisah.

### §10 Kontrak integrasi (509–612)
- §10.1 Kontrak lama: `POST /api/v1/backtest/run-real` → `{ok, jobId}`; pantau `GET /stream/:jobId` atau `/job-status/:jobId`; ambil `/job-result/:jobId`. Payload contoh: `strategy_key: "TREND_FOLLOWING"`, `exchange_type: "binance"`, `period_id: "custom"`, `capital: 1000`, `enable_fees/slippage: true`, `grok_gate/rag_gate: false`, `parameters: { activeTypes:["Intraday"], selectedComponents:["TREND_FOLLOWING"], tsActiveRacers:["TREND_FOLLOWING"], tsCombinationMode:"race", tpMode:"fixed", pairSlMultiplier:1, simulateFunding:false, typeOverrides:{Intraday:{riskPerTrade:0.0035, slAtrMult:1.5, tpAtrMult:3}} }`. Jangan isi `entry_timeframe`. `TYPE_MAX_BARS["15m"]` = 60.000 vs 350.592 candle 10 tahun Bitstamp.
- §10.2 Kontrak profil baru: `parameters.tfProfile = { id, version, model }` (hanya referensi katalog; materialisasi di server; contoh hasil `resolveTfProfile` untuk `BTC_PCT5_2R` dengan `regime.minStrength 0.8`, `retest {atr 0.5, ttlBars 12, pendingPolicy "replace_valid"}`, `stop {entry_fraction, 0.05}`, `target {fixed_r, 2}`, `risk {0.0035, initial_stop, pairSlMultiplier 1}`, `tpMode "full"`, `liveEligible false`). Aturan validasi: `PROFILE_DISABLED`, normalisasi alias, batasi BTC/komponen tunggal/Intraday/versi dikenal, tolak override bertentangan (`PROFILE_CONFLICT`), HTTP 400/422/403 dengan `{code, field, message, requestId}`, hash konfigurasi kanonik, cache key lengkap, cek izin server pada create/resume/kirim order.
- §10.3 Data yang disimpan: Run, Keputusan, Rencana, Order & fill, Posisi, Ekuitas (daftar field minimum). Catatan terstruktur berversi; migrasi aditif + indeks unik bila jurnal persisten; riwayat lama berlabel `legacy`.
- Frontend: mulai dari `useBacktest.js` / `useBacktestHelpers.js`; pemilih profil khusus BTC setelah server mendukung; profil hanya tampil saat Intraday dipilih sendiri; tampilkan status riset, parameter terkunci, risiko akun, jarak SL, RR rencana vs realisasi; cek `Results/MetricsSummary.jsx`, `ComparisonTable.jsx`, `TradeListTable.jsx`; sesuaikan `tradeExportCsv.js` dan `multiSheetTradeExport.js` (kolom baru di akhir); jangan ekspor rahasia.

### §11 Pengujian (613–674)
- §11.1 Perintah tes yang ada: `node --test test/trend-following-mtf.test.js test/trend-following-live-retest.test.js test/liveTradeTypeGate.test.js` (10 lulus); `node test/TrendFollowingStrategy.test.js` (24 lulus); `node test/strategy-defaults-legs.test.js` (lulus); `node test/backtest-live-parity.test.js` (7 lulus). Catatan panduan: sebagian hanya cek struktur/mock.
- §11.2 Transaksi rujukan: Binance pertama — sinyal LONG 1 Nov 2017 22.45 UTC, fill bar 23.00 di 6.671,29104034, ATR sinyal 33,39791932; `acuan` SL 6.621,19416136 / TP 6.771,48479830 keluar 1 Nov 23.30, neto +6,812165; `stop5` SL 6.337,72648832 / TP 7.338,42014437 keluar 3 Nov 08.45, +6,970600; `rr5` SL sama / TP 6.921,77543524 keluar 2 Nov 01.30, +17,310065. Contoh rugi: Binance `rrRuang` bar 19 Des 2018 03.45 UTC LONG entry 3.713,59094283, target 3,5R, stop 3.670,81377132, keluar bar 07.15 di 3.668,97836444, −1,09457653R.
- §11.3 Matriks penerimaan T01–T26 (P0: T01–T21; P1: T22–T26): lookahead prefix, batas waktu 03.45/23.45, data hilang/ATR nol/bucket 1h tidak lengkap, ambang regime 0,4999/0,5/0,7999/0,8 & ADX 34,99/35, momentum ±20% & 90 vs 91 close, kunci breakout, isolasi state dua bot/replay, TTL bar +1/+12/+13, penggantian pending audit vs paper, stop/TP pada bar fill, pivot 1→2 konfirmasi lalu tembus, ruang target 1/2/3,5/4,5/5 R & tanpa level, contoh §6.4 & `pairSlMultiplier` ganda, risiko efektif 0,0035 sekali (bobot 3 tipe / hanya Intraday / leverage), minimum 0,001 BTC `BELOW_MIN_QTY`, batas harian & 4 entry/3 rugi beruntun, putus koneksi/retry/restart, partial fill & kegagalan proteksi, `BTC_PCT5_2R` pada Intraday >24 jam + konflik Swing/Scalping, dua sinyal `rrRuang` 1R vs 3,5R tanpa exit kedua, profil mati/simbol lain/komponen campuran/akses live ditolak. P1: reproduksi kontrol/filter 90 hari/profil 5% termasuk nol `END`; `ddMark ≥ ddClosed`; dua versi profil & CSV; biaya & funding short; 3 partial fill.
- Berkas tes usulan: `test/tf-btc-context.test.js`, `tf-btc-plan.test.js`, `tf-btc-risk.test.js`, `tf-btc-execution.test.js`, `tf-btc-parity.test.js`, `tf-btc-api.test.js`; fixture kecil; jangan commit OHLCV besar.

### §12 Validasi (675–728)
- §12.1 Urutan eksperimen: bekukan acuan (versi kode, hash input, konfigurasi, model fill, biaya) → uji kesamaan keputusan (nol selisih tak terjelaskan) → walk-forward 5 jendela (latih 36 bulan, uji 1 tahun): 2018–2020→2021, 2019–2021→2022, 2020–2022→2023, 2021–2023→2024, 2022–2024→2025; 2026 parsial terpisah; potong keduanya sebelum 2 Okt 2026 untuk perbandingan satu rentang → uji eksekusi realistis (lot, pending, spread, latensi, gap stop, partial fill, biaya) → kunci versi & pengamatan prospektif. Semua jendela adalah rancangan (data sudah terlihat). Catatan: runner lama `scripts/walkforward/trend-following/intraday.js` memakai `windows.js` dengan `GAP_POLICY_5` (melewati akhir 2021–Okt 2022) dan `summary.js` lulus bila neto ≥ 0.
- §12.2 Metrik: return kumulatif, CAGR, waktu terpapar; E[R], WR, PF, rasio avg win/loss, median & rerata durasi; WR impas `1/(1+m)`; `equity = saldo + floating − biaya belum dibukukan`, `DD[t] = 1 − equity[t]/max(equity)`, waktu pemulihan, Ulcer Index; Sharpe/Sortino harian UTC, Calmar, VaR & tail loss 95%, rentetan rugi; segmentasi tahun/arah/rezim/volatilitas/bursa/komisi. Biaya tambahan arsip: `adverse25` (+25% biaya & slippage), `plus2bpsSide`, `adverseCarry1bp` (0,01% nominal per 00/08/16 UTC), `costly` (stop5 → +10,39% Bitstamp, +10,17% Binance). Validasi kontrak nyata (OHLCV instrumen, funding, tier biaya, spread, margin). Ketidakpastian: bootstrap blok 3 bulan 10.000×, seed `27122026`, 40 blok Bitstamp/37 Binance, persentil 2,5%/97,5%, blok kosong dipertahankan.
- §12.3 Kriteria keputusan: reproduksi (ledger kontrol cocok, deterministik, fitur mati terisolasi); simulasi realistis (P0+P1 lulus, nol duplikasi, nol posisi tanpa proteksi, nol pelampauan anggaran); kandidat riset (ekspektasi neto positif & PF>1 setelah stress biaya, ≥3/5 jendela positif per bursa, DD di bawah batas yang dibekukan); pembuktian tambahan (batas bawah bootstrap berpasangan >0 untuk klaim expectancy; toleransi DD ditetapkan dulu); pengamatan prospektif (≥90 hari **dan** 30 posisi selesai, rekonsiliasi harian); rilis riil (validasi produk, batas risiko disetujui, prosedur insiden diuji, persetujuan eksplisit terpisah).

### §13 Urutan implementasi (729–753)
- PR 1 Acuan (Quant+QA): manifest, fixture kecil, CLI §3; selesai bila 2 kontrol Binance cocok (313 baris), Bitstamp bisa diputar ulang.
- PR 2 Konteks (Backend): isolasi state, EMA9/21/50 & ADX 4h tersedia, jam & kebijakan D1 seragam; T01–T07 lulus.
- PR 3 Rencana (Backend+Quant): katalog & perencana; mulai `acuan`, `stop5`, `rr5`, `searah90`, lalu pivot & RR dinamis; semua contoh §6.4 cocok; tanpa pengali ganda.
- PR 4 Risiko (Backend+QA): sizing, biaya, filter lot, reservasi; pisahkan dua model eksekusi; T08–T18 lulus.
- PR 5 Kompatibilitas: pisahkan tipe/profil/manajemen posisi; T19–T20 lulus; pengaturan lama utuh, tanpa exit ganda.
- PR 6 Integrasi (Backend+Frontend): validasi request, simpan versi, tampilan, ekspor, peringatan data; T21–T26 lulus; laporan lama tetap terbaca.
- PR 7 Validasi (Quant+QA): walk-forward, sensitivitas biaya, simulasi kontrak, laporan kegagalan.
- PR 8 Observasi (Ops+pemilik risiko): perhitungan bayangan & paper trading; semua perbedaan tercatat; rollback diuji tanpa order riil.
- Semua fitur baru mati secara bawaan; jangan ubah konfigurasi global bersama. Checklist merge: 7 butir (perilaku lama utuh; keputusan tanpa lookahead/geser ganda; angka acuan cocok; risiko efektif terlihat & tanpa perbesaran lot; versi/model tampil & data terpotong ditandai; tiap posisi punya pemilik proteksi & rekonsiliasi; uji restart/order tak pasti/partial fill/drift/duplikasi/kegagalan stop/rollback lulus).

### §14 Operasi (754–788)
- Enam temuan kode yang harus dibuktikan sebelum paper trading: (1) BotEngine tidak mengisi `emaFastHTF/emaMidHTF/emaSlowHTF/adxHTF`; (2) `_fetchHtfCandles` bisa hanya 50 candle termasuk yang berjalan; (3) `_refreshDailyRegime` tidak menyimpan close historis untuk momentum; (4) pending bot memegang slot vs pending backtest bisa diganti; (5) `_handleSignal` bisa mengambil risiko dari konfigurasi induk atau opsi sinyal; (6) `liveTradeTypeGate.js` mengizinkan Intraday & Swing untuk TF secara umum (tanpa versi profil).
- Pemantauan harian: jumlah sinyal, penolakan per sebab, penggantian pending, waktu respons, selisih harga, biaya per R, risiko rencana vs aktual, status proteksi, posisi terbuka, DD, selisih saldo; peringatan segera untuk posisi tanpa proteksi, duplikasi, pelampauan risiko, data kedaluwarsa, status order tak jelas.
- Tabel gejala → pemeriksaan (jumlah trade beda; RR tetap 2 walau minta 5; banyak sinyal tak terisi; DD beda meski laba sama; tidak ada sinyal setelah restart).
- Prosedur stop & rollback 5 langkah: hentikan entry baru (biarkan manajemen posisi), rekonsiliasi, eskalasi bila proteksi tak pasti, pulihkan konfigurasi terakhir yang lulus untuk entry baru, rekonsiliasi saldo & buat tes regresi; lingkungan simulasi tanpa izin transaksi nyata; kredensial terpisah hak minimum tanpa penarikan.

### §15 Referensi (789–843)
- Indeks 27 skenario (kolom Return/DD Bitstamp, Binance): `acuan` (+17,12%/8,68% | +6,03%/5,02%), `atr4j` (−1,69%/8,05% | +0,60%/4,49%), `atr1hri` (+5,18%/3,20% | +6,83%/2,84%), `stop4` (+9,55%/4,69% | +12,85%/2,74%), `stop5` (+11,40%/2,82% | +11,12%/2,50%), `stop6` (+5,50%/2,84% | +10,90%/2,12%), `stop5TP3ATR` (+4,39%/3,46% | +4,50%/2,86%), `stop5Ruang` (+9,26%/2,57% | +6,70%/2,70%), `stop5Tren20` (+3,71%/3,10% | +5,27%/3,36%), `stopPivot` (+3,68%/7,73% | +3,65%/7,61%), `rr1` (+1,36%/7,51% | −3,29%/5,94%), `rr3_5` (+15,95%/9,25% | +4,40%/8,43%), `rr4_5` (+21,64%/8,52% | +6,65%/8,76%), `rr5` (+20,80%/9,43% | +10,33%/6,87%), `rrRuang` (+15,29%/6,81% | +0,93%/5,71%), `rrMomentum` (+11,03%/7,36% | +1,84%/5,74%), `pivotRuang` (+10,50%/5,67% | +2,58%/7,78%), `tanpaD1` (+16,51%/10,63% | +1,73%/7,95%), `transisiBoleh` (+17,36%/10,81% | +8,24%/5,13%), `searahD1` (+16,80%/9,17% | +5,79%/5,02%), `cukup90` (+17,12%/8,68% | +5,82%/5,02%), `tren15` (+16,95%/6,86% | +8,35%/4,79%), `tren20` (+14,68%/5,63% | +5,05%/4,79%), `tren25` (+16,04%/5,17% | +7,04%/4,79%), `datar` (+1,43%/4,67% | +0,73%/2,54%), `searah90` (+15,26%/4,88% | +5,63%/3,70%), `lawan90` (−0,51%/1,32% | −0,55%/1,97%).
- Berkas kerja: `Quantara_BTC_ATR_RR.pdf`, `Quantara_BTC_ATR_RR_Audit.zip` (README, analyse.py, replay.py, extract.py, native_check.py, verify.py, inputs/, hasil/), `Quantara_BTC_Audit.zip` (prepare.py, backtest.cjs, data-audit.json, sources.json, tabel/), `hasil/{ringkasan,transaksi,periode,kelompok,selisih,validasi_mesin}.csv`.
- Sumber data & bacaan: Bitstamp (Kaggle Zielak v706, ff137), Binance Public Data, Fidelity ATR, CME position sizing, Binance futures docs, Bailey et al. PBO. Batas penggunaan: spesifikasi pengembangan & pemeriksaan; hasil historis bukan jaminan.

---

## 3. Cross-reference panduan vs kode aktual

### 3.1 Baseline repo & verifikasi

| Item | Panduan | Aktual (terverifikasi) |
|---|---|---|
| Commit backend acuan | `733ccf29ebace78e0a9b8828fa6c9c0efea9432b` | Ada di history; HEAD lokal `edbacde` (16 commit di depan) |
| Commit frontend acuan | `cb40396` | Ada di history; HEAD lokal `941eff3` (10 commit di depan) |
| SHA-256 `RealStrategyBacktestService.js` acuan | `0499236502dbe022551d54a504ea674156ec4e2b78b2c42dec44317d9ca23082` | `git show 733ccf29:…` = hash yang sama; file lokal `823e7600…` (berbeda karena refactor `5127c9e`) |
| Cache Binance `backtest-reports/wyckoff-research-2026-10-02/BTCUSDT_{15m,4h,1d}.json` | 319.390 / 19.980 / 3.333 candle | Cocok persis (15m: 2017-08-17T04:00Z..2026-10-01T23:45Z; 4h: 19.980; 1d: 3.333) |
| Data Bitstamp di folder induk | `btcusd_bitstamp_1min_2012-2025.csv.gz` & `btcusd_bitstamp_1min_latest.csv` | Keduanya ada di `../` (97 MB & 58 MB) |
| Paket ZIP audit (`Quantara_BTC_Audit.zip`, `Quantara_BTC_ATR_RR_Audit.zip`) | Ada di folder induk | **Tidak ditemukan** di workspace (`/Users/fahras`, `Downloads`, `../`) |
| Skrip Python audit (`verify.py`, `prepare.py`, `analyse.py`, `extract.py`, `native_check.py`) | Ada di dalam ZIP | Tidak ada di repo (hanya `scripts/convert-doc-tables.py`) |
| Versi Node | 25.8.1 | v24.14.0 (Python 3.14.3 cocok) |
| Perilaku `TREND_FOLLOWING` defaults & `TS_COMPONENT_BASE` antara `733ccf29` dan HEAD | — | **Identik** (`diff` blok konfigurasi kosong); perubahan hanya refactor `TrendSurgeUmbrella` (base class `RaceUmbrellaStrategy`) dan `trendFollowingEntry.js:342-343` (`null` → `undefined`) |

### 3.2 Backend — berkas & fungsi yang disebut

| Lokasi di panduan | Aktual | Status | Catatan |
|---|---|---|---|
| `docs/TS_TF.md` | Ada, 245 baris (`docs/TS_TF.md:1-245`) | Ada | Sebagian sudah tidak akurat: `:86` menyebut "Scalping gets explicit 1.5/3.0" padahal `strategyDefaults.js:544-545` 2.0/4.0; `:96` & `:109-110` "SL 1.5, TP 3.0" untuk Swing benar, Scalping keliru; `:231` label entry "EMA9 Retest" padahal evaluator tidak cek EMA retest (`trendFollowingEntry.js:174-185`); `:115` "milestones 1R/2R" vs kode `slPlusM1R/M2R` |
| `strategyKeyNormalizer.js` alias `TS_TF` → `TREND_FOLLOWING` | `src/config/strategyKeyNormalizer.js:36` | Ada | Juga alias `TREND_SURGE:28`, `TF:48`, `TM:49`, `DAY_TRADING:55` |
| `strategyDefaults.js` — `TS_COMPONENT_BASE` | `strategyDefaults.js:241-280` | Ada | `riskPerTrade 0.05` (:267), `maxDailyLossPct 0.06` (:268), `maxTradesPerDay 4` (:269), `cooldownAfterLoss 5` (:270), `maxConsecLoss 3` (:271), `leverage 2` (:273), `atrMinMult 0.5` (:257), `atrMaxMult 8.0` (:258), `DEFAULT_LEG_TYPE_OVERRIDES` (:48-52: Intraday `atrMinMult 0.4`) |
| `strategyDefaults.js` — `TREND_FOLLOWING` | `strategyDefaults.js:484-596` | Ada | `higherTf "4h"` (:503), `tpMode "fixed"` (:516), `entryMode "maker"` (:568), `adxMinStrength 25` (:570), `donchianPeriod 20` (:571), `minVolRatio 1.0` (:574), `tfRequireFreshBreakout true` (:577), `tfMtfLayerEnabled true` (:579), `tfMinBreakoutBodyAtr 0` (:581), `tsCombinationMode "race"` (:584), Scalping override (:532-548: `adxMinStrength 30`, `retestPullbackAtr 1.0`, `slAtrMult 2.0`, `tpAtrMult 4.0`, `makerEntry true`), Intraday (:550-562: `adxMinStrength 35`, `retestPullbackAtr 0.5`, `retestTtlBars 12`, `slAtrMult 1.5`, `tpAtrMult 3.0`, `makerEntry true`), Swing (:563: `adxMinStrength 20`) |
| `strategyDefaults.js` — penerapan profil setelah merge & validasi | `resolveStrategyDefaults:1282-1292` | Tidak ada profil | Hanya `materializeRiskGeometry`; tidak ada validasi `tfProfile` |
| `strategyResearchConfig.js` — `resolveStrategyTimeframe("TREND_FOLLOWING", tradeType)` | `strategyResearchConfig.js:36-42` (override TF: Scalping 5m/1h/4h, Intraday 15m/1h/4h, Swing 4h/4h/1w), `:137-147` fungsi; `STRATEGY_RISK_GEOMETRY` TF `:66-70` (Scalping 2.0/4.0, Intraday 1.5/3.0, Swing 1.5/3.0) | Ada | Cocok dengan tabel §9.1 |
| `TrendSurgeUmbrella.js` — `_resolveActiveRacers` (daftar kosong → 3 komponen) | `TrendSurgeUmbrella.js:66-83` | Ada | `:69-70` daftar kosong → semua racer; `:81` AMT Scalping shelved |
| `TrendSurgeUmbrella.js` — `calculateRiskConfig` memilih komponen | `:403-415` | Ada | Berdasarkan `_lastRaceMeta.winningComponent` |
| `trendFollowingEntry.js` — `evaluateTrendFollowingEntry`, `detectHTFTrend`, `isDonchianBroken`, `freshTrendState` | `trendFollowingEntry.js:21-32` DEFAULTS, `:34-43` fresh state, `:45-68` detectHTFTrend, `:82-102` isDonchianBroken, `:269-488` evaluate | Ada | `:289` `lastIdx < 50` warmup; `:305-325` layer HTF/MTF & fallback EMA entry-TF; `:322-325` fallback `emaFastHTF ?? emaFast[lastIdx]`, `adxHTF ?? null`; `:54,62` ADX `null` **fail-open**; `:312-319` `idxHTF` default `floor(lastIdx/htfRatio)` = rasio 12; `:354-358` channel idx `idxMTF-1`; `:415` **breakout key `${htfTrend}:${idxMTF}` (indeks, bukan waktu 1h)**; `:419` set key sebelum cek volume (sesuai panduan "konsumsi kunci sebelum filter") |
| `trendFollowingMtf.js` — `buildTrendFollowingMtfContext` | `trendFollowingMtf.js:56-79` | Ada | `:74-75` bucket terakhir yang tutup saat close entry candle (causal); sejalan tabel §4.1 untuk 1h |
| `TrendFollowingStrategy.js` — `detectSignal` menyimpan state | `TrendFollowingStrategy.js:110-123` | Ada | Meneruskan `_trendState`, `_donchianCache` (state objek bersama) |
| `TrendFollowingStrategy.js` — `calculateRiskConfig` geometri ATR lama | `:125-150` | Ada, **belum** ada pemanggil perencana | SL/TP dihitung dari `entryPrice` = harga close sinyal + `atr×mult`; tidak menerima `tpMode`/harga limit; `:142-144` membulatkan 8 desimal; `riskReward = tpDist/slDist` |
| `TrendFollowingStrategy.js` — `calculatePositionSize` (perkalian leverage) | `:152-172` (`:163` `baseQty * lev`) | Ada (tidak dipakai backtest) | Panduan §7.3 meminta tidak memakai ini untuk profil ketat |
| `indicators.js` — EMA/ATR/ADX/Donchian, `calcPositionSize` | `indicators.js:18-75` (`calcEMA` seed SMA; `calcATR`: `TR[0]=high−low`, seed SMA14, Wilder smoothing), `:899-905` `calcPositionSize` floor 0,001, `:914-927` `calcDonchian` (inklusif bar-i), `:938-1020` `calcADX` (Wilder, seed avg DX ke-14), `:786-797` `getTrendFollowingInstance` singleton, `:830-838` dispatch `TREND_FOLLOWING` | Ada | ATR seed & smoothing cocok rumus §6; **singleton berbagi state lintas run/bot** (bertentangan prinsip isolasi §2) |
| `dailyRegimeGate.js` — `computeDailyTrendStrength`, `getRegimeForDate`, `applyRegimeGate` | `dailyRegimeGate.js:23-24` ambang 0,8/0,5, `:33-52`, `:62-90` (`:68-79` walk-back 3 hari), `:107-183` (`:121-123` `UNKNOWN` → allow; `:151-154` CHOP momentum block; `:172-180` TRANSITION `risk×0.75`) | Ada | Cocok §5.1/§5.2; `:48` `atr[i] || 1` bila ATR 0; tidak ada `momentum90` |
| `typeRiskLadder.js` — `riskShareForType`, `applyLegRiskShare` | `typeRiskLadder.js:23` bobot 1:2:2, `:40-52`, `:60-67` | Ada | Cocok §7.1 |
| `entryRiskGates.js` — kelayakan ATR & biaya | `entryRiskGates.js:188-253` `evaluateAtrEntryGate`; `:362-401` `evaluateFeeEdgeGate` (`multiple<=0` → lolos); `:339` `checkAtrRangeGate` | Ada | `minEdgeFeeMultiple` tidak di-set di defaults TS (default `undefined` → gate nonaktif di backtest); live `BotEngine` default `minEdgeFeeMultiple 5` (`BotEngine.js:215`) |
| `RealStrategyBacktestService.js` — `runMultiTypeBacktest` | `RealStrategyBacktestService.js:2419-2548` | Ada | `:2466-2484` `typeConfig`; `:2473-2474` `slAtrMult`/`tpAtrMult` dari leg override → menjawab catatan "`riskReward=5` tertutup pengali eksplisit" (§3.2); `:2476-2479` `riskPerTrade = applyLegRiskShare(riskShareForType(...), legOv)`; `:2434-2435` `slip = enableSlippage ? (cfg.slippagePct ?? DEFAULT_SLIPPAGE) : 0` |
| `RealStrategyBacktestService.js` — `_runSinglePositionBacktest` | `:1382-2379` | Ada | `:1407-1413` `resetTrendState`; `:1428-1460` MTF; `:1516-1527` array HTF (`emaFastHTF`, `emaMidHTF`, `emaSlowHTF`, `adxHTF`); `:1562-1580` cache D1 D→D−1 (causal); `:1641-1642` `tpMode`/`slPlusEnabled`; `:1745-1828` `closePosition`; `:1839-1841` yield; `:1852-1864` reset harian (termasuk `consecLoss=0`); `:1866-1919` SL/TP intrabar (SL didahulukan `:1916-1917`); `:1927-1983` pending (cek expiry `:1928`, sentuh `:1931-1933`, fill limit `:1935`, stop same-bar `:1975-1978`, `continue` tanpa sinyal `:1980`); `:2003-2062` panggil `detectSignal` (`:2026-2027` `htfIdx = htfPtr[i]−1`, `mtfIdx = indexByEntry[i]`); `:2083-2098` gate ADX HTF fail-closed; `:2102-2123` `applyRegimeGate` + `tfRequireStrongTrend && dailyTrendCache` (`:2119`); `:2213-2258` SL/TP (`:2220-2221` override; `:2223-2240` `calculateRiskConfig(price, atr, …)`; `:2245-2246` `× pairSlMult`); `:2261-2273` `evaluateFeeEdgeGate`; `:2277-2303` `pendingOrder` dibuat (`:2278` pullback, `:2285` `expiresIdx = i + ttlBars`, menimpa pending lama); `:2305-2345` buka posisi (`size = capital × risk / slDist`, tanpa leverage) |
| `RealStrategyBacktestService.js` — `pendingOrder` | `:1595`, `:1927-1983`, `:2277-2303` | Ada | Cocok `audit_v1`: replace by new valid signal, TTL i+1..i+12 inklusif, expiry sebelum sentuh, TP tidak di bar fill |
| Laporan metrik & DD | `realBacktestReport.js:54-116` `_computeTripleStats`; `:286-327` `buildStats` | Ada | DD dihitung dari equity trade tertutup (loop `trades`, `:73-80`), **tanpa floating/mark-to-market**; tidak ada CAGR, time in market, Ulcer, VaR, tail loss; Sharpe pakai per-trade sqrt(252); `equity` dikembalikan dari trade selesai, bukan equity per bar yang dikumpulkan (`RealStrategyBacktestService.js:1585`, `:1922`, `:2301`…) |
| `realBacktestSupport.js` — biaya, slippage, funding, TP mode | `:164-176` `mergeBacktestCfg`; `:188-204` `resolveEffectiveTpMode` (`fixed`→`full`); `:459` `DEFAULT_SLIPPAGE 0.0005`; `:461` `FUNDING_RATE_8H`; `:468-481` `resolveFeeModel`; `:485-493` `estimateFundingCost`; `:497-506` `buildHtfIndexPointer` | Ada | Fee Binance `exchangeFeeSchedules.js:44-49`: taker 0,04%, maker 0,02%, funding 0,01%/8j; **funding default aktif** (`simulateFunding !== false && feeRate > 0`, `RealStrategyBacktestService.js:1768-1770`) sehingga kontrol harus eksplisit `simulateFunding:false`; `feeRate` taker 0 saat `enableFees:false` |
| `runBacktestJob.js` — validasi profil, tipe, simbol | `runBacktestJob.js:240-...` `applyStrategyJobDefaults`; `:296-330` `ensurePairTierOnParameters`; `:370-376` `activeTypes`; `:404` `TYPE_MAX_BARS`; `:438` `warmupBars: 60`; `:455-465` fetch D1; `:519-520` dispatch | Sebagian | Validasi `tfProfile` tidak ada; parameter tak dikenal diteruskan saja ke config (bahaya: `tfProfile` akan diabaikan diam-diam); `TYPE_MAX_BARS["15m"]=60_000` (`:114-118`) cocok panduan; `activeTypes` tidak valid → `filterActiveTypes` melempar Error (job gagal, bukan 422); peringatan clamped di `:547` |
| `routes/backtest.js` — endpoint | `backtest.js:794-820` `/run-server` (simulasi sederhana `runSimpleServerBacktest`), `:831-888` `/run-real` (validasi hanya `tpMode` `:857-861`; `enable_slippage` default `false` `:840`), `:894` `/stream/:jobId`, `:942` `/job-status/:jobId`, `:955` `/job-result/:jobId`, `:970` cancel | Ada | Endpoint sesuai §10.1; tidak ada kode error terstruktur `{code, field, requestId}`; `/run-real` mengembalikan `{ok, error}` |
| `BotEngine.js` — `_refreshDailyRegime` | `BotEngine.js:1973-2007` | Ada | `:1975-1982` fetch 120 candle 1d; `:2001` `this._dailyTrendCache = { dailyTrend, dateMap }` — **tidak menyimpan close/tanggal D1** untuk momentum; `:2004-2006` error → `UNKNOWN` |
| `BotEngine.js` — `_fetchHtfCandles` | `:2010-2026` | Ada | `:2012` `limit = Math.max(htfEmaSlow + 10, 50)` = **50** untuk `htfEmaSlow 21`, termasuk candle berjalan; `:2018` `interval: this.config.higherTf` |
| `BotEngine.js` — `_resolveTrendFollowingLeg` | `:2033-2059` | Ada | Inferensi tipe dari interval (`5m→Scalping`, `15m→Intraday`, `4h→Swing`), fallback `Scalping`; mengembalikan `{name, ...typeOverrides[leg]}` |
| `BotEngine.js` — `_queueTrendFollowingRetest` | `:2141-2170` | Ada | `:2145-2146` pullback & limit; `:2156` `expiresAt = ts + ttlBars × interval`; `:2157` `maxLiveEntryDriftAtr 0.25`; menimpa `state.tfPendingOrder` |
| `BotEngine.js` — `_processTrendFollowingPending` | `:2083-2139` | Ada | `:2092-2094` tidak fill di candle sinyal; `:2096-2101` expired; `:2103-2106` sentuh; `:2109` `dryRun ? limit : marketPrice`; `:2111-2122` drift guard 0,25 ATR; `:2127-2137` panggil `_handleSignal` dengan `signalOptions` pending |
| `BotEngine.js` — `_handleSignal` | `:2437-...` | Ada | `:2802-2803` `riskPct = options.riskPerTrade ?? this.config.riskPerTrade; size = calcPositionSize(...) × pairPosAdj`; `:2810-2845` **naik ke `MIN_LOT` 0,001** bila risiko ≤ `min(maxRiskPerTrade, 2×riskPct)`; `:2802` tidak memakai `applyLegRiskShare` (hanya di `:3406-3432` jalur multi-AF) |
| `BotEngine.js` — pengisian konteks HTF live | `BotEngine.js:1302-1340` MTF; `:1444` `attachHtfContext`; `:1472` `htfIdx: htfCandlesCache.length - 2`; `engineIndicators.js:45-67` | **Berbeda** | `attachHtfContext` hanya set `highsHTF, lowsHTF, closesHTF, opensHTF, timestampsHTF, atrHTF` — **tidak** `emaFastHTF/emaMidHTF/emaSlowHTF/adxHTF`; `trendFollowingEntry.js:322-325` fallback ke EMA entry-TF & `adxHTF null` |
| `BotEngine.js` — gate `tfRequireStrongTrend` | `BotEngine.js:1486-1497` | Ada | Memakai `_resolveTrendFollowingLeg()?.tfRequireStrongTrend`; **tidak** punya bypass `dailyTrendCache` seperti backtest (live lebih ketat saat `dailyRegime` `UNKNOWN`) |
| `BotEngine.js` — pending memegang slot | `:1363-1368`, `:1410` | Ada | `!tfPendingResult.active` → tidak evaluasi sinyal baru; cocok §14 temuan 4 |
| `liveTradeTypeGate.js` | `liveTradeTypeGate.js:36-54` | Ada | `DEFAULT_LIVE_ELIGIBLE_TYPES = ["Intraday","Swing"]`; per-strategy override hanya SMC & VSA `[]`; **tidak ada gate per versi profil** |
| `AccountCoordinator.js` | `AccountCoordinator.js:22-427` | Ada | Reservasi margin lintas bot (`reserve:310`, `canOpen:190`, `canStartBot:263`, `reportRisk:76`), tanpa konsep profil/versi |
| `BotEngine` singleton TF | `indicators.js:786-797` | Ada | Instance `TrendSurgeUmbrella` proses-tunggal; `resetTrendState` dipanggil di awal backtest (`RealStrategyBacktestService.js:1409-1413`) dan strategy `resetTrendState` (`TrendSurgeUmbrella.js:391-401`) |
| `BacktestCsvService.js` / `tradeExportCsv.js` (BE) | `BacktestCsvService.js:218-...` `mapBacktestTrade` (`:236` plannedRR, `:260-261` tradeType, `:356` retestDepthAtr), `:457-563` ekspor; `src/shared/csv/tradeExportCsv.js:57,87` plannedRR, `:18` tradeType | Ada | Tidak ada kolom `profileId/profileVersion/model/entryLimit/rrRealized/planId`; `plannedRR` tersedia |
| `strategyReasonFormatters.js` | `src/shared/csv/strategyReasonFormatters.js:21` komentar TF, `:337` retest, `:507` kolom ekspor | Ada | Alasan entry TF masih label lama (tanpa `reasonCode` terstruktur) |
| `scripts/trend-following-10y-backtest.js` | `scripts/trend-following-10y-backtest.js` (695 baris) | Ada, **double lag** | `:162-168` `lagDailyCandles`; `:592` `dailyLagged`; `:613` `dailyCandles: dailyLagged` → engine (`RealStrategyBacktestService.js:1572-1575`) memetakan D→D−1 lagi → D−2; `:596-599` `simulateFunding:false`; laporan terbaru 2026-09-30: 381 trade (3 tipe), return +56,25%, DD 37,23%, PF 1,12 |
| `scripts/walkforward/trend-following/intraday.js` | `:1-8` `stubMain` → `runWalkforwardMain.js:55-60` `GAP_POLICY_5`; `lib/windows.js:8-14`; `lib/summary.js:42-70` lulus neto ≥ 0 | Ada | Sesuai peringatan §12.1 (GAP_POLICY_5 = 5 jendela 2020–2024, bukan 5 tahun kalender 2021–2025) |

### 3.3 Modul baru yang diusulkan (semua **TIDAK ADA**)

| Berkas usulan | Fungsi | Status di repo |
|---|---|---|
| `src/config/trendFollowingBtcProfiles.js` | `resolveTfProfile(input, context)` | Tidak ada (grep `tfProfile`, `BTC_ATR_2R`, `BTC_PCT5_2R`, dll. = 0 hasil) |
| `src/core/strategy-engine/ts/tfMarketContext.js` | `buildTfSnapshot(candles, signalTime, policy)` | Tidak ada |
| `src/core/strategy-engine/ts/tfTradePlan.js` | `buildTfPlan(snapshot, side, profile)` | Tidak ada |
| `src/core/risk-engine/tfPositionSize.js` | `sizeTfPlan(plan, account, contract, costs)` | Tidak ada |
| `scripts/research/tf-btc-replay.js` | replay offline + pembanding transaksi | `scripts/research/` tidak ada |
| `test/tf-btc-*.test.js` (6 berkas) | T01–T26 | Tidak ada |
| Model `audit_v1` / `paper_v1` | pemisahan model | Tidak ada |

### 3.4 Kontrak integrasi & API

| Kontrak panduan | Status aktual |
|---|---|
| `POST /api/v1/backtest/run-real` → `{ok, jobId}` dan 3 endpoint poll/stream | Ada (`backtest.js:831-968`) |
| Payload §10.1 (`activeTypes`, `selectedComponents`, `tsActiveRacers`, `tsCombinationMode`, `tpMode`, `pairSlMultiplier`, `simulateFunding`, `typeOverrides`) | Diterima & dipakai: `runBacktestJob.js:370-376`, `RealStrategyBacktestService.js:1433-1460` (selected/racers/kombo), `:2213` (`pairSlMultiplier`), `:1768` (`simulateFunding`), `:2476-2479` (`typeOverrides.Intraday.riskPerTrade` absolut → 0,0035) |
| Sebelum jalur `activeTypes`, default `filterActiveTypes` melempar Error bila kosong | `runBacktestJob.js:77-86` (perlu diperbaiki ke 422 + `code`) |
| `parameters.tfProfile = {id, version, model}` | Tidak ada; parameter diteruskan apa adanya ke `cfg` (`mergeBacktestCfg:164-176`) tanpa validasi → **risiko diabaikan diam-diam** |
| Kode error `PROFILE_DISABLED`, `PROFILE_CONFLICT`, `BELOW_MIN_QTY`, `NO_LEVEL_DEFAULT_2R`, `MOMENTUM_NOT_READY`, `RECONCILING`, `AMBIGUOUS_BAR` | Tidak ada di mana pun |
| `resolveTfProfile` hasil (schemaVersion, timeframes, regime, retest, stop, target, risk, tpMode, liveEligible) | Tidak ada |
| Run/Decision/Plan/Order/Position/Equity tersimpan berversi | Tidak ada; job in-memory (`BacktestJobService.js:82` `jobStore = new Map()`), riwayat tersimpan lewat layanan riwayat terpisah; `prisma/schema.prisma:144-187` `Trade` tidak punya kolom profil/model/plannedRR (plannedRR hanya di CSV/backtest) |
| Validasi `entry_timeframe` tidak diisi | `backtest.js:851-853` meneruskan `entryTfOverride`; tidak ada penolakan |

### 3.5 Frontend

| Lokasi di panduan | Aktual | Status | Catatan |
|---|---|---|---|
| `src/constants/backtestStrategies.js` | `:128-181` blok `TREND_FOLLOWING` | Ada | Defaults: `atrMult 1.5`, `riskReward 2.0`, `riskPerTrade 0.05`, `adxMinStrength 25`, `minVolRatio 1.0`, `donchianPeriod 20`, `tpMode "fixed"`, `capital 500`, `tsUseStructureGate/VwapPrecision false`; `paramMeta` masih menampilkan `partialProfitPct` & `trailingStopAtrMult` ("Default: 0.5 … 1.5R", ":161-162") walau mesin hidup memakai `tpMode fixed`; `:445` `TS_SIG = ["partialProfitPct","trailingStopAtrMult"]` |
| `src/engine/strategyBacktest.js` | `:133-167` `runTrendFollowing` (offline fallback) | Ada, **berbeda** | Sinyal = EMA9/21 cross + RSI band + `htfTrendStrengthMin 0.65` (default), TP parsial 1.5R + trailing 0.8 ATR, `component: "Intraday"`; bukan mesin server (tanpa retest, Donchian, volume, rezim D1) |
| `src/utils/tierStrategyMap.js` | `:47,69,84-85,93,98,106,126,201,221-223,244-246` | Ada | Pemetaan umbrella/komponen; tidak ada profil |
| `src/components/tabs/backtest/useBacktest.js` / `useBacktestHelpers.js` | `useBacktest.js:273` `runBacktests`, `:431-434` `activeTypes`, `:648-673` payload `backtestRunReal`, `:793` fallback offline, `:896` filter tipe | Ada | Tidak ada `tfProfile`, tidak ada pemilih profil, tidak ada tampilan status riset / parameter terkunci / RR rencana vs realisasi |
| `Results/MetricsSummary.jsx`, `ComparisonTable.jsx`, `TradeListTable.jsx` | Ada | Ada | Tidak ada kolom profil/model/versi; metrik dihitung dari trade tertutup (`MetricsSummary.jsx:33-84`) |
| `src/utils/tradeExportCsv.js`, `multiSheetTradeExport.js` | Ada (`tradeExportCsv.js:108,146` plannedRR, `:337,349`) | Ada | Belum ada kolom profile/model/entryLimit/RR realisasi |
| Peringatan data terpotong (`clamped`) | Tidak ada di komponen backtest | Tidak ada | Hanya dikirim sebagai pesan `warn` dari job (`runBacktestJob.js:546`) |
| `src/components/tabs/backtest/DataSourcePanel.jsx`, `useBacktestData.js` | Ada | Ada | — |

### 3.6 Test suite yang dirujuk (dijalankan ulang di mesin ini)

| Perintah | Hasil aktual | Catatan |
|---|---|---|
| `node --test test/trend-following-mtf.test.js test/trend-following-live-retest.test.js test/liveTradeTypeGate.test.js` | 10 lulus, 0 gagal | Cocok §11.1; `trend-following-live-retest.test.js:11-37` memakai objek tiruan (`Object.create(BotEngine.prototype)`, `_handleSignal` stub) |
| `node test/TrendFollowingStrategy.test.js` | 24 lulus | Cocok; pakai `helpers/jest-lite`, sebagian cek struktur config |
| `node test/strategy-defaults-legs.test.js` | lulus semua | Cocok |
| `node test/backtest-live-parity.test.js` | 7 lulus | Cocok; **hanya grep string sumber** (`:24-66`), bukan uji perilaku |
| `test/fe-be-parity.test.js` | Ada (baru di HEAD, tidak disebut panduan) | Membandingkan formatter/kolom FE↔BE (`:20-40`) |
| T01–T26 / `tf-btc-*.test.js` | Tidak ada | — |

---

## 4. Gap analysis (prioritas)

### P0 — memblokir reproduksi & kesamaan keputusan

- **G1 · Paket audit & fixture tidak tersedia.** Seluruh §3 bergantung pada ZIP eksternal + `backtest.cjs` yang tidak ada di workspace; hash `RealStrategyBacktestService.js` lokal sudah berbeda dari acuan (`823e760…` vs `0499236…`), sehingga `extract.py` tidak bisa dijalankan pada salinan lokal. Tanpa PR-1 (manifest + fixture), PR-2..PR-7 tidak punya pembanding.
- **G2 · Tidak ada katalog/perencana profil.** Tidak ada `trendFollowingBtcProfiles.js`, `tfMarketContext.js`, `tfTradePlan.js`, `tfPositionSize.js`; `calculateRiskConfig` hanya ATR dari close sinyal. Tidak bisa menjalankan `stop5` (5% dari limit), `stopPivot`, `rrRuang`, `searah90`, `rr5` (via `tfProfile`), `rrMomentum`.
- **G3 · Perencanaan dihitung pada harga close sinyal, bukan setelah harga retest diketahui.** `RealStrategyBacktestService.js:2223-2228` memanggil `calculateRiskConfig(price, atr, …)` sebelum `pendingOrder.limit` (`:2278-2285`) dihitung. Untuk stop persen (`E × p`) `d` bergantung pada `E`; `plannedRR` saat ini selalu `tpMult/slMult`.
- **G4 · Kunci breakout berbasis indeks array.** `trendFollowingEntry.js:415` `breakoutKey = ${htfTrend}:${idxMTF}`; panduan §4.3(4) mewajibkan kunci stabil berisi **waktu buka 1h + arah** untuk data bergulir. Pada data yang digeser/rolling, indeks bisa berulang → breakout baru gagal dikenali atau breakout lama terblokir.
- **G5 · Konteks live tanpa EMA/ADX HTF.** `BotEngine.js:1444` → `engineIndicators.js:45-67` tidak mengisi `emaFastHTF/emaMidHTF/emaSlowHTF/adxHTF`; `trendFollowingEntry.js:322-325` fallback ke EMA entry-TF & `adxHTF = null` (ADX fail-open `:54,62`). Keputusan live ≠ backtest. Selain itu `_fetchHtfCandles` (`BotEngine.js:2012`) hanya meminta 50 candle (termasuk candle berjalan) → EMA50 & 120 candle pivot tidak tersedia; `htfIdx` live `htfCandles.length−2` (`BotEngine.js:1476`) tidak toleran terhadap candle berjalan yang tidak selalu ada.
- **G6 · Momentum 90 hari tidak mungkin dihitung di live.** `_dailyTrendCache` hanya `{ dailyTrend, dateMap }` (`BotEngine.js:2001`); `_refreshDailyRegime` meminta 120 candle harian (`:1979`) — jumlah cukup, tetapi close/tanggal tidak disimpan. Profil `BTC_ALIGN90_2R` tidak bisa divalidasi di server/bot.
- **G7 · Isolasi state.** TF memakai singleton proses (`indicators.js:786-797`) dengan `_trendState` + `_donchianCache` (`TrendFollowingStrategy.js:62-64`). Backtest multi-tipe memanggil `resetTrendState` per run (`RealStrategyBacktestService.js:1409-1413`), tetapi dua bot/replay paralel dalam satu proses berbagi instance yang sama (melanggar T07 dan prinsip `runId/botId/...`). `_trendState` juga tidak menyimpan status D1/momentum per run.
- **G8 · Model eksekusi `paper_v1` belum ada, dua model belum dipisah.** Backtest = `audit_v1` (`pendingOrder` diganti sinyal baru, `RealStrategyBacktestService.js:2277-2303`); bot = menahan slot (`BotEngine.js:1410`), fill dry-run di limit vs live di harga pasar dengan drift guard (`:2109-2122`), tanpa penyimpanan quote/timestamp. Tidak ada flag `model: "audit_v1" | "paper_v1"`.

### P1 — diperlukan sebelum penilaian hasil

- **G9 · Risiko efektif live ≠ backtest.** `BotEngine._handleSignal` (`:2802-2803`) memakai `options.riskPerTrade ?? this.config.riskPerTrade` (induk 0,05 di `TS_COMPONENT_BASE:267`) untuk strategi tunggal; `applyLegRiskShare` hanya di jalur multi-AF (`:3406-3432`). Backtest memakai `applyLegRiskShare(riskShareForType(...))` (`RealStrategyBacktestService.js:2476-2479`). Juga `calcPositionSize` membulatkan ke 0,001 (`indicators.js:899-905`) dan `_handleSignal` menaikkan ke `MIN_LOT` (`:2810-2845`) — melanggar aturan "jangan menaikkan kuantitas demi minimum lot" dan T15.
- **G10 · DD & ekuitas belum mark-to-market.** `_computeTripleStats` (`realBacktestReport.js:73-80`) menghitung DD dari trade selesai; `equity.push` per bar di loop (`RealStrategyBacktestService.js:1922`, `:2301`, …) hanya berisi `capital` realisasi dan hasilnya tidak dipakai untuk statistik (`:2579` memanggil `_computeTripleStats`). Tidak memenuhi definisi DD §1/§12.2 (`equity = saldo + floating − biaya`, DD dari tutup 15m/menit, T23 `ddMark ≥ ddClosed`).
- **G11 · Gate `tfRequireStrongTrend` tidak konsisten & fail-open.** Backtest: `if (cfg.tfRequireStrongTrend && dailyTrendCache && dailyRegime !== "STRONG_TREND")` (`RealStrategyBacktestService.js:2119`) — bila `dailyTrendCache` kosong (fetch D1 gagal), gate terlewati; `applyRegimeGate` mengizinkan `UNKNOWN` (`dailyRegimeGate.js:121-123`). Live memakai leg override dengan aturan tanpa bypass (`BotEngine.js:1486-1497`) — tapi live juga tidak menolak `UNKNOWN` dari `applyRegimeGate` secara eksplisit (kondisi `!== "STRONG_TREND"` memang menolak `UNKNOWN`; hanya beda jika `tfRequireStrongTrend` false). Perlu perilaku profil ketat yang eksplisit: `UNKNOWN` → tolak dengan `reasonCode`.
- **G12 · Biaya/funding default tidak sama dengan audit.** Funding aktif default di backtest (`RealStrategyBacktestService.js:1768-1770`) — kontrol audit harus eksplisit `simulateFunding:false` (panduan §10.1 sudah mencontohkannya, §3.2 CLI tidak menyebut). `evaluateFeeEdgeGate` di backtest tidak aktif untuk TS (`minEdgeFeeMultiple` undefined) sedangkan live default 5 (`BotEngine.js:213`) — perbedaan gerbang. Slippage 0,0005 hanya bila `enableSlippage` (route default `false` `backtest.js:840`), panduan meminta `true`.
- **G13 · Lot/tick, reservasi atomik, dan `pairSlMultiplier`.** Belum ada pembulatan tick/step, minimum notional, pemeriksaan margin/likuidasi, reservasi risiko atomik per rencana; `pairSlMultiplier` mengalikan SL & TP (`RealStrategyBacktestService.js:2245-2246`) — panduan meminta 1 untuk semua kontrol dan tidak boleh dobel; `applyPairTierToBacktestParams` menulis `parameters.riskPerTrade *= positionSizeAdjustment` (bisa mengubah anggaran 0,0035 → lebih kecil tanpa terlihat).
- **G14 · Data / warmup / berhenti pada gap.** Backtest memakai `warmup = max(emaSlow, atrPeriod, 30) + 2 = 32` bar entry (`RealStrategyBacktestService.js:1627`) dan hanya cek `entryCandles.length < 60` (`:2488`); tidak ada validasi 50 candle 4h tertutup, 120 candle 4h untuk pivot, 22 candle 1h, bucket 1h lengkap, candle belum tutup, data sintetis, atau penanda kualitas data. `htfIdx = htfPtr[i] − 1` untuk EMA/ADX sudah benar (`:2026`), tetapi belum ada pemisahan `trend4hClosedAt` vs `level4hClosedAt`.
- **G15 · Persistensi & audit trail.** Job store in-memory (`BacktestJobService.js:82`); tidak ada entitas Run/Decision/Plan dengan versi & hash konfigurasi; `Trade` DB tak punya `profileVersion`/`model`; CSV belum punya kolom profil, entry limit, RR realisasi, biaya per R. Cache key hasil belum memasukkan profil/versi/model/biaya/sumber data.

### P2 — integrasi, UI, validasi

- **G16 · API/validasi.** Tidak ada validasi `tfProfile` (`PROFILE_DISABLED`, `PROFILE_CONFLICT`, 400/422/403, `{code, field, message, requestId}`), tidak ada penolakan `PROFILE_CONFLICT` untuk Scalping/Swing/campuran, tidak ada `liveEligible:false` per versi profil, tidak ada hash konfigurasi kanonik. `liveTradeTypeGate.js:36` tetap mengizinkan Intraday/Swing per strategi tanpa melihat versi profil.
- **G17 · Frontend.** Tidak ada pemilih profil BTC, status riset, parameter terkunci, risiko akun, jarak SL, RR rencana vs realisasi; tidak ada peringatan data terpotong; `runTrendFollowing` offline (`strategyBacktest.js:133-167`) berbeda total dari mesin server sehingga hasil offline tidak bisa dipakai untuk reproduksi; `paramMeta` FE masih menjual partial/trailing (`backtestStrategies.js:161-162,445`) yang tidak relevan dengan reproduksi `fixed`.
- **G18 · Metrik & validasi.** Tidak ada CAGR, time in market, E[R], Ulcer, VaR/tail, Calmar, WR impas, segmentasi tahun/rezim/arah, bootstrap blok berpasangan (seed 27122026, 10.000×), stress biaya (`adverse25`, `plus2bpsSide`, `adverseCarry1bp`, `costly`), walk-forward 5 jendela §12.1 (runner lama `GAP_POLICY_5` berbeda), laporan keputusan per profil.
- **G19 · Dokumentasi tidak sinkron.** `docs/TS_TF.md:86,231` vs kode (`strategyDefaults.js:544-545`, `trendFollowingEntry.js:174-185`); `scripts/trend-following-10y-backtest.js:592,613` double lag; `docs/TS_TF.md:115` milestone "1R/2R" vs `RealStrategyBacktestService.js:1649-1650` (`slPlusM1R/M2R`, default 1.0/2.0).
- **G20 · Operasional/insiden.** Belum ada shadow mode per profil, prosedur stop/rollback yang diuji, rekonsiliasi `RECONCILING`, idempotensi niat order (ID fill vs ID order), penanganan partial fill & restart (T17–T18).

---

## 5. Konflik panduan dengan kode/arsitektur saat ini

1. **State global vs isolasi per-run.** Panduan §2 menuntut state per `runId/botId/exchange/symbol/tradeType/profileVersion`; kode memakai singleton `TrendSurgeUmbrella` (`indicators.js:786-797`) dengan state internal (`TrendFollowingStrategy.js:61-64`). Dua bot/replay paralel akan saling mengganggu kecuali state dipindah ke parameter atau instance per run.
2. **Perencana "setelah harga retest diketahui" vs arsitektur `calculateRiskConfig` saat ini.** `calculateRiskConfig(price, atr, signal, component, opts)` hanya menerima harga sinyal dan ATR; tidak ada snapshot/pivot/level/momentum. Integrasi butuh titik baru setelah `limit` dihitung (`RealStrategyBacktestService.js:2277-2303` dan `BotEngine.js:2141-2168`), bukan sekadar menambah cabang di `calculateRiskConfig`.
3. **Dua aturan waktu 4h.** Panduan §4.1 sengaja memisahkan `htfPtr[i]−1` (EMA/ADX) dan `openTime+4h ≤ decisionAt` (pivot/ATR alternatif). Kode saat ini hanya punya `htfPtr` (`realBacktestSupport.js:497-506`) untuk EMA/ADX/ADX gate; belum ada indeks level kedua. Membuat snapshot tunggal `buildTfSnapshot` yang memuat dua indeks adalah desain yang tepat.
4. **ADX fail-open di evaluator.** `detectHTFTrend` mengizinkan ADX `null` (`trendFollowingEntry.js:54,62`), sedangkan backtest menutupnya dengan gate terpisah (`RealStrategyBacktestService.js:2083-2098`) dan live tidak (karena `adxHTF` tidak pernah terisi). Panduan §4.3(1) meminta "tolak sinyal pada mode ketat" bila seri belum siap.
5. **Kebijakan D1.** Panduan memetakan tanggal D ke D−1 sekali; backtest sudah melakukannya (`RealStrategyBacktestService.js:1572-1575`), live juga (`BotEngine.js:1992-2000`), tetapi `scripts/trend-following-10y-backtest.js:592,613` melakukan lag kedua (D−2) — skrip riset ini menghasilkan angka yang tidak sebanding dengan kontrol §3 bila dipakai apa adanya.
6. **Anggaran risiko.** Default `riskPerTrade` 0,05 = cap gabungan yang dibagi 1:2:2 (Intraday 0,02), bukan 0,0035. Backtest memakai override absolut 0,0035 di `typeOverrides.Intraday` (didukung `applyLegRiskShare`), tetapi live single-strategy tidak (`BotEngine.js:2802`). Selain itu `applyPairTierToBacktestParams` mengalikan `parameters.riskPerTrade` dengan `positionSizeAdjustment` (default FE PairClassifier) — bisa membuat risiko efektif ≠ 0,0035 kecuali `pairSlMultiplier:1` & `pairTier` eksplisit (sudah ada `hasExplicitPairTier` `applyPairTierToBacktestParams.js:67-72`).
7. **`simulateFunding` default aktif** di backtest (`RealStrategyBacktestService.js:1768-1770`), sedangkan kontrol audit memakai funding nol; sudah diatasi dengan `simulateFunding:false` di payload/template, tetapi belum ada penjaga yang menolak kombinasi tanpa itu untuk reproduksi.
8. **Gerbang biaya live vs backtest.** `minEdgeFeeMultiple` default live 5 (`BotEngine.js:213`) tidak ada di defaults TS (backtest nonaktif) — keputusan sinyal bisa berbeda di live walau semua parameter lain sama.
9. **`calculatePositionSize` kelas & `calcPositionSize` indikator** berbeda dari rumus audit (`qty = riskCash / d`): yang pertama mengalikan leverage (`TrendFollowingStrategy.js:163`), yang kedua membulatkan ke 0,001 (`indicators.js:904`) — panduan melarang keduanya untuk profil ketat (§7.3).
10. **Partial TP/trailing default di FE** (`backtestStrategies.js:161-162,445`; `strategyBacktest.js:160-166`) dan `TrendFollowingStrategy` konstruktor `tpMode:"partial"` (`:55`) bertentangan secara operasional dengan reproduksi `tpMode="fixed"` / `full`; meskipun `runMultiTypeBacktest` menormalkan `fixed→full` (`realBacktestSupport.js:197-213`), FE dan docs masih menampilkan opsi lama.

---

## 6. Inkonsistensi internal dalam panduan

1. **Penamaan profil vs skenario.** Enam ID profil (`BTC_ATR_2R`, `BTC_PCT5_2R`, `BTC_ATR_5R`, `BTC_ALIGN90_2R`, `BTC_LEVELS`, `BTC_PIVOT_2R`) dipetakan ke nama CSV (`acuan`, `stop5`, `rr5`, `searah90`, `rrRuang`, `stopPivot`), tetapi §5.1 menyebut "profil `tren20`", §6.2 menyebut "varian audit `rrMomentum`", §15 memuat 27 skenario (`atr4j`, `atr1hri`, `stop4`, `stop6`, `stop5TP3ATR`, `stop5Ruang`, `stop5Tren20`, `rr1`, `rr3_5`, `rr4_5`, `pivotRuang`, `tanpaD1`, `transisiBoleh`, `searahD1`, `cukup90`, `tren15`, `tren20`, `tren25`, `datar`, `searah90`, `lawan90`). Pembaca bisa mengira `tren20`/`rrMomentum` adalah profil yang harus dibuat; sebenarnya itu skenario audit yang hanya perlu ada di harness riset, bukan katalog `resolveTfProfile`. Perlu daftar tegas mana yang masuk katalog profil (`profileId`) dan mana yang menjadi opsi harness (`scenario`).
2. **Prioritas profil.** §1 menyebut `BTC_PCT5_2R` prioritas, tetapi §13 PR-3 mengurutkan `acuan` → `stop5` → `rr5` → `searah90` → pivot & RR dinamis; `BTC_ATR_5R` belum masuk urutan PR-3 secara eksplisit (hanya "5R" pada kalimat "Mulai dari acuan, stop 5%, 5R dan filter searah").
3. **Batas data Binance.** §1 menulis Binance sampai 1 Okt 2026 UTC, §12.1 meminta perbandingan satu rentang dipotong sebelum 2 Okt 2026 UTC (konsisten), tetapi §3.2 menyebut "Data Binance berakhir lebih awal dari batas itu" dan `END=2026-12-27` (batas pengujian Bitstamp) — perlu penegasan bahwa `END` global hanya untuk CLI, bukan periode efektif Binance.
4. **Node 25.8.1 vs lingkungan.** Panduan menyebut Node 25.8.1 untuk reproduksi; mesin ini Node v24.14.0. Perlu ditetapkan versi minimum yang benar-benar diuji (perbedaan perilaku floating-point/`Math`/`Intl` kecil, tetapi determinisme angka 8 desimal bisa sensitif).
5. **`docs/TS_TF.md` vs isi panduan.** Panduan §2 meminta "Perbarui setelah perubahan lulus pengujian", tetapi `TS_TF.md` saat ini sudah berbeda dari kode (Scalping 1.5/3.0 di `:86`, label "EMA9 Retest" di `:231`, "SL+ milestones 1R/2R" di `:115`).
6. **Klaim "cek biaya" di §4.3(5) vs gate aktif.** `evaluateFeeEdgeGate` aktif di live (default 5×) tetapi tidak di backtest TS (parameter tak di-set) — panduan meminta gate biaya diperiksa sebelum order; perlu dinyatakan perilaku mana yang menjadi acuan reproduksi.
7. **Klaim §1 "Stop 5% mengurangi DD, dengan konsekuensi durasi … CAGR historis hanya 1,09% dan 1,16%"** konsisten dengan angka tabel (11,4% / 11,12% selama ~10 tahun), tetapi tidak menjelaskan periode Binance yang hanya ~9,1 tahun; bukan kontradiksi, hanya perlu kehati-hatian.
8. **`tpMode` di §10.1 vs §10.2.** §10.1 meminta `tpMode: "fixed"` di permintaan, `full` di mesin; §10.2 contoh resolusi profil memuat `"tpMode": "full"` — konsisten, tetapi belum dijelaskan bagaimana frontend/API harus menolak `partial` untuk profil (aturan `PROFILE_CONFLICT` hanya menyebut "konflik tpMode" tanpa contoh).
9. **Status payload HTTP.** §10.1 menyatakan "Payload HTTP belum dikirim ke server saat penyusunan dokumen" — berarti kontrol §3.2 dijalankan lewat CLI `backtest.cjs`, bukan API; dokumen tidak menyediakan perintah API/curl yang setara untuk reproduksi.
10. **Kelengkapan matriks T.** T01–T21 P0 mencakup restart/rekonsiliasi/partial fill (T17–T18) yang objeknya (adapter bursa) belum ada di repo; tanpa adapter tiruan, T17–T18 tidak bisa dijalankan pada PR-4 seperti klaim §13 ("T08–T18 lulus").

---

## 7. Rencana implementasi yang disarankan (bertahap, risiko rendah dulu)

Prinsip: semua fitur baru **off by default** (flag env `TF_BTC_PROFILES=0` + `parameters.tfProfile` hanya dikenal bila flag aktif); tanpa `tfProfile`, jalur lama tidak berubah satu baris pun perilakunya; setiap fase punya uji keluar yang objektif; jangan ubah default global (`strategyDefaults`, `dailyRegimeGate`, `typeRiskLadder`) untuk kepentingan BTC.

### Fase 0 — Persiapan & pengamanan acuan (tanpa perubahan produksi)
- Dapatkan `Quantara_BTC_Audit.zip`, `Quantara_BTC_ATR_RR_Audit.zip`, `Quantara_BTC_ATR_RR.pdf`; simpan di lokasi tim di luar Git (atau `backtest-reports/audit/` yang sudah di-ignore).
- Buat worktree/arsip `733ccf29` (`git archive` + symlink `node_modules`/`backtest-reports`) untuk menjalankan `verify.py`, `prepare.py`, `analyse.py`, `extract.py`; catat sha256 semua input.
- Simpan fixture kecil deterministik: transaksi referensi §11.2 (satu menang, satu rugi), OHLCV 15m/1h/4h/1d secukupnya yang mereproduksi bar 1–3 Nov 2017 & 19 Des 2018, dan contoh-contoh §6.4 sebagai JSON di `test/fixtures/tf-btc/`.
- Tuliskan keputusan terbuka: versi Node yang diuji, daftar `profileId` katalog vs `scenario` harness, apakah `paper_v1` = default bot atau hanya backtest.

### Fase 1 (PR-1) — Harness reproduksi & manifest
- `scripts/research/tf-btc-replay.js`: pemutar offline yang memanggil `runMultiTypeBacktest` dengan konfigurasi kontrol §3.2 (`activeTypes:["Intraday"]`, `selectedComponents/tsActiveRacers:["TREND_FOLLOWING"]`, `tsCombinationMode:"race"`, `tpMode:"fixed"`, `pairSlMultiplier:1`, `simulateFunding:false`, `enableFees:true`, `enableSlippage:true`, fee Binance/bitstamp, `typeOverrides.Intraday`), tanpa `lagDailyCandles`; output manifest + trades + equity + diff pertama.
- Skrip pembanding terhadap `hasil/transaksi.csv` (port logika pemeriksaan Python §3.2 ke Node atau panggil Python yang sama) dan pemeriksaan 170/143 Binance + Bitstamp.
- **Gate:** kedua kontrol Binance cocok (313 baris) sebelum lanjut. Bila belum cocok, cari selisih pertama dengan alasan (D1, indeks HTF, pending, cooldown, fee/funding).
- Perbaiki `scripts/trend-following-10y-backtest.js` agar tidak double-lag: tambah flag `--legacy-daily-lag` (default mati), dan catat bahwa laporan lama memakai lag ganda. Ini skrip riset, bukan produksi — aman.

### Fase 2 (PR-2) — Konteks, waktu, isolasi state
- `trendFollowingEntry.js`: kunci breakout berbasis waktu buka 1h + arah. Karena mengubah perilaku default berpotensi mengubah hasil lama, tambahkan opsi `config.tfBreakoutKeyMode = "time" | "index"` dengan default `"index"` (perilaku lama) dan `"time"` untuk profil/flag. Uji T06.
- `BotEngine`: bangun `emaFastHTF/emaMidHTF/emaSlowHTF/adxHTF` di `attachHtfContext`/engine (bisa lewat helper bersama `tfMarketContext`), fail-closed bila `null`; tambah jumlah candle `_fetchHtfCandles` minimal 120 tertutup + 1 berjalan; samakan aturan `htfIdx` (tutup terakhir) & D1 `D−1`; simpan close + tanggal D1 di `_dailyTrendCache` untuk `momentum90`.
- Isolasi state: buat `TrendFollowingStrategy`/`TrendSurgeUmbrella` per run (bukan singleton) atau pindahkan `_trendState`/`lastDonchianBreakoutKey` ke objek state yang diteruskan adapter (WeakMap per adapter). Uji T07.
- Uji T01–T07 sebagai unit test murni (fixture jam 03.45/23.45, ambang regime, prefix lookahead).

### Fase 3 (PR-3) — Katalog profil & perencana murni
- `src/config/trendFollowingBtcProfiles.js` (`resolveTfProfile`): katalog versi 1 (6 profil), skema §10.2, validasi & kode error; `TF_BTC_PROFILES` env flag.
- `src/core/strategy-engine/ts/tfMarketContext.js` (`buildTfSnapshot`): indeks `indexByEntry[i]`, `trend4hClosedAt` (`htfPtr−1`), `level4hClosedAt` (`openTime+4h ≤ decisionAt`), EMA/ADX 4h, ATR 15m, pivot 15m/4h (algoritma §6.1), `momentum90`, `strength`, kualitas data.
- `src/core/strategy-engine/ts/tfTradePlan.js` (`buildTfPlan`): urutan gate §6.3, semua metode stop/target (`atr`, `entry_fraction`, `atr_slow`, `pivot`, target `fixed_r`, `level_4h`, `momentum`), rencana immutable dengan `planId`, alasan penolakan terstruktur.
- Urutan implementasi profil: `BTC_ATR_2R` → `BTC_PCT5_2R` → `BTC_ATR_5R` → `BTC_ALIGN90_2R` → `BTC_PIVOT_2R` → `BTC_LEVELS`. (Skema pivot/level masuk di fase ini tetapi boleh menyusul setelah 4 profil pertama lulus.)
- Uji: semua baris §6.4, T04, T05, T11, T12, T13; tanpa pengali ganda.

### Fase 4 (PR-4) — Integrasi risiko, sizing, biaya, dua model eksekusi
- `src/core/risk-engine/tfPositionSize.js` (`sizeTfPlan`): rumus §7.2 & §7.3 (budget min, `lossPerBTC`, floor `stepSize`, minimum, tolak `BELOW_MIN_QTY`), tick rounding; integrasi ke backtest di titik setelah `pendingOrder.limit` diketahui dan sebelum `evaluateFeeEdgeGate`/pembuatan pending (`RealStrategyBacktestService.js:2277`), tanpa mengubah jalur non-profil.
- Pastikan `riskPerTrade` efektif 0,0035 sekali (T14), `pairSlMultiplier` wajib 1 untuk profil (tolak jika ≠1), `simulateFunding:false` untuk `audit_v1`.
- Pisahkan model: `audit_v1` (pending replace, TTL bar, fill limit) dan `paper_v1` (tahan slot, TTL timestamp, deviasi ≤ 0,25 ATR, urutan tick/stop-first + `AMBIGUOUS_BAR`, `END`/mark-to-market terpisah). Di backtest, tambahkan mode `paper_v1` sebagai opsi; di bot, mapping `_queueTrendFollowingRetest`/`_processTrendFollowingPending` ke perilaku profil dengan flag. Uji T08–T18 (T17–T18 butuh adapter bursa tiruan).
- Metrik DD: hitung equity per bar (saldo + floating − fee belum dibukukan) dan laporkan `ddMark` & `ddClosed` terpisah (T23) — tambahkan ke hasil backtest tanpa menghapus `maxDrawdown` lama.
- Perbaiki `BotEngine._handleSignal` untuk profil: pakai `sizeTfPlan`/`applyLegRiskShare` eksplisit dari `signalOptions.riskPerTrade` rencana, jangan naikkan ke `MIN_LOT` di luar anggaran (atau tolak `BELOW_MIN_QTY`), dan jangan pakai `calculatePositionSize` berleverage.

### Fase 5 (PR-5) — Kompatibilitas tipe & manajemen exit
- `PROFILE_CONFLICT` bila `tfProfile` dipasangkan dengan Scalping/Swing/campuran (`activeTypes` bukan `["Intraday"]`), sambil tetap membiarkan pilihan tanpa profil.
- Pastikan tidak ada jalur exit kedua: `tpMode fixed/full`, Trailing/Partial TP user tetap seperti biasa di luar run profil; `tfProfile` tidak menyentuh `slPlus*`/trailing. Uji T19, T20.

### Fase 6 (PR-6) — API, job, persistensi, UI, ekspor
- `routes/backtest.js`: validasi `parameters.tfProfile` sebelum `createJob` (400 bentuk salah, 422 kombinasi tak didukung, 403 akses), error `{code, field, message, requestId}`; `filterActiveTypes` error → 422; tolak `entry_timeframe` untuk multi-tipe; teruskan `tfProfile` ke job.
- `runBacktestJob.js`: materialisasi profil via `resolveTfProfile` setelah merge per tipe & validasi akhir (termasuk hash konfigurasi kanonik, versi, model); meta hasil menyimpan `profileId/profileVersion/model/warnings/clamped`; blokir `PROFILE_DISABLED`.
- Simpan Run/Decision/Plan di hasil job (JSON hasil & riwayat/DB aditif): `profileId`, `version`, `model`, `entryLimit`, `plannedRR`, `riskFraction`, `reasonCode`, `pivotAt`, dll. (kolom atau `meta` JSON yang kompatibel).
- CSV: tambahkan kolom baru di belakang (`profileId`, `profileVersion`, `model`, `entryLimit`, `plannedRR`, `rrRealized`, `riskPerTradeEffective`, `exitModel`, `reasonCode`) di BE `BacktestCsvService.js`/`tradeExportCsv.js` dan FE `tradeExportCsv.js`/`multiSheetTradeExport.js`; pertahankan urutan kolom lama (uji `test/fe-be-parity.test.js`).
- FE: pemilih profil BTC hanya muncul saat `Intraday` dipilih sendiri di `useBacktest.js`; tampilkan status riset, parameter terkunci, risiko akun, jarak SL, RR rencana vs realisasi; peringatan data terpotong; matikan/beri label jalur offline `runTrendFollowing` untuk profil.
- Uji T21–T26.

### Fase 7 (PR-7) — Validasi
- Tambahkan metrik §12.2 (CAGR, time in market, E[R], Ulcer, VaR/tail, Calmar, WR impas, segmentasi) ke `realBacktestReport.js` / laporan riset; bootstrap blok berpasangan (10.000×, seed `27122026`) dan stress biaya (`adverse25`, `plus2bpsSide`, `adverseCarry1bp`, `costly`).
- Walk-forward 5 jendela §12.1 dengan pemanasan sebelum jendela, mulai flat, tanpa pending terbawa (jangan pakai `GAP_POLICY_5`); laporkan keputusan per profil sesuai §12.3.

### Fase 8 (PR-8) — Observasi & operasi
- Shadow/paper per profil di BTC dengan `liveEligible:false`; gate per versi profil di `liveTradeTypeGate.js`; monitoring harian §14; prosedur stop/rollback & rekonsiliasi; uji restart/order tak pasti/drift/duplikasi sebelum paper.

---

## 8. Apa yang aman dikerjakan lebih dulu vs perlu validasi

**Aman (tidak mengubah perilaku default; bisa paralel):**
- Fase 0–1: harness replay, fixture, manifest, pembanding CLI, perbaikan skrip riset double-lag (di balik flag).
- Modul murni baru (`tfMarketContext`, `tfTradePlan`, `tfPositionSize`, `trendFollowingBtcProfiles`) beserta unit test §6.4 dan T01–T13 — selama tidak diimpor jalur produksi tanpa flag.
- Perbaikan dokumen (`docs/TS_TF.md` setelah kode stabil), penambahan kode error terstruktur di API, kolom CSV tambahan di belakang, `meta` hasil job.
- Perbaikan live yang jelas bug dan sudah dibuktikan panduan §14: mengisi `emaFastHTF/emaMidHTF/emaSlowHTF/adxHTF` (dengan fail-closed), menaikkan jumlah candle HTF, menyimpan close D1 — tetapi ini mengubah keputusan live, jadi tetap di balik flag dulu dan dibandingkan dengan backtest pada data yang sama.
- Penggantian kunci breakout berbasis waktu: harus di balik mode (`index` tetap default) sampai reproduksi membuktikan tidak ada perubahan angka.

**Perlu validasi / persetujuan sebelum aktif:**
- Mengubah default `riskPerTrade` live single-strategy ke pembagian per tipe (0,05 → 0,02 atau 0,0035) — dampak langsung ke ukuran posisi semua bot.
- Mengaktifkan `tickSize/stepSize/minNotional` nyata dan menolak order di bawah minimum; menghapus `MIN_LOT` bump di `_handleSignal` untuk profil (dan memutuskan apakah untuk non-profil juga).
- `paper_v1` untuk bot (pending menahan slot vs diganti; fill di harga pasar + drift guard; TTL berbasis timestamp).
- Perhitungan DD mark-to-market sebagai metrik utama (mengubah angka historis yang dilihat pengguna).
- Mengubah gerbang biaya live (`minEdgeFeeMultiple 5`) atau menormalkan funding default.
- Profil apa pun untuk live/paper nyata: wajib melewati PR-7 dan persetujuan terpisah (§12.3); dengan frekuensi `stop5` ~10 posisi/tahun, target 30 posisi prospektif bisa memakan beberapa tahun — pisahkan kelulusan teknis (replay) dari bukti pasar baru.

---

## 9. Lampiran — bukti verifikasi lokal

- `git cat-file -t 733ccf29…` → commit; `git rev-list --count 733ccf29..HEAD` → 16; `cb40396` ada di FE (10 commit di belakang HEAD).
- `shasum -a 256 src/modules/backtest/services/RealStrategyBacktestService.js` → `823e7600…`; `git show 733ccf29:… | shasum -a 256` → `0499236502dbe022551d54a504ea674156ec4e2b78b2c42dec44317d9ca23082` (cocok panduan).
- `diff` blok `TS_COMPONENT_BASE` & `TREND_FOLLOWING` antara `733ccf29` dan HEAD → identik.
- Cache `backtest-reports/wyckoff-research-2026-10-02/BTCUSDT_{15m,1h,4h,1d}.json`: 319.390 / 79.861 / 19.980 / 3.333 candle (15m, 4h, 1d cocok panduan; 1h tidak disebut di panduan).
- `node --test test/trend-following-mtf.test.js test/trend-following-live-retest.test.js test/liveTradeTypeGate.test.js` → 10/10 lulus; `node test/TrendFollowingStrategy.test.js` → 24/24; `node test/strategy-defaults-legs.test.js` → lulus; `node test/backtest-live-parity.test.js` → 7/7.
- Grep `tfProfile|BTC_ATR_2R|BTC_PCT5_2R|BTC_ALIGN90|BTC_LEVELS|BTC_PIVOT|tfMarketContext|tfTradePlan|tfPositionSize|trendFollowingBtcProfiles|audit_v1|paper_v1` di `src/ scripts/ test/ docs/` (BE) dan `src/` (FE) → 0 hasil.
- `ls /Users/fahras/Downloads`, `find /Users/fahras -maxdepth 3` → tidak ada `Quantara_BTC_Audit*`, `Quantara_BTC_ATR_RR*`, `extract.py`, `analyse.py`, `backtest.cjs`.
- `scripts/walkforward/trend-following/intraday.js:1-8` → `stubMain` → `runWalkforwardMain.js:55-60` `GAP_POLICY_5`; `lib/windows.js:8-14` (2020-01-04..2024-05-22).
- Laporan `backtest-reports/trend-following/2026-09-30T12-15-09_…json`: 381 trade, return 56,25%, DD 37,23%, PF 1,12, `dailyRegimeAlignment: "prior-day-close"`, `funding: false` (dihasilkan skrip yang saat ini double-lag).
