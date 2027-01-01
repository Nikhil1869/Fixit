import { chromium } from "@playwright/test";
import mongoose from "mongoose";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadLocalEnv } from "./lib/load-env.mjs";

loadLocalEnv();

const ORIGIN = "http://localhost:3000";
const synthUser = `liveeval_${randomUUID().slice(0, 8)}`;
const synthEmail = `${synthUser}@example.test`;
const synthPass = "SyntheticTestOnly!1234";

if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)/i.test(process.env.MONGODB_URI || "")) {
  console.error("ABORT: verify-live-ui.mjs only permits a local MongoDB URI.");
  process.exit(1);
}

let browser;
const report = { origin: ORIGIN, checks: [] };

try {
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();

  // 1. Guest streaming conversation + mobile usability + service recommendation.
  await page.goto(`${ORIGIN}/homeservices`);
  const launcher = page.getByRole("button", { name: "Open Fixit assistant" });
  await launcher.click();
  const dialog = page.getByRole("dialog", { name: "Fixit assistant" });
  await dialog.getByText("Google Gemini · read-only", { exact: true }).waitFor({ timeout: 10000 });
  const box = await dialog.boundingBox();
  assert.ok(
    box && box.x >= 0 && box.x + box.width <= 390 && box.y + box.height <= 844,
    "Mobile dialog overflow",
  );

  await dialog.getByLabel("Message to Fixit assistant").fill("I smell gas near my cylinder!");
  await page.keyboard.press("Enter");
  await dialog.getByText(/112/).waitFor({ timeout: 8000 });
  report.checks.push({ check: "guest_safety_and_mobile_bounds", ok: true });

  // 2. Real Gemini streaming response on guest session.
  await dialog
    .getByLabel("Message to Fixit assistant")
    .fill("What is the cancellation policy for accepted visits?");
  await page.keyboard.press("Enter");
  await dialog.getByText(/two hours|2 hours/i).waitFor({ timeout: 25000 });
  report.checks.push({ check: "guest_live_gemini_streaming", ok: true });

  // 3. Register a synthetic customer account via UI, sign in, verify persistence, History & Privacy/Memory tabs.
  await page.goto(`${ORIGIN}/signupCustomer`);
  await page.getByLabel("Username", { exact: true }).fill(synthUser);
  await page.getByLabel("Email", { exact: true }).fill(synthEmail);
  await page.getByLabel("Password", { exact: true }).fill(synthPass);
  await page.getByLabel("Phone Number", { exact: true }).fill("9876543210");
  await page.getByLabel("Street Address", { exact: true }).fill("10 Synthetic Lane");
  await page.getByLabel("City", { exact: true }).fill("Hyderabad");
  await page.getByLabel("State", { exact: true }).fill("Telangana");
  await page.getByRole("button", { name: "Sign Up", exact: true }).click();
  await page.waitForURL("**/homeservices", { timeout: 15000 });
  report.checks.push({ check: "synthetic_customer_signup_autosignin", ok: true });

  // Send a deterministic budget message while signed in so it persists in MongoDB without extra LLM spend.
  await page.getByRole("button", { name: "Open Fixit assistant" }).click();
  await dialog
    .getByLabel("Message to Fixit assistant")
    .fill("Show cleaning services under ₹1,000.");
  await page.keyboard.press("Enter");
  await dialog
    .getByText(/Home Cleaner/i)
    .first()
    .waitFor({ timeout: 10000 });

  // Toggle Privacy/Memory controls & confirm persistence via API + UI.
  await dialog.getByRole("tab", { name: "Privacy" }).click();
  const checkboxes = dialog.getByRole("checkbox");
  await checkboxes.nth(1).check(); // Persistent memory consent
  await dialog.getByText("Persistent AI memory enabled.").waitFor({ timeout: 5000 });
  await dialog.getByRole("tab", { name: "History" }).click();
  await dialog
    .getByText(/Show cleaning services/i)
    .first()
    .waitFor({ timeout: 10000 });
  report.checks.push({ check: "auth_conversation_persistence_and_history_tab", ok: true });

  // Reload page and confirm History tab still shows the persisted conversation.
  await page.reload();
  await page.getByRole("button", { name: "Open Fixit assistant" }).click();
  await dialog.getByRole("tab", { name: "History" }).click();
  await dialog
    .getByText(/Show cleaning services/i)
    .first()
    .waitFor({ timeout: 10000 });
  report.checks.push({ check: "conversation_continuity_after_reload", ok: true });

  // Diagnostics endpoint check (sanitized own-account aggregates + project quota snapshot).
  const diag = await page.request.get(`${ORIGIN}/api/ai/diagnostics`);
  assert.equal(diag.status(), 200);
  const diagJson = await diag.json();
  assert.equal(diagJson.quota?.scope, "project_wide_model_buckets");
  assert.equal(diagJson.quota?.modelPolicies?.["gemini-3.1-flash-lite"]?.internalRpm, 12);
  assert.equal(diagJson.quota?.modelPolicies?.["gemini-helium"]?.internalRpm, 4);
  report.checks.push({ check: "diagnostics_and_quota_policy", ok: true, quota: diagJson.quota });

  // Memory deletion check via API (never touches bookings).
  const delRes = await page.request.delete(`${ORIGIN}/api/ai/memory`, {
    headers: { origin: ORIGIN },
  });
  assert.equal(delRes.status(), 200);
  report.checks.push({ check: "memory_clear_all_api", ok: true });

  report.status = "ok";
} finally {
  await browser?.close();
  // Clean up synthetic test user and its AI docs from local fixit_development.
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  const db = mongoose.connection.db;
  const userDoc = await db.collection("users").findOne({ username: synthUser });
  if (userDoc) {
    for (const col of [
      "aiconversations",
      "aimessages",
      "aimemories",
      "aiconsents",
      "aiusagerecords",
      "aitoolaudits",
    ]) {
      await db.collection(col).deleteMany({ userId: userDoc._id });
    }
    await db.collection("users").deleteOne({ _id: userDoc._id });
  }
  await mongoose.disconnect();
}

console.log(JSON.stringify(report, null, 2));
