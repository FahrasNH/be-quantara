# Quantara · BTC P1

Simulasi ini membandingkan kontrol Swing TP 5%, kandidat Swing TP 8% dan keputusan hipotetis model. Ketiganya menggunakan Intraday yang sama. Setiap simulasi memakai satu saldo BTC dan paling banyak satu posisi aktif. Kode riset membaca berkas lokal, melatih model sementara di memori, lalu menulis hasil ke direktori baru. Tidak memerlukan API key atau database.

## Menjalankan replay

Dari root backend, gunakan empat berkas JSON dengan awalan yang sama. Contoh berikut memakai data BTCUSDT yang sudah tersimpan di proyek.

```sh
npm run research:btc-p1 -- --dir backtest-reports/wyckoff-research-2026-10-02 --symbol BTCUSDT --from 2021-01-01 --until 2026-10-02 --out tmp/p1-base

npm run research:btc-p1 -- --dir backtest-reports/wyckoff-research-2026-10-02 --symbol BTCUSDT --from 2021-01-01 --until 2026-10-02 --out tmp/p1-stress --stress

node --test test/btc-p1-research.test.js test/swing-btc-planner.test.js test/swing-btc-backtest.test.js test/TrendFollowingStrategy.test.js
```

- `--symbol` menerima `BTCUSD` atau `BTCUSDT` sebagai nama sumber harga. Empat berkas yang diperlukan ialah `BTCUSDT_5m.json`, `BTCUSDT_15m.json`, `BTCUSDT_4h.json` dan `BTCUSDT_1d.json`. Ganti awalan untuk BTCUSD.
- Setiap berkas berisi array berurutan dengan angka `timestamp` (waktu buka UTC dalam milidetik), `open`, `high`, `low`, `close`, dan `volume`. Sertakan riwayat sebelum tanggal awal untuk pemanasan indikator dan pelatihan model. Minggu dihitung mulai Senin UTC dengan tujuh hari lengkap.
- Rentang adalah `[from, until)` UTC. Tanggal akhir eksklusif. Input harus mencakup seluruh rentang. Duplikat dan harga tidak valid menggagalkan proses. Bar di luar kisi waktu dilewati dan jumlahnya tercatat. Periksa `audit` sebelum menafsirkan hasil. Celah waktu tetap bisa menyebabkan harga menyentuh level tanpa teramati.
- Saldo awal bawaan `0.08290353584160688` BTC meneruskan audit historis. Gunakan `--equity-btc` untuk skenario lain. Tidak ada tambahan modal. Setiap jalur yang dievaluasi direset pada tanggal awal.
- Untuk menguji data baru, pertahankan input lama dan tambahkan candle tertutup secara kronologis. Ulangi memakai tanggal mulai, aturan, dan modal yang sama dengan `--until` serta direktori keluaran baru. Jangan memulai ulang saldo setiap hari. Bandingkan catatan baru setelah tanggal pembekuan konfigurasi. Proses ini adalah replay lokal dan tidak menjalankan layanan pemantauan otomatis.

## Profil dan nilai kontrak

| Parameter | Intraday | Swing kontrol | Swing P1 |
|---|---|---|---|
| Identitas | `BTC_INTRADAY_SL5_TP10_V1` | `BTC_SWING_TP5_TRANSITION_V1` | `BTC_SWING_TP8_TRANSITION_V1` |
| Kondisi D−1 | Kekuatan ≥ 0,8 | 0,5 ≤ kekuatan < 0,8 | Sama seperti kontrol |
| Tren | ADX 4 jam ≥ 35 | ADX mingguan ≥ 25 | Sama seperti kontrol |
| Entry | Breakout 1 jam, retest 0,5 ATR 15 menit, TTL 12 bar | Penutupan 4 jam | Penutupan 4 jam |
| Risiko | 0,35% | 0,2625% | 0,2625% |
| Stop | 5% dari limit | 2,5 ATR dalam 1–5% | Sama seperti kontrol |
| Target harga | 10% | 5% | 8% |

Kekuatan harian dihitung dari nilai absolut selisih EMA9 dan EMA21 dibagi ATR14. Sinyal memakai detektor Trend Following, Donchian, ADX dan indikator yang digunakan backend. Minimum ATR relatif terhadap harga masing-masing 0,4% dan 0,8%. Volume harus mencapai rata-rata 20 bar. Tidak ada trailing, partial TP atau batas 24 jam. Ketika pending Intraday terisi, TP baru diperiksa mulai bar 15 menit berikutnya. Jika stop dan TP tersentuh dalam satu bar eksekusi 5 menit, stop diutamakan. Posisi yang belum ditutup pada akhir data dilaporkan terpisah dan dinilai pada penutupan terakhir.

