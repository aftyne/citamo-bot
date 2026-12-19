import path from "node:path";
import {
  buildResizeCaption,
  buildResizeMenuText,
  MAX_RESIZE_BYTES,
  parseResizeArgs,
  parseResizePromptReply,
  probeImageForResize,
  redactUrlCredentials,
  resizeImage,
  userError,
  withJobDir,
} from "../../downloader.js";

const MAX_PENDING_RESIZES = 100;
const RESIZE_TTL_MS = 120_000;
const RESIZE_USAGE =
  "Usage: Reply to or caption an image with `.crs`, or send `.crs <url>`. Optional: percentage (`5-99%`) or `img`.";

function safeResizeTempExt(mime = "") {
  const m = String(mime || "").split(";")[0].trim().toLowerCase();
  if (m === "image/jpeg" || m === "image/jpg") return ".jpg";
  if (m === "image/png") return ".png";
  if (m === "image/webp") return ".webp";
  return ".img";
}

export function createResizeHandlers(ctx) {
  const {
    createBoundedTtlMap,
    checkJobRateLimit,
    withJobSlot,
    sendSafe,
    replyError,
    downloadMediaToFileCapped,
    getQuotedContext,
    extractResizeImageNode,
  } = ctx;

  const pendingResizes = createBoundedTtlMap({
    maxSize: MAX_PENDING_RESIZES,
    ttlMs: RESIZE_TTL_MS,
  });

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
      if (quoted?.isViewOnce) {
        await replyError(msg, userError("View-once media cannot be extracted."), {
          logLabel: "Command .crs blocked view-once quote",
          prefix: "Resize failed",
          fallback: "View-once media cannot be extracted.",
        });
        return;
      }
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
          meta = await withJobSlot(() =>
            withJobDir("resize_probe", async (jobDir, cleanup) => {
              const inputPath = path.join(jobDir, `source${safeResizeTempExt(mediaInfo.mime)}`);
              try {
                await downloadMediaToFileCapped(
                  targetMsg,
                  inputPath,
                  MAX_RESIZE_BYTES,
                  "Image is over the 20 MB resize limit.",
                );
                return await probeImageForResize({
                  filePath: inputPath,
                  mime: mediaInfo.mime,
                  fileName: mediaInfo.fileName,
                  existingJobDir: jobDir,
                  existingCleanup: cleanup,
                });
              } catch (err) {
                await cleanup().catch(() => {});
                throw err;
              }
            }),
          );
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

  async function executeResizeJob(msg, sourceSpec, percent, asImage, { silentErrors = false } = {}) {
    const jid = msg.key.remoteJid;
    const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

    await react("⏳").catch(() => {});
    let result;
    let earlyCleanup = null;
    try {
      await withJobSlot(async () => {
        if (sourceSpec.source === "media") {
          if (sourceSpec.mediaInfo.fileLength > MAX_RESIZE_BYTES) {
            throw userError("Image is over the 20 MB resize limit.");
          }
          await withJobDir("resize", async (jobDir, cleanup) => {
            earlyCleanup = cleanup;
            const inputPath = path.join(jobDir, `source${safeResizeTempExt(sourceSpec.mediaInfo.mime)}`);
            await downloadMediaToFileCapped(
              sourceSpec.targetMsg,
              inputPath,
              MAX_RESIZE_BYTES,
              "Image is over the 20 MB resize limit.",
            );
            result = await resizeImage({
              filePath: inputPath,
              mime: sourceSpec.mediaInfo.mime,
              fileName: sourceSpec.mediaInfo.fileName,
              percent,
              existingJobDir: jobDir,
              existingCleanup: cleanup,
            });
            earlyCleanup = null;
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
      return { ok: true, summary: `Resized image to ${percent}%.` };
    } catch (err) {
      if (silentErrors) {
        await react("❌").catch(() => {});
        if (!err?.isUserSafe) {
          console.error(
            "AI resize_image failed:",
            redactUrlCredentials(String(err?.message || err || "")).replace(/[\r\n]+/g, " "),
          );
        }
        return { ok: false, error: err?.isUserSafe && err.message ? err.message : "Resize failed." };
      }
      await replyError(msg, err, {
        logLabel: "Command .crs failed",
        prefix: "Resize failed",
        fallback: "Resize failed. Try a different image or link.",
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
    if (!pendingResizes.has(menuKey)) return false;

    if (choice === "cancel" || choice === "batal") {
      pendingResizes.delete(menuKey);
      sendSafe(remoteJid, { text: "Resize cancelled." }, { quoted: msg }).catch(() => {});
      return true;
    }
    if (!trimmed.startsWith(".")) {
      const entry = pendingResizes.get(menuKey);
      const reply = parseResizePromptReply(trimmed, { awaitingCustom: entry.awaitingCustom });
      if (reply.kind === "custom") {
        handleResizeCustomPrompt(msg, menuKey, entry, reply.asImage).catch((e) =>
          console.error(".crs custom prompt error:", e),
        );
        return true;
      }
      if (reply.kind === "resize") {
        pendingResizes.delete(menuKey);
        executeResizeJob(msg, entry, reply.percent, entry.asImage || reply.asImage).catch((e) =>
          console.error(".crs prompt error:", e),
        );
        return true;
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
        return true;
      }
    }
    return false;
  }

  function handleResize(msg, content, menuKey, args) {
    handleResizeCommand(msg, content, menuKey, args).catch((e) =>
      console.error(".crs handler error:", e),
    );
  }

  async function runToolResize(msg, { targetMsg, mediaInfo, percent, asImage = false }) {
    return executeResizeJob(
      msg,
      { source: "media", targetMsg, mediaInfo },
      percent,
      asImage,
      { silentErrors: true },
    );
  }

  return {
    handlePending,
    clearPending: (menuKey) => pendingResizes.delete(menuKey),
    handleResize,
    runToolResize,
  };
}
