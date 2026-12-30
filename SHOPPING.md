# Belanja

UI: Dashboard → **Pengeluaran** → Tambah Belanja. Pengeluaran hanya untuk **admin**: menunya tidak tampil untuk kasir, dan `/api/shopping/*` (kecuali `GET /merks`, dipakai Stok Bahan) serta `/api/payment-source/*` menolak kasir dengan 403. Menu **Stok** hanya berisi isi gudang: Bahan Baku dan Bahan Olahan. Barang Lainnya terlihat di menu Belanja. Badge angka di menu Belanja = jumlah draft nota yang menunggu posting.

- Satu belanja (nota) memiliki tanggal, satu toko/sumber, sumber pembayaran, catatan, foto bukti nota, dan banyak barang.
- Urutan per barang: **Kategori** (Bahan Baku, Peralatan, Perlengkapan, Promosi, Operasional), nama, merk (hanya Bahan Baku), gramasi/qty, satuan (hanya Bahan Baku), harga total, **catatan** (opsional), jumlah. Di layar lebar tiap barang satu baris dengan judul kolom sekali di atas. Kategori menentukan daftar nama barangnya; baris baru mengikuti kategori baris sebelumnya.
- **Catatan barang** (opsional, maks. 255 karakter): `items[].note` saat simpan/posting, kolom `note` di kedua tabel baris belanja (`''` = tanpa catatan). Tampil di bawah nama barang di Per Struk dan Detail Struk, dan sebagai `itemNote` di riwayat barang (Per Item; `note` di sana tetap catatan nota). Admin bisa mengubahnya lewat Ubah baris (`note` di PATCH baris; kosong menghapusnya). Catatan tidak memengaruhi stok, COGS, atau saldo.
- Satu belanja boleh berisi Bahan Baku dan kategori lain sekaligus. Keduanya tetap nota terpisah di database, jadi form menyimpannya sebagai **2 nota** (`utils/notaParts.js`): tanggal, toko, sumber pembayaran, catatan, dan bukti sama; ongkir dan diskon Rp dibagi sesuai nilai barang; diskon % dan PPN sama. Nota Lainnya disimpan dulu. Jika nota kedua gagal, form hanya menyisakan baris yang belum tersimpan.
- Form mengirim **harga total** tiap barang (`total`) dan server menyimpannya apa adanya, jadi gramasi besar tidak tergeser pembulatan harga per gr/ml (19.000 ml seharga Rp 8.000 tetap Rp 8.000, bukan 19.000 × Rp 0,42 = Rp 7.980). Tanpa `total` (API lama), jumlah = qty × harga satuan. Berlaku juga untuk edit baris.
- Pilih opsi **Buat** pada Select2 untuk menambahkan nama sementara ke form. Mengetik, memilih, atau menutup form belum menulis data ke database.
- Saat **Simpan Belanjaan** diklik, toko baru dibuat di **suplier**, barang baru di **stock_raw_items** (bahan baku), riwayat dicatat, dan stok ditambahkan dalam satu transaksi. Jika gagal, seluruh perubahan dibatalkan.
- Barang baru memakai kategori `Umum`, minimum stok 0, dan satuan dari baris pembelian pertamanya. Nama yang sudah ada digunakan kembali, termasuk jika dibuat pengguna lain selama form terbuka.
- Pilihan sementara yang tidak dipakai pada belanja tidak ikut disimpan. Form yang ditutup masih menyimpan draf selama komponen terbuka; memuat ulang halaman membuang draf.
- Inisialisasi schema hanya menyiapkan tabel dan tidak menambahkan supplier secara otomatis. Data yang sudah tersimpan tetap tersedia.
- Pembelian kg bisa masuk stok g/gr/gram; liter/l bisa masuk stok ml. Satuan lainnya harus sama (pcs/pc/buah dianggap setara). Ukuran kemasan seperti dus ke pcs tidak ditebak; masukkan qty dalam satuan stok.
- Pilihan **Satuan** di form mengikuti satuan stok bahannya (stok galon hanya galon; stok gr hanya gr).
- **Edit Belanja** juga menawarkan pcs (dengan isi per pcs). Untuk bahan yang dihitung per pcs (atau galon, pack, ... dari import rekap), Edit Belanja juga menawarkan gr dan ml. Contoh: Cabai 1 pcs diubah menjadi 250 gr. Bahan itu lalu dihitung dalam gr: 1 pcs = isi baris itu (250 gr). Stok, minimum, COGS, resep, dan baris belanja lainnya ikut dikonversi dalam transaksi yang sama (Konversi Satuan, `stock.repository.convertUnitIn`). Baris lain tetap tercatat dalam pcs, dengan isi 250 gr.
- Nama barang/supplier, harga, satuan beli dan konversi dicatat sebagai snapshot pada riwayat. Stok negatif dapat bertambah secara normal dari posisi sebelumnya.
- ID permintaan unik mencegah simpan ulang jaringan menggandakan stok. Perubahan nama barang, supplier, satuan stok, dan penerimaan belanja tetap mengikuti izin admin.

