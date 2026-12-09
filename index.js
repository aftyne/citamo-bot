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
  MAX_CLIP_INPUT_BYTES,
  MAX_COMPRESS_IMAGE_BYTES,
  MAX_COMPRESS_VIDEO_BYTES,
  MAX_COMPRESS_VIDEO_DURATION_SEC,
  MAX_IMAGE_TARGET_BYTES,
  MAX_RESIZE_BYTES,
  MAX_VIDEO_TARGET_BYTES,
  MIN_IMAGE_TARGET_BYTES,
  MIN_VIDEO_TARGET_BYTES,
  buildClipCaption,
  buildCompressCaption,
  buildCompressMenuText,
  buildResizeCaption,
  buildResizeMenuText,
  clipLocalVideo,
  compressImageToTarget,
  compressVideoToTarget,
  downloadAndClipUrl,
  downloadVideo,
  downloadAndOptimizeForStatus,
  downloadAudioMp3,
  downloadClipForSoundSticker,
  formatByteSize,
  isPinterestUrl,
  killActiveChildren,
  parseClipArgs,
  parseCompressArgs,
  parseCompressPromptReply,
  parseResizeArgs,
  parseResizePromptReply,
  probeImageForResize,
  probeMediaInfo,
  probeStaticImage,
  probeVideoForCompress,
  redactUrlCredentials,
  resizeImage,
  selectCompressPresets,
  TEMP_ROOT,
  userError,
  withJobDir,
} from "./downloader.js";
import {
  assertValidWhatsAppMediaTarget,
  createSticker,
  createSoundSticker,
  convertStickerToMedia,
  installSoundStickerProtoPatch,
  parseSoundStickerArgs,
  parseStickerArgs,
  SOUND_STICKER_AUDIO,
  MAX_STICKER_CONVERT_BYTES,
  MAX_SOUND_STICKER_AUDIO_BYTES,
} from "./sticker.js";
import {
  buildMergedPdf,
  buildPdfSummaryCaption,
  convertPdfToPngs,
  MAX_CPDF_FILES,
  MAX_CPDF_INPUT_TOTAL_BYTES,
  MAX_PDF_BYTES,
  parsePdfArgs,
  parsePdfBuildArgs,
  parsePdfSessionReply,
} from "./pdf.js";

installSoundStickerProtoPatch(proto);

const INLINE_LIMIT_MB = 50;
const MAX_STICKER_BYTES = 15 * 1024 * 1024;
const MAX_CONCURRENT_JOBS = 2;
const MAX_QUEUED_JOBS = 10;
const MAX_QUEUED_PDF_BUILDS = 5;
const MAX_PENDING_MENUS = 100;
const MAX_PENDING_CLIPS = 100;
const MAX_PENDING_RESIZES = 100;
const MAX_PENDING_COMPRESSES = 100;
const MAX_PENDING_PDF_SESSIONS = 50;
const MAX_PENDING_SOUND_STICKERS = 100;
const JOB_COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_ENTRIES = 500;
const RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 60_000;
const MENU_TTL_MS = 120_000;
const CLIP_TTL_MS = 120_000;
const RESIZE_TTL_MS = 120_000;
const COMPRESS_TTL_MS = 120_000;
const PDF_SESSION_TTL_MS = 180_000;
const SOUND_STICKER_TTL_MS = 120_000;
const HELP_COOLDOWN_MS = 10_000;
const MAX_SENT_IDS = 200;
const HEAVY_COMMANDS = new Set([".c", ".cs", ".csc", ".cscs", ".cimg", ".cvid", ".cgif", ".cpng", ".cdl", ".cclip", ".cc", ".crs", ".ccomp"]);
const C_USAGE = "Usage: `.c <url>` to download an HD video or carousel.";
const CS_USAGE =
  "Usage: `.cs <url>` to download a Status-ready HD video (auto-splits over 60s).";
const CLIP_USAGE =
  "Usage: Reply to or caption a video with `.cclip 0:10-0:30` (or `.cc`), or send `.cclip 0:10-0:30 <url>`. Omit times for a prompt.";
const STICKER_USAGE =
  "Usage: Reply to or caption an image, GIF, or image document with `.csc`, or send `.csc <url>`. Optional: `crop` (square), `nobg` (remove plain background).";
const SOUND_STICKER_USAGE =
  "Usage: Reply to or caption a video with `.cscs`, or send `.cscs <url>`. For image + audio, reply to either with `.cscs`. Optional: `crop`, `1-10s` (default 6s).";
const STICKER_TO_MEDIA_USAGE =
  "Usage: Reply to a sticker with `.cimg` (PNG), `.cvid` (MP4), or `.cgif` (GIF).";
const CDL_USAGE =
  "Usage: `.cdl <url>` for the format menu, or `.cdl mp4 <url>` / `.cdl mp3 <url>`.";
const PDF_USAGE =
  "Usage: Reply to or caption a PDF with `.cpng`, or send `.cpng <url>`. Optional: page range (`1-5`) or `img`.";
const RESIZE_USAGE =
  "Usage: Reply to or caption an image with `.crs`, or send `.crs <url>`. Optional: percentage (`5-99%`) or `img`.";
const COMPRESS_USAGE =
  "Usage: Reply to or caption an image or video with `.ccomp` (e.g. `.ccomp 500kb` or `.ccomp 10mb`), or omit size for presets. Optional: `img` / `vid`.";
const HELP_TEXT = `*Citamo Bot commands*

*Video & audio*
\`.c <url>\`: HD video or photo carousel
\`.cs <url>\`: Status HD video (auto-splits over 60s)
\`.cclip [range] [url]\` (\`.cc\`): Clip a video (reply, caption, or URL)
\`.cdl <url>\`: Pick MP4 or MP3
\`.cdl mp4 <url>\` / \`.cdl mp3 <url>\`: Direct download

*Stickers* _(reply, caption, or URL)_
\`.csc [crop] [nobg] [url]\`: Static or animated sticker
\`.cscs [crop] [1-10s] [url]\`: Sticker with sound (default 6s)
\`.cimg\`: Sticker to PNG _(reply)_
\`.cvid\` / \`.cgif\`: Animated sticker to MP4 or GIF _(reply)_

*Images & PDF* _(reply, caption, or URL)_
\`.crs [5-99%] [img] [url]\`: Resize image by percentage
\`.ccomp [size] [img|vid]\`: Compress image or video to target size
\`.cpdf [fit] [name]\`: Combine images and/or PDFs into one PDF
\`.cpng [pages] [img] [url]\`: PDF to PNG

Sites: YouTube, TikTok, Instagram, Facebook, X, Reddit, Pinterest, SoundCloud.`;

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

const pendingCdlMenus = createBoundedTtlMap({
  maxSize: MAX_PENDING_MENUS,
  ttlMs: MENU_TTL_MS,
});

const pendingClips = createBoundedTtlMap({
  maxSize: MAX_PENDING_CLIPS,
  ttlMs: CLIP_TTL_MS,
});

const pendingResizes = createBoundedTtlMap({
  maxSize: MAX_PENDING_RESIZES,
  ttlMs: RESIZE_TTL_MS,
});

const pendingCompresses = createBoundedTtlMap({
  maxSize: MAX_PENDING_COMPRESSES,
  ttlMs: COMPRESS_TTL_MS,
});

const pendingPdfSessions = createBoundedTtlMap({
  maxSize: MAX_PENDING_PDF_SESSIONS,
  ttlMs: PDF_SESSION_TTL_MS,
});

