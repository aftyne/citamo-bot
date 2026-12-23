import fs from "node:fs";
import path from "node:path";
import {
  downloadAndOptimizeForStatus,
  downloadAudioMp3,
  downloadVideo,
  ensureMp3Audio,
  MAX_CLIP_INPUT_BYTES,
  probeCodecs,
  probeMediaInfo,
  redactUrlCredentials,
  userError,
  withJobDir,
} from "../../downloader.js";

const MAX_PENDING_MENUS = 100;
const MENU_TTL_MS = 120_000;
const MAX_LOCAL_AUDIO_DURATION_SEC = 60 * 60;
const C_USAGE = "Usage: `.c <url>` to download an HD video or carousel.";
const CS_USAGE =
  "Usage: `.cs <url>` to download a Status-ready HD video (auto-splits over 60s).";
const CDL_USAGE =
  "Usage: `.cdl <url>` for the format menu, or `.cdl mp4 <url>` / `.cdl mp3 <url>`.";
const CMP3_USAGE =
  "Usage: `.cmp3 <url>`, or reply to or caption a video with `.cmp3` to get its audio as MP3.";

export function createDownloadHandlers(ctx) {
  const {
    INLINE_LIMIT_MB,
    createBoundedTtlMap,
    withJobSlot,
    sendSafe,
    replyError,
    formatDuration,
    safeLogUrl,
    downloadMediaToFileCapped,
    getQuotedContext,
    extractClipVideoNode,
  } = ctx;

  const pendingCdlMenus = createBoundedTtlMap({
    maxSize: MAX_PENDING_MENUS,
    ttlMs: MENU_TTL_MS,
  });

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
        `_Reply \`cancel\` to stop. Expires in 2 minutes._`;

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

  async function sendMp3(msg, { filePath, sizeInMB, fileName }) {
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
    await sendSafe(msg.key.remoteJid, payload, { quoted: msg });
  }

  async function handleCdlDownload(
    msg,
    format,
    url,
    preferredTitle = "",
    preResolvedMeta = null,
    { silentErrors = false } = {},
  ) {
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
          console.log(
            `[.cdl mp3] Sending ${media.sizeInMB.toFixed(1)} MB audio (${media.fileName}) to ${jid}`,
          );
          await sendMp3(msg, media);
        }
      });

      await react("✅").catch(() => {});
      return { ok: true, summary: format === "mp3" ? "Sent MP3 audio." : "Sent downloaded media." };
    } catch (err) {
      if (silentErrors) {
        await react("❌").catch(() => {});
        if (!err?.isUserSafe) {
          console.error(
            `AI download_media (${format}) failed for ${redactUrlCredentials(String(url || "")).replace(/[\r\n]+/g, " ")}:`,
            redactUrlCredentials(String(err?.message || err || "")).replace(/[\r\n]+/g, " "),
          );
        }
        return { ok: false, error: err?.isUserSafe && err.message ? err.message : "Download failed." };
      }
      await replyError(msg, err, {
        logLabel: `Command .cdl (${format}) failed for ${safeLogUrl(url)}`,
        prefix: "Download failed",
        fallback: "Download failed. Check the link and try again.",
      });
    } finally {
      if (media?.cleanup) await media.cleanup();
    }
  }

  async function handleLocalMp3(msg, targetMsg, videoInfo) {
    const jid = msg.key.remoteJid;
    const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });
    const limitMsg = "Video is over the 50 MB limit.";

    await react("⏳").catch(() => {});
    try {
      if (videoInfo.fileLength > MAX_CLIP_INPUT_BYTES) {
        throw userError(limitMsg);
      }
      await withJobSlot(() =>
        withJobDir("cmp3", async (jobDir, cleanup) => {
          try {
            const inputPath = path.join(jobDir, `input${videoInfo.ext || ".mp4"}`);
            await downloadMediaToFileCapped(targetMsg, inputPath, MAX_CLIP_INPUT_BYTES, limitMsg);

            const { audio, duration } = await probeCodecs(inputPath);
            if (!audio) {
              throw userError("No audio track found in this video.");
            }
            if (duration > MAX_LOCAL_AUDIO_DURATION_SEC) {
              throw userError("Video is over the 60 minute limit.");
            }

            const filePath = await ensureMp3Audio(inputPath, jobDir);
            const sizeInMB = fs.statSync(filePath).size / (1024 * 1024);
            console.log(`[.cmp3] Sending ${sizeInMB.toFixed(1)} MB audio to ${jid}`);
            await sendMp3(msg, { filePath, sizeInMB, fileName: "audio.mp3" });
          } finally {
            await cleanup().catch(() => {});
          }
        }),
      );
      await react("✅").catch(() => {});
    } catch (err) {
      await replyError(msg, err, {
        logLabel: "Command .cmp3 failed",
        prefix: "Audio extraction failed",
        fallback: "Audio extraction failed. Check the video and try again.",
      });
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

  function handlePending({ msg, menuKey, choice }) {
    if (!pendingCdlMenus.has(menuKey)) return false;

    if (choice === "cancel" || choice === "batal") {
      pendingCdlMenus.delete(menuKey);
      sendSafe(msg.key.remoteJid, { text: "Download menu cancelled." }, { quoted: msg }).catch(() => {});
      return true;
    }

    if (choice === "1" || choice === "2" || choice === "mp4" || choice === "mp3" || choice === "img") {
      const entry = pendingCdlMenus.get(menuKey);
      pendingCdlMenus.delete(menuKey);

      const format = choice === "1" || choice === "mp4" || choice === "img" ? "mp4" : "mp3";
      handleCdlDownload(msg, format, entry.url, entry.title).catch((e) =>
        console.error(".cdl menu handler error:", e),
      );
      return true;
    }
    return false;
  }

  function handleC(msg, tokens) {
    const url = tokens[1];
    if (!url || !/^https?:\/\//i.test(url)) {
      sendSafe(msg.key.remoteJid, { text: C_USAGE }, { quoted: msg }).catch(() => {});
      return;
    }
    handleCdlDownload(msg, "mp4", url).catch((e) => console.error("Handler error:", e));
  }

  function handleCs(msg, tokens) {
    const url = tokens[1];
    if (!url || !/^https?:\/\//i.test(url)) {
      sendSafe(msg.key.remoteJid, { text: CS_USAGE }, { quoted: msg }).catch(() => {});
      return;
    }
    handleStatusCommand(msg, url).catch((e) => console.error("Handler error:", e));
  }

  function handleCdl(msg, menuKey, tokens) {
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
      sendSafe(msg.key.remoteJid, { text: CDL_USAGE }, { quoted: msg }).catch(() => {});
    }
  }

  async function handleCmp3Command(msg, content, tokens) {
    const jid = msg.key.remoteJid;
    const rejectInput = (text) =>
      replyError(msg, userError(text), {
        logLabel: "Command .cmp3 rejected input",
        prefix: "Audio extraction failed",
        fallback: text,
      });

    let targetMsg = null;
    let videoInfo = extractClipVideoNode(content);
    if (videoInfo) {
      targetMsg = { key: msg.key, message: content };
    } else {
      const quoted = getQuotedContext(msg, content);
      if (quoted?.isViewOnce) {
        await rejectInput("View-once media cannot be extracted.");
        return;
      }
      videoInfo = quoted ? extractClipVideoNode(quoted.quotedMessage) : null;
      if (videoInfo) targetMsg = quoted.quotedTargetMsg;
    }

    if (videoInfo?.kind === "gif") {
      await rejectInput("GIFs have no audio. Send a regular video or link.");
      return;
    }
    if (targetMsg) {
      await handleLocalMp3(msg, targetMsg, videoInfo);
      return;
    }

    const url = tokens[1];
    if (!url || !/^https?:\/\//i.test(url)) {
      await sendSafe(jid, { text: CMP3_USAGE }, { quoted: msg }).catch(() => {});
      return;
    }
    await handleCdlDownload(msg, "mp3", url);
  }

  function handleCmp3(msg, content, tokens) {
    return handleCmp3Command(msg, content, tokens).catch((e) =>
      console.error(".cmp3 handler error:", e),
    );
  }

  async function runToolDownload(msg, { url, audioOnly = false }) {
    return handleCdlDownload(msg, audioOnly ? "mp3" : "mp4", url, "", null, { silentErrors: true });
  }

  return {
    handlePending,
    clearPending: (menuKey) => pendingCdlMenus.delete(menuKey),
    handleC,
    handleCs,
    handleCdl,
    handleCmp3,
    runToolDownload,
  };
}