## Ringkasan & Finalisasi Nota

- Footer form: **Subtotal** (jumlah baris barang), **Ongkos Kirim / Ekspedisi**, **Diskon Nota** (Rp atau %, paling besar sebesar subtotal), **Pajak (PPN)** bila supplier mengenakan (persen dari subtotal setelah diskon, default 11%), dan **Grand Total** = subtotal − diskon + PPN + ongkir. Grand Total inilah yang memotong saldo sumber pembayaran.
- Disimpan di header nota (`subtotal`, `shipping_cost`, `discount_type`/`discount_value`/`discount_amount`, `tax_percent`/`tax_amount`, `total`) untuk bahan baku dan lainnya.
- Selisih Grand Total − Subtotal dibagi ke setiap baris sebanding nilainya (`cost_total`; sisa pembulatan ke baris terbesar). `cost_total` yang masuk ke nilai stok dan COGS, jadi ongkir dan PPN ikut HPP dan diskon menguranginya.

## HPP Rata-rata saat Posting

- Saat nota diposting, dalam satu transaksi: saldo sumber pembayaran berkurang sebesar Grand Total, dan harga modal setiap barang dihitung ulang (`shopping.costing`):
  **Harga Satuan Baru = ((Stok Lama × Harga Modal Lama) + Nilai Masuk) / (Stok Lama + Stok Masuk)**, dengan Nilai Masuk = `cost_total` baris.
- Contoh: Gula 2.000 g @ Rp 15 (Rp 30.000) + beli 1.000 g Rp 18.000 → Rp 48.000 / 3.000 g = **Rp 16/g**. HPP resep dan menu (`menu.costs`) langsung dihitung ulang, dan penjualan berikutnya membekukan Rp 16/g di `order_item_costs`.
- Stok minus (terjual sebelum dibeli) ikut dihitung dengan nilai minusnya, jadi barang masuk menutup minus dulu. Contoh FRESHMILK −2.000 ml @ Rp 20 + 3.000 ml Rp 59.100 → Rp 19/ml. Bila stok masih ≤ 0 setelah masuk (atau nilainya jadi minus), harga modal = harga beli nota ini dan nilai stok 0.
- `unit_cost` disimpan rupiah bulat; `stock_value` menyimpan nilai persisnya.
- Ubah/hapus item nota yang sudah diposting menghitung ulang footer (ongkir tetap, diskon % dan PPN mengikuti subtotal baru), membagi ulang ke semua baris, dan menggeser stok serta saldo sebesar selisihnya.
- Baris yang dihapus tidak hilang dari riwayat: tiap tambah/ubah/hapus baris dicatat di log baris (`history_stock_raw_purchase_item_logs`, `history_stock_supply_purchase_item_logs`), dan nota (Per Struk & Detail Struk) tetap menampilkan baris yang dihapus, dicoret, dengan "Dihapus <user> · <waktu>", tanpa ikut ke total (`deletedItems` di `/notas`). Menghapus barang dari stok juga tidak menghapus riwayat belanjanya (baris belanja menyimpan nama barang, `stock_item_id`/`supply_item_id` menjadi NULL).
- Perhitungan ada di `shopping.totals` (backend) dan `utils/notaTotals.js` (form); keduanya harus sama.