const pendingSoundStickers = createBoundedTtlMap({
  maxSize: MAX_PENDING_SOUND_STICKERS,
  ttlMs: SOUND_STICKER_TTL_MS,
});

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
  return async (fn) => {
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

function extractAudioMediaNode(unwrapped) {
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
      console.log("✅ Connected to WhatsApp. Listening for .c, .cs, .cclip, .crs, .ccomp, .cpdf, .csc, .cscs, .cdl, .cpng, and .chelp");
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
      if (pendingSoundStickers.has(menuKey)) {
        if (choice === "cancel" || choice === "batal") {
          pendingSoundStickers.delete(menuKey);
          sendSafe(remoteJid, { text: "Sound sticker cancelled." }, { quoted: msg }).catch(() => {});
          continue;
        }
        if (!trimmed.startsWith(".")) {
          const entry = pendingSoundStickers.get(menuKey);
          if (entry.awaiting === "audio") {
            const incomingAudio = extractAudioMediaNode(content);
            if (incomingAudio) {
              pendingSoundStickers.delete(menuKey);
              handleSoundStickerPair(msg, entry, {
                targetMsg: { key: msg.key, message: content },
                mediaInfo: incomingAudio,
              }).catch((e) => console.error(".cscs pair audio error:", e));
              continue;
            }
          } else if (entry.awaiting === "visual") {
            const incomingVisual = extractStickerMediaNode(content);
            if (incomingVisual) {
              pendingSoundStickers.delete(menuKey);
              handleSoundStickerPair(msg, entry, {
                targetMsg: { key: msg.key, message: content },
                mediaInfo: incomingVisual,
              }).catch((e) => console.error(".cscs pair visual error:", e));
              continue;
            }
          }
        }
      }

      if (pendingPdfSessions.has(menuKey)) {
        if (choice === "cancel" || choice === "batal") {
          pendingPdfSessions.delete(menuKey);
          sendSafe(remoteJid, { text: "PDF session cancelled." }, { quoted: msg }).catch(() => {});
          continue;
        }
        if (!trimmed.startsWith(".")) {
          const session = pendingPdfSessions.get(menuKey);
          const incoming = extractPdfBuildInputNode(content);
          if (incoming) {
            const added = appendItemToPdfSession(session, {
              ...incoming,
              targetMsg: { key: msg.key, message: content },
            });
            if (!added.ok) {
              sendSafe(remoteJid, { react: { text: "❌", key: msg.key } }).catch(() => {});
              sendSafe(remoteJid, { text: `PDF failed: ${added.error}` }, { quoted: msg }).catch(() => {});
              continue;
            }
            pendingPdfSessions.set(menuKey, session);
            const captionReply = trimmed ? parsePdfSessionReply(trimmed) : { kind: "ignore" };
            if (captionReply.kind === "done") {
              triggerPdfBuild(msg, menuKey, senderJid, session, captionReply).catch((e) =>
                console.error(".cpdf caption done error:", e),
              );
              continue;
            }
            sendSafe(remoteJid, { react: { text: "✅", key: msg.key } }).catch(() => {});
            continue;
          }

          if (trimmed) {
            const reply = parsePdfSessionReply(trimmed);
            if (reply.kind === "undo") {
              handlePdfSessionUndo(msg, menuKey, session).catch((e) =>
                console.error(".cpdf undo error:", e),
              );
              continue;
            }
            if (reply.kind === "status") {
              pendingPdfSessions.set(menuKey, session);
              sendSafe(remoteJid, { text: formatPdfSessionStatus(session) }, { quoted: msg }).catch(() => {});
              continue;
            }
            if (reply.kind === "done") {
              triggerPdfBuild(msg, menuKey, senderJid, session, reply).catch((e) =>
                console.error(".cpdf done error:", e),
              );
              continue;
            }
          }
        }
      }

      if (!trimmed) continue;

      if (
        pendingCdlMenus.has(menuKey) &&
        (choice === "1" || choice === "2" || choice === "mp4" || choice === "mp3" || choice === "img")
      ) {
        const entry = pendingCdlMenus.get(menuKey);
        pendingCdlMenus.delete(menuKey);

        const format = choice === "1" || choice === "mp4" || choice === "img" ? "mp4" : "mp3";
        handleCdlDownload(msg, format, entry.url, entry.title).catch((e) =>
          console.error(".cdl menu handler error:", e),
        );
        continue;
      }

      if (pendingClips.has(menuKey)) {
        if (choice === "cancel" || choice === "batal") {
          pendingClips.delete(menuKey);
          sendSafe(remoteJid, { text: "Clip cancelled." }, { quoted: msg }).catch(() => {});
          continue;
        }
        if (!trimmed.startsWith(".")) {
          try {
            const parsed = parseClipArgs(trimmed.split(/\s+/), { allowUrl: false });
            if (parsed.hasRange) {
              const entry = pendingClips.get(menuKey);
              pendingClips.delete(menuKey);
              executeClipJob(msg, entry, parsed).catch((e) =>
                console.error(".cclip prompt error:", e),
              );
              continue;
            }
          } catch (err) {
            if (err?.code === "INVALID_RANGE_ORDER") {
              const { limited } = checkJobRateLimit(senderJid);
              if (!limited) {
                sendSafe(
                  remoteJid,
                  { text: formatUserError(err, "Clip failed", "End time must be after start time.") },
                  { quoted: msg },
                ).catch(() => {});
              }
              continue;
            }
          }
        }
      }

      if (pendingResizes.has(menuKey)) {
        if (choice === "cancel" || choice === "batal") {
          pendingResizes.delete(menuKey);
          sendSafe(remoteJid, { text: "Resize cancelled." }, { quoted: msg }).catch(() => {});
          continue;
        }
        if (!trimmed.startsWith(".")) {
          const entry = pendingResizes.get(menuKey);
          const reply = parseResizePromptReply(trimmed, { awaitingCustom: entry.awaitingCustom });
          if (reply.kind === "custom") {
            handleResizeCustomPrompt(msg, menuKey, entry, reply.asImage).catch((e) =>
              console.error(".crs custom prompt error:", e),
            );
            continue;
          }
          if (reply.kind === "resize") {
            pendingResizes.delete(menuKey);
            executeResizeJob(msg, entry, reply.percent, entry.asImage || reply.asImage).catch((e) =>
              console.error(".crs prompt error:", e),
            );
            continue;
          }
          if (reply.kind === "invalid_percent") {
            const { limited } = checkJobRateLimit(senderJid);
            if (!limited) {
              sendSafe(
                remoteJid,
                { text: `Resize failed: ${reply.message}` },
                { quoted: msg },
              ).catch(() => {});
            }
            continue;
          }
        }
      }

      if (pendingCompresses.has(menuKey)) {
        if (choice === "cancel" || choice === "batal") {
          pendingCompresses.delete(menuKey);
          sendSafe(remoteJid, { text: "Compression cancelled." }, { quoted: msg }).catch(() => {});
          continue;
        }
        if (!trimmed.startsWith(".")) {
          const entry = pendingCompresses.get(menuKey);
          const reply = parseCompressPromptReply(trimmed, {
            presets: entry.presets,
            awaitingCustom: entry.awaitingCustom,
          });
          if (reply.kind === "custom") {
            handleCompressCustomPrompt(msg, menuKey, entry, reply.asInline).catch((e) =>
              console.error(".ccomp custom prompt error:", e),
            );
            continue;
          }
          if (reply.kind === "compress") {
            pendingCompresses.delete(menuKey);
            executeCompressJob(msg, entry, reply.targetBytes, entry.asInline || reply.asInline).catch((e) =>
              console.error(".ccomp prompt error:", e),
            );
            continue;
          }
          if (reply.kind === "invalid_size") {
            const { limited } = checkJobRateLimit(senderJid);
            if (!limited) {
              sendSafe(
                remoteJid,
                { text: `Compression failed: ${reply.message}` },
                { quoted: msg },
              ).catch(() => {});
            }
            continue;
          }
        }
      }

      if (choice === ".chelp" || choice === ".menu") {
        const now = Date.now();
        const existingHelp = helpCooldowns.get(remoteJid);
        if (existingHelp && now - existingHelp.at < HELP_COOLDOWN_MS) continue;
        helpCooldowns.set(remoteJid, { at: now });

        console.log(`[.chelp] Sending help to ${remoteJid}`);
        sendSafe(remoteJid, { text: HELP_TEXT }, { quoted: msg }).catch((e) =>
          console.error(".chelp handler error:", e),
        );
        continue;
      }

      const tokens = trimmed.split(/\s+/);
      const cmd = tokens[0]?.toLowerCase();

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
        const url = tokens[1];
        if (!url || !/^https?:\/\//i.test(url)) {
          sendSafe(remoteJid, { text: C_USAGE }, { quoted: msg }).catch(() => {});
          continue;
        }
        handleCdlDownload(msg, "mp4", url).catch((e) => console.error("Handler error:", e));
      } else if (cmd === ".cs") {
        const url = tokens[1];
        if (!url || !/^https?:\/\//i.test(url)) {
          sendSafe(remoteJid, { text: CS_USAGE }, { quoted: msg }).catch(() => {});
          continue;
        }
        handleStatusCommand(msg, url).catch((e) => console.error("Handler error:", e));
      } else if (cmd === ".csc") {
        const { crop, removeBg, url } = parseStickerArgs(tokens.slice(1));
        handleStickerCommand(msg, content, { crop, removeBg, url }).catch((e) =>
          console.error("Sticker handler error:", e),
        );
      } else if (cmd === ".cscs") {
        handleSoundStickerCommand(msg, content, menuKey, tokens.slice(1)).catch((e) =>
          console.error("Sound sticker handler error:", e),
        );
      } else if (cmd === ".cimg" || cmd === ".cvid" || cmd === ".cgif") {
        const targetFormat = cmd === ".cimg" ? "img" : cmd === ".cvid" ? "vid" : "gif";
        handleStickerToMediaCommand(msg, content, targetFormat).catch((e) =>
          console.error(`${cmd} handler error:`, e),
        );
      } else if (cmd === ".cpng") {
        handlePdfToPngCommand(msg, content, tokens.slice(1)).catch((e) =>
          console.error(".cpng handler error:", e),
        );
      } else if (cmd === ".cpdf") {
        handlePdfBuildCommand(msg, content, menuKey, senderJid, tokens.slice(1)).catch((e) =>
          console.error(".cpdf handler error:", e),
        );
      } else if (cmd === ".cclip" || cmd === ".cc") {
        handleClipCommand(msg, content, menuKey, tokens.slice(1)).catch((e) =>
          console.error(`${cmd} handler error:`, e),
        );
      } else if (cmd === ".crs") {
        handleResizeCommand(msg, content, menuKey, tokens.slice(1)).catch((e) =>
          console.error(".crs handler error:", e),
        );
      } else if (cmd === ".ccomp") {
        handleCompressCommand(msg, content, menuKey, tokens.slice(1)).catch((e) =>
          console.error(".ccomp handler error:", e),
        );
      } else if (cmd === ".cdl") {
        const arg1 = tokens[1];
        const arg2 = tokens[2];
        const lowerArg1 = arg1?.toLowerCase();

        if ((lowerArg1 === "mp4" || lowerArg1 === "mp3") && arg2 && /^https?:\/\//i.test(arg2)) {
          handleCdlDownload(msg, lowerArg1, arg2).catch((e) =>
            console.error(".cdl direct handler error:", e),
          );
        } else if (arg1 && /^https?:\/\//i.test(arg1)) {
          handleCdlMenu(msg, menuKey, arg1).catch((e) =>
            console.error(".cdl menu prompt error:", e),
          );
        } else {
          sendSafe(remoteJid, { text: CDL_USAGE }, { quoted: msg }).catch(() => {});
        }
      }
    }
  });
}

