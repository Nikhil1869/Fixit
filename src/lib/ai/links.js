import { getServiceByName } from "@/data/homeservices";

const ALLOWED_STATIC_PATHS = new Set([
  "/",
  "/homeservices",
  "/booking",
  "/profile_cu",
  "/profile_em",
  "/settings",
  "/signin",
  "/signup",
  "/signupCustomer",
  "/signupEmployee",
  "/aboutus",
]);

export function buildServiceHref(serviceName) {
  const svc = getServiceByName(String(serviceName || ""));
  if (!svc) return null;
  return `/homeservices/service/${encodeURIComponent(svc.name)}`;
}

export function buildBookingHref(serviceName) {
  const svc = getServiceByName(String(serviceName || ""));
  if (!svc) return null;
  return `/booking?service=${encodeURIComponent(svc.name)}`;
}

export function buildCatalogHref() {
  return "/homeservices";
}

export function buildDashboardHref() {
  return "/profile_cu";
}

export function isTrustedFixitHref(href) {
  if (typeof href !== "string") return false;
  const trimmed = href.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) return false;
  const [pathname, query = ""] = trimmed.split("?");
  if (ALLOWED_STATIC_PATHS.has(pathname)) {
    if (pathname === "/booking" && query) {
      const params = new URLSearchParams(query);
      const service = params.get("service");
      if (service && !getServiceByName(service)) return false;
    }
    return true;
  }
  const svcMatch = /^\/homeservices\/service\/([^/?#]+)$/.exec(pathname);
  if (svcMatch) {
    try {
      return Boolean(getServiceByName(decodeURIComponent(svcMatch[1])));
    } catch {
      return false;
    }
  }
  return false;
}

export function sanitizeHref(href) {
  return isTrustedFixitHref(href) ? href.trim() : null;
}

// Replace raw internal route paths in prose with friendlier labels; actionable links render via cards.
export function humanizeInternalPaths(text) {
  return String(text || "")
    .replace(/\/homeservices\/service\/([A-Za-z]+)/g, (_m, name) =>
      getServiceByName(name)
        ? `the ${name.replace(/([a-z])([A-Z])/g, "$1 $2")} page`
        : "the service page",
    )
    .replace(/\/booking\?service=([A-Za-z]+)/g, (_m, name) =>
      getServiceByName(name)
        ? `the ${name.replace(/([a-z])([A-Z])/g, "$1 $2")} booking page`
        : "the booking page",
    )
    .replace(/\/profile_cu\b/g, "your Dashboard")
    .replace(/\/homeservices\b/g, "the Services catalog")
    .replace(/\/settings\b/g, "Settings");
}
