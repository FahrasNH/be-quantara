# BTC P1.3 dan P1.4: ukuran kontrak dan kandidat choppy

## Status dan batas penggunaan

Kedua eksperimen ini berstatus `RESEARCH_ONLY`. Kode berada di layanan dan runner riset offline. Eksperimen tidak mengubah pemilihan strategi live, `BotEngine`, konfigurasi bursa, atau ukuran kontrak produksi. Ukuran $10 dan $1 adalah unit hipotetis untuk mengukur efek minimum satu kontrak; penerimaan dan spesifikasi kontrak bursa harus diperiksa terpisah sebelum dianggap dapat diperdagangkan.

## P1.3 — denominasi kontrak

Replay yang sama dijalankan dengan denominasi USD 100, 10, dan 1. Risiko BTC per unit adalah `denominasi USD × abs(1/entry − 1/stop)`. Jumlah unit tetap dibulatkan ke bawah sehingga risiko terencana tidak melampaui fraksi risiko profil. Laporan mencatat jumlah order `BELOW_MINIMUM`, jumlah kontrak, biaya, PnL, risiko per unit, dan ringkasan ekuitas.

Eksperimen ini mengisolasi dampak ukuran unit minimum pada sizing. Ia tidak mengasumsikan bahwa harga, likuiditas, margin, presisi, fee, atau aturan kontrak lain tetap sama di produk bursa yang berbeda.

### Contoh replay

Replay BTCUSDT 1 Januari 2021–2 Oktober 2026 dengan modal awal `0.08290353584160688 BTC` dan biaya dasar menghasilkan:

| Jalur | Closed trades | Return BTC | Max DD | Profit factor | Order di bawah minimum |
|---|---:|---:|---:|---:|---:|
| P1, denominasi $100 | 61 | +9,84% | 1,69% | 2,15 | 1 |
| P1, denominasi $10 | 62 | +11,68% | 2,68% | 2,14 | 0 |
| P1, denominasi $1 | 62 | +11,95% | 2,75% | 2,14 | 0 |
| P1 + kandidat Choppy | 1.978 | −58,40% | 59,23% | 0,68 | — |

P1+Choppy mencatat 3.649 sinyal Choppy dan 1.920 trade Choppy; mean R gabungannya `−0,272`. Dalam sampel ini, denominasi lebih kecil mengurangi order yang gagal minimum, dengan kenaikan drawdown pada dua jalur yang tadinya tidak lolos sizing. Kandidat Choppy memperburuk hasil dengan tajam dan tidak layak dilanjutkan ke aktivasi. Ini satu replay in-sample, bukan validasi out-of-sample atau bukti bahwa denominasi $1/$10 tersedia di bursa.

Audit input juga melaporkan gap/off-grid pada 4h, 15m, dan 5m. Interpretasi hasil harus mempertimbangkan bar yang hilang atau dilewati; rincian dan hash ada di `summary.json` hasil runner.

## P1.4 — mean reversion dalam rezim choppy

Kandidat hanya memeriksa kekuatan tren harian D−1 yang telah tutup dan mensyaratkan nilainya di bawah 0,5. Ia memeriksa 20 candle 15 menit yang berurutan dan tertutup. Skor z harga penutupan harus mencapai −1,8 untuk LONG atau +1,8 untuk SHORT, lalu candle tersebut harus berbalik arah (close di atas open untuk LONG, di bawah open untuk SHORT). Jarak ke rerata jendela harus sekurangnya 1,125 ATR. Target adalah rerata 20 candle; stop 1,5 ATR; risiko 0,175%; minimum reward/risk 0,75; batas waktu posisi 24 jam.

P1 dan Choppy dijalankan pada satu akun dengan satu slot posisi dan guard replay yang sama. Jika keduanya memberi sinyal pada waktu yang sama, P1 diproses lebih dahulu. Ini aturan kandidat yang dikunci untuk replay, bukan klaim keunggulan. Parameter belum dioptimalkan atau divalidasi pada data holdout.

## Menjalankan

Siapkan OHLCV lokal `BTCUSD` atau `BTCUSDT` untuk 1d, 4h, 15m, dan 5m. Sertakan riwayat pemanasan sebelum tanggal mulai. Tanggal akhir eksklusif dan folder output harus baru.

```sh
npm run research:btc-p1-sizing-choppy -- --dir backtest-reports/wyckoff-research-2026-10-02 --symbol BTCUSDT --from 2021-01-01 --until 2026-10-02 --out tmp/p1-sizing-choppy-binance

# Biaya stres
npm run research:btc-p1-sizing-choppy -- --dir backtest-reports/wyckoff-research-2026-10-02 --symbol BTCUSDT --from 2021-01-01 --until 2026-10-02 --out tmp/p1-sizing-choppy-binance-stress --stress

node --test test/btc-p1-sizing-choppy.test.js test/btc-p1-candidates.test.js test/btc-p1-research.test.js
```

Output memuat `summary.json`, CSV baseline, CSV replay untuk tiap denominasi, CSV P1+Choppy, dan CSV sinyal Choppy. Periksa audit input untuk gap/off-grid, lalu bandingkan hasil pada kalender yang sama. Jangan menyimpulkan edge dari return agregat saja: periksa trade count, hasil per tahun dan rezim, biaya, expectancy setelah biaya, distribusi R, drawdown, periode underwater, serta biaya stres.

Replay offline ini tetap tidak merepresentasikan antrean, likuidasi, presisi bursa, funding aktual pada mode dasar, atau perbedaan feed harga. Sinyal mean-reversion memakai harga penutupan bar sumber; eksekusi simulasi memakai pembukaan bar 5 menit pada waktu keputusan. Hasilnya hipotesis untuk pengujian berikutnya, bukan saran untuk mengaktifkan strategi live.