async function handleCdlMenu(msg, menuKey, url) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  await react("🔍").catch(() => {});
  try {
    const info = await withJobSlot(() => probeMediaInfo(url));

    // Photo-only post without audio: skip the MP4/MP3 menu and send immediately.
    if (info.isCarousel && !info.hasAudio) {
      const preResolvedMeta = info.slideUrls?.length
        ? { slideUrls: info.slideUrls, audioUrl: null, canonicalUrl: url }
        : null;
      return handleCdlDownload(msg, "mp4", url, info.title, preResolvedMeta);
    }

    const durationText = formatDuration(info.duration);
    const opt1 = info.isCarousel ? "img" : "mp4";
    const opt1Label = info.isCarousel ? "Photos and audio" : "HD video (MP4)";

    const menuText =
      `*${info.title}*${durationText}\n\n` +
      `Reply with:\n` +
      `\`1\` or \`${opt1}\`: ${opt1Label}\n` +
      `\`2\` or \`mp3\`: Audio only (MP3)\n\n` +
      `_Expires in 2 minutes._`;

    await sendSafe(jid, { text: menuText }, { quoted: msg });
    pendingCdlMenus.set(menuKey, {
      url,
      title: info.title,
    });
  } catch (err) {
    await replyError(msg, err, {
      logLabel: `Command .cdl menu failed for ${safeLogUrl(url)}`,
      prefix: "Download failed",
      fallback: "Download failed. Check the link and try again.",
    });
  }
}

async function handleCdlDownload(msg, format, url, preferredTitle = "", preResolvedMeta = null) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  await react("⏳").catch(() => {});
  let media;
  try {
    await withJobSlot(async () => {
      if (format === "mp4") {
        media = await downloadVideo(url, preResolvedMeta);
        if (media.kind === "carousel") {
          console.log(
            `[.cdl mp4] Sending ${media.slides.length} carousel slide(s) to ${jid}`,
          );
          for (let i = 0; i < media.slides.length; i++) {
            const slidePath = media.slides[i];
            const extraNote =
              i === 0 && media.totalAvailSlides > media.slides.length
                ? ` (first ${media.slides.length} of ${media.totalAvailSlides})`
                : "";
            const caption =
              media.slides.length === 1 && !extraNote
                ? "Photo"
                : `Slide ${i + 1}/${media.slides.length}${extraNote}`;
            await sendSafe(
              jid,
              { image: { url: slidePath }, caption },
              { quoted: msg },
            );
            if (i < media.slides.length - 1 || media.audioPath) {
              await new Promise((r) => setTimeout(r, 350));
            }
          }
          if (media.audioPath) {
            await sendSafe(
              jid,
              {
                audio: { url: media.audioPath },
                mimetype: "audio/mpeg",
                ptt: false,
              },
              { quoted: msg },
            );
          }
        } else {
          const { filePath, sizeInMB, isGif } = media;
          console.log(`[.cdl mp4] Sending ${sizeInMB.toFixed(1)} MB ${isGif ? "GIF" : "video"} to ${jid}`);

          const payload =
            sizeInMB <= INLINE_LIMIT_MB
              ? {
                  video: { url: filePath },
                  mimetype: "video/mp4",
                  ...(isGif ? { gifPlayback: true } : {}),
                }
              : {
                  document: { url: filePath },
                  mimetype: "video/mp4",
                  fileName: "video_hd.mp4",
                  caption: "HD video (sent as document over 50 MB).",
                };
          await sendSafe(jid, payload, { quoted: msg });
        }
      } else {
        media = await downloadAudioMp3(url, preferredTitle);
        const { filePath, sizeInMB, fileName } = media;
        console.log(`[.cdl mp3] Sending ${sizeInMB.toFixed(1)} MB audio (${fileName}) to ${jid}`);

        const payload =
          sizeInMB <= INLINE_LIMIT_MB
            ? {
                audio: { url: filePath },
                mimetype: "audio/mpeg",
                ptt: false,
                fileName,
              }
            : {
                document: { url: filePath },
                mimetype: "audio/mpeg",
                fileName,
                caption: "MP3 audio (sent as document over 50 MB).",
              };
        await sendSafe(jid, payload, { quoted: msg });
      }
    });

    await react("✅").catch(() => {});
  } catch (err) {
    await replyError(msg, err, {
      logLabel: `Command .cdl (${format}) failed for ${safeLogUrl(url)}`,
      prefix: "Download failed",
      fallback: "Download failed. Check the link and try again.",
    });
  } finally {
    if (media?.cleanup) await media.cleanup();
  }
}

async function handleStickerCommand(msg, content, { crop, removeBg = false, url }) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  let targetMsg = null;
  let mediaInfo = extractStickerMediaNode(content);
  if (mediaInfo) {
    targetMsg = { key: msg.key, message: content };
  }

  if (!targetMsg) {
    const quoted = getQuotedContext(msg, content);
    if (quoted) {
      mediaInfo = extractStickerMediaNode(quoted.quotedMessage);
      if (mediaInfo) {
        targetMsg = quoted.quotedTargetMsg;
      }
    }
  }

  if (!targetMsg && !url) {
    await sendSafe(jid, { text: STICKER_USAGE }, { quoted: msg }).catch(() => {});
    return;
  }

  await react("⏳").catch(() => {});
  try {
    if (mediaInfo?.fileLength > MAX_STICKER_BYTES) {
      throw userError("Media is over the 15 MB sticker limit.");
    }

    await withJobSlot(async () => {
      let stickerBuffer;
      if (targetMsg) {
        const mediaBuffer = await downloadMediaCapped(
          targetMsg,
          MAX_STICKER_BYTES,
          "Media is over the 15 MB sticker limit.",
        );
        stickerBuffer = await createSticker({
          buffer: mediaBuffer,
          mime: mediaInfo.mime,
          isAnimated: mediaInfo.isAnimated,
          crop,
          removeBg,
        });
      } else {
        stickerBuffer = await createSticker({ url, crop, removeBg });
      }

      console.log(
        `[.csc] Sending ${(stickerBuffer.length / 1024).toFixed(1)} KB sticker (crop=${crop}, nobg=${removeBg}) to ${jid}`,
      );
      await sendSafe(jid, { sticker: stickerBuffer }, { quoted: msg });
    });

    await react("✅").catch(() => {});
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .csc failed",
      prefix: "Sticker failed",
      fallback: "Sticker failed. Try a different image or link.",
    });
  }
}

