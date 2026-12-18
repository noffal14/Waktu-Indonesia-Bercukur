import { NextRequest, NextResponse } from 'next/server';
import { createBookingServer } from '@/lib/server/neon-mutations';
import { getCurrentUser, isUniqueViolation } from '@/src/lib/auth-api';
import type { SelectedServiceInput } from '@/lib/types';

export const dynamic = 'force-dynamic';

function getErrorChain(error: unknown): object[] {
  const chain: object[] = [];
  const seen = new Set<object>();
  let current = error;

  while (
    typeof current === 'object' &&
    current !== null &&
    !seen.has(current) &&
    chain.length < 5
  ) {
    seen.add(current);
    chain.push(current);
    current = 'cause' in current ? current.cause : undefined;
  }

  return chain;
}

function getErrorProperty(error: object, key: string): unknown {
  return key in error ? Reflect.get(error, key) : undefined;
}

function getBookingErrorResponse(error: unknown) {
  const chain = getErrorChain(error);
  const databaseError = chain.find(
    (item) =>
      'code' in item &&
      typeof item.code === 'string' &&
      item.code.startsWith('23')
  );

  if (isUniqueViolation(error)) {
    return {
      status: 409,
      body: {
        ok: false,
        errorCode: 'SLOT_TAKEN',
        message: 'Slot baru saja diambil, silakan pilih slot lain.',
      },
    };
  }

  if (
    databaseError &&
    getErrorProperty(databaseError, 'code') === '23503' &&
    getErrorProperty(databaseError, 'constraint') ===
      'booking_services_service_id_services_id_fk'
  ) {
    return {
      status: 503,
      body: {
        ok: false,
        errorCode: 'SERVICE_CATALOG_UNAVAILABLE',
        message: 'Layanan belum tersedia saat ini. Silakan coba lagi nanti.',
      },
    };
  }

  if (
    databaseError &&
    getErrorProperty(databaseError, 'code') === '23503' &&
    getErrorProperty(databaseError, 'constraint') ===
      'bookings_capster_id_capsters_id_fk'
  ) {
    return {
      status: 404,
      body: {
        ok: false,
        errorCode: 'NOT_FOUND',
        message: 'Capster tidak ditemukan atau tidak aktif.',
      },
    };
  }

  if (
    databaseError &&
    getErrorProperty(databaseError, 'code') === '23503' &&
    getErrorProperty(databaseError, 'constraint') ===
      'bookings_customer_id_users_id_fk'
  ) {
    return {
      status: 401,
      body: {
        ok: false,
        errorCode: 'AUTH_REQUIRED',
        message: 'Sesi login tidak valid. Silakan masuk kembali.',
      },
    };
  }

  return {
    status: 500,
    body: {
      ok: false,
      errorCode: 'SERVER_ERROR',
      message: 'Gagal membuat booking. Silakan coba lagi.',
    },
  };
}

function getSafeErrorDetails(error: unknown) {
  return getErrorChain(error).map((item) => {
    const details: Record<string, string> = {};
    for (const key of [
      'name',
      'code',
      'message',
      'constraint',
      'detail',
      'table',
      'column',
      'severity',
    ]) {
      if (
        (key === 'message' || key === 'detail') &&
        (getErrorProperty(item, 'query') !== undefined ||
          getErrorProperty(item, 'params') !== undefined)
      ) {
        continue;
      }
      const value = getErrorProperty(item, key);
      if (typeof value === 'string') details[key] = value;
    }
    return details;
  });
}

export async function POST(req: NextRequest) {
  const user = await getCurrentUser(req);
  if (!user) {
    return NextResponse.json(
      { ok: false, errorCode: 'AUTH_REQUIRED', message: 'Sesi login tidak valid.' },
      { status: 401 }
    );
  }
  if (user.role !== 'pelanggan') {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Akun capster tidak dapat membuat booking pelanggan.',
      },
      { status: 403 }
    );
  }

  let body: {
    capsterId?: string;
    tanggal?: string;
    jamSlot?: string;
    selectedServices?: SelectedServiceInput[];
  } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  if (!body.tanggal || !body.jamSlot) {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Tanggal dan jam slot wajib diisi.',
      },
      { status: 400 }
    );
  }

  try {
    const res = await createBookingServer({
      uid: user.id,
      capsterId: body.capsterId || 'hasan',
      tanggal: body.tanggal,
      jamSlot: body.jamSlot,
      selectedServices: body.selectedServices,
    });
    const status = res.ok
      ? 200
      : res.errorCode === 'AUTH_REQUIRED'
        ? 401
        : res.errorCode === 'SLOT_TAKEN'
          ? 409
          : res.errorCode === 'NOT_FOUND'
            ? 404
            : res.errorCode === 'CAPSTER_OFF' ||
                res.errorCode === 'SCHEDULE_CONFLICT'
              ? 409
          : 400;
    return NextResponse.json(res, { status });
  } catch (err) {
    const response = getBookingErrorResponse(err);
    console.error(
      '[API /booking/create] Error:',
      JSON.stringify(getSafeErrorDetails(err))
    );
    return NextResponse.json(response.body, { status: response.status });
  }
}
