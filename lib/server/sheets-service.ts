import { google, type sheets_v4 } from 'googleapis';
import { getWibParts } from '@/lib/barbershop-config';
import {
  DATABASE_PELANGGAN_COLUMNS,
  mapServiceCategoriesToSheetCategory,
  PENGELUARAN_COLUMNS,
  REKAP_COLUMNS,
  SHEET_TABS,
  TRANSAKSI_COLUMNS,
  columnIndexToA1,
} from '@/lib/sheets-config';
import type {
  CapsterSheetResponse,
  Customer,
  DataAntreanWalkin,
  DataBooking,
  SheetRekapSummary,
} from '@/lib/types';

function getSheetsCredentials() {
  const sheetId = process.env.GOOGLE_SHEET_ID?.trim() || '';
  const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim() || '';
  const privateKeyRaw = process.env.GOOGLE_PRIVATE_KEY || '';
  const privateKey = privateKeyRaw.replace(/\\n/g, '\n');

  return {
    configured: Boolean(sheetId && clientEmail && privateKey),
    sheetId,
    clientEmail,
    privateKey,
  };
}

export function getAuthorizedSheetUrl(): string | null {
  const { sheetId } = getSheetsCredentials();
  if (!sheetId) return null;
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/edit`;
}

function createSheetsClient(): {
  sheets: sheets_v4.Sheets;
  sheetId: string;
} {
  const creds = getSheetsCredentials();
  if (!creds.configured) {
    throw new Error(
      'Konfigurasi Google Sheets belum lengkap (GOOGLE_SHEET_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY).'
    );
  }

  const auth = new google.auth.JWT({
    email: creds.clientEmail,
    key: creds.privateKey,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });

  const sheets = google.sheets({ version: 'v4', auth });
  return { sheets, sheetId: creds.sheetId };
}

function normalizeHeader(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase();
}

function parseNumericCell(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const raw = String(value ?? '')
    .replace(/rp/gi, '')
    .replace(/\s+/g, '')
    .replace(/\./g, '')
    .replace(',', '.');
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function readTabHeadersAndMap(
  sheets: sheets_v4.Sheets,
  sheetId: string,
  tabName: string,
  requiredColumns: string[]
): Promise<{
  headers: string[];
  colMap: Record<string, number>;
}> {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: `${tabName}!1:1`,
  });
  const headerRow = (res.data.values?.[0] || []).map((v) => String(v ?? '').trim());
  if (headerRow.length === 0) {
    throw new Error(
      `Header tab "${tabName}" kosong. Sinkronisasi dibatalkan agar tidak merusak tata letak.`
    );
  }

  const colMap: Record<string, number> = {};
  headerRow.forEach((h, idx) => {
    const norm = normalizeHeader(h);
    if (norm && colMap[norm] === undefined) {
      colMap[norm] = idx;
    }
  });

  const missing = requiredColumns.filter(
    (col) => colMap[normalizeHeader(col)] === undefined
  );
  if (missing.length > 0) {
    const errMsg = `Header tab "${tabName}" tidak cocok. Kolom wajib tidak ditemukan: ${missing.join(', ')}.`;
    console.error(`[Google Sheets] ${errMsg}`);
    throw new Error(errMsg);
  }

  return { headers: headerRow, colMap };
}

async function readAllRows(
  sheets: sheets_v4.Sheets,
  sheetId: string,
  tabName: string
): Promise<string[][]> {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: `${tabName}!A:Z`,
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  return (res.data.values || []).map((row) =>
    row.map((cell) => String(cell ?? ''))
  );
}

function buildRowFromMap(
  totalCols: number,
  colMap: Record<string, number>,
  valuesByColumnName: Record<string, string | number>,
  existingRow?: string[]
): Array<string | number> {
  const out: Array<string | number> = Array.from(
    { length: totalCols },
    (_, idx) => (existingRow && existingRow[idx] !== undefined ? existingRow[idx] : '')
  );
  for (const [colName, val] of Object.entries(valuesByColumnName)) {
    const idx = colMap[normalizeHeader(colName)];
    if (idx !== undefined) {
      out[idx] = val;
    }
  }
  return out;
}

export async function upsertCustomerToSheet(
  customer: Customer,
  options?: { lastVisitDateWib?: string; incrementVisit?: boolean }
): Promise<void> {
  const { sheets, sheetId } = createSheetsClient();
  const tab = SHEET_TABS.DATABASE_PELANGGAN;
  const required = [
    DATABASE_PELANGGAN_COLUMNS.NAMA,
    DATABASE_PELANGGAN_COLUMNS.NOMOR_WHATSAPP,
    DATABASE_PELANGGAN_COLUMNS.EMAIL,
    DATABASE_PELANGGAN_COLUMNS.TANGGAL_DAFTAR,
    DATABASE_PELANGGAN_COLUMNS.KUNJUNGAN_TERAKHIR,
    DATABASE_PELANGGAN_COLUMNS.TOTAL_KUNJUNGAN,
  ];

  const { headers, colMap } = await readTabHeadersAndMap(
    sheets,
    sheetId,
    tab,
    required
  );
  const rows = await readAllRows(sheets, sheetId, tab);
  const waIdx = colMap[normalizeHeader(DATABASE_PELANGGAN_COLUMNS.NOMOR_WHATSAPP)];
  const totalIdx =
    colMap[normalizeHeader(DATABASE_PELANGGAN_COLUMNS.TOTAL_KUNJUNGAN)];

  const targetRowIdx = rows.findIndex(
    (r, idx) => idx > 0 && String(r[waIdx] || '').trim() === customer.nomorWhatsApp
  );

  const tanggalDaftarWib = getWibParts(customer.dibuatPada || Date.now()).dateStr;

  if (targetRowIdx > 0) {
    const existing = rows[targetRowIdx];
    const currentTotal = parseNumericCell(existing[totalIdx]);
    const nextTotal = options?.incrementVisit
      ? currentTotal + 1
      : Math.max(currentTotal, customer.totalKunjungan || 0);

    const payload = buildRowFromMap(
      headers.length,
      colMap,
      {
        [DATABASE_PELANGGAN_COLUMNS.NAMA]: customer.nama,
        [DATABASE_PELANGGAN_COLUMNS.NOMOR_WHATSAPP]: customer.nomorWhatsApp,
        [DATABASE_PELANGGAN_COLUMNS.EMAIL]: customer.email || '',
        [DATABASE_PELANGGAN_COLUMNS.TANGGAL_DAFTAR]:
          existing[colMap[normalizeHeader(DATABASE_PELANGGAN_COLUMNS.TANGGAL_DAFTAR)]] ||
          tanggalDaftarWib,
        [DATABASE_PELANGGAN_COLUMNS.KUNJUNGAN_TERAKHIR]:
          options?.lastVisitDateWib ||
          existing[colMap[normalizeHeader(DATABASE_PELANGGAN_COLUMNS.KUNJUNGAN_TERAKHIR)]] ||
          '',
        [DATABASE_PELANGGAN_COLUMNS.TOTAL_KUNJUNGAN]: nextTotal,
      },
      existing
    );

    const rowNumber = targetRowIdx + 1;
    const endCol = columnIndexToA1(headers.length - 1);
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `${tab}!A${rowNumber}:${endCol}${rowNumber}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [payload] },
    });
    return;
  }

  const newPayload = buildRowFromMap(headers.length, colMap, {
    [DATABASE_PELANGGAN_COLUMNS.NAMA]: customer.nama,
    [DATABASE_PELANGGAN_COLUMNS.NOMOR_WHATSAPP]: customer.nomorWhatsApp,
    [DATABASE_PELANGGAN_COLUMNS.EMAIL]: customer.email || '',
    [DATABASE_PELANGGAN_COLUMNS.TANGGAL_DAFTAR]: tanggalDaftarWib,
    [DATABASE_PELANGGAN_COLUMNS.KUNJUNGAN_TERAKHIR]:
      options?.lastVisitDateWib || '',
    [DATABASE_PELANGGAN_COLUMNS.TOTAL_KUNJUNGAN]: options?.incrementVisit
      ? 1
      : customer.totalKunjungan || 0,
  });

  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: `${tab}!A:${columnIndexToA1(headers.length - 1)}`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [newPayload] },
  });
}