function isDirectImageOrPinterestUrl(rawUrl) {
  if (isPinterestUrl(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    return /\.(jpe?g|png|webp|gif)$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

async function handleSoundStickerCommand(msg, content, menuKey, rawArgs = []) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  let crop;
  let url;
  let durationSec;
  try {
    ({ crop, url, durationSec } = parseSoundStickerArgs(rawArgs));
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .cscs args failed",
      prefix: "Sound sticker failed",
      fallback: "Sound sticker failed. Try a different file or link.",
    });
    return;
  }

  const directVisual = extractStickerMediaNode(content);
  const directAudio = extractAudioMediaNode(content);
  const directTargetMsg = { key: msg.key, message: content };

  const quoted = getQuotedContext(msg, content);
  const unwrappedQuoted = quoted?.quotedMessage ?? null;
  const quotedTargetMsg = quoted?.quotedTargetMsg ?? null;
  const quotedVisual = extractStickerMediaNode(unwrappedQuoted);
  const quotedAudio = extractAudioMediaNode(unwrappedQuoted);

  async function promptForAudio(visualTargetMsg, visualInfo, prefixText = "") {
    if (visualInfo.fileLength > MAX_STICKER_BYTES) {
      throw userError("Media is over the 15 MB sticker limit.");
    }
    await sendSafe(
      jid,
      {
        text: `${prefixText}Send a voice note, audio file, or video with sound.\n_Reply \`cancel\` to stop. Expires in 2 minutes._`,
      },
      { quoted: msg },
    );
    pendingSoundStickers.set(menuKey, {
      awaiting: "audio",
      visualTargetMsg,
      visualInfo,
      crop,
      durationSec,
    });
  }

  async function promptForVisual(audioTargetMsg, audioInfo) {
    if (audioInfo.fileLength > MAX_SOUND_STICKER_AUDIO_BYTES) {
      throw userError("Audio is over the 15 MB sound sticker limit.");
    }
    await sendSafe(
      jid,
      {
        text: "Send an image, GIF, video, or sticker to pair with this audio.\n_Reply `cancel` to stop. Expires in 2 minutes._",
      },
      { quoted: msg },
    );
    pendingSoundStickers.set(menuKey, {
      awaiting: "visual",
      audioTargetMsg,
      audioInfo,
      crop,
      durationSec,
    });
  }

  try {
    if (directVisual && quotedAudio) {
      if (directVisual.fileLength > MAX_STICKER_BYTES) {
        throw userError("Media is over the 15 MB sticker limit.");
      }
      if (quotedAudio.fileLength > MAX_SOUND_STICKER_AUDIO_BYTES) {
        throw userError("Audio is over the 15 MB sound sticker limit.");
      }
      await react("⏳").catch(() => {});
      await withJobSlot(async () => {
        const [visualBuffer, audioBuffer] = await Promise.all([
          downloadMediaCapped(directTargetMsg, MAX_STICKER_BYTES, "Media is over the 15 MB sticker limit."),
          downloadMediaCapped(quotedTargetMsg, MAX_SOUND_STICKER_AUDIO_BYTES, "Audio is over the 15 MB sound sticker limit."),
        ]);
        const result = await createSoundSticker({
          visualBuffer,
          visualMime: directVisual.mime,
          visualIsAnimated: directVisual.isAnimated,
          audioBuffer,
          audioMime: quotedAudio.mime,
          crop,
          maxDurationSec: durationSec,
        });
        console.log(
          `[.cscs] Sending ${(result.stickerBuffer.length / 1024).toFixed(1)} KB sound sticker (${result.audioSeconds}s) to ${jid}`,
        );
        await sendSoundStickerSafe(jid, result, { quoted: msg });
      });
      await react("✅").catch(() => {});
      return;
    }

    const directVideoMatch = Boolean(directVisual && content.videoMessage && !content.videoMessage.gifPlayback);
    const quotedVideoMatch = Boolean(
      !directVisual && !url && quotedVisual && unwrappedQuoted?.videoMessage && !unwrappedQuoted.videoMessage.gifPlayback,
    );
    if (directVideoMatch || quotedVideoMatch) {
      const videoTargetMsg = directVideoMatch ? directTargetMsg : quotedTargetMsg;
      const videoInfo = directVideoMatch ? directVisual : quotedVisual;
      const videoLabel = directVideoMatch ? "video" : "quoted video";

      if (videoInfo.fileLength > MAX_STICKER_BYTES) {
        throw userError("Media is over the 15 MB sticker limit.");
      }
      await react("⏳").catch(() => {});
      let noAudioFallback = false;
      await withJobSlot(async () => {
        const videoBuffer = await downloadMediaCapped(
          videoTargetMsg,
          MAX_STICKER_BYTES,
          "Media is over the 15 MB sticker limit.",
        );
        try {
          const result = await createSoundSticker({
            visualBuffer: videoBuffer,
            visualMime: videoInfo.mime,
            visualIsAnimated: true,
            sameVideoSource: true,
            crop,
            maxDurationSec: durationSec,
          });
          console.log(
            `[.cscs] Sending ${(result.stickerBuffer.length / 1024).toFixed(1)} KB ${videoLabel} sound sticker (${result.audioSeconds}s) to ${jid}`,
          );
          await sendSoundStickerSafe(jid, result, { quoted: msg });
        } catch (err) {
          if (err?.code === "NO_AUDIO") {
            noAudioFallback = true;
            return;
          }
          throw err;
        }
      });
      if (noAudioFallback) {
        await react("🔊").catch(() => {});
        await promptForAudio(videoTargetMsg, videoInfo, "This video has no audio.\n\n");
        return;
      }
      await react("✅").catch(() => {});
      return;
    }

    if (!directVisual && quotedAudio && url) {
      if (quotedAudio.fileLength > MAX_SOUND_STICKER_AUDIO_BYTES) {
        throw userError("Audio is over the 15 MB sound sticker limit.");
      }
      await react("⏳").catch(() => {});
      let vidMedia;
      try {
        await withJobSlot(async () => {
          const audioBuffer = await downloadMediaCapped(
            quotedTargetMsg,
            MAX_SOUND_STICKER_AUDIO_BYTES,
            "Audio is over the 15 MB sound sticker limit.",
          );
          let result;
          if (isDirectImageOrPinterestUrl(url)) {
            try {
              result = await createSoundSticker({
                visualUrl: url,
                audioBuffer,
                audioMime: quotedAudio.mime,
                crop,
                maxDurationSec: durationSec,
              });
            } catch (err) {
              if (!(err?.isUserSafe && /supported image/i.test(err.message))) {
                throw err;
              }
            }
          }
          if (!result) {
            vidMedia = await downloadClipForSoundSticker(url, {
              maxDurationSec: Math.max(10, durationSec + 2),
              audioOnly: false,
            });
            const srcVisual = vidMedia.filePath || vidMedia.slides?.[0];
            if (!srcVisual) {
              throw userError("Could not find an image or video at that link.");
            }
            result = await createSoundSticker({
              visualPath: srcVisual,
              visualMime: vidMedia.filePath ? "video/mp4" : "image/jpeg",
              audioBuffer,
              audioMime: quotedAudio.mime,
              crop,
              maxDurationSec: durationSec,
            });
          }
          console.log(
            `[.cscs] Sending ${(result.stickerBuffer.length / 1024).toFixed(1)} KB URL+audio sound sticker (${result.audioSeconds}s) to ${jid}`,
          );
          await sendSoundStickerSafe(jid, result, { quoted: msg });
        });
      } finally {
        if (vidMedia?.cleanup) await vidMedia.cleanup();
      }
      await react("✅").catch(() => {});
      return;
    }

    if (!directVisual && quotedVisual && url) {
      if (quotedVisual.fileLength > MAX_STICKER_BYTES) {
        throw userError("Media is over the 15 MB sticker limit.");
      }
      await react("⏳").catch(() => {});
      let audioMedia;
      try {
        await withJobSlot(async () => {
          const visualBuffer = await downloadMediaCapped(
            quotedTargetMsg,
            MAX_STICKER_BYTES,
            "Media is over the 15 MB sticker limit.",
          );
          audioMedia = await downloadClipForSoundSticker(url, {
            maxDurationSec: Math.max(10, durationSec + 2),
            audioOnly: true,
          });
          const result = await createSoundSticker({
            visualBuffer,
            visualMime: quotedVisual.mime,
            visualIsAnimated: quotedVisual.isAnimated,
            audioPath: audioMedia.filePath,
            audioMime: "",
            crop,
            maxDurationSec: durationSec,
          });
          console.log(
            `[.cscs] Sending ${(result.stickerBuffer.length / 1024).toFixed(1)} KB visual+URL sound sticker (${result.audioSeconds}s) to ${jid}`,
          );
          await sendSoundStickerSafe(jid, result, { quoted: msg });
        });
      } finally {
        if (audioMedia?.cleanup) await audioMedia.cleanup();
      }
      await react("✅").catch(() => {});
      return;
    }

    if (!directVisual && !quotedVisual && !quotedAudio && url) {
      await react("⏳").catch(() => {});
      let vidMedia;
      try {
        await withJobSlot(async () => {
          vidMedia = await downloadClipForSoundSticker(url, {
            maxDurationSec: Math.max(10, durationSec + 2),
            audioOnly: false,
          });
          let result;
          if (vidMedia.kind === "carousel") {
            if (!vidMedia.slides?.length || !vidMedia.audioPath) {
              throw userError("This post has no audio for a sound sticker.");
            }
            result = await createSoundSticker({
              visualPath: vidMedia.slides[0],
              visualMime: "image/jpeg",
              audioPath: vidMedia.audioPath,
              audioMime: "audio/mpeg",
              crop,
              maxDurationSec: durationSec,
            });
          } else {
            try {
              result = await createSoundSticker({
                visualPath: vidMedia.filePath,
                visualMime: "video/mp4",
                visualIsAnimated: true,
                sameVideoSource: true,
                crop,
                maxDurationSec: durationSec,
              });
            } catch (err) {
              if (err?.code === "NO_AUDIO") {
                throw userError("This video has no audio for a sound sticker.");
              }
              throw err;
            }
          }
          console.log(
            `[.cscs] Sending ${(result.stickerBuffer.length / 1024).toFixed(1)} KB URL sound sticker (${result.audioSeconds}s) to ${jid}`,
          );
          await sendSoundStickerSafe(jid, result, { quoted: msg });
        });
      } finally {
        if (vidMedia?.cleanup) await vidMedia.cleanup();
      }
      await react("✅").catch(() => {});
      return;
    }

    if (directVisual || quotedVisual) {
      const visualTargetMsg = directVisual ? directTargetMsg : quotedTargetMsg;
      const visualInfo = directVisual || quotedVisual;
      await promptForAudio(visualTargetMsg, visualInfo);
      return;
    }

    if (directAudio || quotedAudio) {
      const audioTargetMsg = directAudio ? directTargetMsg : quotedTargetMsg;
      const audioInfo = directAudio || quotedAudio;
      await promptForVisual(audioTargetMsg, audioInfo);
      return;
    }

    await sendSafe(jid, { text: SOUND_STICKER_USAGE }, { quoted: msg }).catch(() => {});
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .cscs failed",
      prefix: "Sound sticker failed",
      fallback: "Sound sticker failed. Try a different file or link.",
    });
  }
}

async function handleSoundStickerPair(msg, entry, { targetMsg, mediaInfo }) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  const visualTargetMsg = entry.awaiting === "audio" ? entry.visualTargetMsg : targetMsg;
  const visualInfo = entry.awaiting === "audio" ? entry.visualInfo : mediaInfo;
  const audioTargetMsg = entry.awaiting === "audio" ? targetMsg : entry.audioTargetMsg;
  const audioInfo = entry.awaiting === "audio" ? mediaInfo : entry.audioInfo;

  await react("⏳").catch(() => {});
  try {
    if (visualInfo.fileLength > MAX_STICKER_BYTES) {
      throw userError("Media is over the 15 MB sticker limit.");
    }
    if (audioInfo.fileLength > MAX_SOUND_STICKER_AUDIO_BYTES) {
      throw userError("Audio is over the 15 MB sound sticker limit.");
    }

    await withJobSlot(async () => {
      const [visualBuffer, audioBuffer] = await Promise.all([
        downloadMediaCapped(visualTargetMsg, MAX_STICKER_BYTES, "Media is over the 15 MB sticker limit."),
        downloadMediaCapped(audioTargetMsg, MAX_SOUND_STICKER_AUDIO_BYTES, "Audio is over the 15 MB sound sticker limit."),
      ]);

      let result;
      try {
        result = await createSoundSticker({
          visualBuffer,
          visualMime: visualInfo.mime,
          visualIsAnimated: visualInfo.isAnimated,
          audioBuffer,
          audioMime: audioInfo.mime,
          crop: entry.crop,
          maxDurationSec: entry.durationSec,
        });
      } catch (err) {
        if (err?.code === "NO_AUDIO") {
          throw userError("That video has no audio track.");
        }
        throw err;
      }

      console.log(
        `[.cscs] Sending ${(result.stickerBuffer.length / 1024).toFixed(1)} KB paired sound sticker (${result.audioSeconds}s) to ${jid}`,
      );
      await sendSoundStickerSafe(jid, result, { quoted: msg });
    });

    await react("✅").catch(() => {});
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .cscs pair failed",
      prefix: "Sound sticker failed",
      fallback: "Sound sticker failed. Try a different file or link.",
    });
  }
}

