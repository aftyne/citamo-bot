import {
  downloadClipForSoundSticker,
  isPinterestUrl,
  redactUrlCredentials,
  userError,
} from "../../downloader.js";
import {
  convertStickerToMedia,
  createSoundSticker,
  createSticker,
  MAX_SOUND_STICKER_AUDIO_BYTES,
  MAX_STICKER_CONVERT_BYTES,
  parseSoundStickerArgs,
  parseStickerArgs,
  SOUND_STICKER_DEFAULT_DURATION_SEC,
} from "../../sticker.js";
import { createTextSticker } from "../text-sticker.js";

const MAX_STICKER_BYTES = 15 * 1024 * 1024;
const MAX_PENDING_SOUND_STICKERS = 100;
const SOUND_STICKER_TTL_MS = 120_000;
const STICKER_USAGE =
  "Usage: Reply to or caption an image, GIF, or image document with `.csc`, or send `.csc <url>`. Optional: `crop` (square), `nobg` (remove plain background).";
const SOUND_STICKER_USAGE =
  "Usage: Reply to or caption a video with `.cscs`, or send `.cscs <url>`. For image + audio, reply to either with `.cscs`. Optional: `crop`, `1-10s` (default 6s), start time like `0:15` or `0:15-0:23`.";
const STICKER_TO_MEDIA_USAGE =
  "Usage: Reply to a sticker with `.cimg` (PNG), `.cvid` (MP4), or `.cgif` (GIF).";
const TEXT_STICKER_USAGE =
  "Usage: `.cst <text>`, or reply to a text message with `.cst`.";