## Draft dan Posting

- **Simpan Draft**: nota tersimpan dengan `status = draft`. Stok, COGS, dan saldo belum berubah; barang baru belum dibuat; riwayat belanja belum menampilkannya. Bukti nota boleh ditambah ke draft.
- **Simpan & Posting**: stok naik, barang baru dibuat, saldo keluar dicatat, `status = posted`, `posted_at`/`posted_by` diisi.
- Menu Belanja menampilkan **Draft Nota Menunggu Posting**: dibuka dengan *Periksa & Posting*, atau dihapus (beserta fotonya). Nota yang sudah diposting diubah atau dihapus dari kolom **Aksi** riwayat, bukan lewat draft.
- API: `POST /purchases` (`status: "draft"` atau tanpa status = posting), `GET /purchases/drafts`, `PUT /purchases/:id` (ubah draft; `status: "posted"` memposting), `DELETE /purchases/:id` (draft saja); sama untuk `/supply-purchases`.

## Riwayat Belanja: Per Struk dan Per Item

- **Filter Periode (atas riwayat):** Hari Ini, Minggu Ini (Senin–Minggu), Bulan Ini (bawaan), Tahun Ini, Semua Waktu, atau Custom Date (kalender yang sama dengan filter tanggal Pesanan: pilih dua tanggal lalu Apply, Today, Reset; hari dihitung menurut zona Jakarta). Berlaku untuk Per Struk, Per Item, dan TOTAL PENGELUARAN (dikirim sebagai `from`/`to`, YYYY-MM-DD, kedua tanggal ikut). **Peralatan** adalah aset sehingga tabnya selalu seumur hidup: filter periode dimatikan di sana. Draft nota dan detail barang tidak ikut difilter.
- **Ringkasan (kartu di bawah filter):** Serapan Bahan Baku, Pengeluaran Peralatan, Pengeluaran Perlengkapan, Serapan Budget Promosi, dan Biaya Overhead Operasional (Lain-lain) untuk periode terpilih (di semua tab, termasuk Peralatan), plus **Valuasi Aset**: nilai Peralatan aktif sekarang, seumur hidup. `GET /api/shopping/summary?from=&to=`. Bahan Baku = Grand Total nota yang diposting; kategori Lainnya = biaya tiap barang (`cost_total`, sudah termasuk bagian ongkir/diskon/PPN), jadi nota campuran terbagi ke kategorinya tanpa dihitung dua kali.
- **Export Excel / PDF:** semua nota tab, periode, dan pencarian yang aktif (semua halaman, `pageSize` sampai 1000), disusun seperti sheet REKAP PENGELUARAN: tanggal, nota, toko di baris pertama tiap nota, barang, sumber pembayaran, qty, harga, jumlah, baris Ongkir/Diskon/PPN, Total, dan TOTAL PENGELUARAN di akhir. PDF memakai halaman cetak browser (Simpan sebagai PDF); jendelanya dibuka saat tombol diklik agar tidak diblokir sebagai pop-up.
- Tab kategori sudah menunjukkan kategorinya, jadi baris barang tidak memakai label kategori.
- Riwayat di menu Belanja punya dua tampilan (tombol **Per Struk | Per Item**, sama di semua tab), keduanya mengikuti tab Bahan Baku / kategori Lainnya dan kotak pencarian, 10 per halaman.
- **Per Struk** (tampilan awal): nota yang sudah diposting, terbaru dulu, disusun seperti notanya: nama toko sebagai judul (tanggal, nomor nota, pembuat dan pemosting, catatan, tombol **Bukti**), lalu satu baris per barang: sumber pembayaran (sekali per nota), qty, harga, dan jumlah. Lalu baris Ongkir / Diskon / PPN bila ada, dan **Total** (Grand Total) di bawah kolom Jumlah. Contoh: Shopee, Niskala, Spork 500 × Rp 275 = Rp 137.500, Cutlery Set 500 × Rp 505 = Rp 252.500, Ongkir 1 × Rp 336, Total Rp 390.336.
- Baris terakhir tabel: **TOTAL PENGELUARAN**, jumlah Grand Total semua nota di tab dan pencarian itu (semua halaman, bukan hanya halaman yang tampil), beserta jumlah notanya (`totalSpending` dan `total` dari endpoint). Nota campuran (mis. Peralatan + Promosi) dihitung penuh di setiap tab kategori yang memuatnya.
- Kolom Masuk Stok dan COGS tidak ditampilkan di Per Struk; lihat Per Item atau detail barang.
- Klik struk (di mana saja pada notanya) membuka **Detail Struk**, disusun seperti struknya: toko, tanggal, nomor nota, lalu tiap barang (qty × harga, jumlah), Subtotal, Ongkir/Diskon/PPN, **TOTAL**, sumber pembayaran ("Dibayar dari"), pembuat/pemosting, catatan, dan tombol Bukti. Di bawah tiap barang: **Riwayat** (membuka detail barang itu; menutupnya kembali ke Detail Struk), dan untuk admin **Ubah** / **Hapus** baris.
- **Per Item**: satu baris per barang dengan belanja terakhirnya (tanggal, nomor nota, toko, qty, harga, jumlah, Masuk Stok, COGS Setelah), dari `GET /api/shopping/purchases` / `GET /api/shopping/supply-purchases` (Lainnya dengan `category`). Baris terakhir: **TOTAL PENGELUARAN** di bawah kolom Jumlah, yaitu biaya semua belanja barang yang cocok dengan tab, periode, dan pencarian (semua halaman, `totalSpending`), beserta jumlah barangnya (`groupTotal`). Biayanya `cost_total` tiap baris (sudah termasuk bagian ongkir/diskon/PPN), jadi tanpa pencarian angkanya sama dengan TOTAL PENGELUARAN Per Struk; di tab kategori Lainnya hanya barang kategori itu yang dihitung (nota campuran tidak dihitung penuh), sama seperti kartu ringkasan.
- Kolom **Aksi** (Per Struk) mengubah atau menghapus seluruh nota:
  - **Ubah**: tanggal, toko, sumber pembayaran, dan catatan. Stok dan COGS tidak berubah. Tanggal mutasi saldo nota itu ikut pindah; ganti sumber mengembalikan uang ke sumber lama dan mengeluarkannya dari sumber baru. Dua nota dari satu struk selalu berubah bersama. `PATCH /api/shopping/belanja-notas/:kind/:id` (`kind` = `raw` | `supply`; isi hanya yang berubah: `date`, `suplierId` atau `suplierName`, `paymentSourceId`, `note`).
  - **Hapus**: nota, baris, dan buktinya dihapus; stok dikurangi, COGS dihitung ulang, dan saldo kembali ke sumbernya pada tanggal nota. Tab Semua menghapus seluruh struk (`?struk=1`), tab kategori hanya nota itu. `DELETE /api/shopping/belanja-notas/:kind/:id`.
  - Keduanya tercatat di **History**.
