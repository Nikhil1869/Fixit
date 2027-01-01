import { it, expect } from "vitest";
import { readdirSync } from "node:fs";
import {
  formatPriceRange,
  getAllServiceCategories,
  getServicesByCategory,
  getServiceByName,
} from "@/data/homeservices";
it("uses existing case-correct assets, price guides and consistent service names", () => {
  const assets = new Set(readdirSync("public"));
  for (const category of getAllServiceCategories()) {
    for (const service of getServicesByCategory(category)) {
      expect(getServiceByName(service.name)).toEqual(service);
      expect(assets.has(service.image.slice(1)), service.image).toBe(true);
      expect(assets.has(service.icon.slice(1)), service.icon).toBe(true);
      expect(service.priceGuide.min).toBeGreaterThan(0);
      expect(service.priceGuide.max).toBeGreaterThanOrEqual(service.priceGuide.min);
      expect(service.priceGuide.unit.length).toBeGreaterThan(0);
      expect(service.priceGuide.note.length).toBeGreaterThan(0);
      expect(formatPriceRange(service.priceGuide)).toMatch(/^₹[\d,]+–₹[\d,]+$/);
    }
  }
});
it("does not treat object prototype properties as categories", () => {
  expect(getServicesByCategory("__proto__")).toEqual([]);
  expect(getServicesByCategory("constructor")).toEqual([]);
});