export async function syncBookingToSheet(
  booking: DataBooking,
  customer?: Customer | null
): Promise<{ rowRef: string }> {
  const { sheets, sheetId } = createSheetsClient();
  const tab = SHEET_TABS.TRANSAKSI_HARIAN;
  const required = Object.values(TRANSAKSI_COLUMNS);

  const { headers, colMap } = await readTabHeadersAndMap(
    sheets,
    sheetId,
    tab,
    required
  );
  const rows = await readAllRows(sheets, sheetId, tab);
  const kodeIdx = colMap[normalizeHeader(TRANSAKSI_COLUMNS.KODE_BOOKING)];
  const existingRowIdx = rows.findIndex(
    (r, idx) => idx > 0 && String(r[kodeIdx] || '').trim() === booking.kodeTiket
  );

  const lines = booking.layananDipilih || [];
  const layananText =
    lines.length > 0
      ? lines
          .map((l) => (l.qty > 1 ? `${l.nama} (${l.qty}x)` : l.nama))
          .join(', ')
      : 'Premium Haircut';
  const kategoriText = mapServiceCategoriesToSheetCategory(
    lines.map((l) => l.kategoriNama || l.nama)
  );

  const hargaNormal = Math.round(booking.subtotalHarga || 0);
  const isRangePromo =
    typeof booking.potonganMin === 'number' &&
    typeof booking.potonganMax === 'number' &&
    booking.potonganMin !== booking.potonganMax;

  let potonganPromo = Math.round(booking.potonganMin || 0);
  let totalHarga = Math.round(
    booking.totalEstimasiMax ?? booking.subtotalHarga ?? 0
  );
  let statusText = 'Booked';

  if (booking.status === 'Booked' || booking.status === 'In-Service') {
    statusText = isRangePromo
      ? 'Booked (harga final dikonfirmasi capster)'
      : 'Booked';
  } else if (booking.status === 'Selesai') {
    statusText = 'Selesai';
    if (typeof booking.hargaFinal === 'number' && booking.hargaFinal >= 0) {
      totalHarga = Math.round(booking.hargaFinal);
      potonganPromo = Math.max(0, hargaNormal - totalHarga);
    }
  } else if (booking.status === 'Canceled') {
    statusText = 'Batal';
    console.info(
      `[Google Sheets] Booking ${booking.kodeTiket} berstatus "Batal". Pastikan rumus pada tab ${SHEET_TABS.REKAP_HARIAN} memfilter kolom Status = "Selesai" (mis. =SUMIFS(Transaksi_Harian!K:K, Transaksi_Harian!A:A, A2, Transaksi_Harian!L:L, "Selesai")) agar booking batal/belum selesai tidak dihitung sebagai pemasukan.`
    );
  }

  const rowValues = buildRowFromMap(
    headers.length,
    colMap,
    {
      [TRANSAKSI_COLUMNS.TANGGAL]: booking.tanggal,
      [TRANSAKSI_COLUMNS.JAM]: booking.jamSlot,
      [TRANSAKSI_COLUMNS.KODE_BOOKING]: booking.kodeTiket,
      [TRANSAKSI_COLUMNS.NAMA_PELANGGAN]: booking.nama,
      [TRANSAKSI_COLUMNS.NOMOR_WHATSAPP]: booking.nomorWhatsApp,
      [TRANSAKSI_COLUMNS.CAPSTER]: 'Hasan',
      [TRANSAKSI_COLUMNS.LAYANAN]: layananText,
      [TRANSAKSI_COLUMNS.KATEGORI]: kategoriText,
      [TRANSAKSI_COLUMNS.HARGA_NORMAL]: hargaNormal,
      [TRANSAKSI_COLUMNS.POTONGAN_PROMO]: potonganPromo,
      [TRANSAKSI_COLUMNS.TOTAL_HARGA]: totalHarga,
      [TRANSAKSI_COLUMNS.STATUS]: statusText,
      [TRANSAKSI_COLUMNS.SUMBER]: 'Booking',
    },
    existingRowIdx > 0 ? rows[existingRowIdx] : undefined
  );

  const endCol = columnIndexToA1(headers.length - 1);
  let rowRef = '';

  if (existingRowIdx > 0) {
    const rowNumber = existingRowIdx + 1;
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `${tab}!A${rowNumber}:${endCol}${rowNumber}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [rowValues] },
    });
    rowRef = `${tab}!A${rowNumber}:${endCol}${rowNumber}`;
  } else {
    const appendRes = await sheets.spreadsheets.values.append({
      spreadsheetId: sheetId,
      range: `${tab}!A:${endCol}`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [rowValues] },
    });
    rowRef = appendRes.data.updates?.updatedRange || `${tab}!appended`;
  }

  if (customer) {
    await upsertCustomerToSheet(customer, {
      lastVisitDateWib:
        booking.status === 'Selesai' ? booking.tanggal : undefined,
      incrementVisit: booking.status === 'Selesai',
    });
  }

  return { rowRef };
}

export async function syncWalkinCompletedToSheet(
  walkin: DataAntreanWalkin,
  options: {
    layananText: string;
    kategoriText: string;
    hargaNormal: number;
    potonganPromo: number;
    totalHarga: number;
    customer?: Customer | null;
  }
): Promise<{ rowRef: string }> {
  const { sheets, sheetId } = createSheetsClient();
  const tab = SHEET_TABS.TRANSAKSI_HARIAN;
  const required = Object.values(TRANSAKSI_COLUMNS);

  const { headers, colMap } = await readTabHeadersAndMap(
    sheets,
    sheetId,
    tab,
    required
  );
  const rows = await readAllRows(sheets, sheetId, tab);
  const kodeIdx = colMap[normalizeHeader(TRANSAKSI_COLUMNS.KODE_BOOKING)];
  const walkinCode = `WK-${walkin.kunciHariOperasional || walkin.tanggal}-${walkin.nomorAntrean}`;
  const existingRowIdx = rows.findIndex(
    (r, idx) => idx > 0 && String(r[kodeIdx] || '').trim() === walkinCode
  );

  const jamWib = getWibParts(
    walkin.waktuMulai || walkin.waktuAmbil || Date.now()
  ).hhmm;

  const rowValues = buildRowFromMap(
    headers.length,
    colMap,
    {
      [TRANSAKSI_COLUMNS.TANGGAL]: walkin.kunciHariOperasional || walkin.tanggal,
      [TRANSAKSI_COLUMNS.JAM]: jamWib,
      [TRANSAKSI_COLUMNS.KODE_BOOKING]: walkinCode,
      [TRANSAKSI_COLUMNS.NAMA_PELANGGAN]: walkin.namaPelanggan || 'Tamu',
      [TRANSAKSI_COLUMNS.NOMOR_WHATSAPP]: walkin.nomorWhatsApp || '',
      [TRANSAKSI_COLUMNS.CAPSTER]: 'Hasan',
      [TRANSAKSI_COLUMNS.LAYANAN]: options.layananText || 'Premium Haircut',
      [TRANSAKSI_COLUMNS.KATEGORI]: options.kategoriText || 'Haircut',
      [TRANSAKSI_COLUMNS.HARGA_NORMAL]: Math.round(options.hargaNormal),
      [TRANSAKSI_COLUMNS.POTONGAN_PROMO]: Math.round(options.potonganPromo),
      [TRANSAKSI_COLUMNS.TOTAL_HARGA]: Math.round(options.totalHarga),
      [TRANSAKSI_COLUMNS.STATUS]: 'Selesai',
      [TRANSAKSI_COLUMNS.SUMBER]: 'Walk-in',
    },
    existingRowIdx > 0 ? rows[existingRowIdx] : undefined
  );

  const endCol = columnIndexToA1(headers.length - 1);
  let rowRef = '';

  if (existingRowIdx > 0) {
    const rowNumber = existingRowIdx + 1;
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `${tab}!A${rowNumber}:${endCol}${rowNumber}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [rowValues] },
    });
    rowRef = `${tab}!A${rowNumber}:${endCol}${rowNumber}`;
  } else {
    const appendRes = await sheets.spreadsheets.values.append({
      spreadsheetId: sheetId,
      range: `${tab}!A:${endCol}`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [rowValues] },
    });
    rowRef = appendRes.data.updates?.updatedRange || `${tab}!appended`;
  }

  if (options.customer) {
    await upsertCustomerToSheet(options.customer, {
      lastVisitDateWib: walkin.kunciHariOperasional || walkin.tanggal,
      incrementVisit: true,
    });
  }

  return { rowRef };
}

