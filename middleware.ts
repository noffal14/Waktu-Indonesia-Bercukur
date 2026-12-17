import { NextRequest, NextResponse } from 'next/server';
import {
  AUTH_SESSION_COOKIE,
  verifyAppSession,
} from './src/lib/session';

const CUSTOMER_ONLY_VIEWS = new Set([
  'antrean',
  'booking',
  'antrean-saya',
  'profil',
]);

export async function middleware(request: NextRequest) {
  const isCapsterPage = request.nextUrl.pathname.startsWith(
    '/capster/dashboard'
  );
  const view = request.nextUrl.searchParams.get('view');
  const isCustomerPage =
    request.nextUrl.pathname === '/' &&
    view !== null &&
    CUSTOMER_ONLY_VIEWS.has(view);

  if (!isCapsterPage && !isCustomerPage) {
    return NextResponse.next();
  }

  const session = await verifyAppSession(
    request.cookies.get(AUTH_SESSION_COOKIE)?.value
  );
  if (!session) {
    const loginUrl = new URL('/login', request.url);
    if (isCapsterPage) {
      loginUrl.searchParams.set('role', 'capster');
    }
    loginUrl.searchParams.set(
      'redirect',
      `${request.nextUrl.pathname}${request.nextUrl.search}`
    );
    return NextResponse.redirect(loginUrl);
  }

  if (isCapsterPage && session.role !== 'capster') {
    return NextResponse.redirect(new URL('/', request.url));
  }
  if (isCustomerPage && session.role !== 'pelanggan') {
    return NextResponse.redirect(new URL('/capster/dashboard', request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/', '/capster/dashboard/:path*'],
};