- Klik baris Per Item (atau Riwayat di Detail Struk) membuka detail barang itu: Stok Sekarang, Nilai Asset, COGS Sekarang, riwayat belanjanya (dengan COGS Setelah) dan Log Aktivitas. Admin mengubah atau menghapus baris belanja dari sini (Update/Delete).
- Endpoint: `GET /api/shopping/purchases/notas` dan `GET /api/shopping/supply-purchases/notas` (`search`, `page`; Lainnya juga `category`). Pencarian cocok dengan nama toko atau salah satu barang di nota. Di tab kategori, nota tampil jika memuat barang dengan kategori itu (kategori barang yang sekarang), jadi nota campuran Peralatan + Promosi muncul di kedua tab dengan semua barangnya. Detail barang memakai `GET /api/shopping/purchases?itemId=` / `GET /api/shopping/supply-purchases?itemId=` (riwayat satu barang).

## Sumber Pembayaran dan Saldo

- **Pengaturan → Sumber Pembayaran** (admin) berisi daftar `meta_data_payment_source` beserta saldonya: Kasir (Tunai), Rekening Penjualan, dan Niskala dibuat sekali saat boot dengan saldo Rp 0. Sumber bisa ditambah, diganti nama, atau dinonaktifkan, tetapi tidak dihapus.
- Setiap perubahan saldo adalah satu baris `history_payment_source_mutations`: `amount_in` (saldo masuk), `amount_out` (saldo keluar), dan `balance_after` (saldo setelahnya). Hanya `paymentSource.ledger` yang menulisnya, di dalam transaksi pemanggil.
- **Posting** nota dengan `paymentSourceId` mencatat Grand Total sebagai saldo keluar (`reference_type = purchase`, `reference_id` = id belanja) dalam transaksi yang sama. Id sumber disimpan di `payment_source_id` dan namanya disalin ke `payment_method`.
- **Ubah / hapus item belanja** mencatat selisihnya ke sumber yang sama (`purchase_edit`: harga naik = saldo keluar, turun = saldo masuk; `purchase_delete`: total item kembali sebagai saldo masuk). Nominal mutasi tidak pernah diubah atau dihapus; **Ubah** nota hanya memindahkan tanggal dan keterangannya.
- **Catat Saldo** (`POST /api/payment-source/:id/mutations`, `type` in/out) untuk modal awal, setoran, atau uang yang diambil.
- **Gap Rekening** (Dashboard, admin; `GET /api/payment-source/gap`): per rekening dan bulan, pemasukan dikurangi pengeluaran = gap, dan jumlah gap sampai bulan itu = saldo seharusnya. Tabelnya selalu memuat saldo Uang Tunai dan Rek. Penjualan tiap bulan; setelah dicocokkan, di bawahnya ada saldo menurut sheet (gap SUMMARY dijumlah sampai bulan itu) dan bedanya. Dibaca langsung dari order dan nota sejak bulan pertama, bukan dari mutasi (yang baru dihitung sejak 1 Desember 2026). **Cocokkan** (`PUT /api/payment-source/:id/gap/:month`) menyimpan uang masuk asli per channel dan saldo asli di `payment_source_actuals`; uang masuk asli menggantikan angka POS, dan mengosongkannya mengembalikan angka POS. Tidak ada order, nota, atau saldo yang berubah.
- **Kartu Uang Masuk** (Gap Rekening): Total QRIS, Total Kasir (Tunai), dan keduanya, untuk tahun atau bulan yang dipilih (filter bulan di atasnya juga berlaku untuk Sisa Uang, kartu rekening, tabel, Rincian, dan Lihat Hasil); uang masuk yang diketik admin dipakai menggantikan hitungan POS, dan angka sheet muncul di bawahnya. **Sisa Uang** di bawahnya: uang masuk dikurangi uang keluar dari Uang Tunai dan Rek. Penjualan saja (termasuk GoFood dan ShopeeFood), satu kartu untuk sheet dan satu untuk POS; Rek. Niskala dan RNB tidak ikut. **Rincian** di baris Uang Keluar (`GET /api/payment-source/gap/spending/:tahun`) membuka isinya per kategori dan barang, bisa dipilih per rekening dan bulan: barang dari tab bulan di sheet dengan link ke barisnya, dan barang dari nota POS dengan link ke baris sheet pasangannya (atau "Tidak ketemu di sheet"). Baris tab yang jumlahnya beda dengan SUMMARY disebut di bawahnya. Tanpa sheet, rincian POS tetap ada. Hanya membaca, tanpa Claude.
- **Cocokkan dengan AI** (Gap Rekening; `POST /api/payment-source/gap/match`): Claude membaca tab SUMMARY Google Sheet dan memasangkannya ke rekening, bulan, channel, dan kategori POS; angkanya tampil di bawah angka POS dan, berdampingan dengan rumus yang sama seperti SUMMARY (gap per bulan, pemasukan, pengeluaran per rekening, tunai seharusnya), di modal besar yang terbuka saat pencocokan selesai (**Lihat Hasil** membukanya lagi; selama proses tombol itu mati). Claude hanya membaca: angka yang tidak ada di sheet dibuang, angka POS diambil dari database, dan selisih dihitung server. Sheet, nota, saldo, dan uang masuk asli tidak pernah diubah. API key dan link sheet diisi di Pengaturan → API (sheet harus bisa dibuka siapa saja yang memiliki link). Nama di baris gaji tidak dikirim ke Claude. Prosesnya berjalan di latar belakang; status dan hasil terakhir disimpan di `payment_gap_matches`.
- **Kenapa?** (Gap Rekening; `GET /api/payment-source/gap/reasons/:bulan`): di sebelah angka yang beda dengan sheet, atau gap yang minus, di tabel dan di Lihat Hasil. Untuk saldo, bulan-bulan yang membuatnya beda disebut dulu, karena bedanya terbawa ke bulan berikutnya. Tanpa Claude (gratis): server membaca tab SUMMARY dan tab bulan itu langsung dari sheet, memasangkan baris belanjanya dengan barang di nota, dan membandingkan pemasukan dengan order. Penyebabnya tampil sebagai daftar ringkas, dipisah jadi uang masuk dan uang keluar, dari yang terbesar (belanja yang bedanya sama jadi satu baris), dengan angka Sheet, POS, dan Selisih di tiap baris, dan rinciannya terbuka kalau diklik. Yang ditampilkan: belanja yang beda rekening, kategori, atau jumlah, yang hanya ada di satu sisi, baris yang tidak dihitung SUMMARY, order yang mungkin dobel atau salah metode bayar (Tunai dan QRIS tertukar: daftar ordernya dengan jam, pelanggan, nominal, dan tandanya, yaitu tercatat sebelum order pertama metode itu, nominalnya pas, atau kembar dengan order lain; kepastiannya dari laporan transaksi QRIS), potongan platform, dan sampai tanggal berapa sheet diisi. Tiap penyebab punya link ke sel atau barisnya di sheet, dan jumlahnya sama dengan Selisih; sisanya disebut "Belum ketemu penyebabnya". Hanya menjelaskan, tidak ada data yang disamakan. Kalau susunan tab bulan di sheet berubah (judul kolom TANGGAL, DESKRIPSI, REKENING), notanya tidak bisa dibandingkan dan itu dikatakan di layar. Nomor nota di sana (juga di Rincian uang keluar POS) membuka Detail Struk-nya di menu Pengeluaran, dengan tombol Kembali ke Gap Rekening.
- Saldo boleh minus (uang sudah keluar); form belanja dan Pengaturan menampilkannya merah.
- Belanja lama (sebelum fitur ini) dan klien lama yang masih mengirim `paymentMethod` teks tidak memotong saldo.