function rowsToObjects(rawRows: string[][]): {
  headers: string[];
  rows: Array<Record<string, string | number>>;
} {
  if (rawRows.length === 0) {
    return { headers: [], rows: [] };
  }
  const headers = rawRows[0].map((h) => String(h ?? '').trim());
  const rows = rawRows
    .slice(1)
    .filter((r) => r.some((cell) => String(cell ?? '').trim() !== ''))
    .map((r) => {
      const obj: Record<string, string | number> = {};
      headers.forEach((h, idx) => {
        if (h) obj[h] = r[idx] ?? '';
      });
      return obj;
    });
  return { headers, rows };
}

export async function readCapsterSpreadsheetData(params?: {
  tanggal?: string;
  search?: string;
}): Promise<Omit<CapsterSheetResponse, 'syncStats'>> {
  const creds = getSheetsCredentials();
  if (!creds.configured) {
    return {
      ok: false,
      message:
        'Konfigurasi Google Sheets belum diisi di environment variable server (GOOGLE_SHEET_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY).',
    };
  }

  const { sheets, sheetId } = createSheetsClient();
  const sheetUrl = getAuthorizedSheetUrl() || undefined;

  const [rekapRaw, transaksiRaw, pengeluaranRaw, pelangganRaw] =
    await Promise.all([
      readAllRows(sheets, sheetId, SHEET_TABS.REKAP_HARIAN).catch(() => []),
      readAllRows(sheets, sheetId, SHEET_TABS.TRANSAKSI_HARIAN).catch(() => []),
      readAllRows(sheets, sheetId, SHEET_TABS.PENGELUARAN_HARIAN).catch(
        () => []
      ),
      readAllRows(sheets, sheetId, SHEET_TABS.DATABASE_PELANGGAN).catch(
        () => []
      ),
    ]);

  const rekapObj = rowsToObjects(rekapRaw);
  const transaksiObj = rowsToObjects(transaksiRaw);
  const pengeluaranObj = rowsToObjects(pengeluaranRaw);
  const pelangganObj = rowsToObjects(pelangganRaw);

  const dateFilter = params?.tanggal?.trim() || '';
  const searchLower = params?.search?.trim().toLowerCase() || '';

  // Hitung ringkasan dari Rekap_Harian (atau agregasi aman bila filter tanggal dipakai)
  let totalPemasukan = 0;
  let totalPengeluaran = 0;
  let labaBersih = 0;

  const rekapFiltered = dateFilter
    ? rekapObj.rows.filter(
        (r) => String(r[REKAP_COLUMNS.TANGGAL] || '').trim() === dateFilter
      )
    : rekapObj.rows;

  if (rekapFiltered.length > 0) {
    for (const row of rekapFiltered) {
      totalPemasukan += parseNumericCell(row[REKAP_COLUMNS.TOTAL_PEMASUKAN]);
      totalPengeluaran += parseNumericCell(row[REKAP_COLUMNS.TOTAL_PENGELUARAN]);
      labaBersih += parseNumericCell(row[REKAP_COLUMNS.LABA_BERSIH]);
    }
  } else {
    // Fallback baca langsung dari Transaksi_Harian (Status = Selesai) & Pengeluaran_Harian
    for (const row of transaksiObj.rows) {
      const rowDate = String(row[TRANSAKSI_COLUMNS.TANGGAL] || '').trim();
      const rowStatus = String(row[TRANSAKSI_COLUMNS.STATUS] || '')
        .trim()
        .toLowerCase();
      if (dateFilter && rowDate !== dateFilter) continue;
      if (rowStatus === 'selesai') {
        totalPemasukan += parseNumericCell(row[TRANSAKSI_COLUMNS.TOTAL_HARGA]);
      }
    }
    for (const row of pengeluaranObj.rows) {
      const rowDate = String(row[PENGELUARAN_COLUMNS.TANGGAL] || '').trim();
      if (dateFilter && rowDate !== dateFilter) continue;
      totalPengeluaran += parseNumericCell(row[PENGELUARAN_COLUMNS.NOMINAL]);
    }
    labaBersih = totalPemasukan - totalPengeluaran;
  }

  const transaksiRows = transaksiObj.rows
    .filter((r) => {
      if (!dateFilter) return true;
      return String(r[TRANSAKSI_COLUMNS.TANGGAL] || '').trim() === dateFilter;
    })
    .slice()
    .reverse()
    .slice(0, 100);

  const pelangganRows = pelangganObj.rows
    .filter((r) => {
      if (!searchLower) return true;
      return (
        String(r[DATABASE_PELANGGAN_COLUMNS.NAMA] || '')
          .toLowerCase()
          .includes(searchLower) ||
        String(r[DATABASE_PELANGGAN_COLUMNS.NOMOR_WHATSAPP] || '')
          .toLowerCase()
          .includes(searchLower) ||
        String(r[DATABASE_PELANGGAN_COLUMNS.EMAIL] || '')
          .toLowerCase()
          .includes(searchLower)
      );
    })
    .slice(0, 200);

  const rekap: SheetRekapSummary = {
    totalPemasukan,
    totalPengeluaran,
    labaBersih,
    headers: rekapObj.headers,
    rows: rekapFiltered.slice(-30).reverse(),
  };

  return {
    ok: true,
    sheetUrl,
    rekap,
    transaksi: {
      headers: transaksiObj.headers,
      rows: transaksiRows,
    },
    pelanggan: {
      headers: pelangganObj.headers,
      rows: pelangganRows,
    },
  };
}
