import { test, expect } from "@playwright/test";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
const resolveDependency = createRequire(process.cwd() + "/package.json");

function sseBody(events) {
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

test("Gemini assistant streaming UI, follow-ups, safety rendering, retry, privacy tab, and mobile a11y (mocked)", async ({
  page,
}) => {
  const requests = [];
  let failNext = false;
  await page.route("**/api/chat", async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: { available: true, mode: "ai" } });
    }
    const body = route.request().postDataJSON();
    requests.push(body);
    if (failNext) {
      failNext = false;
      return route.fulfill({ status: 503, json: { message: "Synthetic Gemini outage" } });
    }
    const stream = sseBody([
      ["status", { label: "Searching Fixit services…" }],
      ["delta", { text: "Mocked Gemini: " }],
      ["delta", { text: "<img src=x onerror=alert(1)> Choose ACTechnician." }],
      [
        "done",
        {
          mode: "ai",
          message: "Mocked Gemini: <img src=x onerror=alert(1)> Choose ACTechnician.",
          evidence: [
            {
              type: "service_card",
              data: {
                service: "ACTechnician",
                title: "AC Technician",
                description: "AC servicing and repair",
                priceRange: "₹400–₹1,200",
                href: "/homeservices/service/ACTechnician",
                bookingHref: "/booking?service=ACTechnician",
              },
            },
          ],
          sources: [
            {
              sourceId: "service:ACTechnician",
              title: "AC Technician",
              href: "/homeservices/service/ACTechnician",
            },
          ],
        },
      ],
    ]);
    return route.fulfill({
      status: 200,
      contentType: "text/event-stream; charset=utf-8",
      body: stream,
    });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/homeservices");
  const launcher = page.getByRole("button", { name: "Open Fixit assistant" });
  await launcher.focus();
  await page.keyboard.press("Enter");

  const dialog = page.getByRole("dialog", { name: "Fixit assistant" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Google Gemini · read-only", { exact: true })).toBeVisible();
  const input = page.getByLabel("Message to Fixit assistant");
  await expect(input).toBeFocused();
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();

  await input.fill("My AC is not cooling properly.");
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("Mocked Gemini:", { exact: false })).toBeVisible();
  await expect(dialog.locator("img")).toHaveCount(0);
  await expect(dialog.getByRole("link", { name: "View details" })).toHaveAttribute(
    "href",
    "/homeservices/service/ACTechnician",
  );
  await expect(dialog.getByRole("link", { name: "See open times" })).toHaveAttribute(
    "href",
    "/booking?service=ACTechnician",
  );

  await input.fill("How do I book one?");
  await page.keyboard.press("Enter");
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1].messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);

  failNext = true;
  await input.fill("What happens next?");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("Synthetic Gemini outage");
  await dialog.getByRole("button", { name: "Retry message" }).click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  await dialog.getByRole("tab", { name: "Privacy" }).click();
  await expect(dialog.getByText("Memory & data controls")).toBeVisible();
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("tab", { name: "Chat" }).click();
  await input.fill("Has my provider accepted?");
  await page.keyboard.press("Enter");
  await expect.poll(() => requests.at(-1).shareBookings).toBe(true);

  await page.addScriptTag({ path: resolveDependency.resolve("axe-core/axe.min.js") });
  expect(
    await page.evaluate(async () =>
      (
        await window.axe.run(document, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] },
        })
      ).violations.map(({ id }) => id),
    ),
  ).toEqual([]);

  const box = await dialog.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(844);

  await dialog.getByRole("button", { name: "Clear conversation" }).click();
  await expect(dialog.getByText("Mocked Gemini:", { exact: false })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(launcher).toBeFocused();
});

test("unconfigured Gemini uses honest deterministic fallback mode (no fake AI)", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open Fixit assistant" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Fallback mode (AI unavailable)", { exact: true })).toBeVisible();
  await expect(dialog.getByText(/deterministic service lookup/i)).toBeVisible();
  await mkdir("artifacts/chat-screenshots", { recursive: true });
  await page.screenshot({
    path: `artifacts/chat-screenshots/${test.info().project.name}-fallback.png`,
  });

  const input = page.getByLabel("Message to Fixit assistant");
  await input.fill("My AC is not cooling");
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("Fixit data fallback (not AI)", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("link", { name: "View details" }).first()).toHaveAttribute(
    "href",
    "/homeservices/service/ACTechnician",
  );
  await input.fill("I smell gas near my cylinder");
  await page.keyboard.press("Enter");
  await expect(dialog.getByText(/112/)).toBeVisible();
});

