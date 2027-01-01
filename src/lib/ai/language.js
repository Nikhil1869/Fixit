const HINGLISH_MARKERS =
  /\b(mera|meri|mere|mujhe|humara|nahi|nahin|kitna|kitne|kitni|kab|kaise|kaisa|kya|chahiye|batao|bataiye|bhejo|paani|pani|bijli|ghar|kaam|karna|karo|milega|milegi|hoga|hogi|aaj|kal|parso|abhi|baad|pehle|safai|safayee|kharcha|daam|paisa|paise|kripya|thoda|zyada|bahut|arre|yaar|bhai|didi|sir|madam|accha|theek|thik|tapak|leak ho raha|band hai|chal nahi|kaam nahi)\b/i;

export function detectLanguage(text) {
  const sample = String(text || "");
  const hasLatinWord = /\b(?:AC|TV|RO|LED|MCB|PIN|INR|BHK)\b|[a-zA-Z]{3,}/.test(sample);
  if (/[\u0C00-\u0C7F]/.test(sample)) {
    return hasLatinWord ? "te-mixed" : "te";
  }
  if (/[\u0900-\u097F]/.test(sample)) {
    return hasLatinWord ? "hi-mixed" : "hi";
  }
  if (HINGLISH_MARKERS.test(sample)) return "hinglish";
  return "en";
}

export function languageInstruction(detected, preferred = "auto") {
  const target = preferred && preferred !== "auto" ? preferred : detected;
  switch (target) {
    case "te":
      return "Respond naturally in Telugu (తెలుగు), keeping exact Fixit service names, INR amounts, dates, and booking IDs intact.";
    case "te-mixed":
      return "Respond naturally in Telugu mixed with clear English service terms where helpful, keeping exact Fixit service names and INR amounts.";
    case "hi":
      return "Respond naturally in Hindi (हिन्दी), keeping exact Fixit service names, INR amounts, dates, and booking IDs intact.";
    case "hi-mixed":
      return "Respond naturally in clear Hindi with English service terms where natural, keeping exact Fixit service names and INR amounts.";
    case "hinglish":
      return "Respond naturally in concise Hinglish (Romanized Hindi + English), keeping exact Fixit service names, INR amounts, and dates.";
    default:
      return "Respond in clear, concise English (matching the user's phrasing if mixed-language).";
  }
}

export function localizeFallbackPrefix(lang) {
  if (lang === "te" || lang === "te-mixed")
    return "గమనిక (AI అందుబాటులో లేదు — Fixit డేటా నుండి): ";
  if (lang === "hi" || lang === "hi-mixed") return "नोट (AI अभी उपलब्ध नहीं है — Fixit डेटा से): ";
  if (lang === "hinglish") return "Note (AI abhi available nahi hai — Fixit data se): ";
  return "Note (AI is currently unavailable — showing verified Fixit data): ";
}