## Bukti Nota

- Form belanja punya tombol **Ambil Foto** (kamera belakang di HP/tablet) dan **Pilih dari Galeri**, maksimal 5 foto. Foto diperkecil di browser (JPEG, sisi terpanjang 1600 px) lalu diunggah setelah belanja tersimpan (`POST /api/shopping/purchases/:id/attachments`, multipart `files`).
- Server hanya menerima JPG/PNG/WEBP berdasarkan isi file (bukan nama), maksimal 5 MB per foto dan 10 foto per belanja. File disimpan di `storage/purchase-receipts/` dengan nama acak, dicatat di `history_stock_raw_purchase_attachments`.
- Folder `storage/` tidak publik dan diabaikan git. Foto dibuka lewat `GET /api/shopping/purchase-attachments/:id` (admin). Admin bisa menambah atau menghapus bukti dari riwayat belanja (tombol **Bukti**).
- Jika unggah foto gagal, belanja tetap tersimpan; tambahkan fotonya dari riwayat.
- **Backup production:** sertakan folder `storage/` selain database.

## Belanja Lainnya (Peralatan, Perlengkapan, Promosi, Lain-lain)

Dulu bernama "Perlengkapan"; tabelnya tetap `stock_supply_*` dan endpoint-nya tetap `/supply-...`.

