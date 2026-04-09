/**
 * REFERENCE: Deepgram configuration
 *
 * Defines the DeepgramConfig interface, default settings, and utilities:
 * - parseDeepgramSettings(): reads from app_settings DB rows
 * - buildDeepgramQueryParams(): creates WebSocket URL params
 * - generateJoinCode(): creates 6-character session codes
 *
 * Keyterms should be replaced with your domain-specific vocabulary.
 */

export interface DeepgramConfig {
  model: string;
  language: string;
  smart_format: boolean;
  punctuate: boolean;
  interim_results: boolean;
  diarize: boolean;
  endpointing: number;
  utterance_end_ms: number;
  vad_events: boolean;
  numerals: boolean;
  dictation: boolean;
  profanity_filter: boolean;
  redact: string;
  keyterms: string[];
  find_replace: { find: string; replace: string }[];
}

export const DEEPGRAM_DEFAULTS: DeepgramConfig = {
  model: "nova-3",
  language: "en",
  smart_format: true,
  punctuate: true,
  interim_results: true,
  diarize: true,
  endpointing: 300,
  utterance_end_ms: 1500,
  vad_events: true,
  numerals: true,
  dictation: true,
  profanity_filter: false,
  redact: "",
  keyterms: [
    "your-company-name",
    "domain-term-1",
    "domain-term-2",
    "product-name",
    "technical-abbreviation",
  ],
  find_replace: [],
};

export function parseDeepgramSettings(
  rows: { key: string; value: string }[],
): DeepgramConfig {
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const get = (k: string) => map.get(`deepgram_${k}`);

  return {
    model: get("model") ?? DEEPGRAM_DEFAULTS.model,
    language: get("language") ?? DEEPGRAM_DEFAULTS.language,
    smart_format:
      (get("smart_format") ?? String(DEEPGRAM_DEFAULTS.smart_format)) ===
      "true",
    punctuate:
      (get("punctuate") ?? String(DEEPGRAM_DEFAULTS.punctuate)) === "true",
    interim_results:
      (get("interim_results") ?? String(DEEPGRAM_DEFAULTS.interim_results)) ===
      "true",
    diarize: (get("diarize") ?? String(DEEPGRAM_DEFAULTS.diarize)) === "true",
    endpointing: parseInt(
      get("endpointing") ?? String(DEEPGRAM_DEFAULTS.endpointing),
      10,
    ),
    utterance_end_ms: parseInt(
      get("utterance_end_ms") ?? String(DEEPGRAM_DEFAULTS.utterance_end_ms),
      10,
    ),
    vad_events:
      (get("vad_events") ?? String(DEEPGRAM_DEFAULTS.vad_events)) === "true",
    numerals:
      (get("numerals") ?? String(DEEPGRAM_DEFAULTS.numerals)) === "true",
    dictation:
      (get("dictation") ?? String(DEEPGRAM_DEFAULTS.dictation)) === "true",
    profanity_filter:
      (get("profanity_filter") ??
        String(DEEPGRAM_DEFAULTS.profanity_filter)) === "true",
    redact: get("redact") ?? DEEPGRAM_DEFAULTS.redact,
    keyterms: (() => {
      const raw = get("keyterms");
      if (!raw) return DEEPGRAM_DEFAULTS.keyterms;
      try {
        return JSON.parse(raw);
      } catch {
        return DEEPGRAM_DEFAULTS.keyterms;
      }
    })(),
    find_replace: (() => {
      const raw = get("find_replace");
      if (!raw) return DEEPGRAM_DEFAULTS.find_replace;
      try {
        return JSON.parse(raw);
      } catch {
        return DEEPGRAM_DEFAULTS.find_replace;
      }
    })(),
  };
}

export function buildDeepgramQueryParams(
  config: DeepgramConfig,
): URLSearchParams {
  const params = new URLSearchParams();

  params.set("model", config.model);
  params.set("language", config.language);
  params.set("smart_format", String(config.smart_format));
  params.set("punctuate", String(config.punctuate));
  params.set("interim_results", String(config.interim_results));
  params.set("diarize", String(config.diarize));
  params.set("endpointing", String(config.endpointing));
  params.set("utterance_end_ms", String(config.utterance_end_ms));
  params.set("vad_events", String(config.vad_events));
  params.set("numerals", String(config.numerals));
  params.set("dictation", String(config.dictation));

  if (config.profanity_filter) {
    params.set("profanity_filter", "true");
  }

  if (config.redact) {
    for (const entity of config.redact
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      params.append("redact", entity);
    }
  }

  // Nova-3 uses keyterm; Nova-2 uses keywords with intensifier
  const isNova3 = config.model.startsWith("nova-3");
  for (const term of config.keyterms) {
    if (isNova3) {
      params.append("keyterm", term);
    } else {
      params.append("keywords", `${term}:2`);
    }
  }

  for (const rule of config.find_replace) {
    if (rule.find && rule.replace) {
      params.append("replace", `${rule.find}:${rule.replace}`);
    }
  }

  return params;
}

export function getModelTag(config: DeepgramConfig): string {
  return `deepgram-${config.model}`;
}

export function generateJoinCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}
