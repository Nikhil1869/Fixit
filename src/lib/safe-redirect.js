import { getServiceByName } from "@/data/homeservices";

export const DEFAULT_AUTH_REDIRECT = "/homeservices";

export const AUTH_ROUTES = new Set(["/signin", "/signup", "/signupCustomer", "/signupEmployee"]);

export function getSafeRedirectPath(value, fallback = DEFAULT_AUTH_REDIRECT) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    /[\u0000-\u001f\u007f\\]/.test(trimmed)
  ) {
    return fallback;
  }
  try {
    const base = "http://localhost";
    const parsed = new URL(trimmed, base);
    if (parsed.origin !== base) return fallback;
    const normalizedPath = parsed.pathname.replace(/\/+$/, "") || "/";
    if (AUTH_ROUTES.has(normalizedPath)) return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

export function withNextPath(pathname, nextPath) {
  const safe = getSafeRedirectPath(nextPath, "");
  if (!safe || safe === DEFAULT_AUTH_REDIRECT) return pathname;
  const parsed = new URL(pathname, "http://localhost");
  parsed.searchParams.set("next", safe);
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function getBookingServiceFromPath(nextPath) {
  const safe = getSafeRedirectPath(nextPath, "");
  if (!safe) return null;
  const parsed = new URL(safe, "http://localhost");
  if (parsed.pathname !== "/booking") return null;
  const service = parsed.searchParams.get("service");
  return service && getServiceByName(service) ? service : null;
}

export function formatServiceName(name) {
  return name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
}