- Satu pintu: belanja lainnya dibuat dari form yang sama, **Tambah Belanja**, dengan **Kategori** selain Bahan Baku. Informasi Nota (tanggal, toko, sumber pembayaran, bukti nota) sama dengan belanja bahan baku. Mengganti kategori mengosongkan nama barang baris itu (nama baru ikut pindah kategori). Nama yang sudah ada di kategori lain memindahkan baris ke kategori itu. Draft tetap satu jenis nota.
- Barangnya disimpan di `stock_supply_items`, bukan di `stock_raw_items` (tidak ditampilkan di menu Stok; qty dan nilainya terlihat di riwayat Belanja Lainnya dan kartu Valuasi Aset): tidak muncul di resep menu dan tidak masuk HPP. Barang baru (opsi **Buat**) wajib diberi kategori Peralatan, Perlengkapan, Promosi, atau Lain-lain (kategori lama Operasional otomatis menjadi Perlengkapan).
- **Tanpa satuan:** barang Lainnya dihitung per barang. Form dan riwayat tidak menampilkan satuan; baris tanpa satuan memakai satuan barangnya, barang baru `pcs`.
- Nota disimpan di `history_stock_supply_purchases` + `_items` (`POST /api/shopping/supply-purchases`, idempoten dengan `request_id` seperti belanja bahan baku). Stok dan harga per barang memakai rata-rata bergerak.
- Karena tidak masuk HPP, riwayat dan detail barang Lainnya menyebut rata-rata itu **Harga Rata-rata** (Harga Rata-rata Sekarang / Setelah), bukan COGS. Angka yang sama dipakai untuk Nilai Asset.
- Dibayar dari sumber pembayaran: total dicatat sebagai saldo keluar `supply_purchase`; ubah/hapus item mencatat selisihnya (`supply_purchase_edit` / `supply_purchase_delete`).
- Bukti nota: `history_stock_supply_purchase_attachments`, endpoint `/api/shopping/supply-purchases/:id/attachments` dan `/api/shopping/supply-purchase-attachments/:id`.
- Nama barang hanya boleh ada di satu jenis: nama bahan baku/olahan ditolak sebagai barang lainnya, dan sebaliknya.
- Riwayat: menu Belanja punya tab **Bahan Baku | Peralatan | Perlengkapan | Promosi | Lain-lain**. Tab kategori memanggil `GET /api/shopping/supply-purchases?category=...` (bentuk data sama dengan riwayat bahan baku) dan memakai kategori barang yang sekarang, jadi barang yang kategorinya diubah pindah tab beserta riwayatnya. Setelah posting, riwayat membuka tab kategori baris pertama nota.
- Barang Lainnya bukan bahan yang di-restock, jadi tidak ada Minimum, status stok (AMAN/HAMPIR HABIS), atau Bebas Stok; semua barang dihitung qty-nya sesuai belanja (termasuk Lain-lain dan Promosi). Barang dan qty awal masuk lewat belanja (qty awal dicatat sebagai belanja, misalnya dari "Stok Awal Niskala"). Pemakaian barang belum dicatat terpisah.
- Menu Stok tidak lagi punya tab Lainnya (dihapus 2026-10-30). Endpoint `PUT/DELETE /api/stock-item/supply/:id` dan `PATCH /api/stock-item/supply/:id/stock` masih ada, tetapi belum dipakai UI.

