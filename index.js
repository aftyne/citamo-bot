import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  makeCacheableSignalKeyStore,
  extractMessageContent,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  proto,
  prepareWAMessageMedia,
  generateWAMessage,
  generateMessageIDV2,
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import {
  killActiveChildren,
  redactUrlCredentials,
  run,
  TEMP_ROOT,
  userError,
  withJobDir,
} from "./downloader.js";
import {
  assertValidWhatsAppMediaTarget,
  installSoundStickerProtoPatch,
  SOUND_STICKER_AUDIO,
} from "./sticker.js";
import { createClipHandlers } from "./lib/commands/clip.js";
import { createCompressHandlers } from "./lib/commands/compress.js";
import { createDownloadHandlers } from "./lib/commands/download.js";
import { createPdfHandlers } from "./lib/commands/pdf.js";
import { createResizeHandlers } from "./lib/commands/resize.js";
import { createStickerHandlers } from "./lib/commands/sticker.js";
import { createAiClient } from "./lib/ai/client.js";
import { loadAiConfig, normalizeJidId } from "./lib/ai/config.js";
import { createAiHandler } from "./lib/ai/handler.js";
import {
  inspectAudioFile,
  inspectImageBuffer,
  inspectUrlContent,
  MAX_INSPECT_AUDIO_BYTES,
  MAX_INSPECT_AUDIO_SECONDS,
  MAX_INSPECT_IMAGE_BYTES,
} from "./lib/ai/inspect.js";
import { lookupCommandGuide } from "./lib/command-guide.js";

installSoundStickerProtoPatch(proto);

const INLINE_LIMIT_MB = 50;
const MAX_CONCURRENT_JOBS = 2;
const MAX_QUEUED_JOBS = 10;
const MAX_QUEUED_PDF_BUILDS = 5;
const JOB_COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_ENTRIES = 500;
const RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 60_000;
const HELP_COOLDOWN_MS = 10_000;
const HELP_DETAIL_COOLDOWN_MS = 3_000;
const MAX_SENT_IDS = 200;
const HEAVY_COMMANDS = new Set([".c", ".cs", ".csc", ".cscs", ".cst", ".cimg", ".cvid", ".cgif", ".cpng", ".cdl", ".cmp3", ".cclip", ".cc", ".crs", ".ccomp"]);

const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || "warn" });

let activeSock = null;

const sentMessageIds = new Set();

function rememberSentId(id) {
  if (!id) return;
  sentMessageIds.add(id);
  if (sentMessageIds.size > MAX_SENT_IDS) {
    const oldest = sentMessageIds.values().next().value;
    sentMessageIds.delete(oldest);
  }
}

export function createBoundedTtlMap({ maxSize, ttlMs, onExpire } = {}) {
  const store = new Map();

  function remove(key) {
    const record = store.get(key);
    if (!record) return false;
    clearTimeout(record.timer);
    return store.delete(key);
  }

  function set(key, value) {
    remove(key);
    if (store.size >= maxSize) {
      const oldestKey = store.keys().next().value;
      if (oldestKey !== undefined) remove(oldestKey);
    }
    const record = { value, timer: null };
    record.timer = setTimeout(() => {
      if (store.get(key) === record) {
        store.delete(key);
        onExpire?.(key, value);
      }
    }, ttlMs);
    record.timer.unref?.();
    store.set(key, record);
    return value;
  }

  return {
    get: (key) => store.get(key)?.value,
    has: (key) => store.has(key),
    set,
    delete: remove,
    clear: () => {
      for (const record of store.values()) clearTimeout(record.timer);
      store.clear();
    },
    get size() {
      return store.size;
    },
  };
}

const helpCooldowns = createBoundedTtlMap({
  maxSize: MAX_COOLDOWN_ENTRIES,
  ttlMs: HELP_COOLDOWN_MS,
});

const helpDetailCooldowns = createBoundedTtlMap({
  maxSize: MAX_COOLDOWN_ENTRIES,
  ttlMs: HELP_DETAIL_COOLDOWN_MS,
});

const jobCooldowns = createBoundedTtlMap({
  maxSize: MAX_COOLDOWN_ENTRIES,
  ttlMs: JOB_COOLDOWN_MS,
});

function checkJobRateLimit(senderJid) {
  const now = Date.now();
  const entry = jobCooldowns.get(senderJid);
  if (entry && now - entry.at < JOB_COOLDOWN_MS) {
    const shouldWarn = !entry.warned;
    entry.warned = true;
    return { limited: true, shouldWarn };
  }
  jobCooldowns.set(senderJid, { at: now, warned: false });
  return { limited: false, shouldWarn: false };
}

function formatDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return "";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return ` (${mins}:${String(secs).padStart(2, "0")})`;
}

function safeLogUrl(rawUrl) {
  return redactUrlCredentials(String(rawUrl || "")).replace(/[\r\n]+/g, " ");
}

function formatUserError(err, prefix, fallback) {
  return err?.isUserSafe && err.message
    ? `${prefix}: ${err.message.slice(0, 200)}`
    : fallback;
}