async function handleStickerToMediaCommand(msg, content, targetFormat) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  const quoted = getQuotedContext(msg, content);
  const stickerNode = quoted?.quotedMessage?.stickerMessage;

  if (!stickerNode) {
    await sendSafe(jid, { text: STICKER_TO_MEDIA_USAGE }, { quoted: msg }).catch(() => {});
    return;
  }

  await react("⏳").catch(() => {});
  let media;
  try {
    if (Number(stickerNode.fileLength || 0) > MAX_STICKER_CONVERT_BYTES) {
      throw userError("Sticker is over the 2 MB conversion limit.");
    }

    const targetMsg = quoted.quotedTargetMsg;

    await withJobSlot(async () => {
      const stickerBuffer = await downloadMediaCapped(
        targetMsg,
        MAX_STICKER_CONVERT_BYTES,
        "Sticker is over the 2 MB conversion limit.",
      );

      media = await convertStickerToMedia(stickerBuffer, targetFormat);

      if (targetFormat === "img") {
        await sendSafe(
          jid,
          { image: { url: media.filePath }, caption: "Sticker to PNG" },
          { quoted: msg },
        );
      } else if (targetFormat === "vid") {
        await sendSafe(
          jid,
          {
            video: { url: media.filePath },
            mimetype: "video/mp4",
            caption: "Sticker to MP4",
          },
          { quoted: msg },
        );
      } else {
        await sendSafe(
          jid,
          {
            video: { url: media.filePath },
            mimetype: "video/mp4",
            gifPlayback: true,
            caption: "Sticker to GIF",
          },
          { quoted: msg },
        );
      }
    });

    await react("✅").catch(() => {});
  } catch (err) {
    await replyError(msg, err, {
      logLabel: `Command .c${targetFormat} failed`,
      prefix: "Conversion failed",
      fallback: "Conversion failed. Try again.",
    });
  } finally {
    if (media?.cleanup) await media.cleanup();
  }
}

async function handleStatusCommand(msg, url) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  await react("⏳").catch(() => {});
  let media;
  try {
    await withJobSlot(async () => {
      media = await downloadAndOptimizeForStatus(url);
      console.log(`[.cs] Sending ${media.parts.length} Status HD part(s) to ${jid}`);

      for (const part of media.parts) {
        const caption =
          part.totalParts === 1
            ? "Status HD"
            : `Status HD, part ${part.partNumber}/${part.totalParts}`;

        await sendSafe(
          jid,
          {
            video: { url: part.filePath },
            mimetype: "video/mp4",
            caption,
          },
          { quoted: msg },
        );
      }
    });

    await react("✅").catch(() => {});
  } catch (err) {
    await replyError(msg, err, {
      logLabel: `Command .cs failed for ${safeLogUrl(url)}`,
      prefix: "Download failed",
      fallback: "Download failed. Check the link and try again.",
    });
  } finally {
    if (media?.cleanup) await media.cleanup();
  }
}

async function handlePdfToPngCommand(msg, content, rawArgs) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  let parsed;
  try {
    parsed = parsePdfArgs(rawArgs);
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .cpng args failed",
      prefix: "PDF conversion failed",
      fallback: "PDF conversion failed. Try again.",
    });
    return;
  }

  let targetMsg = null;
  let docInfo = extractPdfDocumentNode(content);
  if (docInfo) {
    targetMsg = { key: msg.key, message: content };
  }

  if (!targetMsg) {
    const quoted = getQuotedContext(msg, content);
    if (quoted) {
      const quotedDoc = extractPdfDocumentNode(quoted.quotedMessage);
      if (quotedDoc) {
        docInfo = quotedDoc;
        targetMsg = quoted.quotedTargetMsg;
      }
    }
  }

  if (!targetMsg && !parsed.url) {
    await sendSafe(jid, { text: PDF_USAGE }, { quoted: msg }).catch(() => {});
    return;
  }

  if (docInfo && !docInfo.isPdf && !parsed.url) {
    await react("❌").catch(() => {});
    await sendSafe(
      jid,
      {
        text: formatUserError(
          userError("Only PDF files are supported."),
          "PDF conversion failed",
          "PDF conversion failed. Try again.",
        ),
      },
      { quoted: msg },
    ).catch(() => {});
    return;
  }

  const useDocumentMsg = docInfo?.isPdf ? targetMsg : null;

  await react("⏳").catch(() => {});
  let result;
  try {
    if (useDocumentMsg && docInfo.fileLength > MAX_PDF_BYTES) {
      throw userError("PDF is over the 20 MB limit.");
    }

    await withJobSlot(async () => {
      if (useDocumentMsg) {
        const pdfBuffer = await downloadMediaCapped(
          useDocumentMsg,
          MAX_PDF_BYTES,
          "PDF is over the 20 MB limit.",
        );
        result = await convertPdfToPngs({
          buffer: pdfBuffer,
          fileName: docInfo.fileName,
          pageRange: parsed.pageRange,
        });
      } else {
        result = await convertPdfToPngs({
          url: parsed.url,
          pageRange: parsed.pageRange,
        });
      }

      console.log(
        `[.cpng] Sending ${result.pages.length} PNG page(s) (${parsed.asImage ? "image" : "document"}) to ${jid}`,
      );

      for (let i = 0; i < result.pages.length; i++) {
        const page = result.pages[i];
        let caption = `Page ${page.pageNumber}/${result.totalPages}`;
        if (i === 0 && result.truncated) {
          const nextEnd = Math.min(result.totalPages, result.endPage + 10);
          caption = `Page ${page.pageNumber}/${result.totalPages} (first ${result.pages.length} of ${result.totalPages}; send \`.cpng ${result.endPage + 1}-${nextEnd}\` for more)`;
        }

        const payload = parsed.asImage
          ? { image: { url: page.filePath }, caption }
          : {
              document: { url: page.filePath },
              mimetype: "image/png",
              fileName: page.fileName,
              caption,
            };

        await sendSafe(jid, payload, { quoted: msg });
        if (i < result.pages.length - 1) {
          await new Promise((r) => setTimeout(r, 350));
        }
      }
    });

    await react("✅").catch(() => {});
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .cpng failed",
      prefix: "PDF conversion failed",
      fallback: "PDF conversion failed. Try again.",
    });
  } finally {
    if (result?.cleanup) await result.cleanup();
  }
}

function appendItemToPdfSession(session, item) {
  if (item.kind === "gif") {
    return {
      ok: false,
      error: "Animated GIFs are not supported. Send static JPG, PNG, WebP, or PDF files.",
    };
  }
  if (session.items.length >= MAX_CPDF_FILES) {
    return {
      ok: false,
      error: `Maximum ${MAX_CPDF_FILES} files per PDF. Reply \`done\` to build or \`cancel\`.`,
    };
  }
  if (item.fileLength > MAX_PDF_BYTES) {
    return { ok: false, error: "File is over the 20 MB limit." };
  }
  if (
    item.fileLength > 0 &&
    session.totalDeclaredBytes + item.fileLength > MAX_CPDF_INPUT_TOTAL_BYTES
  ) {
    return {
      ok: false,
      error: "Total file size exceeds the 50 MB limit. Reply `done` to build or `undo`.",
    };
  }

  session.items.push(item);
  session.totalDeclaredBytes += Math.max(0, item.fileLength || 0);
  return { ok: true, count: session.items.length };
}

function formatPdfSessionStatus(session) {
  if (session.items.length === 0) {
    return "No files added yet. Send images or PDFs, or reply `cancel`.";
  }
  let images = 0;
  let pdfs = 0;
  for (const item of session.items) {
    if (item.kind === "pdf") pdfs += 1;
    else images += 1;
  }
  const parts = [];
  if (images > 0) parts.push(`${images} image${images === 1 ? "" : "s"}`);
  if (pdfs > 0) parts.push(`${pdfs} PDF${pdfs === 1 ? "" : "s"}`);
  const total = session.items.length;
  return (
    `Queued ${total} file${total === 1 ? "" : "s"} (${parts.join(", ")}, ${session.layout} layout).\n` +
    `Send more images or PDFs, or reply \`done\` to build, \`undo\`, or \`cancel\`.`
  );
}

async function handlePdfSessionUndo(msg, menuKey, session) {
  const jid = msg.key.remoteJid;
  if (session.items.length === 0) {
    pendingPdfSessions.set(menuKey, session);
    await sendSafe(jid, { text: "No files to remove. Send images or PDFs, or reply `cancel`." }, { quoted: msg });
    return;
  }
  const removed = session.items.pop();
  session.totalDeclaredBytes = Math.max(0, session.totalDeclaredBytes - Math.max(0, removed?.fileLength || 0));
  pendingPdfSessions.set(menuKey, session);
  const remaining = session.items.length;
  await sendSafe(
    jid,
    {
      text: `Removed last file (${remaining} remaining). Reply \`done\` to build or \`cancel\`.`,
    },
    { quoted: msg },
  );
}