## Import REKAP PENGELUARAN (Google Sheet)

`scripts/import-rekap-pengeluaran.js` membaca sheet REKAP PENGELUARAN (tab BAHAN, PERALATAN, PERLENGKAPAN, LAIN LAIN, PROMOSI) dan memposting setiap nota lewat service belanja ke database di `.env`. Tanpa `--apply` hanya uji coba (tidak menulis). Aman dijalankan ulang: nota yang sudah masuk dilewati. Di production: backup dulu (`scripts/backup-database.sh`), deploy kode dan nyalakan server sekali (migrasi boot), lalu `node scripts/import-rekap-pengeluaran.js` (cek ringkasan) dan `node scripts/import-rekap-pengeluaran.js --apply`.

## Isi per Kemasan

- Form Tambah Belanja tidak lagi menanyakan Isi per Kemasan (dihapus 2026-10-30): gramasi diisi langsung dalam satuan stok. Yang di bawah ini berlaku untuk baris lama yang sudah punya isi (mis. hasil import rekap) dan untuk API; edit baris hanya menampilkan isi pada baris yang sudah punya isi.

- Baris bahan baku boleh dibeli per kemasan: **Qty** = jumlah kemasan, **Satuan** = nama kemasan (dus, pack, karung, ...), **Isi per Kemasan** = isinya dalam satuan stok bahan. Contoh: 2 dus Aqua isi 24 botol menambah 48 botol, COGS per botol.
- Kolom `pack_size` di `history_stock_raw_purchase_items` dan `history_stock_supply_purchase_items` (NULL = tanpa kemasan). Isi disimpan dalam satuan stok; satuan isi yang tidak cocok dengan satuan stok ditolak. Bahan baru memakai satuan isi sebagai satuan stoknya.
- Nota, riwayat, detail, dan export menampilkan "1 dus (isi 24 botol)". Edit baris bisa mengubah isinya; mengosongkan isi pada baris kemasan ditolak bila satuannya tidak bisa dikonversi.