function isDirectImageOrPinterestUrl(rawUrl) {
  if (isPinterestUrl(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    return /\.(jpe?g|png|webp|gif)$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function createStickerHandlers(ctx) {
  const {
    createBoundedTtlMap,
    withJobSlot,
    sendSafe,
    sendSoundStickerSafe,
    replyError,
    downloadMediaCapped,
    getQuotedContext,
    extractAudioMediaNode,
    extractStickerMediaNode,
  } = ctx;

  const pendingSoundStickers = createBoundedTtlMap({
    maxSize: MAX_PENDING_SOUND_STICKERS,
    ttlMs: SOUND_STICKER_TTL_MS,
  });

  async function executeStickerJob(
    msg,
    { targetMsg, mediaInfo, crop = false, removeBg = false, url = null },
    { silentErrors = false } = {},
  ) {
    const jid = msg.key.remoteJid;
    const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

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
      return { ok: true, summary: "Created and sent sticker." };
    } catch (err) {
      if (silentErrors) {
        await react("❌").catch(() => {});
        if (!err?.isUserSafe) {
          console.error(
            "AI make_sticker failed:",
            redactUrlCredentials(String(err?.message || err || "")).replace(/[\r\n]+/g, " "),
          );
        }
        return { ok: false, error: err?.isUserSafe && err.message ? err.message : "Sticker failed." };
      }
      await replyError(msg, err, {
        logLabel: "Command .csc failed",
        prefix: "Sticker failed",
        fallback: "Sticker failed. Try a different image or link.",
      });
    }
  }

  async function handleStickerCommand(msg, content, { crop, removeBg = false, url }) {
    const jid = msg.key.remoteJid;

    let targetMsg = null;
    let mediaInfo = extractStickerMediaNode(content);
    if (mediaInfo) {
      targetMsg = { key: msg.key, message: content };
    }

    if (!targetMsg) {
      const quoted = getQuotedContext(msg, content);
      if (quoted?.isViewOnce) {
        await replyError(msg, userError("View-once media cannot be extracted."), {
          logLabel: "Command .csc blocked view-once quote",
          prefix: "Sticker failed",
          fallback: "View-once media cannot be extracted.",
        });
        return;
      }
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

    return executeStickerJob(msg, { targetMsg, mediaInfo, crop, removeBg, url });
  }

  async function handleSoundStickerCommand(msg, content, menuKey, rawArgs = []) {
    const jid = msg.key.remoteJid;
    const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

    let crop;
    let url;
    let durationSec;
    let startSec;
    try {
      ({ crop, url, durationSec, startSec } = parseSoundStickerArgs(rawArgs));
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
    if (quoted?.isViewOnce) {
      await replyError(msg, userError("View-once media cannot be extracted."), {
        logLabel: "Command .cscs blocked view-once quote",
        prefix: "Sound sticker failed",
        fallback: "View-once media cannot be extracted.",
      });
      return;
    }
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
        startSec,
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
        startSec,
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
            visualStartSec: 0,
            audioStartSec: startSec,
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
              startSec,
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
                  visualStartSec: 0,
                  audioStartSec: startSec,
                });
              } catch (err) {
                if (!(err?.isUserSafe && /supported image/i.test(err.message))) {
                  throw err;
                }
              }
            }
            if (!result) {
              vidMedia = await downloadClipForSoundSticker(url, {
                startSec,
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
                visualStartSec: vidMedia.localStartSec ?? 0,
                audioStartSec: 0,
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
              startSec,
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
              visualStartSec: 0,
              audioStartSec: audioMedia.localStartSec ?? 0,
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
              startSec,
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
                visualStartSec: 0,
                audioStartSec: vidMedia.localStartSec ?? 0,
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
                  startSec: vidMedia.localStartSec ?? 0,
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
            visualStartSec: 0,
            audioStartSec: entry.startSec || 0,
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

  function handlePending({ msg, content, remoteJid, menuKey, trimmed, choice }) {
    if (!pendingSoundStickers.has(menuKey)) return false;

    if (choice === "cancel" || choice === "batal") {
      pendingSoundStickers.delete(menuKey);
      sendSafe(remoteJid, { text: "Sound sticker cancelled." }, { quoted: msg }).catch(() => {});
      return true;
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
          return true;
        }
      } else if (entry.awaiting === "visual") {
        const incomingVisual = extractStickerMediaNode(content);
        if (incomingVisual) {
          pendingSoundStickers.delete(menuKey);
          handleSoundStickerPair(msg, entry, {
            targetMsg: { key: msg.key, message: content },
            mediaInfo: incomingVisual,
          }).catch((e) => console.error(".cscs pair visual error:", e));
          return true;
        }
      }
    }
    return false;
  }

  function handleSticker(msg, content, args) {
    const { crop, removeBg, url } = parseStickerArgs(args);
    handleStickerCommand(msg, content, { crop, removeBg, url }).catch((e) =>
      console.error("Sticker handler error:", e),
    );
  }

  function handleSoundSticker(msg, content, menuKey, args) {
    handleSoundStickerCommand(msg, content, menuKey, args).catch((e) =>
      console.error("Sound sticker handler error:", e),
    );
  }

  function handleStickerToMedia(msg, content, cmd) {
    const targetFormat = cmd === ".cimg" ? "img" : cmd === ".cvid" ? "vid" : "gif";
    handleStickerToMediaCommand(msg, content, targetFormat).catch((e) =>
      console.error(`${cmd} handler error:`, e),
    );
  }

  async function runToolSticker(
    msg,
    { targetMsg = null, mediaInfo = null, crop = false, removeBg = false, url = null },
  ) {
    return executeStickerJob(
      msg,
      { targetMsg, mediaInfo, crop, removeBg, url },
      { silentErrors: true },
    );
  }

  async function runToolSoundSticker(
    msg,
    {
      visualTargetMsg = null,
      visualInfo = null,
      audioTargetMsg = null,
      audioInfo = null,
      sameVideoSource = false,
      url = null,
      crop = false,
      durationSec = SOUND_STICKER_DEFAULT_DURATION_SEC,
      startSec = 0,
    },
  ) {
    const jid = msg.key.remoteJid;
    const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

    await react("⏳").catch(() => {});
    let downloadedMedia = null;
    try {
      if (visualInfo?.fileLength > MAX_STICKER_BYTES) {
        throw userError("Media is over the 15 MB sticker limit.");
      }
      if (audioInfo?.fileLength > MAX_SOUND_STICKER_AUDIO_BYTES) {
        throw userError("Audio is over the 15 MB sound sticker limit.");
      }

      await withJobSlot(async () => {
        let result;
        if (sameVideoSource && visualTargetMsg && visualInfo) {
          const videoBuffer = await downloadMediaCapped(
            visualTargetMsg,
            MAX_STICKER_BYTES,
            "Media is over the 15 MB sticker limit.",
          );
          try {
            result = await createSoundSticker({
              visualBuffer: videoBuffer,
              visualMime: visualInfo.mime,
              visualIsAnimated: true,
              sameVideoSource: true,
              crop,
              maxDurationSec: durationSec,
              startSec,
            });
          } catch (err) {
            if (err?.code === "NO_AUDIO") {
              throw userError("This video has no audio track for a sound sticker.");
            }
            throw err;
          }
        } else if (visualTargetMsg && visualInfo && audioTargetMsg && audioInfo) {
          const [visualBuffer, audioBuffer] = await Promise.all([
            downloadMediaCapped(visualTargetMsg, MAX_STICKER_BYTES, "Media is over the 15 MB sticker limit."),
            downloadMediaCapped(
              audioTargetMsg,
              MAX_SOUND_STICKER_AUDIO_BYTES,
              "Audio is over the 15 MB sound sticker limit.",
            ),
          ]);
          try {
            result = await createSoundSticker({
              visualBuffer,
              visualMime: visualInfo.mime,
              visualIsAnimated: visualInfo.isAnimated,
              audioBuffer,
              audioMime: audioInfo.mime,
              crop,
              maxDurationSec: durationSec,
              visualStartSec: 0,
              audioStartSec: startSec,
            });
          } catch (err) {
            if (err?.code === "NO_AUDIO") {
              throw userError("That media has no audio track for a sound sticker.");
            }
            throw err;
          }
        } else if (visualTargetMsg && visualInfo && url) {
          const visualBuffer = await downloadMediaCapped(
            visualTargetMsg,
            MAX_STICKER_BYTES,
            "Media is over the 15 MB sticker limit.",
          );
          downloadedMedia = await downloadClipForSoundSticker(url, {
            startSec,
            maxDurationSec: Math.max(10, durationSec + 2),
            audioOnly: true,
          });
          result = await createSoundSticker({
            visualBuffer,
            visualMime: visualInfo.mime,
            visualIsAnimated: visualInfo.isAnimated,
            audioPath: downloadedMedia.filePath,
            audioMime: "",
            crop,
            maxDurationSec: durationSec,
            visualStartSec: 0,
            audioStartSec: downloadedMedia.localStartSec ?? 0,
          });
        } else if (audioTargetMsg && audioInfo && url) {
          const audioBuffer = await downloadMediaCapped(
            audioTargetMsg,
            MAX_SOUND_STICKER_AUDIO_BYTES,
            "Audio is over the 15 MB sound sticker limit.",
          );
          if (isDirectImageOrPinterestUrl(url)) {
            try {
              result = await createSoundSticker({
                visualUrl: url,
                audioBuffer,
                audioMime: audioInfo.mime,
                crop,
                maxDurationSec: durationSec,
                visualStartSec: 0,
                audioStartSec: startSec,
              });
            } catch (err) {
              if (!(err?.isUserSafe && /supported image/i.test(err.message))) {
                throw err;
              }
            }
          }
          if (!result) {
            downloadedMedia = await downloadClipForSoundSticker(url, {
              startSec,
              maxDurationSec: Math.max(10, durationSec + 2),
              audioOnly: false,
            });
            const srcVisual = downloadedMedia.filePath || downloadedMedia.slides?.[0];
            if (!srcVisual) {
              throw userError("Could not find an image or video at that link.");
            }
            result = await createSoundSticker({
              visualPath: srcVisual,
              visualMime: downloadedMedia.filePath ? "video/mp4" : "image/jpeg",
              audioBuffer,
              audioMime: audioInfo.mime,
              crop,
              maxDurationSec: durationSec,
              visualStartSec: downloadedMedia.localStartSec ?? 0,
              audioStartSec: 0,
            });
          }
        } else if (url) {
          downloadedMedia = await downloadClipForSoundSticker(url, {
            startSec,
            maxDurationSec: Math.max(10, durationSec + 2),
            audioOnly: false,
          });
          if (downloadedMedia.kind === "carousel") {
            if (!downloadedMedia.slides?.length || !downloadedMedia.audioPath) {
              throw userError("This post has no audio for a sound sticker.");
            }
            result = await createSoundSticker({
              visualPath: downloadedMedia.slides[0],
              visualMime: "image/jpeg",
              audioPath: downloadedMedia.audioPath,
              audioMime: "audio/mpeg",
              crop,
              maxDurationSec: durationSec,
              visualStartSec: 0,
              audioStartSec: downloadedMedia.localStartSec ?? 0,
            });
          } else {
            try {
              result = await createSoundSticker({
                visualPath: downloadedMedia.filePath,
                visualMime: "video/mp4",
                visualIsAnimated: true,
                sameVideoSource: true,
                crop,
                maxDurationSec: durationSec,
                startSec: downloadedMedia.localStartSec ?? 0,
              });
            } catch (err) {
              if (err?.code === "NO_AUDIO") {
                throw userError("This video has no audio for a sound sticker.");
              }
              throw err;
            }
          }
        } else {
          throw userError("Send a video, a link, or an image + audio pair for a sound sticker.");
        }

        console.log(
          `[ai/.cscs] Sending ${(result.stickerBuffer.length / 1024).toFixed(1)} KB sound sticker (${result.audioSeconds}s) to ${jid}`,
        );
        await sendSoundStickerSafe(jid, result, { quoted: msg });
      });

      await react("✅").catch(() => {});
      return { ok: true, summary: "Created and sent sound sticker." };
    } catch (err) {
      await react("❌").catch(() => {});
      if (!err?.isUserSafe) {
        console.error(
          "AI make_sound_sticker failed:",
          redactUrlCredentials(String(err?.message || err || "")).replace(/[\r\n]+/g, " "),
        );
      }
      return {
        ok: false,
        error: err?.isUserSafe && err.message ? err.message : "Sound sticker failed.",
      };
    } finally {
      if (downloadedMedia?.cleanup) await downloadedMedia.cleanup();
    }
  }

  async function executeTextStickerJob(msg, rawText, { silentErrors = false } = {}) {
    const jid = msg.key.remoteJid;
    const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

    await react("⏳").catch(() => {});
    try {
      await withJobSlot(async () => {
        const stickerBuffer = await createTextSticker(rawText);
        console.log(`[.cst] Sending ${(stickerBuffer.length / 1024).toFixed(1)} KB text sticker to ${jid}`);
        await sendSafe(jid, { sticker: stickerBuffer }, { quoted: msg });
      });
      await react("✅").catch(() => {});
      return { ok: true, summary: "Created and sent text sticker." };
    } catch (err) {
      if (silentErrors) {
        await react("❌").catch(() => {});
        if (!err?.isUserSafe) {
          console.error(
            "AI make_text_sticker failed:",
            redactUrlCredentials(String(err?.message || err || "")).replace(/[\r\n]+/g, " "),
          );
        }
        return { ok: false, error: err?.isUserSafe && err.message ? err.message : "Text sticker failed." };
      }
      await replyError(msg, err, {
        logLabel: "Command .cst failed",
        prefix: "Text sticker failed",
        fallback: "Text sticker failed. Try shorter text without emojis.",
      });
    }
  }

  function handleTextSticker(msg, content, rawText = "") {
    let targetText = String(rawText || "").trim();
    if (!targetText) {
      const quoted = getQuotedContext(msg, content);
      const qm = quoted?.quotedMessage;
      if (qm) {
        targetText = (
          qm.conversation ||
          qm.extendedTextMessage?.text ||
          qm.imageMessage?.caption ||
          qm.videoMessage?.caption ||
          qm.documentMessage?.caption ||
          ""
        ).trim();
      }
    }

    if (!targetText) {
      sendSafe(msg.key.remoteJid, { text: TEXT_STICKER_USAGE }, { quoted: msg }).catch(() => {});
      return;
    }

    executeTextStickerJob(msg, targetText).catch((e) => console.error("Text sticker handler error:", e));
  }

  async function runToolTextSticker(msg, { text }) {
    return executeTextStickerJob(msg, text, { silentErrors: true });
  }

  return {
    handlePending,
    clearPending: (menuKey) => pendingSoundStickers.delete(menuKey),
    handleSticker,
    handleSoundSticker,
    handleStickerToMedia,
    handleTextSticker,
    runToolSticker,
    runToolSoundSticker,
    runToolTextSticker,
  };
}
