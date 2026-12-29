# BTC P1: kandidat filter koreksi Swing dan kualitas breakout

## Tujuan dan batas penerapan

Dokumen ini mencatat dua kandidat riset untuk menyelidiki waktu pemulihan panjang pada P1:

1. **Koreksi Swing 30 hari**: izinkan Swing LONG hanya setelah penutupan harian turun selama jendela 30 hari; izinkan Swing SHORT hanya setelah penutupan naik.
2. **Kualitas breakout Intraday**: syaratkan body candle breakout sekurangnya 0,2 ATR dan batasi jarak close dari level breakout hingga 1,5 ATR.

Runner kandidat bekerja offline di atas OHLCV lokal dan hanya ada di `src/modules/research`. Kandidat ini tidak dipanggil oleh `BotEngine`, tidak mengubah profil live, dan tidak menulis model atau konfigurasi trading. Status semua kandidat adalah `RESEARCH_ONLY`. Batas P1 backtest-only tetap aktif.

Kandidat gabungan menerapkan kedua filter di atas untuk mengukur interaksi keduanya. Ia tidak menyatakan bahwa keduanya sudah layak dipakai bersama.

## Definisi filter

Filter koreksi memakai dua candle harian yang telah tutup sebelum waktu keputusan sinyal. Untuk entry pada hari `t`, harga terbaru yang dipakai adalah penutupan `t-1`; pembandingnya penutupan tepat 30 hari sebelumnya. LONG lolos jika close terbaru lebih rendah. SHORT lolos jika lebih tinggi. Data hilang, tidak lengkap, atau belum tutup membuat sinyal Swing ditolak. Sinyal Intraday tidak melewati filter harian ini.

Filter breakout diteruskan ke pemeriksaan kualitas entry Trend Following yang sudah ada. Ambang body dan ekstensi dinyatakan relatif terhadap ATR yang digunakan pemeriksaan breakout. Filter ini hanya dipakai untuk kandidat Intraday. Nilai ambang tetap, belum dioptimalkan lintas rezim atau divalidasi di periode holdout.

Ketika filter Swing menolak sinyal, event breakout tetap dicatat sebagai `unavailable` agar simulator tidak memakai ulang breakout yang sama. CSV sinyal menyertakan alasan penolakan dan metrik breakout untuk audit.

## Hasil replay

Replay memakai modal awal yang sama (`0.08290353584160688 BTC`), biaya dasar, sizing, dan mesin buku P1. Periode BTCUSD Bitstamp mencakup sepuluh tahun. BTCUSDT Binance hanya menyediakan periode 2021 hingga 2 Oktober 2026, jadi tabel ini bukan perbandingan dua venue pada rentang identik.

| Venue dan kandidat | Trade | Return BTC | Max DD | Hari underwater terpanjang |
|---|---:|---:|---:|---:|
| Bitstamp baseline | 67 | 10,699% | 2,302% | 625 |
| Bitstamp koreksi Swing 30d | 54 | 10,633% | 2,090% | 464 |
| Bitstamp kualitas breakout | 60 | 11,558% | 2,112% | 556 |
| Bitstamp gabungan | 46 | 10,615% | 1,899% | 393 |
| Binance baseline | 61 | 9,838% | 1,686% | 625 |
| Binance koreksi Swing 30d | 50 | 9,489% | 1,451% | 351 |
| Binance kualitas breakout | 53 | 9,666% | 1,861% | 626 |
| Binance gabungan | 42 | 9,226% | 1,339% | 575 |

**Interpretasi:** koreksi Swing memang memangkas durasi underwater pada dua replay, tetapi return turun di keduanya. Filter breakout meningkatkan return Bitstamp, tetapi menurunkannya pada Binance; durasi underwater Binance bertambah satu hari dan drawdown juga lebih besar. Gabungan menurunkan drawdown pada kedua replay, tetapi menghasilkan return lebih rendah daripada baseline. Hasilnya belum menunjukkan edge yang konsisten lintas venue. Tidak ada dasar dari tabel ini untuk mengaktifkan filter pada trading live.

Periode underwater adalah metrik seluruh replay dan dapat berbeda dari lama pemulihan satu episode tertentu. Return di sini berupa perubahan ekuitas BTC, bukan ROI rupiah atau perbandingan spot hold.

## Jalankan ulang

Gunakan direktori output baru untuk setiap replay. Runner menolak menimpa hasil yang telah ada.

```sh
npm run research:btc-p1-candidates -- --dir /tmp/quantara-swing.VTkviDtD/bitstamp --symbol BTCUSD --from 2016-12-27 --until 2026-12-27 --out /tmp/p1-candidates-bitstamp

npm run research:btc-p1-candidates -- --dir backtest-reports/wyckoff-research-2026-10-02 --symbol BTCUSDT --from 2021-01-01 --until 2026-10-02 --out /tmp/p1-candidates-binance

# Biaya stres
npm run research:btc-p1-candidates -- --dir backtest-reports/wyckoff-research-2026-10-02 --symbol BTCUSDT --from 2021-01-01 --until 2026-10-02 --out /tmp/p1-candidates-binance-stress --stress
```

Runner menulis `summary.json` dan CSV order, trade, daily equity, serta sinyal untuk baseline dan setiap kandidat. Simpan hash input, konfigurasi, dan periode saat membandingkan hasil.

## Validasi sebelum keputusan berikutnya

- Bekukan definisi filter dan parameter sebelum uji forward. Jangan memilih ambang dari data yang sama lalu menyebut hasilnya validasi out-of-sample.
- Pecah data secara kronologis menjadi development, validation, dan periode holdout yang tidak digunakan untuk memilih parameter. Jika memungkinkan, ulangi di lebih dari satu sumber data dengan kalender sama, lalu cek spread, gap, fee, funding, serta sensitivitas slippage.
- Laporkan trade count, expectancy setelah biaya, hasil per tahun dan rezim, distribusi R, profit factor, return BTC, max drawdown, durasi pemulihan, serta hasil walk-forward. Bandingkan terhadap baseline dengan aturan modal dan eksekusi identik.
- Periksa bahwa waktu semua fitur lebih awal daripada waktu keputusan. Jangan memasukkan hasil exit, harga masa depan, atau candle harian yang belum tutup.
- Pertahankan shadow/offline mode sampai hasil holdout dan simulasi biaya yang lebih realistis menunjukkan perbaikan yang stabil. Kenaikan return pada satu bursa saja tidak cukup.

## Pengujian

```sh
node --test test/btc-p1-candidates.test.js test/btc-p1-research.test.js
```

Test mengunci perilaku fail-closed jika data daily belum tersedia, penggunaan candle tertutup saja, identitas breakout yang ditolak, dan isolasi kandidat dari profil live.