## Merapikan bahan hasil import rekap

`scripts/normalize-rekap-raw-items.js` menggabungkan bahan baku hasil import yang sama (mis. 5 nama Aqua 600ml) dan memberi isi kemasan pada barisnya (1 dus = 24 botol), lalu menghitung ulang stok dan COGS dari belanjanya. Total rupiah tidak berubah, bahan resep tidak disentuh, dan pemakaian (mis. Beras untuk Nasi) tetap tercatat. Aman dijalankan ulang.

Di demo/production, setelah `npm run import:rekap`: backup dulu, lalu `npm run rekap:rapikan:check` (cek rencana) dan `npm run rekap:rapikan`.

## Merk

- Setiap barang di form Tambah Belanja (Bahan Baku dan Lainnya) punya pilihan **Merk** (opsional, cari atau buat). Merk baru dibuat di tabel **merk** saat nota disimpan, termasuk saat disimpan sebagai draft. Nama yang sama dengan huruf besar/kecil berbeda dianggap merk yang sama.
- Baris belanja menyimpan `merk_id` (`history_stock_raw_purchase_items`, `history_stock_supply_purchase_items`). Admin bisa mengganti atau menghapus merk baris yang sudah diposting lewat Edit.
- Setelah barang dipilih, dropdown Merk menampilkan grup **Pernah dibeli** (merk yang pernah diposting untuk barang itu) di atas **Merk lain**. Tidak ada tabel pivot: `GET /api/shopping/merks` mengembalikan `rawItemIds` dan `supplyItemIds` tiap merk, diambil dari baris belanja yang sudah diposting.
- COGS tetap satu rata-rata bergerak per barang, gabungan semua merk. Merk tampil di Per Struk, kolom Merk di Per Item, dan di riwayat barang, jadi terlihat merk mana yang menggeser COGS. Pencarian riwayat juga mencari nama merk.

## Pengaturan Suplier

Pengaturan memiliki menu Platform, Suplier, dan Sumber Pembayaran. Admin dapat menambah atau mengubah nama suplier melalui tombol Simpan. Nama duplikat ditolak. Mengubah nama master tidak mengganti nama pada riwayat belanja yang sudah tersimpan. Pilihan Select2 di form belanja tetap sementara sampai Simpan Belanjaan diklik.

## Deployment

Jalankan backend seperti biasa: `ensureShoppingSchema` membuat ketiga tabel d idempoten setelah koneksi database siap. Gunakan pengguna database dengan izin CREATE TABLE dan REFERENCES. Tidak ada tabel stok lama yang dihapus. Frontend memerlukan `npm install` untuk dependency baru jQuery 3.7.1 dan Select2 4.0.13, lalu `npm run build`.

## Pengujian

`node tests/integration/shopping.test.js` membuat database sementara bernama `pos_shopping_test_<acak>`, menjalankan pengujian transaksi dan konkurensi, kemudian menghapus database pengujian itu. Pengguna DB pengujian membutuhkan CREATE/DROP DATABASE. Data stok POS tidak dipakai sebagai data uji.