async function triggerPdfBuild(msg, menuKey, senderJid, session, { layout = null, customName = "" } = {}) {
  const jid = msg.key.remoteJid;
  if (session.items.length === 0) {
    pendingPdfSessions.set(menuKey, session);
    await sendSafe(jid, { text: "No files added yet. Send images or PDFs, or reply `cancel`." }, { quoted: msg });
    return;
  }
  if (session.items.length === 1 && session.items[0]?.kind === "pdf") {
    pendingPdfSessions.set(menuKey, session);
    await sendSafe(
      jid,
      { text: "Add at least 1 more PDF or image to merge, or reply `cancel`." },
      { quoted: msg },
    );
    return;
  }

  const { limited, shouldWarn } = checkJobRateLimit(senderJid);
  if (limited) {
    pendingPdfSessions.set(menuKey, session);
    if (shouldWarn) {
      await sendSafe(
        jid,
        { text: "Wait a few seconds before sending another request." },
        { quoted: msg },
      );
    }
    return;
  }

  pendingPdfSessions.delete(menuKey);
  return executePdfBuildJob(msg, session, {
    layout: layout || session.layout,
    customName: customName || session.customName,
  });
}

async function handlePdfBuildCommand(msg, content, menuKey, senderJid, rawArgs = []) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  let parsed;
  try {
    parsed = parsePdfBuildArgs(rawArgs);
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .cpdf args failed",
      prefix: "PDF failed",
      fallback: "Send images or PDF files after `.cpdf`.",
    });
    return;
  }

  const existing = pendingPdfSessions.get(menuKey);
  if (parsed.action === "cancel") {
    if (!existing) {
      await sendSafe(jid, { text: "No active PDF session. Send `.cpdf` to start." }, { quoted: msg }).catch(() => {});
      return;
    }
    pendingPdfSessions.delete(menuKey);
    await sendSafe(jid, { text: "PDF session cancelled." }, { quoted: msg }).catch(() => {});
    return;
  }

  if (parsed.action === "undo") {
    if (!existing) {
      await sendSafe(jid, { text: "No active PDF session. Send `.cpdf` to start." }, { quoted: msg }).catch(() => {});
      return;
    }
    return handlePdfSessionUndo(msg, menuKey, existing);
  }

  if (parsed.action === "status") {
    if (!existing) {
      await sendSafe(jid, { text: "No active PDF session. Send `.cpdf` to start." }, { quoted: msg }).catch(() => {});
      return;
    }
    pendingPdfSessions.set(menuKey, existing);
    await sendSafe(jid, { text: formatPdfSessionStatus(existing) }, { quoted: msg }).catch(() => {});
    return;
  }

  let targetMsg = null;
  let mediaInfo = extractPdfBuildInputNode(content);
  if (mediaInfo) {
    targetMsg = { key: msg.key, message: content };
  }
  if (!targetMsg) {
    const quoted = getQuotedContext(msg, content);
    if (quoted) {
      const quotedInfo = extractPdfBuildInputNode(quoted.quotedMessage);
      if (quotedInfo) {
        mediaInfo = quotedInfo;
        targetMsg = quoted.quotedTargetMsg;
      }
    }
  }

  if (parsed.action === "done") {
    if (!existing) {
      await sendSafe(jid, { text: "No active PDF session. Send `.cpdf` to start." }, { quoted: msg }).catch(() => {});
      return;
    }
    if (targetMsg) {
      const added = appendItemToPdfSession(existing, { ...mediaInfo, targetMsg });
      if (!added.ok) {
        await react("❌").catch(() => {});
        await sendSafe(jid, { text: `PDF failed: ${added.error}` }, { quoted: msg }).catch(() => {});
        return;
      }
      pendingPdfSessions.set(menuKey, existing);
    }
    return triggerPdfBuild(msg, menuKey, senderJid, existing, {
      layout: parsed.layout,
      customName: parsed.customName,
    });
  }

  if (mediaInfo?.kind === "gif") {
    await react("❌").catch(() => {});
    await sendSafe(
      jid,
      { text: "PDF failed: Animated GIFs are not supported. Send static JPG, PNG, WebP, or PDF files." },
      { quoted: msg },
    ).catch(() => {});
    return;
  }

  if (existing) {
    if (parsed.layout) existing.layout = parsed.layout;
    if (parsed.customName) existing.customName = parsed.customName;

    if (targetMsg) {
      const added = appendItemToPdfSession(existing, { ...mediaInfo, targetMsg });
      if (!added.ok) {
        await react("❌").catch(() => {});
        await sendSafe(jid, { text: `PDF failed: ${added.error}` }, { quoted: msg }).catch(() => {});
        return;
      }
      pendingPdfSessions.set(menuKey, existing);
      await react("✅").catch(() => {});
      return;
    }

    pendingPdfSessions.set(menuKey, existing);
    await sendSafe(jid, { text: formatPdfSessionStatus(existing) }, { quoted: msg }).catch(() => {});
    return;
  }

  const session = {
    items: [],
    totalDeclaredBytes: 0,
    layout: parsed.layout || "a4",
    customName: parsed.customName || "",
  };

  if (targetMsg) {
    const added = appendItemToPdfSession(session, { ...mediaInfo, targetMsg });
    if (!added.ok) {
      await react("❌").catch(() => {});
      await sendSafe(jid, { text: `PDF failed: ${added.error}` }, { quoted: msg }).catch(() => {});
      return;
    }
  }

  // Register synchronously before awaiting sendSafe so multi-select gallery sends auto-collect photos 2..N.
  pendingPdfSessions.set(menuKey, session);
  const initialCount = session.items.length;

  const promptText =
    initialCount > 0
      ? "PDF session started (1 file). Send more images or PDFs, or reply `done` to build.\n_Reply `undo` or `cancel` anytime. Expires in 3 minutes._"
      : "PDF session started. Send images or PDFs in order.\nReply `done [fit] [name]` to build, `undo`, or `cancel`.\n_Expires in 3 minutes after last file._";

  try {
    await sendSafe(jid, { text: promptText }, { quoted: msg });
  } catch (err) {
    if (pendingPdfSessions.get(menuKey) === session && session.items.length <= initialCount) {
      pendingPdfSessions.delete(menuKey);
    }
    throw err;
  }
}

async function executePdfBuildJob(msg, session, { layout, customName }) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  await react("⏳").catch(() => {});
  let result;
  let earlyCleanup = null;
  try {
    await withPdfBuildSlot(() =>
      withJobSlot(async () => {
        await withJobDir("cpdf", async (jobDir, cleanup) => {
          earlyCleanup = cleanup;
          let totalBytesDownloaded = 0;
          const downloadedItems = [];

          for (let i = 0; i < session.items.length; i++) {
            const item = session.items[i];
            const remaining = Math.min(MAX_PDF_BYTES, MAX_CPDF_INPUT_TOTAL_BYTES - totalBytesDownloaded);
            if (remaining <= 0) {
              throw userError("Total file size exceeds the 50 MB limit.");
            }

            const sizeMsg =
              remaining < MAX_PDF_BYTES
                ? "Total file size exceeds the 50 MB limit."
                : "File is over the 20 MB limit.";
            const itemPath = path.join(jobDir, `item_${i}.bin`);
            const bytes = await downloadMediaToFileCapped(item.targetMsg, itemPath, remaining, sizeMsg);
            totalBytesDownloaded += bytes;
            downloadedItems.push({
              kind: item.kind,
              filePath: itemPath,
              fileName: item.fileName || "",
            });
          }

          result = await buildMergedPdf({
            items: downloadedItems,
            layout,
            customName,
            existingJobDir: jobDir,
            existingCleanup: cleanup,
          });
          earlyCleanup = null;
        });

        const caption = buildPdfSummaryCaption(result);
        console.log(
          `[.cpdf] Sending ${result.fileName} (${result.pageCount}p, ${(result.bytes / 1024).toFixed(1)} KB) to ${jid}`,
        );
        await sendSafe(
          jid,
          {
            document: { url: result.filePath },
            mimetype: "application/pdf",
            fileName: result.fileName,
            caption,
          },
          { quoted: msg },
        );
      }),
    );

    await react("✅").catch(() => {});
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .cpdf failed",
      prefix: "PDF failed",
      fallback: "PDF build failed. Check your files and try again.",
    });
  } finally {
    if (result?.cleanup) {
      await result.cleanup();
    } else if (earlyCleanup) {
      await earlyCleanup().catch(() => {});
    }
  }
}

