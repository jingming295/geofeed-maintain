import { NextResponse, type NextRequest } from "next/server";
import { resolveHttpsRedirect } from "@/server/https-redirect";

export function proxy(request: NextRequest) {
  const redirect = resolveHttpsRedirect({
    method: request.method,
    pathname: request.nextUrl.pathname,
    search: request.nextUrl.search,
    headers: request.headers,
    configuredOrigin: process.env.IDENTITY_ORIGIN,
  });
  if (redirect) {
    return NextResponse.redirect(redirect.location, redirect.status);
  }
  return NextResponse.next();
}
