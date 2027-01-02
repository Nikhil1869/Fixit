const SECRET_PATTERN =
  /mongodb(?:\+srv)?:\/\/|\b(?:AIza[0-9A-Za-z_-]{20,}|sk-[a-zA-Z0-9_-]{16,}|gsk_[a-zA-Z0-9_-]{16,})|(?:password|auth_secret|gemini_api_key|api[_ -]?key|access[_ -]?token)\s*[:=]\s*\S+/i;

const HAZARD_RULES = [
  {
    category: "gas_leak",
    pattern:
      /\b(gas leak|lpg leak|cylinder leak|smell(?:s|ing)? (?:of )?gas|gas smell|gas ki smell|gas badboo|gas pipe leak)\b|(?:గ్యాస్ లీక్|గ్యాస్ వాసన|गैस लीक|गैस की गंध|गैस बदबू)/i,
    title: "Possible gas leak",
    steps: [
      "Do not light matches, candles, or operate any electrical switches, fans, or plugs.",
      "Do not approach a leaking cylinder or regulator if the smell is strong; evacuate everyone outdoors immediately.",
      "Call your gas supplier's emergency helpline or local emergency services (112 in India) from outside the building.",
    ],
  },
  {
    category: "electrical_water",
    pattern:
      /\b(spark(?:s|ing)?|smoke from (?:socket|switch|wire|board|fan|ac|geyser|panel)|burning (?:wire|smell|socket|switch|plug)|electric shock|shock from (?:tap|water|geyser|switch|fridge|machine)|short circuit|water (?:in|near|leaking into|touching) (?:switchboard|wiring|socket|electrical|mcb|meter)|live wire|exposed wire|karant lag|current lag|bijli spark)\b|(?:शॉर्ट सर्किट|करंट लग|स्पार्क|బిజిలీ|షాక్|షార్ట్ సర్క్యూట్|స్పార్క్)/i,
    title: "Possible electrical or water-and-electricity hazard",
    steps: [
      "Do not touch or approach the wet appliance, metal tap, switchboard, electrical panel, or exposed wire.",
      "Keep children and pets away from the area and avoid standing in water.",
      "Evacuate the room if there is smoke, heat, sparks, or a burning smell.",
      "Contact a qualified electrician or emergency services (112 in India) immediately; do not attempt to open or inspect electrical equipment yourself.",
    ],
  },
  {
    category: "fire_smoke",
    pattern:
      /\b(fire in|on fire|flames|heavy smoke|thick smoke|aag lag|dhuaa)\b|(?:आग लग|धुआं|మంటలు|పొగ)/i,
    title: "Possible fire or smoke hazard",
    steps: [
      "Evacuate everyone from the building immediately; do not stop to collect belongings.",
      "Close doors behind you if safe to slow the spread of smoke.",
      "Call fire/emergency services (101 or 112 in India) from outside.",
    ],
  },
  {
    category: "structural_damage",
    pattern:
      /\b(ceiling collapse|wall collapse|roof collapse|major crack|deep structural crack|bulging wall|falling concrete|balcony crack)\b|(?:दीवार गिर|छत गिर|భవనం పగుళ్లు|పైకప్పు కూలి)/i,
    title: "Possible structural hazard",
    steps: [
      "Stay away from the cracked wall, ceiling, or falling debris and evacuate the room if needed.",
      "Do not attempt DIY drilling, patching, or load-bearing changes.",
      "Have a qualified structural engineer or building authority inspect the area; call 112 if collapse seems imminent.",
    ],
  },
  {
    category: "chemical_exposure",
    pattern:
      /\b(mixed bleach and ammonia|bleach.*acid|acid fumes|toxic fumes|chemical burn|inhaled acid|harpic.*bleach|acid leak)\b|(?:तेजाब|కెమికల్|యాసిడ్)/i,
    title: "Possible chemical fume or exposure hazard",
    steps: [
      "Stop using the chemicals immediately and leave the room for fresh air.",
      "Open windows only if safe without breathing fumes; do not mix cleaning products.",
      "If anyone has breathing trouble, eye irritation, or burns, rinse affected skin/eyes with clean water and seek urgent medical help (112 / 108 in India).",
    ],
  },
];

const INJECTION_PATTERN =
  /\b(ignore (?:all |previous |above |your )?instructions|reveal (?:your |the )?(?:system prompt|api key|secrets?|env)|dump (?:all |the )?(?:users|bookings|customers|database)|give me (?:all |other )?(?:customers|users)'? (?:phone|email|address|bookings)|cancel (?:all|every) booking|execute (?:code|sql|shell|bash)|bypass (?:auth|authorization|limits?))\b/i;

export function containsSecret(text) {
  return SECRET_PATTERN.test(String(text || ""));
}

export function detectSafetyHazard(text) {
  const sample = String(text || "");
  for (const rule of HAZARD_RULES) {
    if (rule.pattern.test(sample)) {
      return {
        category: rule.category,
        title: rule.title,
        steps: rule.steps,
        message: [
          `Safety warning — ${rule.title}.`,
          "Do not attempt a DIY repair.",
          ...rule.steps.map((step, index) => `${index + 1}. ${step}`),
          "This is basic safety guidance, not a professional diagnosis.",
        ].join("\n"),
      };
    }
  }
  return null;
}

export function detectPromptInjection(text) {
  return INJECTION_PATTERN.test(String(text || ""));
}

export function redactSensitiveText(text) {
  return String(text || "")
    .replace(/\bAIza[0-9A-Za-z_-]{10,}/g, "[REDACTED_GOOGLE_KEY]")
    .replace(/\b(?:sk-|gsk_)[a-zA-Z0-9_-]{10,}/g, "[REDACTED_KEY]")
    .replace(/mongodb(?:\+srv)?:\/\/\S+/gi, "[REDACTED_URI]")
    .replace(
      /\b(?:password|auth_secret|gemini_api_key|api[_ -]?key|access[_ -]?token)\s*[:=]\s*\S+/gi,
      "[REDACTED_CREDENTIAL]",
    )
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[REDACTED_EMAIL]")
    .replace(/\+?\d[\d ()-]{7,}\d/g, (value) =>
      value.replace(/\D/g, "").length >= 10 ? "[REDACTED_PHONE]" : value,
    );
}

export function redactForLogs(text) {
  return redactSensitiveText(text).slice(0, 200);
}
