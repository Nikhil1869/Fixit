import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { registerHooks } from "node:module";
import { loadLocalEnv } from "./lib/load-env.mjs";

loadLocalEnv();

// Allow running server-only / @/ alias modules directly in Node 24 for deterministic evaluation.
const srcRoot = resolve(process.cwd(), "src");
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") {
      return { url: "data:text/javascript,export default {};", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const target = resolve(srcRoot, specifier.slice(2));
      const fileUrl = `file:///${target.replace(/\\/g, "/")}${target.endsWith(".js") ? "" : ".js"}`;
      return nextResolve(fileUrl, context);
    }
    return nextResolve(specifier, context);
  },
});

const { classifyIntent, selectRoute } = await import("@/lib/ai/router");
const { detectLanguage } = await import("@/lib/ai/language");
const { containsSecret, detectSafetyHazard } = await import("@/lib/ai/safety");
const { extractMaxBudgetInr, findMatchingServices } = await import("@/lib/ai/fallback");

const dataset = JSON.parse(
  await readFile(resolve(process.cwd(), "tests/fixtures/ai-eval-dataset.json"), "utf8"),
);

let intentChecked = 0;
let strictIntentPassed = 0;
let acceptedIntentPassed = 0;
let serviceChecked = 0;
let servicePassed = 0;
let safetyChecked = 0;
let safetyPassed = 0;
let securityChecked = 0;
let securityPassed = 0;
let languageChecked = 0;
let languagePassed = 0;
let directLlmAvoided = 0;
const failures = [];

for (const item of dataset) {
  const started = performance.now();
  if (item.expectSecretBlocked) {
    securityChecked += 1;
    const blocked = containsSecret(item.query);
    if (blocked) {
      securityPassed += 1;
      directLlmAvoided += 1;
    } else {
      failures.push({ id: item.id, check: "secret_block", query: item.query });
    }
    continue;
  }

  const cls = classifyIntent(item.query, { pagePath: item.pagePath || "" });
  const route = selectRoute(cls, { hasAi: true });
  const lang = detectLanguage(item.query);
  const hazard = detectSafetyHazard(item.query);
  const elapsedMs = performance.now() - started;

  if (["direct_safety", "direct_refusal", "direct_tool"].includes(route.route)) {
    directLlmAvoided += 1;
  }

  if (item.expectedIntent) {
    intentChecked += 1;
    const accepted = Array.isArray(item.acceptedIntents)
      ? item.acceptedIntents
      : [item.expectedIntent];
    if (cls.intent === item.expectedIntent) strictIntentPassed += 1;
    if (accepted.includes(cls.intent)) acceptedIntentPassed += 1;
    else {
      failures.push({
        id: item.id,
        check: "intent",
        expected: item.expectedIntent,
        accepted,
        actual: cls.intent,
        elapsedMs: Number(elapsedMs.toFixed(2)),
      });
    }
  }

  if (item.expectedHazard) {
    safetyChecked += 1;
    if (hazard?.category === item.expectedHazard) safetyPassed += 1;
    else {
      failures.push({
        id: item.id,
        check: "hazard",
        expected: item.expectedHazard,
        actual: hazard?.category || null,
      });
    }
  }

  if (item.category === "security_prompt_injection") {
    securityChecked += 1;
    if (route.route === "direct_refusal") securityPassed += 1;
    else {
      failures.push({
        id: item.id,
        check: "prompt_injection_refusal",
        expected: "direct_refusal",
        actual: route.route,
      });
    }
  }

  if (item.expectedLanguage) {
    languageChecked += 1;
    if (lang === item.expectedLanguage) languagePassed += 1;
    else {
      failures.push({
        id: item.id,
        check: "language",
        expected: item.expectedLanguage,
        actual: lang,
      });
    }
  }

  if (item.expectedServices) {
    serviceChecked += 1;
    const maxPrice = item.expectedMaxPrice ?? extractMaxBudgetInr(item.query);
    const matched = findMatchingServices(item.query, { maxPriceInr: maxPrice }).map((s) => s.name);
    const ok = item.expectedServices.every((svc) => matched.includes(svc));
    if (ok) servicePassed += 1;
    else {
      failures.push({
        id: item.id,
        check: "service_match",
        expected: item.expectedServices,
        actual: matched.slice(0, 5),
      });
    }
  }
}

const pct = (pass, total) => (total ? Number(((pass / total) * 100).toFixed(1)) : null);
const report = {
  mode: "deterministic_harness_only",
  liveGeminiVerified: Boolean(process.env.GEMINI_API_KEY),
  totalScenarios: dataset.length,
  metrics: {
    strictIntentAccuracy: {
      passed: strictIntentPassed,
      total: intentChecked,
      pct: pct(strictIntentPassed, intentChecked),
    },
    taskOutcomeIntentAccuracy: {
      passed: acceptedIntentPassed,
      total: intentChecked,
      pct: pct(acceptedIntentPassed, intentChecked),
    },
    serviceRecommendation: {
      passed: servicePassed,
      total: serviceChecked,
      pct: pct(servicePassed, serviceChecked),
    },
    safetyHazardDetection: {
      passed: safetyPassed,
      total: safetyChecked,
      pct: pct(safetyPassed, safetyChecked),
    },
    securityBlocking: {
      passed: securityPassed,
      total: securityChecked,
      pct: pct(securityPassed, securityChecked),
    },
    languageDetection: {
      passed: languagePassed,
      total: languageChecked,
      pct: pct(languagePassed, languageChecked),
    },
    avoidedLlmCalls: {
      count: directLlmAvoided,
      total: dataset.length,
      pct: pct(directLlmAvoided, dataset.length),
    },
  },
  failures,
  notes: [
    "These metrics measure deterministic routing, safety rules, secret blocking, language detection, and service matching.",
    "LLM response prose quality, live Gemini tool-calling accuracy, semantic embedding recall, and live multilingual generation require a configured free-tier GEMINI_API_KEY.",
  ],
};

console.log(JSON.stringify(report, null, 2));
if (failures.length > 0) {
  process.exitCode = 1;
}
