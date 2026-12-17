import { NextResponse } from 'next/server';
import {
  AUTH_SESSION_COOKIE,
  getAuthCookieOptions,
} from '@/src/lib/session';

export async function POST() {
  const response = NextResponse.json({ ok: true });
  response.cookies.set(AUTH_SESSION_COOKIE, '', {
    ...getAuthCookieOptions(),
    maxAge: 0,
    expires: new Date(0),
  });
  return response;
}
