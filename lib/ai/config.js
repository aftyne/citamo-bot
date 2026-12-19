export function escapeRegex(str = "") {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeJidId(jid = "") {
  const s = String(jid ?? "").trim().replace(/^[@+]+/, "").toLowerCase();
  if (!s) return "";
  const atIdx = s.indexOf("@");
  const local = atIdx >= 0 ? s.slice(0, atIdx) : s;
  const colonIdx = local.indexOf(":");
  return (colonIdx >= 0 ? local.slice(0, colonIdx) : local).trim();
}

function parseBoolEnv(raw, fallback = false) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const norm = String(raw).trim().toLowerCase();
  if (norm === "true" || norm === "1" || norm === "yes") return true;
  if (norm === "false" || norm === "0" || norm === "no") return false;
  return fallback;
}

function parseIntEnv(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseJidSet(raw) {
  const out = new Set();
  if (!raw) return out;
  for (const part of String(raw).split(",")) {
    const norm = normalizeJidId(part);
    if (norm) out.add(norm);
  }
  return out;
}

function parseAllowlistEnv(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return { set: new Set(), strict: false };
  if (s.toLowerCase() === "none") return { set: new Set(), strict: true };
  return { set: parseJidSet(s), strict: false };
}

export function loadAiConfig(env = process.env) {
  const enabled = parseBoolEnv(env.AI_ENABLED, false);
  const botName = String(env.AI_BOT_NAME ?? "pian").trim() || "pian";
  const baseUrl = String(
    env.AI_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta/openai",
  )
    .trim()
    .replace(/\/+$/, "");
  const apiKey = String(env.AI_API_KEY ?? "").trim();
  const model = String(env.AI_MODEL ?? "gemini-3.5-flash-lite").trim() || "gemini-3.5-flash-lite";
  const reasoningEffort =
    env.AI_REASONING_EFFORT === undefined
      ? "minimal"
      : String(env.AI_REASONING_EFFORT).trim();
  const maxTokens = parseIntEnv(env.AI_MAX_TOKENS, 600, 64, 4096);
  const dbPath = String(env.AI_DB_PATH ?? "/app/data/ai-memory.db").trim() || "/app/data/ai-memory.db";
  const debounceMs = parseIntEnv(env.AI_DEBOUNCE_MS, 2500, 0, 30_000);
  const chatCooldownMs = parseIntEnv(env.AI_CHAT_COOLDOWN_MS, 3000, 0, 60_000);
  const dailyLimitPerUser = parseIntEnv(env.AI_DAILY_LIMIT_PER_USER, 40, 1, 10_000);
  const dmActiveWindowMs = parseIntEnv(env.AI_DM_ACTIVE_WINDOW_MS, 0, 0, 3_600_000);
  const { set: dmAllowlist, strict: dmAllowlistStrict } = parseAllowlistEnv(env.AI_DM_ALLOWLIST);
  const { set: groupAllowlist, strict: groupAllowlistStrict } = parseAllowlistEnv(
    env.AI_GROUP_ALLOWLIST,
  );
  const ownerJids = parseJidSet(env.AI_OWNER_JIDS);

  const commandPrefix = `/${botName.toLowerCase()}`;
  const wakeRegex = new RegExp(`\\b${escapeRegex(botName)}\\b`, "i");
  const isActive = Boolean(enabled && apiKey.length > 0 && /^https?:\/\//i.test(baseUrl));

  return {
    enabled,
    isActive,
    botName,
    commandPrefix,
    wakeRegex,
    baseUrl,
    apiKey,
    model,
    reasoningEffort,
    maxTokens,
    dbPath,
    debounceMs,
    chatCooldownMs,
    dailyLimitPerUser,
    dmActiveWindowMs,
    dmAllowlist,
    dmAllowlistStrict,
    groupAllowlist,
    groupAllowlistStrict,
    ownerJids,
  };
}
