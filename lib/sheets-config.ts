/**
 * Konfigurasi terpusat pemetaan tab dan nama kolom Google Spreadsheet:
 * "Keuangan_dan_Pelanggan_Waktu_Indonesia_Bercukur"
 *
 * Pencocokan header dilakukan secara case-insensitive terhadap baris header (baris 1)
 * sebelum menulis agar tidak merusak tata letak atau menimpa rumus.
 */

export const SHEET_TABS = {
  REKAP_HARIAN: 'Rekap_Harian',
  TRANSAKSI_HARIAN: 'Transaksi_Harian',
  PENGELUARAN_HARIAN: 'Pengeluaran_Harian',
  DATABASE_PELANGGAN: 'Database_Pelanggan',
} as const;

export const TRANSAKSI_COLUMNS = {
  TANGGAL: 'Tanggal',
  JAM: 'Jam',
  KODE_BOOKING: 'Kode Booking',
  NAMA_PELANGGAN: 'Nama Pelanggan',
  NOMOR_WHATSAPP: 'Nomor WhatsApp',
  CAPSTER: 'Capster',
  LAYANAN: 'Layanan',
  KATEGORI: 'Kategori',
  HARGA_NORMAL: 'Harga Normal',
  POTONGAN_PROMO: 'Potongan Promo',
  TOTAL_HARGA: 'Total Harga',
  STATUS: 'Status',
  SUMBER: 'Sumber',
} as const;

export const DATABASE_PELANGGAN_COLUMNS = {
  NAMA: 'Nama',
  NOMOR_WHATSAPP: 'Nomor WhatsApp',
  EMAIL: 'Email',
  TANGGAL_DAFTAR: 'Tanggal Daftar',
  KUNJUNGAN_TERAKHIR: 'Kunjungan Terakhir',
  TOTAL_KUNJUNGAN: 'Total Kunjungan',
} as const;

export const REKAP_COLUMNS = {
  TANGGAL: 'Tanggal',
  TOTAL_PEMASUKAN: 'Total Pemasukan',
  TOTAL_PENGELUARAN: 'Total Pengeluaran',
  LABA_BERSIH: 'Laba Bersih',
} as const;

export const PENGELUARAN_COLUMNS = {
  TANGGAL: 'Tanggal',
  KETERANGAN: 'Keterangan',
  NOMINAL: 'Nominal',
} as const;

export function mapServiceCategoriesToSheetCategory(
  kategoriList: string[]
): string {
  const mapped = new Set<string>();
  for (const raw of kategoriList) {
    const lower = raw.toLowerCase();
    if (lower.includes('haircut') || lower.includes('potong')) {
      mapped.add('Haircut');
    } else if (lower.includes('bleaching') && lower.includes('color')) {
      mapped.add('Bleaching & Hair Color');
    } else if (lower.includes('bleaching')) {
      mapped.add('Bleaching');
    } else if (lower.includes('color')) {
      mapped.add('Hair Color');
    } else if (lower.includes('perming') || lower.includes('curly')) {
      mapped.add('Perming');
    } else if (raw.trim()) {
      mapped.add(raw.trim());
    }
  }
  return mapped.size > 0 ? Array.from(mapped).join(', ') : 'Haircut';
}

export function columnIndexToA1(indexZeroBased: number): string {
  let num = indexZeroBased + 1;
  let col = '';
  while (num > 0) {
    const rem = (num - 1) % 26;
    col = String.fromCharCode(65 + rem) + col;
    num = Math.floor((num - 1) / 26);
  }
  return col;
}
