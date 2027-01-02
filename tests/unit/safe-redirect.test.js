import { describe, it, expect } from "vitest";
import {
  DEFAULT_AUTH_REDIRECT,
  formatServiceName,
  getBookingServiceFromPath,
  getSafeRedirectPath,
  withNextPath,
} from "@/lib/safe-redirect";

describe("safe redirect helpers", () => {
  it("allows valid same-origin relative destinations", () => {
    expect(getSafeRedirectPath("/booking?service=ACTechnician")).toBe(
      "/booking?service=ACTechnician",
    );
    expect(getSafeRedirectPath("/settings#schedule")).toBe("/settings#schedule");
    expect(getSafeRedirectPath(" /booking?service=HomeCleaner ")).toBe(
      "/booking?service=HomeCleaner",
    );
  });

  it.each([
    undefined,
    null,
    ["/booking?service=Plumber", "/other"],
    "",
    "https://evil.example/booking?service=Plumber",
    "http://evil.example",
    "//evil.example/booking",
    "/\\evil.example",
    "/booking\\evil",
    "/booking\r\nLocation: https://evil.example",
    "/booking\tfoo",
    "javascript:alert(1)",
    "/signin",
    "/signin?registered=1",
    "/signin/",
    "/signup",
    "/signupCustomer",
    "/signupEmployee",
  ])("rejects unsafe or looping redirect %j", (input) => {
    expect(getSafeRedirectPath(input)).toBe(DEFAULT_AUTH_REDIRECT);
    expect(getSafeRedirectPath(input, "")).toBe("");
  });

  it("appends sanitized next parameters without breaking existing queries", () => {
    expect(withNextPath("/signin", "/booking?service=ACTechnician")).toBe(
      "/signin?next=%2Fbooking%3Fservice%3DACTechnician",
    );
    expect(withNextPath("/signin?registered=1", "/booking?service=Plumber")).toBe(
      "/signin?registered=1&next=%2Fbooking%3Fservice%3DPlumber",
    );
    expect(withNextPath("/signup", DEFAULT_AUTH_REDIRECT)).toBe("/signup");
    expect(withNextPath("/signup", "https://evil.example")).toBe("/signup");
    expect(withNextPath("/signupCustomer", "")).toBe("/signupCustomer");
  });

  it("extracts only valid catalog services for booking redirects", () => {
    expect(getBookingServiceFromPath("/booking?service=ACTechnician")).toBe("ACTechnician");
    expect(getBookingServiceFromPath("/booking?service=HomeCleaner")).toBe("HomeCleaner");
    expect(getBookingServiceFromPath("/booking?service=NotARealService")).toBeNull();
    expect(getBookingServiceFromPath("/homeservices?service=Plumber")).toBeNull();
    expect(getBookingServiceFromPath("https://evil.example/booking?service=Plumber")).toBeNull();
  });

  it("formats camelCase and acronym service names cleanly", () => {
    expect(formatServiceName("ACTechnician")).toBe("AC Technician");
    expect(formatServiceName("HomeCleaner")).toBe("Home Cleaner");
    expect(formatServiceName("Plumber")).toBe("Plumber");
  });
});
