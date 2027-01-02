import { test, expect } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";

const resolveDependency = createRequire(process.cwd() + "/package.json");
test.beforeAll(async ({ browser }, testInfo) => {
  await mkdir("artifacts/release-screenshots/" + testInfo.project.name, { recursive: true });
  await writeFile(
    "artifacts/release-screenshots/" + testInfo.project.name + "/browser.json",
    JSON.stringify({ project: testInfo.project.name, version: browser.version() }, null, 2),
  );
});
async function checkAccessibility(page) {
  await page.addScriptTag({ path: resolveDependency.resolve("axe-core/axe.min.js") });
  const violations = await page.evaluate(async () => {
    const result = await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] },
    });
    return result.violations.map(({ id, nodes }) => ({ id, targets: nodes.map((n) => n.target) }));
  });
  expect(violations).toEqual([]);
}

const password = crypto.randomUUID();
const lifecycleServices = {
  chromium: "Plumber",
  firefox: "Carpenter",
  webkit: "Painter",
  chrome: "Electrician",
};
async function login(page, username, expectedUrl = /\/homeservices$/) {
  await page.goto("/signin");
  await page.getByLabel("Username", { exact: true }).fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(page).toHaveURL(expectedUrl);
}

test("registration, login, service request, provider acceptance and customer history", async ({
  page,
  browser,
}) => {
  // Playwright projects share one replica set. Keep provider pools and queues independent.
  const service = lifecycleServices[test.info().project.name];
  expect(service).toBeTruthy();
  const suffix = Date.now().toString();
  const customer = ("customer" + suffix).padEnd(50, "x");
  const provider = ("provider" + suffix).padEnd(50, "x");
  const screenshotDir = "artifacts/release-screenshots/" + test.info().project.name;
  await mkdir(screenshotDir, { recursive: true });
  await page.goto("/signupCustomer");
  await page.getByLabel("Username", { exact: true }).fill(customer);
  await page.getByLabel("Email", { exact: true }).fill(customer + "@example.test");
  await page.getByLabel("Phone Number", { exact: true }).fill("9876543210");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Street Address").fill("1 Test Road");
  await page.getByLabel("City", { exact: true }).fill("Hyderabad");
  await page.getByLabel("State", { exact: true }).fill("Telangana");
  const [registration] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/api/register")),
    page.getByRole("button", { name: "Sign Up", exact: true }).click(),
  ]);
  expect(registration.status(), await registration.text()).toBe(201);
  await expect(page).toHaveURL(/\/homeservices$/);
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  const workerContext = await browser.newContext();
  const workerPage = await workerContext.newPage();
  await workerPage.goto("/signupEmployee");
  await workerPage.getByLabel("Username", { exact: true }).fill(provider);
  await workerPage.getByLabel("Email Address").fill(provider + "@example.test");
  await workerPage.getByLabel("Phone Number", { exact: true }).fill("9876543210");
  await workerPage.getByLabel("Password", { exact: true }).fill(password);
  await workerPage.locator("#category").selectOption("HomeServices");
  await workerPage.getByLabel("Service Type").selectOption(service);
  const [providerRegistration] = await Promise.all([
    workerPage.waitForResponse((response) => response.url().endsWith("/api/register")),
    workerPage.getByRole("button", { name: "Sign Up", exact: true }).click(),
  ]);
  expect(providerRegistration.status(), await providerRegistration.text()).toBe(201);
  await expect(workerPage).toHaveURL(/\/homeservices$/);
  await expect(workerPage.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  await page.goto(`/homeservices/service/${service}`);
  await page.getByRole("link", { name: "Schedule Now" }).click();
  const date = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const availabilityUrl = `/api/availability?service=${service}&date=${date}`;
  const initialAvailability = await page.request.get(availabilityUrl);
  expect(initialAvailability.ok()).toBe(true);
  expect((await initialAvailability.json()).slots).toContainEqual({ time: "12:00", providers: 1 });
  await page.locator("#date").fill(date);
  await page.getByRole("button", { name: "12:00", exact: true }).click();
  await page.getByRole("button", { name: "Request booking" }).click();
  await expect(
    page.getByText("Your request is saved. Awaiting provider acceptance."),
  ).toBeVisible();
  await page.getByRole("link", { name: "View my bookings" }).click();
  await expect(page).toHaveURL(/profile_cu/);
  await workerPage.goto("/profile_em");
  const queueTab = workerPage.getByRole("tab", { name: "Available requests" });
  const ordersTab = workerPage.getByRole("tab", { name: "My orders" });
  await queueTab.focus();
  await workerPage.keyboard.press("ArrowRight");
  await expect(ordersTab).toBeFocused();
  await expect(ordersTab).toHaveAttribute("aria-selected", "true");
  await expect(workerPage.getByRole("tabpanel", { name: "My orders" })).toBeVisible();
  await workerPage.keyboard.press("Home");
  await expect(queueTab).toBeFocused();
  await expect(queueTab).toHaveAttribute("aria-selected", "true");
  const accept = workerPage.getByRole("button", { name: "Accept", exact: true });
  await expect(accept).toHaveCount(1);
  const [acceptResponse] = await Promise.all([
    workerPage.waitForResponse((response) => response.url().endsWith("/api/accepted-booking")),
    accept.click(),
  ]);
  expect(acceptResponse.ok()).toBe(true);
  await expect(accept).toHaveCount(0);
  await page.goto("/profile_cu/my-bookings");
  await expect(page.getByText(provider, { exact: true })).toBeVisible();
  await page.screenshot({ path: screenshotDir + "/customer-history.png", fullPage: true });
  await page.reload();
  await expect(page.getByText(provider, { exact: true })).toBeVisible();
  const conflict = await page.request.post("/api/booking", {
    data: { service, date, time: "12:00", requestId: crypto.randomUUID() },
  });
  expect(conflict.status()).toBe(409);
  await workerPage.getByRole("tab", { name: "My orders" }).click();
  await workerPage.getByRole("button", { name: "Start service" }).click();
  await expect(workerPage.locator(".status.in_progress")).toBeVisible();
  await workerPage.getByRole("button", { name: "Mark completed" }).click();
  await expect(workerPage.locator(".status.completed")).toBeVisible();
  await page.reload();
  await expect(page.locator(".status.completed")).toBeVisible();
  await checkAccessibility(page);
  await checkAccessibility(workerPage);
  await page.evaluate(() => window.scrollTo(0, 0));
  await workerPage.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: screenshotDir + "/customer-history.png", fullPage: true });
  await workerPage.screenshot({ path: screenshotDir + "/provider-dashboard.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: screenshotDir + "/mobile-dashboard.png" });
  await page.setViewportSize({ width: 1280, height: 720 });
  const cancellable = await page.request.post("/api/booking", {
    data: { service, date, time: "12:00", requestId: crypto.randomUUID() },
  });
  expect(cancellable.status()).toBe(201);
  await workerPage.goto("/profile_em");
  await workerPage.getByRole("button", { name: "Decline", exact: true }).click();
  await expect(workerPage.getByRole("button", { name: "Decline", exact: true })).toHaveCount(0);
  await page.goto("/profile_cu");
  await expect(page.locator(".status.pending")).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Cancel booking" }).click();
  await expect(page.locator(".status.cancelled")).toBeVisible();
  await workerPage.goto("/settings");
  const availabilityDays = workerPage.locator(".schedule-row");
  await expect(availabilityDays).toHaveCount(7);
  for (const day of await availabilityDays.all()) {
    await day.getByRole("checkbox").uncheck();
    await expect(day.getByText("Closed", { exact: true })).toBeVisible();
  }
  const [scheduleResponse] = await Promise.all([
    workerPage.waitForResponse(
      (response) =>
        response.url().endsWith("/api/profile") && response.request().method() === "PATCH",
    ),
    workerPage.getByRole("button", { name: "Save settings" }).click(),
  ]);
  expect(scheduleResponse.ok()).toBe(true);
  expect(scheduleResponse.request().postDataJSON().schedule).toEqual([]);
  await expect(workerPage.getByRole("status")).toContainText("Settings saved");
  const availability = await page.request.get(availabilityUrl);
  expect(availability.ok()).toBe(true);
  expect((await availability.json()).slots).toEqual([]);
  await page.goto("/settings");
  await checkAccessibility(page);
  await page.getByLabel("Phone Number", { exact: true }).fill("9876543211");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByRole("status")).toContainText("Settings saved");
  await page.reload();
  await expect(page.getByLabel("Phone Number", { exact: true })).toHaveValue("9876543211");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL("http://127.0.0.1:3100/");
  expect((await page.request.get("/api/bookings")).status()).toBe(401);
  await page.goto("/profile_cu");
  await expect(page).toHaveURL(/signin/);
  await workerContext.close();
});