async function handleClipCommand(msg, content, menuKey, rawArgs = []) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  let parsed;
  try {
    parsed = parseClipArgs(rawArgs);
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .cclip args failed",
      prefix: "Clip failed",
      fallback: "Invalid time range. Examples: `0:10-0:30`, `0:10 +20s`, or `0:10-`.",
    });
    return;
  }

  let targetMsg = null;
  let videoInfo = extractClipVideoNode(content);
  if (videoInfo) {
    targetMsg = { key: msg.key, message: content };
  }

  if (!targetMsg) {
    const quoted = getQuotedContext(msg, content);
    if (quoted) {
      const quotedInfo = extractClipVideoNode(quoted.quotedMessage);
      if (quotedInfo) {
        videoInfo = quotedInfo;
        targetMsg = quoted.quotedTargetMsg;
      }
    }
  }

  if (videoInfo?.kind === "gif") {
    await react("❌").catch(() => {});
    await sendSafe(
      jid,
      { text: "Clip failed: GIFs cannot be clipped. Send a regular video or link." },
      { quoted: msg },
    ).catch(() => {});
    return;
  }

  if (!targetMsg && !parsed.url) {
    await sendSafe(jid, { text: CLIP_USAGE }, { quoted: msg }).catch(() => {});
    return;
  }

  if (!parsed.hasRange) {
    try {
      if (targetMsg) {
        if (videoInfo.fileLength > MAX_CLIP_INPUT_BYTES) {
          throw userError("Video is over the 50 MB clip limit.");
        }
        await sendSafe(
          jid,
          {
            text:
              `*Video*${formatDuration(videoInfo.seconds)}\n\n` +
              `Reply with a time range (e.g. \`0:10-0:30\`, \`0:10 +20s\`, or \`0:10-\`).\n` +
              `_Reply \`cancel\` to stop. Expires in 2 minutes._`,
          },
          { quoted: msg },
        );
        pendingClips.set(menuKey, {
          source: "media",
          targetMsg,
          mediaInfo: videoInfo,
        });
        return;
      }

      await react("🔍").catch(() => {});
      const info = await withJobSlot(() => probeMediaInfo(parsed.url));
      if (info.isCarousel) {
        throw userError("Only video links can be clipped.");
      }
      await sendSafe(
        jid,
        {
          text:
            `*${info.title}*${formatDuration(info.duration)}\n\n` +
            `Reply with a time range (e.g. \`0:10-0:30\`, \`0:10 +20s\`, or \`0:10-\`).\n` +
            `_Reply \`cancel\` to stop. Expires in 2 minutes._`,
        },
        { quoted: msg },
      );
      pendingClips.set(menuKey, {
        source: "url",
        url: parsed.url,
      });
      return;
    } catch (err) {
      await replyError(msg, err, {
        logLabel: "Command .cclip prompt failed",
        prefix: "Clip failed",
        fallback: "Clip failed. Check the video or link and try again.",
      });
      return;
    }
  }

  const sourceSpec = targetMsg
    ? { source: "media", targetMsg, mediaInfo: videoInfo }
    : { source: "url", url: parsed.url };

  return executeClipJob(msg, sourceSpec, parsed);
}

async function executeClipJob(msg, sourceSpec, range) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  await react("⏳").catch(() => {});
  let media;
  let earlyCleanup = null;
  try {
    await withJobSlot(async () => {
      if (sourceSpec.source === "media") {
        if (sourceSpec.mediaInfo.fileLength > MAX_CLIP_INPUT_BYTES) {
          throw userError("Video is over the 50 MB clip limit.");
        }
        await withJobDir("clip", async (jobDir, cleanup) => {
          earlyCleanup = cleanup;
          const rawPath = path.join(jobDir, `input${sourceSpec.mediaInfo.ext || ".mp4"}`);
          await downloadMediaToFileCapped(
            sourceSpec.targetMsg,
            rawPath,
            MAX_CLIP_INPUT_BYTES,
            "Video is over the 50 MB clip limit.",
          );
          media = await clipLocalVideo(rawPath, range, {
            existingJobDir: jobDir,
            existingCleanup: cleanup,
          });
          earlyCleanup = null;
        });
      } else {
        media = await downloadAndClipUrl(sourceSpec.url, range);
      }

      const asDocument = media.sizeInMB > INLINE_LIMIT_MB;
      const caption = buildClipCaption({
        startSec: media.startSec,
        endSec: media.endSec,
        cappedAtMax: media.cappedAtMax,
        asDocument,
      });

      console.log(
        `[.cclip] Sending ${media.sizeInMB.toFixed(1)} MB clip (${caption}) to ${jid}`,
      );
      const payload = asDocument
        ? {
            document: { url: media.filePath },
            mimetype: "video/mp4",
            fileName: "clip.mp4",
            caption,
          }
        : {
            video: { url: media.filePath },
            mimetype: "video/mp4",
            caption,
          };
      await sendSafe(jid, payload, { quoted: msg });
    });

    await react("✅").catch(() => {});
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .cclip failed",
      prefix: "Clip failed",
      fallback: "Clip failed. Check the video or link and try again.",
    });
  } finally {
    if (media?.cleanup) {
      await media.cleanup();
    } else if (earlyCleanup) {
      await earlyCleanup().catch(() => {});
    }
  }
}

async function handleResizeCustomPrompt(msg, menuKey, entry, asImage) {
  const jid = msg.key.remoteJid;
  await sendSafe(
    jid,
    {
      text: "Reply with a percentage from 5% to 99% (for example `60%`).\n_Reply `cancel` to stop. Expires in 2 minutes._",
    },
    { quoted: msg },
  );
  pendingResizes.set(menuKey, {
    ...entry,
    asImage: entry.asImage || asImage,
    awaitingCustom: true,
  });
}

async function handleResizeCommand(msg, content, menuKey, rawArgs = []) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  let parsed;
  try {
    parsed = parseResizeArgs(rawArgs);
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .crs args failed",
      prefix: "Resize failed",
      fallback: "Invalid option. Use a percentage from 5% to 99%, optional `img`, and an optional link.",
    });
    return;
  }

  let targetMsg = null;
  let mediaInfo = extractResizeImageNode(content);
  if (mediaInfo) {
    targetMsg = { key: msg.key, message: content };
  }

  if (!targetMsg) {
    const quoted = getQuotedContext(msg, content);
    if (quoted) {
      const quotedInfo = extractResizeImageNode(quoted.quotedMessage);
      if (quotedInfo) {
        mediaInfo = quotedInfo;
        targetMsg = quoted.quotedTargetMsg;
      }
    }
  }

  if (mediaInfo?.kind === "gif") {
    await react("❌").catch(() => {});
    await sendSafe(
      jid,
      { text: "Resize failed: Animated images and GIFs cannot be resized. Send a static JPG, PNG, or WebP." },
      { quoted: msg },
    ).catch(() => {});
    return;
  }

  if (!targetMsg && !parsed.url) {
    await sendSafe(jid, { text: RESIZE_USAGE }, { quoted: msg }).catch(() => {});
    return;
  }

  if (parsed.percent !== null) {
    const sourceSpec = targetMsg
      ? { source: "media", targetMsg, mediaInfo }
      : { source: "url", url: parsed.url, fileName: "" };
    return executeResizeJob(msg, sourceSpec, parsed.percent, parsed.asImage);
  }

  try {
    if (targetMsg) {
      if (mediaInfo.fileLength > MAX_RESIZE_BYTES) {
        throw userError("Image is over the 20 MB resize limit.");
      }

      const fastMime = (mediaInfo.mime || "").split(";")[0].trim().toLowerCase();
      let meta;
      if (
        mediaInfo.width > 0 &&
        mediaInfo.height > 0 &&
        mediaInfo.fileLength > 0 &&
        mediaInfo.width <= 8192 &&
        mediaInfo.height <= 8192 &&
        mediaInfo.width * mediaInfo.height <= 33_554_432 &&
        fastMime !== "image/webp"
      ) {
        meta = {
          width: mediaInfo.width,
          height: mediaInfo.height,
          bytes: mediaInfo.fileLength,
          format: fastMime === "image/png" ? "png" : "jpeg",
        };
      } else {
        await react("🔍").catch(() => {});
        meta = await withJobSlot(async () => {
          const mediaBuffer = await downloadMediaCapped(
            targetMsg,
            MAX_RESIZE_BYTES,
            "Image is over the 20 MB resize limit.",
          );
          return probeImageForResize({
            buffer: mediaBuffer,
            mime: mediaInfo.mime,
            fileName: mediaInfo.fileName,
          });
        });
      }

      await sendSafe(jid, { text: buildResizeMenuText(meta) }, { quoted: msg });
      pendingResizes.set(menuKey, {
        source: "media",
        targetMsg,
        mediaInfo,
        asImage: parsed.asImage,
        awaitingCustom: false,
      });
      return;
    }

    await react("🔍").catch(() => {});
    const meta = await withJobSlot(() => probeImageForResize({ url: parsed.url }));
    await sendSafe(jid, { text: buildResizeMenuText(meta) }, { quoted: msg });
    pendingResizes.set(menuKey, {
      source: "url",
      url: meta.resolvedUrl || parsed.url,
      fileName: meta.fileName || "",
      asImage: parsed.asImage,
      awaitingCustom: false,
    });
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .crs prompt failed",
      prefix: "Resize failed",
      fallback: "Resize failed. Try a different image or link.",
    });
  }
}

async function executeResizeJob(msg, sourceSpec, percent, asImage) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  await react("⏳").catch(() => {});
  let result;
  try {
    await withJobSlot(async () => {
      if (sourceSpec.source === "media") {
        if (sourceSpec.mediaInfo.fileLength > MAX_RESIZE_BYTES) {
          throw userError("Image is over the 20 MB resize limit.");
        }
        const mediaBuffer = await downloadMediaCapped(
          sourceSpec.targetMsg,
          MAX_RESIZE_BYTES,
          "Image is over the 20 MB resize limit.",
        );
        result = await resizeImage({
          buffer: mediaBuffer,
          mime: sourceSpec.mediaInfo.mime,
          fileName: sourceSpec.mediaInfo.fileName,
          percent,
        });
      } else {
        result = await resizeImage({
          url: sourceSpec.url,
          fileName: sourceSpec.fileName,
          percent,
        });
      }

      const caption = buildResizeCaption(result);
      console.log(`[.crs] Sending ${caption} (${asImage ? "image" : "document"}) to ${jid}`);
      const payload = asImage
        ? { image: { url: result.filePath }, caption }
        : {
            document: { url: result.filePath },
            mimetype: result.mime,
            fileName: result.fileName,
            caption,
          };
      await sendSafe(jid, payload, { quoted: msg });
    });

    await react("✅").catch(() => {});
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .crs failed",
      prefix: "Resize failed",
      fallback: "Resize failed. Try a different image or link.",
    });
  } finally {
    if (result?.cleanup) await result.cleanup();
  }
}

