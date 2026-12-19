import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DAY_MS = 86_400_000;
export const GLOBAL_FACT_SCOPE = "global";
export const MAX_FACTS_PER_SCOPE = 20;
export const MAX_FACT_LENGTH = 200;

function normalizeFactText(raw = "") {
  return String(raw ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function utcDayString(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function createAiMemory({
  dbPath,
  maxMessagesPerChat = 40,
  retentionDays = 14,
  pruneIntervalMs = 6 * 3600_000,
} = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  let closed = false;

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS ai_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_messages_chat_id ON ai_messages(chat_id, id);

    CREATE TABLE IF NOT EXISTS ai_sent_messages (
      wa_msg_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_sent_messages_created ON ai_sent_messages(created_at);

    CREATE TABLE IF NOT EXISTS ai_daily_usage (
      user_id TEXT NOT NULL,
      day TEXT NOT NULL,
      count INTEGER NOT NULL,
      notified INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day)
    );

    CREATE TABLE IF NOT EXISTS ai_allowlist (
      kind TEXT NOT NULL,
      target_id TEXT NOT NULL,
      added_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (kind, target_id)
    );

    CREATE TABLE IF NOT EXISTS ai_nolimit (
      kind TEXT NOT NULL,
      target_id TEXT NOT NULL,
      added_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (kind, target_id)
    );

    CREATE TABLE IF NOT EXISTS ai_facts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      fact TEXT NOT NULL,
      added_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_facts_scope ON ai_facts(scope, id);
  `);

  const insertMessageStmt = db.prepare(
    "INSERT INTO ai_messages (chat_id, sender_id, sender_name, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const trimChatMessagesStmt = db.prepare(
    "DELETE FROM ai_messages WHERE chat_id = ? AND id NOT IN (SELECT id FROM ai_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?)",
  );
  const selectHistoryStmt = db.prepare(
    "SELECT id, chat_id, sender_id, sender_name, role, content, created_at FROM (SELECT id, chat_id, sender_id, sender_name, role, content, created_at FROM ai_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC",
  );
  const insertBotMsgStmt = db.prepare(
    "INSERT OR REPLACE INTO ai_sent_messages (wa_msg_id, chat_id, created_at) VALUES (?, ?, ?)",
  );
  const selectBotMsgStmt = db.prepare(
    "SELECT chat_id FROM ai_sent_messages WHERE wa_msg_id = ?",
  );
  const clearChatMsgsStmt = db.prepare("DELETE FROM ai_messages WHERE chat_id = ?");
  const clearChatSentStmt = db.prepare("DELETE FROM ai_sent_messages WHERE chat_id = ?");
  const clearAllMsgsStmt = db.prepare("DELETE FROM ai_messages");
  const clearAllSentStmt = db.prepare("DELETE FROM ai_sent_messages");

  const selectUsageStmt = db.prepare(
    "SELECT count, notified FROM ai_daily_usage WHERE user_id = ? AND day = ?",
  );
  const insertUsageStmt = db.prepare(
    "INSERT INTO ai_daily_usage (user_id, day, count, notified) VALUES (?, ?, ?, ?)",
  );
  const updateUsageCountStmt = db.prepare(
    "UPDATE ai_daily_usage SET count = count + 1 WHERE user_id = ? AND day = ?",
  );
  const markNotifiedStmt = db.prepare(
    "UPDATE ai_daily_usage SET notified = 1 WHERE user_id = ? AND day = ?",
  );

  const pruneMessagesStmt = db.prepare("DELETE FROM ai_messages WHERE created_at < ?");
  const pruneSentStmt = db.prepare("DELETE FROM ai_sent_messages WHERE created_at < ?");
  const pruneUsageStmt = db.prepare("DELETE FROM ai_daily_usage WHERE day < ?");
  const insertAllowedStmt = db.prepare(
    "INSERT OR REPLACE INTO ai_allowlist (kind, target_id, added_by, created_at) VALUES (?, ?, ?, ?)",
  );
  const deleteAllowedStmt = db.prepare(
    "DELETE FROM ai_allowlist WHERE kind = ? AND target_id = ?",
  );
  const selectAllowedOneStmt = db.prepare(
    "SELECT 1 FROM ai_allowlist WHERE kind = ? AND target_id = ?",
  );
  const selectAllowedListStmt = db.prepare(
    "SELECT target_id FROM ai_allowlist WHERE kind = ? ORDER BY created_at ASC",
  );
  const countAllowedStmt = db.prepare(
    "SELECT COUNT(*) AS cnt FROM ai_allowlist WHERE kind = ?",
  );
  const insertNoLimitStmt = db.prepare(
    "INSERT OR REPLACE INTO ai_nolimit (kind, target_id, added_by, created_at) VALUES (?, ?, ?, ?)",
  );
  const deleteNoLimitStmt = db.prepare(
    "DELETE FROM ai_nolimit WHERE kind = ? AND target_id = ?",
  );
  const selectNoLimitOneStmt = db.prepare(
    "SELECT 1 FROM ai_nolimit WHERE kind = ? AND target_id = ?",
  );
  const selectNoLimitListStmt = db.prepare(
    "SELECT target_id FROM ai_nolimit WHERE kind = ? ORDER BY created_at ASC",
  );
  const countNoLimitByKindStmt = db.prepare(
    "SELECT COUNT(*) AS cnt FROM ai_nolimit WHERE kind = ?",
  );
  const countNoLimitAllStmt = db.prepare(
    "SELECT COUNT(*) AS cnt FROM ai_nolimit",
  );
  const insertFactStmt = db.prepare(
    "INSERT INTO ai_facts (scope, fact, added_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  );
  const selectFactsByScopeStmt = db.prepare(
    "SELECT id, scope, fact, added_by, created_at, updated_at FROM ai_facts WHERE scope = ? ORDER BY id ASC",
  );
  const countFactsByScopeStmt = db.prepare(
    "SELECT COUNT(*) AS cnt FROM ai_facts WHERE scope = ?",
  );
  const selectFactByIdStmt = db.prepare(
    "SELECT id, scope, fact, added_by, created_at, updated_at FROM ai_facts WHERE id = ?",
  );
  const updateFactStmt = db.prepare(
    "UPDATE ai_facts SET fact = ?, updated_at = ? WHERE id = ?",
  );
  const deleteFactStmt = db.prepare("DELETE FROM ai_facts WHERE id = ?");
  const selectDailyUsageSummaryStmt = db.prepare(
    "SELECT COUNT(*) AS users, COALESCE(SUM(count), 0) AS total FROM ai_daily_usage WHERE day = ?",
  );
  const countAllMessagesStmt = db.prepare("SELECT COUNT(*) AS cnt FROM ai_messages");
  const countAllFactsStmt = db.prepare("SELECT COUNT(*) AS cnt FROM ai_facts");
  const journalModeStmt = db.prepare("PRAGMA journal_mode");

  function appendMessage({
    chatId,
    senderId = "",
    senderName = "",
    role,
    content,
    createdAt = Date.now(),
  }) {
    if (closed) return;
    insertMessageStmt.run(
      String(chatId),
      String(senderId),
      String(senderName),
      String(role),
      String(content),
      Number(createdAt),
    );
    trimChatMessagesStmt.run(String(chatId), String(chatId), maxMessagesPerChat);
  }

  function getHistory(chatId, limit = maxMessagesPerChat) {
    if (closed) return [];
    const safeLimit = Math.max(1, Math.min(maxMessagesPerChat, Number(limit) || maxMessagesPerChat));
    return selectHistoryStmt.all(String(chatId), safeLimit);
  }

  function recordBotMessageId(waMsgId, chatId, createdAt = Date.now()) {
    if (closed || !waMsgId || !chatId) return;
    insertBotMsgStmt.run(String(waMsgId), String(chatId), Number(createdAt));
  }

  function isBotMessageId(waMsgId, chatId = null) {
    if (closed || !waMsgId) return false;
    const row = selectBotMsgStmt.get(String(waMsgId));
    if (!row) return false;
    if (chatId !== null && chatId !== undefined && chatId !== "") {
      return row.chat_id === String(chatId);
    }
    return true;
  }

  function clearChat(chatId) {
    if (closed) return;
    const cid = String(chatId);
    clearChatMsgsStmt.run(cid);
    clearChatSentStmt.run(cid);
  }

  function clearAllChats() {
    if (closed) return;
    clearAllMsgsStmt.run();
    clearAllSentStmt.run();
  }

  function consumeDailyQuota(userId, limit, day = utcDayString()) {
    if (closed) return { allowed: false, count: limit, shouldNotify: false };
    const uid = String(userId || "unknown");
    const safeDay = String(day);
    const existing = selectUsageStmt.get(uid, safeDay);

    if (!existing) {
      insertUsageStmt.run(uid, safeDay, 1, 0);
      return { allowed: true, count: 1, shouldNotify: false };
    }

    if (existing.count >= limit) {
      const shouldNotify = existing.notified === 0;
      if (shouldNotify) {
        markNotifiedStmt.run(uid, safeDay);
      }
      return { allowed: false, count: existing.count, shouldNotify };
    }

    updateUsageCountStmt.run(uid, safeDay);
    return { allowed: true, count: existing.count + 1, shouldNotify: false };
  }

  function pruneOldRows(now = Date.now()) {
    if (closed) return;
    const cutoffMs = now - retentionDays * DAY_MS;
    const cutoffDay = utcDayString(cutoffMs);
    pruneMessagesStmt.run(cutoffMs);
    pruneSentStmt.run(cutoffMs);
    pruneUsageStmt.run(cutoffDay);
  }

  function addAllowed(kind, targetId, addedBy = "", createdAt = Date.now()) {
    if (closed || !kind || !targetId) return false;
    insertAllowedStmt.run(String(kind), String(targetId), String(addedBy), Number(createdAt));
    return true;
  }

  function removeAllowed(kind, targetId) {
    if (closed || !kind || !targetId) return false;
    const res = deleteAllowedStmt.run(String(kind), String(targetId));
    return Number(res?.changes || 0) > 0;
  }

  function isAllowed(kind, targetId) {
    if (closed || !kind || !targetId) return false;
    return Boolean(selectAllowedOneStmt.get(String(kind), String(targetId)));
  }

  function listAllowed(kind) {
    if (closed || !kind) return [];
    return selectAllowedListStmt.all(String(kind)).map((row) => row.target_id);
  }

  function countAllowed(kind) {
    if (closed || !kind) return 0;
    const row = countAllowedStmt.get(String(kind));
    return Number(row?.cnt || 0);
  }

  function addNoLimit(kind, targetId, addedBy = "", createdAt = Date.now()) {
    if (closed || !kind || !targetId) return false;
    insertNoLimitStmt.run(String(kind), String(targetId), String(addedBy), Number(createdAt));
    return true;
  }

  function removeNoLimit(kind, targetId) {
    if (closed || !kind || !targetId) return false;
    const res = deleteNoLimitStmt.run(String(kind), String(targetId));
    return Number(res?.changes || 0) > 0;
  }

  function isNoLimit(kind, targetId) {
    if (closed || !kind || !targetId) return false;
    return Boolean(selectNoLimitOneStmt.get(String(kind), String(targetId)));
  }

  function listNoLimit(kind) {
    if (closed || !kind) return [];
    return selectNoLimitListStmt.all(String(kind)).map((row) => row.target_id);
  }

  function countNoLimit(kind = null) {
    if (closed) return 0;
    if (kind) {
      const row = countNoLimitByKindStmt.get(String(kind));
      return Number(row?.cnt || 0);
    }
    const row = countNoLimitAllStmt.get();
    return Number(row?.cnt || 0);
  }

  function validateFactInput(rawFact) {
    const fact = normalizeFactText(rawFact);
    if (!fact) return { ok: false, error: "Fact text cannot be empty." };
    if (fact.length > MAX_FACT_LENGTH) {
      return { ok: false, error: `Fact is too long (max ${MAX_FACT_LENGTH} characters).` };
    }
    return { ok: true, fact };
  }

  function resolveAuthorizedFact(id, allowedScopes = null) {
    if (closed) return { ok: false, error: "Memory database is closed." };
    const cleanedId = String(id ?? "").trim().replace(/^#/, "");
    if (!/^\d+$/.test(cleanedId)) {
      return { ok: false, error: "Invalid fact ID." };
    }
    const numId = Number(cleanedId);
    if (!Number.isSafeInteger(numId) || numId <= 0) {
      return { ok: false, error: "Invalid fact ID." };
    }
    const row = selectFactByIdStmt.get(numId);
    if (!row || (Array.isArray(allowedScopes) && !allowedScopes.includes(row.scope))) {
      return { ok: false, error: `Fact #${numId} was not found in this chat or global facts.` };
    }
    return { ok: true, id: numId, row };
  }

  function addFact(scope, rawFact, addedBy = "", now = Date.now()) {
    if (closed) return { ok: false, error: "Memory database is closed." };
    const check = validateFactInput(rawFact);
    if (!check.ok) return check;
    const safeScope = String(scope || "").trim();
    if (!safeScope) return { ok: false, error: "Invalid fact scope." };
    const count = Number(countFactsByScopeStmt.get(safeScope)?.cnt || 0);
    if (count >= MAX_FACTS_PER_SCOPE) {
      return {
        ok: false,
        error: `Fact limit reached for this scope (max ${MAX_FACTS_PER_SCOPE} facts). Delete one first.`,
      };
    }
    const res = insertFactStmt.run(
      safeScope,
      check.fact,
      String(addedBy || ""),
      Number(now),
      Number(now),
    );
    return { ok: true, id: Number(res.lastInsertRowid), scope: safeScope, fact: check.fact };
  }

  function listFacts(scope) {
    if (closed || !scope) return [];
    return selectFactsByScopeStmt.all(String(scope));
  }

  function getFactsForChat(chatId) {
    return {
      global: listFacts(GLOBAL_FACT_SCOPE),
      chat: chatId ? listFacts(String(chatId)) : [],
    };
  }

  function updateFact(id, rawFact, allowedScopes = null, now = Date.now()) {
    const auth = resolveAuthorizedFact(id, allowedScopes);
    if (!auth.ok) return auth;
    const check = validateFactInput(rawFact);
    if (!check.ok) return check;
    updateFactStmt.run(check.fact, Number(now), auth.id);
    return { ok: true, id: auth.id, scope: auth.row.scope, fact: check.fact };
  }

  function deleteFact(id, allowedScopes = null) {
    const auth = resolveAuthorizedFact(id, allowedScopes);
    if (!auth.ok) return auth;
    deleteFactStmt.run(auth.id);
    return { ok: true, id: auth.id, scope: auth.row.scope, fact: auth.row.fact };
  }

  function getStats(day = utcDayString()) {
    if (closed) {
      return { todayTurns: 0, todayUsers: 0, totalMessages: 0, totalFacts: 0, globalFacts: 0 };
    }
    const usage = selectDailyUsageSummaryStmt.get(String(day));
    const msgRow = countAllMessagesStmt.get();
    const factsRow = countAllFactsStmt.get();
    const globalRow = countFactsByScopeStmt.get(GLOBAL_FACT_SCOPE);
    return {
      todayTurns: Number(usage?.total || 0),
      todayUsers: Number(usage?.users || 0),
      totalMessages: Number(msgRow?.cnt || 0),
      totalFacts: Number(factsRow?.cnt || 0),
      globalFacts: Number(globalRow?.cnt || 0),
    };
  }

  function getJournalMode() {
    if (closed) return "";
    const row = journalModeStmt.get();
    return String(row?.journal_mode || "").toLowerCase();
  }

  pruneOldRows();
  let pruneTimer = null;
  if (pruneIntervalMs > 0) {
    pruneTimer = setInterval(() => {
      try {
        pruneOldRows();
      } catch (err) {
        console.warn("[ai/memory] Periodic prune failed:", err?.message || err);
      }
    }, pruneIntervalMs);
    pruneTimer.unref?.();
  }

  function close() {
    if (closed) return;
    closed = true;
    if (pruneTimer) {
      clearInterval(pruneTimer);
      pruneTimer = null;
    }
    try {
      db.close();
    } catch {}
  }

  return {
    appendMessage,
    getHistory,
    recordBotMessageId,
    isBotMessageId,
    clearChat,
    clearAllChats,
    consumeDailyQuota,
    addAllowed,
    removeAllowed,
    isAllowed,
    listAllowed,
    countAllowed,
    addNoLimit,
    removeNoLimit,
    isNoLimit,
    listNoLimit,
    countNoLimit,
    addFact,
    listFacts,
    getFactsForChat,
    updateFact,
    deleteFact,
    getStats,
    pruneOldRows,
    getJournalMode,
    close,
  };
}