Ukuran COIN-M menggunakan kontrak USD 100 yang dibulatkan ke bawah. Risiko sebelum biaya per kontrak adalah `100 × abs(1/entry − 1/stop)` BTC. Jumlah yang kurang dari satu kontrak dilewati. Pembagi sizing berbasis harga linear tetap berlaku untuk mesin backtest umum. Jalankan perintah di atas untuk membandingkan kedua strategi dalam satu akun COIN-M. Referensi `BTC_SWING_TP8_ATR1_REFERENCE` tetap memakai 1 ATR. Profil Swing P1 juga tersedia untuk backtest Swing tunggal melalui mekanisme opt-in yang sudah ada. `BotEngine` menolak profil P1 melalui `PROFILE_BACKTEST_ONLY`.

| Biaya asumsi | Dasar | Stres |
|---|---:|---:|
| Maker / taker | 0,02% / 0,04% | 0,03% / 0,06% |
| Slip keluar kecuali TP maker | 0,05% | 0,075% |
| Funding setiap 8 jam UTC | 0 | Bayar 0,01% dari notional |
| Penetrasi limit Intraday | Sentuh | 0,01% |
| Swing | Penutupan sinyal | Open berikutnya dengan slip 0,02% |

Kondisi stres memperhitungkan gap stop pada bar 5 menit sesudah pengisian. Angka BTC tidak memasukkan kenaikan harga BTC terhadap rupiah. Harga spot hanya proksi. Buku ini belum mensimulasikan mark price sebenarnya, basis futures, antrean order, jadwal biaya aktual, presisi tick bursa, margin pemeliharaan atau likuidasi. [Rumus kontrak BTC di Binance Futures](https://www.binance.com/en-AU/support/faq/detail/3a55a23768cb416fb404f06ffedde4b2).

## Evaluasi model

- `control` menjalankan TP 5%. `core` menjalankan TP 8% dan mencatat skor tanpa menolak entry. `filtered` menguji ulang TP 8% dengan melewatkan EV negatif di buku simulasi terpisah. Posisi pengganti, biaya dan saldo dihitung ulang.
- `WinPredictor` memakai 40 pohon satu tingkat dan minimal delapan sampel per daun. Seluruh fitur dan observasi digunakan untuk hasil yang deterministik. Setiap Januari model memakai posisi TP8 yang sudah ditutup lebih dari satu hari sebelumnya dari riwayat yang tersedia. Untuk label pelatihan saja, kontrak pecahan diizinkan agar sinyal ketika modal kecil tetap terwakili. Data kedua bursa selalu dipisahkan. Biaya dasar dipakai untuk label pelatihan.
- Jika kurang dari 20 contoh, hanya ada satu kelas, atau input penting hilang, skor dikosongkan. Ini sekadar syarat teknis simulasi. Tidak ada ambang jumlah sampel yang menjamin validitas.
- `EV = p × winR − (1 − p) × lossR`. Penghitungan kedua exit hipotetis memasukkan fee dan slip yang diketahui saat keputusan. Funding aktual masa depan tidak tersedia saat itu. Simulasi menghitung funding ketika batas waktunya dilewati. EV positif tidak menjamin profit.
- Nilai tambah diukur dari `comparison.deltaBtc`. Periksa juga `priorBrier` dan `modelBrier` (lebih kecil lebih baik), `missedR`, `savedR`, `replacementTrades`, drawdown dan waktu pemulihan. Gunakan data baru untuk validasi sebelum mempertimbangkan perubahan keputusan. Tidak ada bobot hasil replay yang disimpan ke model produksi.

## Berkas audit dan impor ML

`summary.json` memuat hash sumber, parameter, cakupan, periode latih, hasil akun dan selisih AI. Tiap akun menyimpan tiga CSV. `orders` mencatat rencana dan kondisi saat keputusan, termasuk pending yang batal, tidak terisi atau tertahan posisi sebelumnya. `trades` hanya memuat posisi selesai. `daily` berisi ekuitas BTC akhir hari termasuk laba mengambang. Waktu numerik adalah milidetik UTC. Rasio dan return berupa desimal. Hanya kolom yang tersedia sebelum entry yang boleh dijadikan fitur.

CSV walk-forward umum Trend Following yang baru menyimpan ADX, RSI, RR rencana, rasio volume, kondisi harian, waktu keputusan dan waktu label tersedia. Gunakan folder khusus hasil ekspor baru untuk memeriksa kualitas dataset tanpa menimpa dataset aktif.

```sh
node scripts/ml/bootstrap-from-walkforward-csv.js --dir=tmp/tf-intraday-walkforward --dir=tmp/tf-swing-walkforward --require-tf-features --output=tmp/tf-features-review.json
```

Berkas lama yang kehilangan fitur tidak bisa dipulihkan dari PnL. Mode ketat melewati baris yang kekurangan data dan dapat berhenti jika jumlah contoh tidak memadai. Mode biasa menandai `missingFeatures`. Perbarui ekspor dari OHLCV yang sesuai. Jangan gunakan harga keluar, hasil transaksi, atau RR aktual sebagai pengganti RR rencana.