async function handleCompressCustomPrompt(msg, menuKey, entry, asInline) {
  const jid = msg.key.remoteJid;
  const isVideo = entry.mediaInfo.kind === "video";
  const promptMsg = isVideo
    ? "Reply with a target size from 500 KB to 48 MB (for example `8mb` or `2.5mb`).\n_Reply `cancel` to stop. Expires in 2 minutes._"
    : "Reply with a target size from 20 KB to 15 MB (for example `350kb` or `1.5mb`).\n_Reply `cancel` to stop. Expires in 2 minutes._";

  await sendSafe(jid, { text: promptMsg }, { quoted: msg });
  pendingCompresses.set(menuKey, {
    ...entry,
    asInline: entry.asInline || asInline,
    awaitingCustom: true,
  });
}

async function handleCompressCommand(msg, content, menuKey, rawArgs = []) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

  let parsed;
  try {
    parsed = parseCompressArgs(rawArgs);
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .ccomp args failed",
      prefix: "Compression failed",
      fallback: "Use a target size like `500kb` or `10mb`, and optional `img` or `vid`.",
    });
    return;
  }

  let targetMsg = null;
  let mediaInfo = extractCompressMediaNode(content);
  if (mediaInfo) {
    targetMsg = { key: msg.key, message: content };
  }

  if (!targetMsg) {
    const quoted = getQuotedContext(msg, content);
    if (quoted) {
      const quotedInfo = extractCompressMediaNode(quoted.quotedMessage);
      if (quotedInfo) {
        mediaInfo = quotedInfo;
        targetMsg = quoted.quotedTargetMsg;
      }
    }
  }

  if (mediaInfo?.kind === "gif") {
    await react("❌").catch(() => {});
    await sendSafe(
      jid,
      { text: "Compression failed: Animated GIFs are not supported. Send a static image or regular video." },
      { quoted: msg },
    ).catch(() => {});
    return;
  }

  if (!targetMsg) {
    await sendSafe(jid, { text: COMPRESS_USAGE }, { quoted: msg }).catch(() => {});
    return;
  }

  try {
    const isVideo = mediaInfo.kind === "video";
    const maxInput = isVideo ? MAX_COMPRESS_VIDEO_BYTES : MAX_COMPRESS_IMAGE_BYTES;
    const maxLabel = isVideo ? "50 MB" : "20 MB";
    if (mediaInfo.fileLength > maxInput) {
      throw userError(`${isVideo ? "Video" : "Image"} is over the ${maxLabel} limit.`);
    }
    if (isVideo && mediaInfo.seconds > MAX_COMPRESS_VIDEO_DURATION_SEC) {
      throw userError("Video is over the 10-minute limit. Trim it first with `.cclip`.");
    }

    if (parsed.targetBytes !== null) {
      return executeCompressJob(
        msg,
        { targetMsg, mediaInfo },
        parsed.targetBytes,
        parsed.asInline,
      );
    }

    const minTarget = isVideo ? MIN_VIDEO_TARGET_BYTES : MIN_IMAGE_TARGET_BYTES;
    const fastMime = (mediaInfo.mime || "").split(";")[0].trim().toLowerCase();
    const canFastMenu = mediaInfo.fileLength > 0 && (isVideo || fastMime !== "image/webp");

    let meta;
    if (canFastMenu) {
      if (mediaInfo.fileLength <= minTarget) {
        throw userError(
          `${isVideo ? "Video" : "Image"} is already ${formatByteSize(mediaInfo.fileLength)} (under minimum ${formatByteSize(minTarget)}).`,
        );
      }
      if (
        !isVideo &&
        (mediaInfo.width > 8192 ||
          mediaInfo.height > 8192 ||
          mediaInfo.width * mediaInfo.height > 33_554_432)
      ) {
        throw userError("Image is too large (max 8192px or 32 MP).");
      }
      meta = {
        mediaKind: mediaInfo.kind,
        origBytes: mediaInfo.fileLength,
        width: mediaInfo.width || 0,
        height: mediaInfo.height || 0,
        durationSec: mediaInfo.seconds || 0,
      };
    } else {
      await react("🔍").catch(() => {});
      meta = await withJobSlot(() =>
        withJobDir("compress_probe", async (jobDir, cleanup) => {
          try {
            const ext = isVideo
              ? mediaInfo.ext || ".mp4"
              : path.extname(mediaInfo.fileName || "") || ".img";
            const probePath = path.join(jobDir, `probe${ext}`);
            await downloadMediaToFileCapped(
              targetMsg,
              probePath,
              maxInput,
              `${isVideo ? "Video" : "Image"} is over the ${maxLabel} limit.`,
            );
            if (isVideo) {
              const p = await probeVideoForCompress(probePath);
              if (p.bytes <= minTarget) {
                throw userError(
                  `Video is already ${formatByteSize(p.bytes)} (under minimum ${formatByteSize(minTarget)}).`,
                );
              }
              return { mediaKind: "video", origBytes: p.bytes, durationSec: p.durationSec };
            }
            const p = await probeStaticImage(probePath, mediaInfo.mime);
            if (p.bytes <= minTarget) {
              throw userError(
                `Image is already ${formatByteSize(p.bytes)} (under minimum ${formatByteSize(minTarget)}).`,
              );
            }
            return { mediaKind: "image", origBytes: p.bytes, width: p.width, height: p.height };
          } finally {
            await cleanup().catch(() => {});
          }
        }),
      );
    }

    const presets = selectCompressPresets(meta.mediaKind, meta.origBytes);
    await sendSafe(jid, { text: buildCompressMenuText({ ...meta, presets }) }, { quoted: msg });
    pendingCompresses.set(menuKey, {
      targetMsg,
      mediaInfo,
      presets,
      asInline: parsed.asInline,
      awaitingCustom: false,
    });
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .ccomp prompt failed",
      prefix: "Compression failed",
      fallback: "Compression failed. Try a different image or video.",
    });
  }
}

async function executeCompressJob(msg, entry, targetBytes, asInline) {
  const jid = msg.key.remoteJid;
  const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });
  const isVideo = entry.mediaInfo.kind === "video";

  try {
    if (isVideo) {
      if (targetBytes < MIN_VIDEO_TARGET_BYTES || targetBytes > MAX_VIDEO_TARGET_BYTES) {
        throw userError("Video target size must be between 500 KB and 48 MB.");
      }
      if (entry.mediaInfo.fileLength > MAX_COMPRESS_VIDEO_BYTES) {
        throw userError("Video is over the 50 MB limit.");
      }
      if (entry.mediaInfo.seconds > MAX_COMPRESS_VIDEO_DURATION_SEC) {
        throw userError("Video is over the 10-minute limit. Trim it first with `.cclip`.");
      }
    } else {
      if (targetBytes < MIN_IMAGE_TARGET_BYTES || targetBytes > MAX_IMAGE_TARGET_BYTES) {
        throw userError("Image target size must be between 20 KB and 15 MB.");
      }
      if (entry.mediaInfo.fileLength > MAX_COMPRESS_IMAGE_BYTES) {
        throw userError("Image is over the 20 MB limit.");
      }
    }

    if (entry.mediaInfo.fileLength > 0 && entry.mediaInfo.fileLength <= targetBytes) {
      throw userError(
        `${isVideo ? "Video" : "Image"} is already ${formatByteSize(entry.mediaInfo.fileLength)} (under your ${formatByteSize(targetBytes)} target).`,
        { code: "ALREADY_UNDER_TARGET" },
      );
    }
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .ccomp pre-check failed",
      prefix: "Compression failed",
      fallback: "Compression failed. Check the target size and try again.",
    });
    return;
  }

  await react("⏳").catch(() => {});
  let result;
  let earlyCleanup = null;
  try {
    await withJobSlot(async () => {
      await withJobDir("compress", async (jobDir, cleanup) => {
        earlyCleanup = cleanup;
        const maxInput = isVideo ? MAX_COMPRESS_VIDEO_BYTES : MAX_COMPRESS_IMAGE_BYTES;
        const limitMsg = isVideo ? "Video is over the 50 MB limit." : "Image is over the 20 MB limit.";
        const ext = isVideo
          ? entry.mediaInfo.ext || ".mp4"
          : path.extname(entry.mediaInfo.fileName || "") || ".img";
        const inputPath = path.join(jobDir, `input${ext}`);
        await downloadMediaToFileCapped(entry.targetMsg, inputPath, maxInput, limitMsg);

        if (isVideo) {
          result = await compressVideoToTarget({
            filePath: inputPath,
            fileName: entry.mediaInfo.fileName || "",
            targetBytes,
            existingJobDir: jobDir,
            existingCleanup: cleanup,
          });
        } else {
          result = await compressImageToTarget({
            filePath: inputPath,
            mime: entry.mediaInfo.mime,
            fileName: entry.mediaInfo.fileName || "",
            targetBytes,
            existingJobDir: jobDir,
            existingCleanup: cleanup,
          });
        }
        earlyCleanup = null;
      });

      const caption = buildCompressCaption({ mediaKind: entry.mediaInfo.kind, ...result });
      console.log(`[.ccomp] Sending ${caption} (${asInline ? "inline" : "document"}) to ${jid}`);
      const payload = asInline
        ? isVideo
          ? { video: { url: result.filePath }, mimetype: "video/mp4", caption }
          : { image: { url: result.filePath }, caption }
        : {
            document: { url: result.filePath },
            mimetype: result.mime,
            fileName: result.fileName,
            caption,
          };
      await sendSafe(jid, payload, { quoted: msg });
    });

    await react("✅").catch(() => {});
  } catch (err) {
    await replyError(msg, err, {
      logLabel: "Command .ccomp failed",
      prefix: "Compression failed",
      fallback: "Compression failed. Try a different image or video.",
    });
  } finally {
    if (result?.cleanup) {
      await result.cleanup();
    } else if (earlyCleanup) {
      await earlyCleanup().catch(() => {});
    }
  }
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
