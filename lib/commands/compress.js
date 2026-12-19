import path from "node:path";
import {
  buildCompressCaption,
  buildCompressMenuText,
  compressImageToTarget,
  compressVideoToTarget,
  formatByteSize,
  MAX_COMPRESS_IMAGE_BYTES,
  MAX_COMPRESS_VIDEO_BYTES,
  MAX_COMPRESS_VIDEO_DURATION_SEC,
  MAX_IMAGE_TARGET_BYTES,
  MAX_VIDEO_TARGET_BYTES,
  MIN_IMAGE_TARGET_BYTES,
  MIN_VIDEO_TARGET_BYTES,
  parseCompressArgs,
  parseCompressPromptReply,
  probeStaticImage,
  probeVideoForCompress,
  redactUrlCredentials,
  selectCompressPresets,
  userError,
  withJobDir,
} from "../../downloader.js";

const MAX_PENDING_COMPRESSES = 100;
const COMPRESS_TTL_MS = 120_000;
const COMPRESS_USAGE =
  "Usage: Reply to or caption an image or video with `.ccomp` (e.g. `.ccomp 500kb` or `.ccomp 10mb`), or omit size for presets. Optional: `img` / `vid`.";

function safeImageTempExt(mime = "") {
  const m = String(mime || "").split(";")[0].trim().toLowerCase();
  if (m === "image/jpeg" || m === "image/jpg") return ".jpg";
  if (m === "image/png") return ".png";
  if (m === "image/webp") return ".webp";
  return ".img";
}

export function createCompressHandlers(ctx) {
  const {
    createBoundedTtlMap,
    checkJobRateLimit,
    withJobSlot,
    sendSafe,
    replyError,
    downloadMediaToFileCapped,
    getQuotedContext,
    extractCompressMediaNode,
  } = ctx;

  const pendingCompresses = createBoundedTtlMap({
    maxSize: MAX_PENDING_COMPRESSES,
    ttlMs: COMPRESS_TTL_MS,
  });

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
      if (quoted?.isViewOnce) {
        await replyError(msg, userError("View-once media cannot be extracted."), {
          logLabel: "Command .ccomp blocked view-once quote",
          prefix: "Compression failed",
          fallback: "View-once media cannot be extracted.",
        });
        return;
      }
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
                : safeImageTempExt(mediaInfo.mime);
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

  async function executeCompressJob(msg, entry, targetBytes, asInline, { silentErrors = false } = {}) {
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
      if (silentErrors) {
        await react("❌").catch(() => {});
        if (!err?.isUserSafe) {
          console.error(
            "AI compress_media pre-check failed:",
            redactUrlCredentials(String(err?.message || err || "")).replace(/[\r\n]+/g, " "),
          );
        }
        return {
          ok: false,
          error: err?.isUserSafe && err.message ? err.message : "Compression pre-check failed.",
        };
      }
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
            : safeImageTempExt(entry.mediaInfo.mime);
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
      return { ok: true, summary: "Compressed and sent media." };
    } catch (err) {
      if (silentErrors) {
        await react("❌").catch(() => {});
        if (!err?.isUserSafe) {
          console.error(
            "AI compress_media failed:",
            redactUrlCredentials(String(err?.message || err || "")).replace(/[\r\n]+/g, " "),
          );
        }
        return {
          ok: false,
          error: err?.isUserSafe && err.message ? err.message : "Compression failed.",
        };
      }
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

  function handlePending({ msg, remoteJid, senderJid, menuKey, trimmed, choice }) {
    if (!pendingCompresses.has(menuKey)) return false;

    if (choice === "cancel" || choice === "batal") {
      pendingCompresses.delete(menuKey);
      sendSafe(remoteJid, { text: "Compression cancelled." }, { quoted: msg }).catch(() => {});
      return true;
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
        return true;
      }
      if (reply.kind === "compress") {
        pendingCompresses.delete(menuKey);
        executeCompressJob(msg, entry, reply.targetBytes, entry.asInline || reply.asInline).catch((e) =>
          console.error(".ccomp prompt error:", e),
        );
        return true;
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
        return true;
      }
    }
    return false;
  }

  function handleCompress(msg, content, menuKey, args) {
    handleCompressCommand(msg, content, menuKey, args).catch((e) =>
      console.error(".ccomp handler error:", e),
    );
  }

  async function runToolCompress(msg, { targetMsg, mediaInfo, targetBytes, asInline = false }) {
    return executeCompressJob(
      msg,
      { targetMsg, mediaInfo },
      targetBytes,
      asInline,
      { silentErrors: true },
    );
  }

  return {
    handlePending,
    clearPending: (menuKey) => pendingCompresses.delete(menuKey),
    handleCompress,
    runToolCompress,
  };
}