async function replyError(msg, err, { logLabel, prefix, fallback }) {
  const jid = msg.key.remoteJid;
  console.error(`${logLabel}:`, safeLogUrl(err?.message || err));
  await sendSafe(jid, { react: { text: "❌", key: msg.key } }).catch(() => {});
  await sendSafe(
    jid,
    { text: formatUserError(err, prefix, fallback) },
    { quoted: msg },
  ).catch(() => {});
}

function createSemaphore(maxConcurrent, maxQueued) {
  let active = 0;
  const queue = [];
  const runWithSlot = async (fn) => {
    if (active >= maxConcurrent) {
      if (queue.length >= maxQueued) {
        throw userError("Bot is busy. Try again in a moment.");
      }
      await new Promise((resolve) => queue.push(resolve));
    } else {
      active++;
    }
    try {
      return await fn();
    } finally {
      if (queue.length > 0) {
        const next = queue.shift();
        next();
      } else {
        active--;
      }
    }
  };
  runWithSlot.getStats = () => ({
    active,
    max: maxConcurrent,
    queued: queue.length,
    maxQueued,
  });
  return runWithSlot;
}

export const withJobSlot = createSemaphore(MAX_CONCURRENT_JOBS, MAX_QUEUED_JOBS);
export const withPdfBuildSlot = createSemaphore(1, MAX_QUEUED_PDF_BUILDS);

const MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;

