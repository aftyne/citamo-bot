import path from "node:path";
import {
  buildClipCaption,
  clipLocalVideo,
  downloadAndClipUrl,
  MAX_CLIP_INPUT_BYTES,
  parseClipArgs,
  probeMediaInfo,
  redactUrlCredentials,
  userError,
  withJobDir,
} from "../../downloader.js";

const MAX_PENDING_CLIPS = 100;
const CLIP_TTL_MS = 120_000;
const CLIP_USAGE =
  "Usage: Reply to or caption a video with `.cclip 0:10-0:30` (or `.cc`), or send `.cclip 0:10-0:30 <url>`. Omit times for a prompt.";

export function createClipHandlers(ctx) {
  const {
    INLINE_LIMIT_MB,
    createBoundedTtlMap,
    checkJobRateLimit,
    withJobSlot,
    sendSafe,
    replyError,
    formatUserError,
    formatDuration,
    downloadMediaToFileCapped,
    getQuotedContext,
    extractClipVideoNode,
  } = ctx;

  const pendingClips = createBoundedTtlMap({
    maxSize: MAX_PENDING_CLIPS,
    ttlMs: CLIP_TTL_MS,
  });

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
      if (quoted?.isViewOnce) {
        await replyError(msg, userError("View-once media cannot be extracted."), {
          logLabel: "Command .cclip blocked view-once quote",
          prefix: "Clip failed",
          fallback: "View-once media cannot be extracted.",
        });
        return;
      }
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

  async function executeClipJob(msg, sourceSpec, range, { silentErrors = false } = {}) {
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
      return { ok: true, summary: "Clipped and sent video." };
    } catch (err) {
      if (silentErrors) {
        await react("❌").catch(() => {});
        if (!err?.isUserSafe) {
          console.error(
            "AI clip_video failed:",
            redactUrlCredentials(String(err?.message || err || "")).replace(/[\r\n]+/g, " "),
          );
        }
        return { ok: false, error: err?.isUserSafe && err.message ? err.message : "Clip failed." };
      }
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

  function handlePending({ msg, remoteJid, senderJid, menuKey, trimmed, choice }) {
    if (!pendingClips.has(menuKey)) return false;

    if (choice === "cancel" || choice === "batal") {
      pendingClips.delete(menuKey);
      sendSafe(remoteJid, { text: "Clip cancelled." }, { quoted: msg }).catch(() => {});
      return true;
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
          return true;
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
          return true;
        }
      }
    }
    return false;
  }

  function handleClip(msg, content, menuKey, args, cmd = ".cclip") {
    handleClipCommand(msg, content, menuKey, args).catch((e) =>
      console.error(`${cmd} handler error:`, e),
    );
  }

  async function runToolClip(msg, { url, parsedRange }) {
    return executeClipJob(msg, { source: "url", url }, parsedRange, { silentErrors: true });
  }

  return {
    handlePending,
    clearPending: (menuKey) => pendingClips.delete(menuKey),
    handleClip,
    runToolClip,
  };
}