test("signed-out visitors see open times first and return with chosen date/time after sign-up and sign-in", async ({
  page,
  request,
}) => {
  const suffix = Date.now().toString();
  const customer = "flow" + suffix;
  const acProvider = "actech" + suffix;
  const seededProvider = await request.post("/api/register", {
    headers: { origin: "http://127.0.0.1:3100" },
    data: {
      username: acProvider,
      email: acProvider + "@example.test",
      phone: "9876543210",
      password,
      category: "HomeServices",
      service: "ACTechnician",
    },
  });
  expect(seededProvider.status(), await seededProvider.text()).toBe(201);
  await page.goto("/homeservices/service/ACTechnician");
  await expect(page.getByText(/How providers are checked & who comes/i)).toBeVisible();
  await expect(
    page.getByText(/does not run background checks.*Once a provider accepts/i),
  ).toBeVisible();
  await expect(page.getByText(/How to stay safe:/i)).toBeVisible();
  await page.getByRole("link", { name: "Schedule Now" }).click();
  await expect(page).toHaveURL(/\/booking\?service=ACTechnician$/);
  await expect(page.getByText(/How to stay safe:/i)).toBeVisible();
  await expect(page.locator("#date")).toHaveAttribute("placeholder", "DD/MM/YYYY");
  await expect(page.getByText(/Next open day:.*(Today,|Tomorrow,|in \d+ days)/)).toBeVisible();
  // Throttle /api/availability to prove preloaded slots render immediately without spinning.
  let releaseAvailability;
  const availabilityGate = new Promise((resolve) => {
    releaseAvailability = resolve;
  });
  await page.route("**/api/availability*", async (route) => {
    await availabilityGate;
    await route.continue().catch(() => {});
  });
  await page.locator("#date").click();
  const calendar = page.locator("#booking-calendar");
  await expect(calendar).toBeVisible();
  await checkAccessibility(page);
  await calendar.locator("button.calendar-day:not([disabled])").first().click();
  await expect(calendar).not.toBeVisible();
  await expect(page.locator("#date")).toHaveValue(/^\d{2}\/\d{2}\/\d{4}$/);
  await expect(page.getByText("Finding available times…")).toHaveCount(0);
  const chosenSlot = page.locator(".slot-grid button.slot").first();
  await expect(chosenSlot).toBeVisible();
  releaseAvailability();
  await page.unrouteAll({ behavior: "wait" });
  const chosenTime = (await chosenSlot.textContent()).trim();
  await chosenSlot.click();
  await expect(chosenSlot).toHaveAttribute("aria-pressed", "true");
  await page.setViewportSize({ width: 390, height: 844 });
  const signInCta = page.getByRole("main").getByRole("link", { name: "Sign in", exact: true });
  const createCta = page
    .getByRole("main")
    .getByRole("link", { name: "Create account", exact: true });
  const signInBox = await signInCta.boundingBox();
  const createBox = await createCta.boundingBox();
  expect(Math.abs(signInBox.y - createBox.y)).toBeLessThan(10);
  expect(createBox.x).toBeGreaterThan(signInBox.x);
  await page.setViewportSize({ width: 1280, height: 720 });
  await signInCta.click();
  await expect(page).toHaveURL(/\/signin\?next=%2Fbooking%3Fservice%3DACTechnician%26date%3D/);
  await expect(page.getByRole("status")).toContainText("AC Technician");
  await expect(page).toHaveTitle(/Fixit/);
  await checkAccessibility(page);
  await expect(page.getByRole("link", { name: /Get started/ })).toHaveAttribute(
    "href",
    new RegExp("^/signup\\?next=%2Fbooking%3Fservice%3DACTechnician%26date%3D"),
  );
  await page.getByRole("link", { name: "Create an account" }).click();
  await expect(page).toHaveURL(/\/signup\?next=%2Fbooking%3Fservice%3DACTechnician%26date%3D/);
  await page.getByRole("link", { name: /Customer account/ }).click();
  await expect(page).toHaveURL(
    /\/signupCustomer\?next=%2Fbooking%3Fservice%3DACTechnician%26date%3D/,
  );
  await page.getByLabel("Username", { exact: true }).fill(acProvider);
  await expect(page.getByLabel("Username", { exact: true })).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(
    page.getByRole("alert").filter({ hasText: "That username is already taken." }).first(),
  ).toBeVisible();
  const firstSuggestion = page
    .locator('[aria-label="Available username suggestions"] button.suggestion-chip')
    .first();
  await expect(firstSuggestion).toBeVisible();
  const suggestedName = (await firstSuggestion.textContent()).trim();
  await firstSuggestion.click();
  await expect(page.getByLabel("Username", { exact: true })).toHaveValue(suggestedName);
  await expect(page.getByText("Username is available.")).toBeVisible();
  await page.getByLabel("Username", { exact: true }).fill(acProvider);
  await page.getByLabel("Email", { exact: true }).fill(customer + "@example.test");
  await page.getByLabel("Phone Number", { exact: true }).fill("9876543210");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Street Address").fill("1 Test Road");
  await page.getByLabel("City", { exact: true }).fill("Hyderabad");
  await page.getByLabel("State", { exact: true }).fill("Telangana");
  await expect(page.getByText(/Shared only with the provider who accepts/i)).toBeVisible();
  await expect(page.getByText(/Pending requests only show your city/i)).toBeVisible();
  await page.getByLabel("PIN Code (optional)").fill("500001");
  await page.getByRole("button", { name: "Sign Up", exact: true }).click();
  await expect(page.getByLabel("Username", { exact: true })).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(
    page.getByRole("alert").filter({ hasText: "That username is already taken." }).first(),
  ).toBeVisible();
  await expect(
    page.locator('[aria-label="Available username suggestions"] button.suggestion-chip').first(),
  ).toBeVisible();
  await page.getByLabel("Username", { exact: true }).fill(customer);
  await expect(page.getByText("Username is available.")).toBeVisible();
  await page.route("**/api/register", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue();
  });
  const responsePromise = page.waitForResponse((response) =>
    response.url().endsWith("/api/register"),
  );
  await page.getByRole("button", { name: "Sign Up", exact: true }).click();
  await expect(page.getByRole("button", { name: "Creating account…" })).toBeDisabled();
  await expect(
    page.getByRole("status").filter({ hasText: "Creating your account…" }),
  ).toBeVisible();
  const registration = await responsePromise;
  await page.unroute("**/api/register");
  expect(registration.status(), await registration.text()).toBe(201);
  await expect(page).toHaveURL(/\/booking\?service=ACTechnician&date=.*&time=/);
  await expect(page.getByRole("heading", { name: /Book ACTechnician/ })).toBeVisible();
  await expect(page.getByText("500001")).toBeVisible();
  await expect(page.getByText(/₹400–₹1,500/)).toBeVisible();
  await expect(page.getByRole("button", { name: chosenTime, exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByRole("button", { name: "Request booking" })).toBeEnabled();
  await page.goto("/booking?service=EventPlanner");
  await expect(
    page.getByText(/No providers currently have open slots for this service/i),
  ).toBeVisible();
  await page.locator("#date").click();
  await expect(page.locator("#booking-calendar button.calendar-day:not([disabled])")).toHaveCount(
    0,
  );
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL("http://127.0.0.1:3100/");
  await page.goto("/homeservices/service/HomeCleaner");
  await expect(page.getByText(/₹600–₹2,500/).first()).toBeVisible();
  await expect(page.getByText(/deep cleaning for large flats/i)).toBeVisible();
  await page.getByRole("link", { name: "Schedule Now" }).click();
  await expect(page).toHaveURL(/\/booking\?service=HomeCleaner$/);
  await page.getByRole("main").getByRole("link", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/signin\?next=%2Fbooking%3Fservice%3DHomeCleaner/);
  await page.getByLabel("Username", { exact: true }).fill(customer);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(page).toHaveURL(/\/booking\?service=HomeCleaner/);
  await expect(page.getByRole("heading", { name: /Book Home Cleaner/ })).toBeVisible();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL("http://127.0.0.1:3100/");
  await page.goto("/signin?next=https://evil.example/phish");
  await page.getByLabel("Username", { exact: true }).fill(customer);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(page).toHaveURL(/\/homeservices$/);
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL("http://127.0.0.1:3100/");
  await login(page, customer);
});

test("public pages pass automated WCAG checks", async ({ page }) => {
  for (const path of [
    "/",
    "/homeservices",
    "/homeservices/service/Plumber",
    "/signin",
    "/signupCustomer",
    "/signupEmployee",
    "/aboutus",
  ]) {
    await page.goto(path);
    await checkAccessibility(page);
  }
});

test("anonymous endpoints and mobile navigation", async ({ page, request }) => {
  for (const path of ["booking", "accepted-booking", "reject-booking"]) {
    expect((await request.post("/api/" + path, { data: {} })).status()).toBe(401);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/homeservices");
  await expect(page.getByRole("button", { name: "Home Services", exact: true })).toBeVisible();
  const screenshotDir = "artifacts/release-screenshots/" + test.info().project.name;
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: screenshotDir + "/mobile-services.png" });
  await page.getByRole("button", { name: "Toggle navigation" }).click();
  await page.getByRole("link", { name: "Sign In", exact: true }).click();
  await expect(page).toHaveURL(/signin/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});

test("keyboard forms, accessible semantics and canonical auth origin", async ({
  page,
  request,
}) => {
  await page.goto("/signin");
  await expect(page.getByRole("main")).toBeVisible();
  const username = page.getByLabel("Username", { exact: true });
  const passwordInput = page.getByLabel("Password", { exact: true });
  await username.focus();
  await page.keyboard.press("Tab");
  await expect(passwordInput).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Show password" })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(passwordInput).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(username).toBeFocused();
  expect(await username.evaluate((element) => element.validity.valueMissing)).toBe(true);
  await username.fill("nonexistent-test-account");
  await passwordInput.fill("incorrect-password-123");
  await page.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Unable to sign in" })).toBeVisible();
  const semantics = await page.locator("main").ariaSnapshot();
  expect(semantics).toContain('textbox "Username"');
  expect(semantics).toContain("alert:");
  await page.goto("/signupCustomer");
  await page.getByLabel("Email", { exact: true }).fill("invalid-email");
  expect(
    await page
      .getByLabel("Email", { exact: true })
      .evaluate((element) => element.validity.typeMismatch),
  ).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Toggle navigation" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Toggle navigation" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await page.keyboard.press("Tab");
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  for (const name of ["Services", "Our team", "Sign In", "Get started"]) {
    await expect(navigation.getByRole("link", { name })).toBeFocused();
    await page.keyboard.press("Tab");
  }
  await expect(page.getByLabel("Username", { exact: true })).toBeFocused();
  const denied = await request.post("/api/register", {
    headers: { origin: "https://untrusted.invalid" },
    data: {},
  });
  expect(denied.status()).toBe(403);
  const providers = await request.get("/api/auth/providers", {
    headers: { "x-forwarded-host": "untrusted.invalid", "x-forwarded-proto": "https" },
  });
  expect(providers.status()).toBe(200);
  const providerData = await providers.json();
  const baseline = await request.get("/api/auth/providers");
  expect(providerData).toEqual(await baseline.json());
  for (const provider of Object.values(providerData)) {
    // NextURL normalizes numeric loopback hosts to localhost; neither header may override it.
    expect(new URL(provider.signinUrl).origin).toBe("http://localhost:3100");
    expect(new URL(provider.callbackUrl).origin).toBe("http://localhost:3100");
  }
  const response = await request.get("/");
  expect(response.headers()["x-content-type-options"]).toBe("nosniff");
  expect(response.headers()["x-frame-options"]).toBe("DENY");
});