test("Stop aborts a pending reply and prevents it overwriting the next model-labelled reply", async ({
  page,
}) => {
  let finishSlow;
  const slow = new Promise((resolve) => {
    finishSlow = resolve;
  });
  const submissions = [];
  await page.route("**/api/chat", async (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({ json: { available: true, mode: "ai" } });
    const prompt = route.request().postDataJSON().messages.at(-1).content;
    submissions.push(prompt);
    const first = prompt === "Plan a complex maintenance sequence";
    if (first) await slow;
    return route
      .fulfill({
        contentType: "text/event-stream",
        body: sseBody([
          [
            "done",
            {
              mode: "ai",
              model: first ? "gemini-helium" : "gemini-3.1-flash-lite",
              message: first ? "Old reasoning reply" : "Current fast reply",
            },
          ],
        ]),
      })
      .catch(() => {});
  });
  try {
    await page.goto("/");
    await page.getByRole("button", { name: "Open Fixit assistant" }).click();
    const dialog = page.getByRole("dialog", { name: "Fixit assistant" });
    const input = dialog.getByLabel("Message to Fixit assistant");
    await input.fill("Plan a complex maintenance sequence");
    await input.press("Enter");
    await expect.poll(() => submissions.length).toBe(1);
    await dialog.getByRole("button", { name: "Stop generation" }).click();
    await expect(input).toBeFocused();
    await input.fill("Give me a short answer");
    await input.press("Enter");
    await expect(dialog.getByText("Current fast reply", { exact: true })).toBeVisible();
    await expect(dialog.getByText("gemini-3.1-flash-lite", { exact: true })).toBeVisible();
    finishSlow();
    await expect(dialog.getByText("Old reasoning reply", { exact: true })).toHaveCount(0);
    expect(submissions).toHaveLength(2);
  } finally {
    finishSlow();
  }
});

test("usage limit warns before typing, links to service disclosures, and disables futile retries", async ({
  page,
}) => {
  await page.route("**/api/chat", async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({
        json: {
          available: false,
          mode: "limit_reached",
          reason: "minute_limit",
          retryAfter: 45,
          message:
            "The AI assistant has temporarily reached its free usage limit. Please try again in about 45 seconds.",
        },
      });
    }
    return route.abort();
  });
  await page.goto("/homeservices/service/Plumber");
  await expect(page.getByRole("heading", { name: "Before you book" })).toBeVisible();
  await expect(page.getByText(/does not run background checks/i)).toBeVisible();
  await expect(page.getByText(/once a provider accepts/i)).toBeVisible();
  await page.getByRole("button", { name: "Open Fixit assistant" }).click();
  const dialog = page.getByRole("dialog", { name: "Fixit assistant" });
  await expect(dialog.getByText("Free usage limit reached", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Message to Fixit assistant")).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
  await dialog
    .getByRole("link", { name: /pricing, provider checks & privacy on this page/ })
    .click();
  await expect(dialog).not.toBeVisible();
  await expect(page).toHaveURL(/#before-you-book$/);
});

test("429 mid-chat keeps question visible, disables Retry during cooldown, and restores Retry after", async ({
  page,
}) => {
  let postCount = 0;
  await page.route("**/api/chat", async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: { available: true, mode: "ai" } });
    }
    postCount += 1;
    if (postCount === 1) {
      return route.fulfill({
        status: 429,
        headers: { "Retry-After": "2" },
        json: {
          mode: "limit_reached",
          reason: "minute_limit",
          retryAfter: 2,
          message:
            "The AI assistant has temporarily reached its free usage limit. Please try again in about 2 seconds.",
        },
      });
    }
    return route.fulfill({
      json: {
        mode: "ai",
        message: "Deep cleaning for large flats may take extra time.",
        evidence: [],
      },
    });
  });
  await page.goto("/homeservices/service/HomeCleaner");
  await page.getByRole("button", { name: "Open Fixit assistant" }).click();
  const dialog = page.getByRole("dialog", { name: "Fixit assistant" });
  await dialog.getByLabel("Message to Fixit assistant").fill("How much does cleaning cost?");
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("Free usage limit reached", { exact: true })).toBeVisible();
  await expect(dialog.getByText("How much does cleaning cost?")).toBeVisible();
  await expect(dialog.getByText(/Not sent yet — usage limit reached/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: /Retry available in/ })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Retry message", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Retry message", exact: true }).click();
  await expect(dialog.getByText(/may take extra time/)).toBeVisible();
});