export async function downloadMediaCapped(
  targetMsg,
  maxBytes,
  limitMsg,
  {
    getSock = getReadySock,
    downloadStream = downloadMediaMessage,
    timeoutMs = MEDIA_DOWNLOAD_TIMEOUT_MS,
  } = {},
) {
  assertValidWhatsAppMediaTarget(targetMsg);
  const sock = await getSock();

  let stream = null;
  let timedOut = false;
  let timer;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const timeoutErr = userError("Media download timed out. Resend the file and try again.");
      stream?.destroy(timeoutErr);
      reject(timeoutErr);
    }, timeoutMs);
  });

  try {
    const streamPromise = downloadStream(
      targetMsg,
      "stream",
      {},
      { logger, reuploadRequest: sock.updateMediaMessage },
    );
    streamPromise.then(
      (s) => {
        if (timedOut) s?.destroy?.();
      },
      () => {},
    );
    stream = await Promise.race([streamPromise, timeoutPromise]);
    if (timedOut) {
      stream?.destroy();
      throw userError("Media download timed out. Resend the file and try again.");
    }

    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of stream) {
      if (timedOut) {
        throw userError("Media download timed out. Resend the file and try again.");
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        stream.destroy();
        throw userError(limitMsg);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  } catch (err) {
    stream?.destroy();
    if (timedOut) {
      throw userError("Media download timed out. Resend the file and try again.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const MEDIA_FILE_DOWNLOAD_TIMEOUT_MS = 60_000;

export async function downloadMediaToFileCapped(
  targetMsg,
  destPath,
  maxBytes,
  limitMsg,
  {
    getSock = getReadySock,
    downloadStream = downloadMediaMessage,
    timeoutMs = MEDIA_FILE_DOWNLOAD_TIMEOUT_MS,
  } = {},
) {
  assertValidWhatsAppMediaTarget(targetMsg);
  const sock = await getSock();

  let stream = null;
  let outStream = null;
  let timedOut = false;
  let timer;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const timeoutErr = userError("Media download timed out. Resend the file and try again.");
      stream?.destroy(timeoutErr);
      outStream?.destroy(timeoutErr);
      reject(timeoutErr);
    }, timeoutMs);
  });

  try {
    const streamPromise = downloadStream(
      targetMsg,
      "stream",
      {},
      { logger, reuploadRequest: sock.updateMediaMessage },
    );
    streamPromise.then(
      (s) => {
        if (timedOut) s?.destroy?.();
      },
      () => {},
    );
    stream = await Promise.race([streamPromise, timeoutPromise]);
    if (timedOut) {
      stream?.destroy();
      throw userError("Media download timed out. Resend the file and try again.");
    }

    let totalBytes = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, cb) {
        if (timedOut) {
          cb(userError("Media download timed out. Resend the file and try again."));
          return;
        }
        const len = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
        totalBytes += len;
        if (totalBytes > maxBytes) {
          stream.destroy();
          cb(userError(limitMsg));
          return;
        }
        cb(null, chunk);
      },
    });

    outStream = fs.createWriteStream(destPath);
    await pipeline(stream, limiter, outStream);
    return totalBytes;
  } catch (err) {
    stream?.destroy();
    if (outStream) {
      if (!outStream.closed) {
        await new Promise((resolve) => {
          outStream.once("close", resolve);
          outStream.destroy();
        });
      }
      await fs.promises.rm(destPath, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    }
    if (timedOut) {
      throw userError("Media download timed out. Resend the file and try again.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Wait briefly while activeSock swaps during a reconnect.
async function getReadySock(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const sock = activeSock;
    if (sock) {
      try {
        await sock.waitForSocketOpen();
        if (activeSock === sock) return sock;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("WhatsApp socket is disconnected");
}

async function sendSafe(jid, content, options) {
  const sock = await getReadySock();
  const res = await sock.sendMessage(jid, content, options);
  rememberSentId(res?.key?.id);
  return res;
}

async function sendSoundStickerSafe(
  jid,
  { stickerBuffer, isAnimated, audioBuffer, audioSeconds },
  options = {},
) {
  const sock = await getReadySock();
  const userJid = sock.user?.id;
  const messageId = generateMessageIDV2(userJid);

  const [audioMedia, fullMsg] = await Promise.all([
    prepareWAMessageMedia(
      {
        audio: audioBuffer,
        mimetype: "audio/ogg; codecs=opus",
        ptt: false,
        seconds: audioSeconds,
      },
      {
        logger,
        upload: sock.waUploadToServer,
      },
    ),
    generateWAMessage(
      jid,
      {
        sticker: stickerBuffer,
        isAnimated: Boolean(isAnimated),
        width: 512,
        height: 512,
        stickerSentTs: Date.now(),
      },
      {
        logger,
        userJid,
        upload: sock.waUploadToServer,
        messageId,
        quoted: options.quoted,
      },
    ),
  ]);

  if (!fullMsg?.message?.stickerMessage || !audioMedia?.audioMessage) {
    throw new Error("Failed to prepare sound sticker media payload");
  }

  fullMsg.message.stickerMessage[SOUND_STICKER_AUDIO] = audioMedia.audioMessage;
  rememberSentId(fullMsg.key?.id);
  await sock.relayMessage(jid, fullMsg.message, { messageId: fullMsg.key.id });
  return fullMsg;
}

export function extractAudioMediaNode(unwrapped) {
  if (!unwrapped) return null;
  if (unwrapped.audioMessage) {
    return {
      kind: "audio",
      mime: unwrapped.audioMessage.mimetype || "audio/ogg",
      fileLength: Number(unwrapped.audioMessage.fileLength || 0),
    };
  }
  if (unwrapped.videoMessage && !unwrapped.videoMessage.gifPlayback) {
    return {
      kind: "video",
      mime: unwrapped.videoMessage.mimetype || "video/mp4",
      fileLength: Number(unwrapped.videoMessage.fileLength || 0),
    };
  }
  if (unwrapped.documentMessage) {
    const doc = unwrapped.documentMessage;
    const mime = (doc.mimetype || "").split(";")[0].trim().toLowerCase();
    const fileName = doc.fileName || "";
    if (mime.startsWith("audio/") || /\.(mp3|ogg|opus|m4a|wav|aac|flac)$/i.test(fileName)) {
      return {
        kind: "audio",
        mime: mime || "audio/mpeg",
        fileLength: Number(doc.fileLength || 0),
      };
    }
  }
  return null;
}

const STICKER_DOC_MIME_MAP = {
  "image/png": "image/png",
  "image/webp": "image/webp",
  "image/gif": "image/gif",
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
};
const STICKER_DOC_EXT_MIME_MAP = {
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

export function extractStickerMediaNode(unwrapped) {
  if (!unwrapped) return null;
  if (unwrapped.imageMessage) {
    return {
      mime: unwrapped.imageMessage.mimetype || "image/jpeg",
      fileLength: Number(unwrapped.imageMessage.fileLength || 0),
      isAnimated: null,
    };
  }
  if (unwrapped.videoMessage) {
    return {
      mime: unwrapped.videoMessage.mimetype || "video/mp4",
      fileLength: Number(unwrapped.videoMessage.fileLength || 0),
      isAnimated: true,
    };
  }
  if (unwrapped.stickerMessage) {
    return {
      mime: unwrapped.stickerMessage.mimetype || "image/webp",
      fileLength: Number(unwrapped.stickerMessage.fileLength || 0),
      isAnimated: unwrapped.stickerMessage.isAnimated ? true : null,
    };
  }
  if (unwrapped.documentMessage) {
    const doc = unwrapped.documentMessage;
    const rawMime = (doc.mimetype || "").split(";")[0].trim().toLowerCase();
    const extMatch = (doc.fileName || "").match(/\.(png|webp|gif|jpe?g)$/i);
    const extMime = extMatch ? STICKER_DOC_EXT_MIME_MAP[extMatch[1].toLowerCase()] : null;
    const allowedMime = STICKER_DOC_MIME_MAP[rawMime] || extMime;
    if (allowedMime) {
      return {
        mime: allowedMime,
        fileLength: Number(doc.fileLength || 0),
        isAnimated: allowedMime === "image/gif" ? true : null,
      };
    }
  }
  return null;
}

export function extractInspectImageNode(unwrapped) {
  if (!unwrapped) return null;
  if (unwrapped.imageMessage) {
    if (unwrapped.imageMessage.viewOnce === true) return null;
    return {
      kind: "image",
      mime: unwrapped.imageMessage.mimetype || "image/jpeg",
      fileLength: Number(unwrapped.imageMessage.fileLength || 0),
    };
  }
  if (unwrapped.stickerMessage) {
    return {
      kind: "sticker",
      mime: unwrapped.stickerMessage.mimetype || "image/webp",
      fileLength: Number(unwrapped.stickerMessage.fileLength || 0),
    };
  }
  if (unwrapped.videoMessage?.gifPlayback) {
    if (unwrapped.videoMessage.viewOnce === true) return null;
    return {
      kind: "gif",
      mime: unwrapped.videoMessage.mimetype || "video/mp4",
      fileLength: Number(unwrapped.videoMessage.fileLength || 0),
    };
  }
  if (unwrapped.documentMessage) {
    const doc = unwrapped.documentMessage;
    const rawMime = (doc.mimetype || "").split(";")[0].trim().toLowerCase();
    const fileName = doc.fileName || "";
    const extMatch = fileName.match(/\.(png|webp|gif|jpe?g)$/i);
    const extMime = extMatch ? STICKER_DOC_EXT_MIME_MAP[extMatch[1].toLowerCase()] : null;
    const allowedMime = STICKER_DOC_MIME_MAP[rawMime] || extMime;
    if (allowedMime) {
      return {
        kind: allowedMime === "image/gif" ? "gif" : "image",
        mime: allowedMime,
        fileLength: Number(doc.fileLength || 0),
      };
    }
  }
  return null;
}

const INSPECT_AUDIO_DOC_MIMES = new Set([
  "audio/ogg",
  "audio/opus",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/x-m4a",
  "audio/aac",
  "audio/wav",
  "audio/x-wav",
  "audio/flac",
  "audio/webm",
  "audio/amr",
  "audio/3gpp",
]);

export function extractInspectAudioNode(unwrapped) {
  if (!unwrapped) return null;
  if (unwrapped.audioMessage) {
    if (unwrapped.audioMessage.viewOnce === true) return null;
    return {
      kind: unwrapped.audioMessage.ptt ? "voice_note" : "audio",
      mime: unwrapped.audioMessage.mimetype || "audio/ogg",
      fileLength: Number(unwrapped.audioMessage.fileLength || 0),
      seconds: Number(unwrapped.audioMessage.seconds || 0),
      ptt: Boolean(unwrapped.audioMessage.ptt),
    };
  }
  if (unwrapped.documentMessage) {
    const doc = unwrapped.documentMessage;
    const rawMime = (doc.mimetype || "").split(";")[0].trim().toLowerCase();
    const fileName = doc.fileName || "";
    if (INSPECT_AUDIO_DOC_MIMES.has(rawMime) || /\.(ogg|opus|mp3|m4a|wav|aac|flac|amr)$/i.test(fileName)) {
      return {
        kind: "audio",
        mime: rawMime || "audio/mpeg",
        fileLength: Number(doc.fileLength || 0),
        seconds: 0,
        ptt: false,
      };
    }
  }
  return null;
}

function extractPdfDocumentNode(unwrapped) {
  const doc = unwrapped?.documentMessage;
  if (!doc) return null;
  const mimetype = (doc.mimetype || "").split(";")[0].trim().toLowerCase();
  const fileName = doc.fileName || "";
  const isPdf = mimetype === "application/pdf" || /\.pdf$/i.test(fileName);
  return {
    isPdf,
    mimetype,
    fileName,
    fileLength: Number(doc.fileLength || 0),
  };
}

const CLIP_DOC_EXT_MAP = new Map([
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".mkv", "video/x-matroska"],
  [".webm", "video/webm"],
  [".m4v", "video/x-m4v"],
  [".avi", "video/x-msvideo"],
  [".3gp", "video/3gpp"],
]);

export function extractClipVideoNode(unwrapped) {
  if (!unwrapped) return null;
  if (unwrapped.videoMessage) {
    if (unwrapped.videoMessage.gifPlayback) {
      return {
        kind: "gif",
        fileLength: Number(unwrapped.videoMessage.fileLength || 0),
      };
    }
    return {
      kind: "video",
      mime: unwrapped.videoMessage.mimetype || "video/mp4",
      fileLength: Number(unwrapped.videoMessage.fileLength || 0),
      seconds: Number(unwrapped.videoMessage.seconds || 0),
      ext: ".mp4",
    };
  }
  if (unwrapped.documentMessage) {
    const doc = unwrapped.documentMessage;
    const rawMime = (doc.mimetype || "").split(";")[0].trim().toLowerCase();
    const fileName = doc.fileName || "";
    const extMatch = fileName.match(/\.(mp4|mov|mkv|webm|m4v|avi|3gp)$/i);
    const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : null;
    if (rawMime.startsWith("video/") || ext) {
      return {
        kind: "video",
        mime: rawMime.startsWith("video/") ? rawMime : CLIP_DOC_EXT_MAP.get(ext) || "video/mp4",
        fileLength: Number(doc.fileLength || 0),
        seconds: 0,
        ext: ext || ".mp4",
      };
    }
  }
  return null;
}

export function extractResizeImageNode(unwrapped) {
  if (!unwrapped) return null;
  if (unwrapped.imageMessage) {
    return {
      kind: "image",
      mime: unwrapped.imageMessage.mimetype || "image/jpeg",
      fileLength: Number(unwrapped.imageMessage.fileLength || 0),
      width: Number(unwrapped.imageMessage.width || 0),
      height: Number(unwrapped.imageMessage.height || 0),
      fileName: "",
    };
  }
  if (unwrapped.videoMessage?.gifPlayback) {
    return {
      kind: "gif",
      fileLength: Number(unwrapped.videoMessage.fileLength || 0),
    };
  }
  if (unwrapped.documentMessage) {
    const doc = unwrapped.documentMessage;
    const rawMime = (doc.mimetype || "").split(";")[0].trim().toLowerCase();
    const fileName = doc.fileName || "";
    if (rawMime === "image/gif" || /\.gif$/i.test(fileName)) {
      return {
        kind: "gif",
        fileLength: Number(doc.fileLength || 0),
      };
    }
    const extMatch = fileName.match(/\.(png|webp|jpe?g)$/i);
    const extMime = extMatch ? STICKER_DOC_EXT_MIME_MAP[extMatch[1].toLowerCase()] : null;
    const allowedMime =
      (rawMime !== "image/gif" ? STICKER_DOC_MIME_MAP[rawMime] : null) || extMime;
    if (allowedMime) {
      return {
        kind: "image",
        mime: allowedMime,
        fileLength: Number(doc.fileLength || 0),
        width: 0,
        height: 0,
        fileName,
      };
    }
  }
  return null;
}

export function extractPdfBuildInputNode(unwrapped) {
  if (!unwrapped) return null;
  const img = extractResizeImageNode(unwrapped);
  if (img) {
    if (img.kind === "gif") {
      return { kind: "gif", fileLength: img.fileLength };
    }
    return {
      kind: "image",
      mime: img.mime,
      fileLength: img.fileLength,
      fileName: img.fileName || "",
    };
  }
  const doc = extractPdfDocumentNode(unwrapped);
  if (doc?.isPdf) {
    return {
      kind: "pdf",
      mime: "application/pdf",
      fileLength: doc.fileLength,
      fileName: doc.fileName || "",
    };
  }
  return null;
}

export function extractCompressMediaNode(unwrapped) {
  if (!unwrapped) return null;
  const img = extractResizeImageNode(unwrapped);
  if (img) {
    if (img.kind === "gif") {
      return { kind: "gif", fileLength: img.fileLength };
    }
    return {
      kind: "image",
      mime: img.mime,
      fileLength: img.fileLength,
      width: img.width || 0,
      height: img.height || 0,
      fileName: img.fileName || "",
    };
  }
  const vid = extractClipVideoNode(unwrapped);
  if (vid) {
    if (vid.kind === "gif") {
      return { kind: "gif", fileLength: vid.fileLength };
    }
    return {
      kind: "video",
      mime: vid.mime,
      fileLength: vid.fileLength,
      seconds: vid.seconds || 0,
      ext: vid.ext || ".mp4",
      fileName: unwrapped.documentMessage?.fileName || "",
    };
  }
  return null;
}

function isViewOnceMessage(raw) {
  if (!raw || typeof raw !== "object") return false;
  if (raw.viewOnceMessage || raw.viewOnceMessageV2 || raw.viewOnceMessageV2Extension) return true;
  if (raw.ephemeralMessage?.message) return isViewOnceMessage(raw.ephemeralMessage.message);
  if (raw.audioMessage?.viewOnce || raw.imageMessage?.viewOnce || raw.videoMessage?.viewOnce) return true;
  return false;
}

export function getQuotedContext(msg, content = extractMessageContent(msg?.message)) {
  if (!content) return null;
  const contextInfo =
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    content.documentMessage?.contextInfo ||
    content.stickerMessage?.contextInfo;

  if (!contextInfo?.quotedMessage) return null;

  const quotedMessage = extractMessageContent(contextInfo.quotedMessage);
  if (!quotedMessage) return null;

  return {
    contextInfo,
    quotedMessage,
    isViewOnce: isViewOnceMessage(contextInfo.quotedMessage),
    quotedTargetMsg: {
      key: {
        remoteJid: msg?.key?.remoteJid,
        id: contextInfo.stanzaId,
        participant: contextInfo.participant,
      },
      message: quotedMessage,
    },
  };
}

const commandCtx = {
  INLINE_LIMIT_MB,
  createBoundedTtlMap,
  checkJobRateLimit,
  withJobSlot,
  withPdfBuildSlot,
  sendSafe,
  sendSoundStickerSafe,
  replyError,
  formatUserError,
  formatDuration,
  safeLogUrl,
  downloadMediaCapped,
  downloadMediaToFileCapped,
  getQuotedContext,
  extractAudioMediaNode,
  extractStickerMediaNode,
  extractPdfDocumentNode,
  extractClipVideoNode,
  extractResizeImageNode,
  extractPdfBuildInputNode,
  extractCompressMediaNode,
};

const downloadCmd = createDownloadHandlers(commandCtx);
const stickerCmd = createStickerHandlers(commandCtx);
const pdfCmd = createPdfHandlers(commandCtx);
const clipCmd = createClipHandlers(commandCtx);
const resizeCmd = createResizeHandlers(commandCtx);
const compressCmd = createCompressHandlers(commandCtx);
const statefulCommandHandlers = [
  downloadCmd,
  stickerCmd,
  pdfCmd,
  clipCmd,
  resizeCmd,
  compressCmd,
];

export function clearOtherPendingMenus(menuKey, activeHandler = null, handlers = statefulCommandHandlers) {
  for (const h of handlers) {
    if (h !== activeHandler) h.clearPending?.(menuKey);
  }
}

const groupAdminCache = createBoundedTtlMap({
  maxSize: 100,
  ttlMs: 60_000,
});

async function readMessageSafe(key) {
  if (!key) return;
  const sock = await getReadySock();
  await sock.readMessages([key]);
}

async function sendPresenceSafe(jid, state) {
  const sock = await getReadySock();
  await sock.sendPresenceUpdate(state, jid);
}

function getBotIdentity() {
  return {
    id: activeSock?.user?.id || "",
    lid: activeSock?.user?.lid || "",
    name: activeSock?.user?.name || "",
  };
}

async function isGroupAdmin(chatId, senderJid, participantAlt = "") {
  const senderNorm = normalizeJidId(senderJid);
  const altNorm = normalizeJidId(participantAlt);
  if (!chatId || !senderNorm) return false;

  let admins = groupAdminCache.get(chatId);
  if (!admins) {
    const sock = await getReadySock();
    const meta = await sock.groupMetadata(chatId);
    admins = new Set();
    for (const p of meta?.participants || []) {
      if (p?.admin === "admin" || p?.admin === "superadmin") {
        for (const candidate of [p.id, p.lid, p.phoneNumber]) {
          const norm = normalizeJidId(candidate);
          if (norm) admins.add(norm);
        }
      }
    }
    groupAdminCache.set(chatId, admins);
  }
  return admins.has(senderNorm) || Boolean(altNorm && admins.has(altNorm));
}

const YTDLP_VERSION_TTL_MS = 10 * 60_000;
let cachedYtDlpVersion = { value: null, at: 0 };

async function getCachedYtDlpVersion() {
  const now = Date.now();
  if (cachedYtDlpVersion.value && now - cachedYtDlpVersion.at < YTDLP_VERSION_TTL_MS) {
    return cachedYtDlpVersion.value;
  }
  try {
    const out = await run("yt-dlp", ["--version"], 5_000);
    const line = String(out || "").split(/\r?\n/)[0].trim();
    const safe = /^[\w.\-+]{1,40}$/.test(line) ? line : "unavailable";
    cachedYtDlpVersion = { value: safe, at: now };
    return safe;
  } catch {
    return "unavailable";
  }
}

async function getRuntimeStatus() {
  const mem = process.memoryUsage();
  const ytDlpVersion = await getCachedYtDlpVersion();
  return {
    uptimeSec: process.uptime(),
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    jobs: withJobSlot.getStats(),
    pdfBuilds: withPdfBuildSlot.getStats(),
    nodeVersion: process.version,
    ytDlpVersion,
  };
}

const aiConfig = loadAiConfig();
const aiHandler = createAiHandler({
  config: aiConfig,
  client: aiConfig.isActive ? createAiClient({ config: aiConfig }) : null,
  sendSafe,
  readMessageSafe,
  sendPresenceSafe,
  getBotIdentity,
  isGroupAdmin,
  checkJobRateLimit,
  getRuntimeStatus,
  getQuotedContext,
  extractStickerMediaNode,
  extractAudioMediaNode,
  extractInspectImageNode,
  extractInspectAudioNode,
  extractResizeImageNode,
  extractCompressMediaNode,
  commandRunners: {
    download: downloadCmd.runToolDownload,
    clip: clipCmd.runToolClip,
    sticker: stickerCmd.runToolSticker,
    soundSticker: stickerCmd.runToolSoundSticker,
    textSticker: stickerCmd.runToolTextSticker,
    resize: resizeCmd.runToolResize,
    compress: compressCmd.runToolCompress,
    inspectImage: async (_msg, { targetMsg, mediaInfo }) => {
      if (Number(mediaInfo?.fileLength || 0) > MAX_INSPECT_IMAGE_BYTES) {
        throw userError("Image is too large to inspect (max 10 MB).");
      }
      return withJobSlot(async () => {
        const buf = await downloadMediaCapped(
          targetMsg,
          MAX_INSPECT_IMAGE_BYTES,
          "Image is too large to inspect (max 10 MB).",
        );
        return inspectImageBuffer(buf, { mime: mediaInfo.mime, kind: mediaInfo.kind });
      });
    },
    inspectAudio: async (_msg, { targetMsg, mediaInfo }) => {
      if (Number(mediaInfo?.fileLength || 0) > MAX_INSPECT_AUDIO_BYTES) {
        throw userError("Voice note or audio is too large to listen to (max 5 MB).");
      }
      if (Number(mediaInfo?.seconds || 0) > MAX_INSPECT_AUDIO_SECONDS) {
        throw userError("Voice note or audio is too long to listen to (max 3 minutes).");
      }
      return withJobSlot(() =>
        withJobDir("ai_audio", async (jobDir, cleanup) => {
          try {
            const inputPath = path.join(jobDir, "input.bin");
            await downloadMediaToFileCapped(
              targetMsg,
              inputPath,
              MAX_INSPECT_AUDIO_BYTES,
              "Voice note or audio is too large to listen to (max 5 MB).",
            );
            return await inspectAudioFile(inputPath, {
              kind: mediaInfo.kind,
              workDir: jobDir,
            });
          } finally {
            await cleanup().catch(() => {});
          }
        }),
      );
    },
    inspectUrl: async (_msg, { url }) => withJobSlot(async () => inspectUrlContent(url)),
    guide: async (msg, { topic }) => {
      const res = lookupCommandGuide(topic);
      if (res.kind === "all") {
        const jid = msg.key.remoteJid;
        const now = Date.now();
        const existingHelp = helpCooldowns.get(jid);
        if (existingHelp && now - existingHelp.at < HELP_COOLDOWN_MS) {
          return {
            ok: true,
            sent_list: false,
            note: "The full command list was just sent a moment ago. Briefly tell the user to check the list right above.",
          };
        }
        helpCooldowns.set(jid, { at: now });
        await sendSafe(jid, { text: res.helpText }, { quoted: msg });
        return {
          ok: true,
          sent_list: true,
          note: "Sent the full formatted command list to the chat. Reply with a short casual 1-sentence note without repeating the list.",
        };
      }
      return {
        ok: true,
        sent_list: false,
        guide: res.text,
        note: "Explain this casually in your normal tone with the exact command syntax and an example.",
      };
    },
  },
});

let reconnectAttempt = 0;
let cachedWaVersion = null;
let reconnectTimer = null;
let heartbeatTimer = null;
const HEARTBEAT_FILE = path.join(TEMP_ROOT, ".wa_heartbeat");
const HEARTBEAT_INTERVAL_MS = 30_000;

function touchHeartbeat() {
  try {
    fs.writeFileSync(HEARTBEAT_FILE, String(Date.now()));
  } catch {}
}

function startHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  touchHeartbeat();
  heartbeatTimer = setInterval(touchHeartbeat, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  try {
    fs.unlinkSync(HEARTBEAT_FILE);
  } catch {}
}

function scheduleReconnect(immediate = false) {
  if (shuttingDown || reconnectTimer) return;
  const delayMs = immediate
    ? 0
    : Math.min(RECONNECT_DELAY_MS * 2 ** reconnectAttempt, MAX_RECONNECT_DELAY_MS);
  if (!immediate) {
    reconnectAttempt += 1;
    console.log(`Reconnecting in ${delayMs / 1000}s...`);
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (shuttingDown) return;
    startSock().catch((err) => {
      console.error("Failed to start WhatsApp socket:", err?.message || err);
      activeSock = null;
      stopHeartbeat();
      scheduleReconnect(false);
    });
  }, delayMs);
}

async function resolveWaVersion() {
  if (cachedWaVersion) return cachedWaVersion;
  let res = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) });
  if (!res.isLatest) {
    res = await fetchLatestBaileysVersion();
  }
  cachedWaVersion = res.version;
  console.log(
    `Using WhatsApp Web v${res.version.join(".")} (${res.isLatest ? "latest" : "bundled fallback"})`,
  );
  return cachedWaVersion;
}

async function startSock() {
  const [{ state, saveCreds }, version] = await Promise.all([
    useMultiFileAuthState("auth_info_baileys"),
    resolveWaVersion(),
  ]);
  const sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    logger,
  });
  activeSock = sock;

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (sock !== activeSock) return;
    if (qr) {
      console.log("Scan this QR code in WhatsApp → Linked devices → Link a device:");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      activeSock = sock;
      reconnectAttempt = 0;
      startHeartbeat();
      console.log("✅ Connected to WhatsApp. Listening for .c, .cs, .cclip, .crs, .ccomp, .cpdf, .csc, .cscs, .cst, .cdl, .cmp3, .cpng, and .chelp");
    }
    if (connection === "close") {
      activeSock = null;
      stopHeartbeat();
      sock.ev.removeAllListeners();
      if (shuttingDown) return;
      const statusCode = lastDisconnect?.error?.output?.statusCode;

      if (statusCode === DisconnectReason.loggedOut) {
        console.error(
          '❌ Logged out. Delete the "auth_info_baileys/" folder and restart to scan a new QR code.',
        );
        process.exit(1);
      }

      if (statusCode === DisconnectReason.connectionReplaced) {
        console.warn(
          "⚠️ Connection replaced by another active WhatsApp session. Stopping reconnect loop.",
        );
        return;
      }

      if (statusCode === DisconnectReason.restartRequired) {
        console.log("Restart required by WhatsApp server. Reconnecting immediately...");
        scheduleReconnect(true);
        return;
      }

      if (statusCode === 405) {
        cachedWaVersion = null;
      }
      console.log(`Connection closed (code ${statusCode ?? "unknown"}).`);
      scheduleReconnect(false);
    }
  });

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (sock !== activeSock || type !== "notify") return; // Ignore stale socket and history sync.
    for (const msg of messages) {
      if (!msg.message || msg.key.remoteJid === "status@broadcast") continue;

      // Ignore messages sent by the bot itself.
      if (msg.key?.id && sentMessageIds.has(msg.key.id)) continue;

      // Unwrap ephemeral, viewOnce, and documentWithCaption wrappers.
      const content = extractMessageContent(msg.message);
      if (!content) continue;

      const text =
        content.conversation ||
        content.extendedTextMessage?.text ||
        content.imageMessage?.caption ||
        content.videoMessage?.caption ||
        content.documentMessage?.caption ||
        "";

      const remoteJid = msg.key.remoteJid;
      const senderJid = msg.key.participant || remoteJid;
      const menuKey = `${remoteJid}_${senderJid}`;
      const trimmed = text.trim();
      const choice = trimmed.toLowerCase();

      // Handle 2-step .cscs replies and .cpdf batch sessions before dropping uncaptioned media messages.
      if (stickerCmd.handlePending({ msg, content, remoteJid, menuKey, trimmed, choice })) continue;
      if (pdfCmd.handlePending({ msg, content, remoteJid, senderJid, menuKey, trimmed, choice })) continue;
      if (aiHandler.enabled && aiHandler.tryBufferFollowup({ msg, content, remoteJid, senderJid, trimmed })) {
        continue;
      }

      if (!trimmed) continue;

      if (downloadCmd.handlePending({ msg, menuKey, choice })) continue;
      if (clipCmd.handlePending({ msg, remoteJid, senderJid, menuKey, trimmed, choice })) continue;
      if (resizeCmd.handlePending({ msg, remoteJid, senderJid, menuKey, trimmed, choice })) continue;
      if (compressCmd.handlePending({ msg, remoteJid, senderJid, menuKey, trimmed, choice })) continue;

      const tokens = trimmed.split(/\s+/);
      const cmd = tokens[0]?.toLowerCase();

      if (cmd === ".chelp") {
        const rawTopic = trimmed.slice(cmd.length).trim();
        const res = lookupCommandGuide(rawTopic);
        const now = Date.now();

        if (res.kind === "all") {
          const existingHelp = helpCooldowns.get(remoteJid);
          if (existingHelp && now - existingHelp.at < HELP_COOLDOWN_MS) continue;
          helpCooldowns.set(remoteJid, { at: now });

          console.log(`[.chelp] Sending help to ${remoteJid}`);
          sendSafe(remoteJid, { text: res.helpText }, { quoted: msg }).catch((e) =>
            console.error(".chelp handler error:", e),
          );
        } else {
          const existingDetail = helpDetailCooldowns.get(senderJid);
          if (existingDetail && now - existingDetail.at < HELP_DETAIL_COOLDOWN_MS) continue;
          helpDetailCooldowns.set(senderJid, { at: now });

          console.log(`[.chelp] Sending detail (${res.kind}: ${rawTopic.slice(0, 40)}) to ${remoteJid}`);
          sendSafe(remoteJid, { text: res.text }, { quoted: msg }).catch((e) =>
            console.error(".chelp handler error:", e),
          );
        }
        continue;
      }

      if (HEAVY_COMMANDS.has(cmd)) {
        const { limited, shouldWarn } = checkJobRateLimit(senderJid);
        if (limited) {
          if (shouldWarn) {
            sendSafe(
              remoteJid,
              { text: "Wait a few seconds before sending another request." },
              { quoted: msg },
            ).catch(() => {});
          }
          continue;
        }
      }

      if (cmd === ".c") {
        downloadCmd.handleC(msg, tokens);
      } else if (cmd === ".cs") {
        downloadCmd.handleCs(msg, tokens);
      } else if (cmd === ".csc") {
        stickerCmd.handleSticker(msg, content, tokens.slice(1));
      } else if (cmd === ".cscs") {
        clearOtherPendingMenus(menuKey, stickerCmd);
        stickerCmd.handleSoundSticker(msg, content, menuKey, tokens.slice(1));
      } else if (cmd === ".cst") {
        stickerCmd.handleTextSticker(msg, content, trimmed.slice(cmd.length).trim());
      } else if (cmd === ".cimg" || cmd === ".cvid" || cmd === ".cgif") {
        stickerCmd.handleStickerToMedia(msg, content, cmd);
      } else if (cmd === ".cpng") {
        pdfCmd.handlePdfToPng(msg, content, tokens.slice(1));
      } else if (cmd === ".cpdf") {
        clearOtherPendingMenus(menuKey, pdfCmd);
        pdfCmd.handlePdfBuild(msg, content, menuKey, senderJid, tokens.slice(1));
      } else if (cmd === ".cclip" || cmd === ".cc") {
        clearOtherPendingMenus(menuKey, clipCmd);
        clipCmd.handleClip(msg, content, menuKey, tokens.slice(1), cmd);
      } else if (cmd === ".crs") {
        clearOtherPendingMenus(menuKey, resizeCmd);
        resizeCmd.handleResize(msg, content, menuKey, tokens.slice(1));
      } else if (cmd === ".ccomp") {
        clearOtherPendingMenus(menuKey, compressCmd);
        compressCmd.handleCompress(msg, content, menuKey, tokens.slice(1));
      } else if (cmd === ".cdl") {
        clearOtherPendingMenus(menuKey, downloadCmd);
        downloadCmd.handleCdl(msg, menuKey, tokens);
      } else if (cmd === ".cmp3") {
        downloadCmd.handleCmp3(msg, content, tokens);
      } else if (cmd === aiConfig.commandPrefix && aiHandler.enabled) {
        aiHandler.handleControlCommand({ msg, remoteJid, senderJid, args: tokens.slice(1) }).catch((e) =>
          console.error(`${cmd} handler error:`, e),
        );
      } else if (!trimmed.startsWith(".") && aiHandler.enabled) {
        aiHandler.handleIncoming({ msg, content, remoteJid, senderJid, trimmed });
      }
    }
  });
}

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  stopHeartbeat();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  aiHandler.shutdown();
  killActiveChildren();
  console.log(`Received ${signal}. Closing WhatsApp socket cleanly...`);
  try {
    activeSock?.ws?.close();
  } catch {}
  setTimeout(() => process.exit(0), 500).unref();
}
const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  startSock().catch((err) => {
    console.error("Initial WhatsApp startup failed:", err?.message || err);
    activeSock = null;
    stopHeartbeat();
    scheduleReconnect(false);
  });
}
