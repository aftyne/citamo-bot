// lib/media-pipeline.js — download, codec transcode, status 60s split, & carousel pipelines
import fs from "node:fs";
import path from "node:path";
import {
  CAROUSEL_CONCURRENCY,
  MAX_AUDIO_BYTES,
  MAX_CAROUSEL_SLIDES,
  MAX_SLIDE_BYTES,
  assertSafeContentMetadata,
  assertSafePublicUrl,
  downloadSafeBinary,
  sanitizeFileName,
  userError,
} from "./net-safety.js";
import {
  FFMPEG_SAFE_INPUT_PROTOCOLS,
  FFMPEG_THREAD_ARGS,
  PROBE_INFO_TIMEOUT_MS,
  classifyMatchFilterError,
  getYtDlpSecurityArgs,
  probeCodecs,
  run,
  runYtDlpEphemeral,
  withJobDir,
} from "./process-runner.js";
import {
  createTikTokFallbackController,
  downloadTikTokViaTikWm,
  extractCarouselMetadata,
  extractTikTokPhotoCarousel,
  fetchTikWmMedia,
  isPinterestUrl,
  resolvePinterestMedia,
  resolveTikTokUrl,
} from "./scrapers.js";

const FORMAT =
  "bestvideo[ext=mp4][vcodec^=avc]+bestaudio[ext=m4a]/bestvideo[ext=mp4][vcodec^=avc]+bestaudio/bestvideo+bestaudio/best[ext=mp4][vcodec^=avc]/best[ext=mp4]/best";

const STATUS_SCALE_FILTER =
  "scale='if(gt(iw,ih),min(1920,iw),min(1080,iw))':'if(gt(iw,ih),min(1080,ih),min(1920,ih))':force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2";

function formatTikWmProbeResult(meta) {
  if (meta?.kind === "carousel" && meta.slideUrls.length > 0) {
    const baseTitle = (meta.title || "TikTok Photo Carousel").slice(0, 80);
    return {
      title: `${baseTitle} (${meta.slideUrls.length} slides)`,
      duration: null,
      safeTitle: sanitizeFileName(baseTitle),
      isCarousel: true,
      hasAudio: Boolean(meta.audioUrl),
      slideUrls: meta.slideUrls,
    };
  }
  if (meta) {
    const baseTitle = (meta.title || "TikTok Video").slice(0, 100);
    return {
      title: baseTitle,
      duration: meta.duration,
      safeTitle: sanitizeFileName(baseTitle),
    };
  }
  return null;
}

/**
 * Fast 12s metadata probe for `.cdl <url>` interactive menu.
 * Falls back gracefully to `{ title: 'Media Link', duration: null, safeTitle: 'audio' }`
 * on timeout or extractor rate-limits so the menu is never blocked.
 */
export async function probeMediaInfo(url) {
  const resolved = await resolveTikTokUrl(url);
  const tikwm = createTikTokFallbackController(url, resolved, () =>
    fetchTikWmMedia(resolved.canonicalUrl, { preferHd: false }),
  );

  if (resolved.isPhotoMode) {
    try {
      const meta = await extractTikTokPhotoCarousel(resolved.canonicalUrl);
      if (meta?.slideUrls?.length) {
        const baseTitle = (meta.title || "TikTok Photo Carousel").slice(0, 80);
        return {
          title: `${baseTitle} (${meta.slideUrls.length} slides)`,
          duration: null,
          safeTitle: sanitizeFileName(baseTitle),
          isCarousel: true,
          hasAudio: true,
        };
      }
    } catch (err) {
      if (err?.isContentBlock || err?.isAuthRequired || /NSFW or age-restricted/i.test(err?.message)) {
        throw err;
      }
    }
    return {
      title: "TikTok Photo Carousel",
      duration: null,
      safeTitle: "tiktok_carousel",
      isCarousel: true,
      hasAudio: true,
    };
  }

  const preemptProbe = formatTikWmProbeResult(await tikwm.tryPreempt());
  if (preemptProbe) return preemptProbe;

  if (isPinterestUrl(url) || isPinterestUrl(resolved.canonicalUrl)) {
    try {
      const pinMeta = await resolvePinterestMedia(resolved.canonicalUrl);
      if (pinMeta) {
        if (pinMeta.kind === "image" || pinMeta.kind === "carousel") {
          const baseTitle = (pinMeta.title || "Pinterest Image").slice(0, 80);
          const count = pinMeta.images.length;
          return {
            title: `${baseTitle} (${count} ${count === 1 ? "image" : "images"})`,
            duration: null,
            safeTitle: sanitizeFileName(baseTitle),
            isCarousel: true,
            hasAudio: false,
            slideUrls: pinMeta.images,
          };
        }
        if (pinMeta.kind === "video") {
          const baseTitle = (pinMeta.title || "Pinterest Video").slice(0, 100);
          return {
            title: baseTitle,
            duration: pinMeta.duration,
            safeTitle: sanitizeFileName(baseTitle),
          };
        }
      }
    } catch (err) {
      if (err?.isContentBlock || /NSFW or age-restricted|Blocked|Unsupported|Raw IP/i.test(err?.message)) {
        throw err;
      }
    }
  }

  try {
    const out = await runYtDlpEphemeral(
      (dir) => [
        "--ignore-no-formats-error",
        "--dump-single-json",
        "--playlist-items",
        "1-15",
        "--no-warnings",
        ...getYtDlpSecurityArgs(false, "", dir),
        "--",
        resolved.canonicalUrl,
      ],
      PROBE_INFO_TIMEOUT_MS,
    );
    const info = JSON.parse(out);
    if (info?.is_live) {
      throw userError("Livestreams are not supported.", { isContentBlock: true });
    }
    const rawTitle = (info?.title || info?.fulltitle || "Media Link").trim();
    assertSafeContentMetadata(rawTitle, info?.age_limit);

    const formats = Array.isArray(info?.formats) ? info.formats : [];
    const hasVideoFormat = formats.some(
      (f) =>
        f?.vcodec &&
        f.vcodec !== "none" &&
        !/^(jpg|jpeg|png|webp|gif)$/i.test(f.ext || ""),
    );
    const hasAudioFormat = formats.some(
      (f) =>
        (f?.acodec && f.acodec !== "none") ||
        (f?.audio_ext && f.audio_ext !== "none"),
    );

    if (!hasVideoFormat) {
      const slideUrls = [];
      let entryHasVideo = false;
      if (Array.isArray(info?.entries) && info.entries.length > 0) {
        for (const entry of info.entries) {
          if (!entry) continue;
          assertSafeContentMetadata(entry.title || "", entry.age_limit);
          if (
            entry.vcodec &&
            entry.vcodec !== "none" &&
            !/^(jpg|jpeg|png|webp|gif)$/i.test(entry.ext || "")
          ) {
            entryHasVideo = true;
            break;
          }
          const imgCandidate =
            (entry.url && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(entry.url) ? entry.url : null) ||
            entry.thumbnails?.slice(-1)[0]?.url ||
            entry.thumbnail ||
            null;
          if (imgCandidate && /^https?:\/\//i.test(imgCandidate)) {
            slideUrls.push(imgCandidate);
          }
        }
      } else if (Array.isArray(info?.thumbnails) && info.thumbnails.length > 0) {
        const bestThumb = info.thumbnails[info.thumbnails.length - 1]?.url;
        if (bestThumb && /^https?:\/\//i.test(bestThumb)) {
          slideUrls.push(bestThumb);
        }
      }

      if (!entryHasVideo && slideUrls.length > 0) {
        const baseTitle = rawTitle.slice(0, 80) || "Photo Post";
        const count = slideUrls.length;
        return {
          title: `${baseTitle} (${count} ${count === 1 ? "photo" : "photos"})`,
          duration: null,
          safeTitle: sanitizeFileName(baseTitle),
          isCarousel: true,
          hasAudio: hasAudioFormat,
          slideUrls,
        };
      }
    }

    const duration =
      typeof info?.duration === "number" && Number.isFinite(info.duration) ? info.duration : null;
    return {
      title: rawTitle.slice(0, 100) || "Media Link",
      duration,
      safeTitle: sanitizeFileName(rawTitle),
    };
  } catch (err) {
    if (err?.isContentBlock || err?.isAuthRequired || /NSFW or age-restricted/i.test(err?.message)) {
      throw err;
    }
    const fallbackProbe = formatTikWmProbeResult(await tikwm.tryFallback());
    if (fallbackProbe) return fallbackProbe;

    try {
      const pinMeta = await resolvePinterestMedia(resolved.canonicalUrl);
      if (pinMeta?.images?.length) {
        const baseTitle = (pinMeta.title || "Pinterest Image").slice(0, 80);
        const count = pinMeta.images.length;
        return {
          title: `${baseTitle} (${count} ${count === 1 ? "image" : "images"})`,
          duration: null,
          safeTitle: sanitizeFileName(baseTitle),
          isCarousel: true,
        };
      }
    } catch (fallbackErr) {
      if (fallbackErr?.isContentBlock || /NSFW or age-restricted/i.test(fallbackErr?.message)) {
        throw fallbackErr;
      }
    }
    return {
      title: "Media Link",
      duration: null,
      safeTitle: "audio",
    };
  }
}

async function downloadRawToJobDir(url, jobDir, { maxDurationSec = 1800 } = {}) {
  const rawPath = path.join(jobDir, "video.mp4");
  const out = await run("yt-dlp", [
    "--no-playlist",
    "--no-live-from-start",
    "--max-filesize",
    "200M",
    "--no-progress",
    ...getYtDlpSecurityArgs(true, maxDurationSec ? `duration <? ${maxDurationSec}` : "", jobDir),
    "-f",
    FORMAT,
    "--merge-output-format",
    "mp4",
    "--remux-video",
    "mp4",
    "--postprocessor-args",
    "ffmpeg:-movflags +faststart",
    "--print",
    "after_move:title",
    "-o",
    rawPath,
    "--",
    url,
  ]);

  if (/does not pass filter/i.test(out || "")) {
    throw classifyMatchFilterError(out);
  }
  const printedTitle = (out || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
  assertSafeContentMetadata(printedTitle);

  if (!fs.existsSync(rawPath)) {
    throw userError("Could not download video. It may be unavailable or over 200 MB.");
  }
  return rawPath;
}

/**
 * Validate video stream presence and ensure H.264 video + AAC audio.
 * Immediately unlinks the pre-transcode file when conversion occurs.
 */
export async function ensureWhatsAppCodecs(filePath, jobDir) {
  const { video, audio } = await probeCodecs(filePath);
  if (!video) {
    throw userError("No video found at that link.");
  }

  const needsVideoTranscode = video !== "h264";
  const needsAudioTranscode = Boolean(audio && audio !== "aac");

  if (!needsVideoTranscode && !needsAudioTranscode) {
    return filePath;
  }

  const transcoded = path.join(jobDir, "video_h264.mp4");
  const ffmpegArgs = needsVideoTranscode
    ? [
        "-y",
        ...FFMPEG_THREAD_ARGS,
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        "-i",
        filePath,
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "22",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-ac",
        "2",
        "-movflags",
        "+faststart",
        transcoded,
      ]
    : [
        "-y",
        ...FFMPEG_THREAD_ARGS,
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        "-i",
        filePath,
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-ac",
        "2",
        "-movflags",
        "+faststart",
        transcoded,
      ];

  await run("ffmpeg", ffmpegArgs);
  await fs.promises.unlink(filePath);
  return transcoded;
}

/**
 * Validate audio stream presence and ensure MP3 codec (`libmp3lame`).
 * Immediately unlinks the pre-transcode file when conversion occurs.
 */
export async function ensureMp3Audio(filePath, jobDir) {
  const { audio } = await probeCodecs(filePath);
  if (!audio) {
    throw userError("No audio track found in this link");
  }

  if (audio === "mp3" && path.extname(filePath).toLowerCase() === ".mp3") {
    return filePath;
  }

  const mp3Path = path.join(jobDir, "audio_final.mp3");
  await run("ffmpeg", [
    "-y",
    ...FFMPEG_THREAD_ARGS,
    ...FFMPEG_SAFE_INPUT_PROTOCOLS,
    "-i",
    filePath,
    "-vn",
    "-c:a",
    "libmp3lame",
    "-q:a",
    "2",
    mp3Path,
  ]);
  await fs.promises.unlink(filePath);
  return mp3Path;
}

async function extractTikTokAudioViaVideoRewrite(canonicalUrl, jobDir) {
  if (!/\/photo\/\d+/i.test(canonicalUrl)) return null;
  const videoUrl = canonicalUrl.replace(/\/photo\/(\d+)/i, "/video/$1");
  await assertSafePublicUrl(videoUrl);
  const outputTemplate = path.join(jobDir, "tt_audio.%(ext)s");
  const out = await run("yt-dlp", [
    "--no-playlist",
    "--no-live-from-start",
    "--max-filesize",
    "200M",
    "--no-progress",
    ...getYtDlpSecurityArgs(true, "", jobDir),
    "-f",
    "bestaudio/best",
    "-x",
    "--audio-format",
    "mp3",
    "--audio-quality",
    "0",
    "--print",
    "after_move:title",
    "-o",
    outputTemplate,
    "--",
    videoUrl,
  ]);
  if (/does not pass filter/i.test(out || "")) {
    throw classifyMatchFilterError(out);
  }
  const printedTitle = (out || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
  assertSafeContentMetadata(printedTitle);
  const files = (await fs.promises.readdir(jobDir)).filter(
    (f) => f.startsWith("tt_audio.") && !f.endsWith(".part") && !f.endsWith(".ytdl"),
  );
  if (files.length === 0) return null;
  const filePath = await ensureMp3Audio(path.join(jobDir, files[0]), jobDir);
  return { filePath, printedTitle };
}

/**
 * Download high-quality MP3 audio for `.cdl` (`2` / `mp3`).
 * @returns {Promise<{ filePath: string, sizeInMB: number, fileName: string, cleanup: () => Promise<void> }>}
 */
export async function downloadAudioMp3(url, preferredTitle = "") {
  const resolved = await resolveTikTokUrl(url);
  assertSafeContentMetadata(preferredTitle);

  return withJobDir("audio", async (jobDir, cleanup) => {
    const tikwm = createTikTokFallbackController(url, resolved, () =>
      downloadTikTokViaTikWm(resolved.canonicalUrl, jobDir, {
        preferHd: false,
        audioOnly: true,
      }),
    );

    const finishTikWmAudio = async (tikwmRes) => {
      if (!tikwmRes?.filePath) return null;
      const filePath = await ensureMp3Audio(tikwmRes.filePath, jobDir);
      const sizeInMB = fs.statSync(filePath).size / (1024 * 1024);
      const safeTitle = sanitizeFileName(preferredTitle || tikwmRes.title || "audio");
      return {
        filePath,
        sizeInMB,
        fileName: `${safeTitle}.mp3`,
        cleanup,
      };
    };

    if (resolved.isPhotoMode) {
      let filePath = null;
      let fallbackTitle = "";
      const meta = await extractTikTokPhotoCarousel(resolved.canonicalUrl);
      if (meta?.title) fallbackTitle = meta.title;
      if (meta?.audioUrl) {
        try {
          const rawAudio = path.join(jobDir, "carousel_audio_raw.bin");
          await downloadSafeBinary(meta.audioUrl, rawAudio, MAX_AUDIO_BYTES);
          filePath = await ensureMp3Audio(rawAudio, jobDir);
        } catch {
          filePath = null;
        }
      }
      if (!filePath) {
        const rewritten = await extractTikTokAudioViaVideoRewrite(resolved.canonicalUrl, jobDir);
        if (rewritten) {
          filePath = rewritten.filePath;
          if (!fallbackTitle) fallbackTitle = rewritten.printedTitle;
        }
      }
      if (!filePath) {
        throw userError("This TikTok photo post has no audio track.");
      }
      const sizeInMB = fs.statSync(filePath).size / (1024 * 1024);
      const safeTitle = sanitizeFileName(preferredTitle || fallbackTitle || "audio");
      return {
        filePath,
        sizeInMB,
        fileName: `${safeTitle}.mp3`,
        cleanup,
      };
    }

    const preemptAudio = await finishTikWmAudio(await tikwm.tryPreempt());
    if (preemptAudio) return preemptAudio;

    const outputTemplate = path.join(jobDir, "audio.%(ext)s");
    let out;
    try {
      out = await run("yt-dlp", [
        "--no-playlist",
        "--no-live-from-start",
        "--max-filesize",
        "200M",
        "--no-progress",
        ...getYtDlpSecurityArgs(true, "duration <? 3600", jobDir),
        "-f",
        "bestaudio/best",
        "-x",
        "--audio-format",
        "mp3",
        "--audio-quality",
        "0",
        "--print",
        "after_move:title",
        "-o",
        outputTemplate,
        "--",
        resolved.canonicalUrl,
      ]);
    } catch (err) {
      if (err?.isContentBlock || err?.isAuthRequired || /NSFW or age-restricted/i.test(err?.message)) {
        throw err;
      }
      const fallbackAudio = await finishTikWmAudio(await tikwm.tryFallback());
      if (fallbackAudio) return fallbackAudio;

      if (
        isPinterestUrl(url) ||
        isPinterestUrl(resolved.canonicalUrl) ||
        /Requested format is not available|Unsupported URL/i.test(err?.rawStderr || err?.message || "")
      ) {
        const pinMeta = await resolvePinterestMedia(resolved.canonicalUrl).catch(() => null);
        if (pinMeta && (pinMeta.kind === "image" || pinMeta.kind === "carousel")) {
          throw userError(
            "This Pinterest Pin is an image and has no audio track. Use `.c`, `.csc`, or reply `1` to get it.",
          );
        }
      }
      throw err;
    }

    if (/does not pass filter/i.test(out || "")) {
      throw classifyMatchFilterError(out);
    }
    const printedTitle = (out || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
    assertSafeContentMetadata(printedTitle);
    const files = (await fs.promises.readdir(jobDir)).filter(
      (f) => f.startsWith("audio.") && !f.endsWith(".part") && !f.endsWith(".ytdl"),
    );
    if (files.length === 0) {
      throw userError("Could not download audio. It may be unavailable or over 200 MB.");
    }

    const rawFilePath = path.join(jobDir, files[0]);
    const filePath = await ensureMp3Audio(rawFilePath, jobDir);
    const sizeInMB = fs.statSync(filePath).size / (1024 * 1024);
    const safeTitle = sanitizeFileName(preferredTitle || printedTitle || "audio");

    return {
      filePath,
      sizeInMB,
      fileName: `${safeTitle}.mp3`,
      cleanup,
    };
  });
}

/**
 * Download up to MAX_CAROUSEL_SLIDES (10) validated slide images (concurrency 3)
 * and optional background MP3 audio into jobDir.
 */
async function resolveCarouselPost(url, jobDir, existingAudioPath = null, preResolvedMeta = null) {
  const meta = preResolvedMeta?.slideUrls?.length
    ? preResolvedMeta
    : await extractCarouselMetadata(url);
  if (!meta || !meta.slideUrls?.length) return null;

  const totalAvailSlides = meta.slideUrls.length;
  const targetUrls = meta.slideUrls.slice(0, MAX_CAROUSEL_SLIDES);
  const slides = new Array(targetUrls.length);
  const slideCodecs = new Array(targetUrls.length);
  let cursor = 0;
  let aborted = false;

  const worker = async () => {
    while (cursor < targetUrls.length && !aborted) {
      const idx = cursor++;
      const slideUrl = targetUrls[idx];
      const slidePath = path.join(jobDir, `slide_${String(idx + 1).padStart(3, "0")}.jpg`);
      try {
        await downloadSafeBinary(slideUrl, slidePath, MAX_SLIDE_BYTES);
        const { video } = await probeCodecs(slidePath);
        if (!video) {
          throw new Error(`Downloaded carousel slide ${idx + 1} is not a valid image`);
        }
        slideCodecs[idx] = video;
        slides[idx] = slidePath;
      } catch (err) {
        aborted = true;
        throw err;
      }
    }
  };

  const results = await Promise.allSettled(
    Array.from({ length: Math.min(CAROUSEL_CONCURRENCY, targetUrls.length) }, () => worker()),
  );
  const firstErr = results.find((r) => r.status === "rejected");
  if (firstErr) throw firstErr.reason;

  let audioPath = null;
  if (existingAudioPath && fs.existsSync(existingAudioPath)) {
    try {
      audioPath = await ensureMp3Audio(existingAudioPath, jobDir);
    } catch {
      audioPath = null;
    }
  }
  if (!audioPath && meta.audioUrl) {
    try {
      const rawAudio = path.join(jobDir, "carousel_audio_raw.bin");
      await downloadSafeBinary(meta.audioUrl, rawAudio, MAX_AUDIO_BYTES);
      audioPath = await ensureMp3Audio(rawAudio, jobDir);
    } catch {
      audioPath = null;
    }
  }
  if (!audioPath && meta.canonicalUrl && /\/photo\/\d+/i.test(meta.canonicalUrl)) {
    try {
      const rewritten = await extractTikTokAudioViaVideoRewrite(meta.canonicalUrl, jobDir);
      if (rewritten) audioPath = rewritten.filePath;
    } catch {
      audioPath = null;
    }
  }

  if (slides.length === 1) {
    const firstUrl = targetUrls[0] || "";
    if (/\.gif(\?|$)/i.test(firstUrl) || slideCodecs[0] === "gif") {
      const gifMp4 = path.join(jobDir, "gif_loop.mp4");
      await run("ffmpeg", [
        "-y",
        ...FFMPEG_THREAD_ARGS,
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        "-i",
        slides[0],
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
        "-c:v",
        "libx264",
        "-profile:v",
        "high",
        "-level:v",
        "4.1",
        "-preset",
        "fast",
        "-crf",
        "20",
        "-an",
        "-movflags",
        "+faststart",
        gifMp4,
      ]);
      const sizeInMB = fs.statSync(gifMp4).size / (1024 * 1024);
      return {
        filePath: gifMp4,
        sizeInMB,
        isGif: true,
      };
    }
  }

  return {
    kind: "carousel",
    slides,
    totalAvailSlides,
    audioPath,
  };
}

async function splitStatusIfOver60s(optimizedFilePath, jobDir) {
  const { duration } = await probeCodecs(optimizedFilePath);
  if (duration <= 60) {
    return [{ filePath: optimizedFilePath, partNumber: 1, totalParts: 1 }];
  }

  const segmentPattern = path.join(jobDir, "status_part_%03d.mp4");
  await run("ffmpeg", [
    "-y",
    ...FFMPEG_THREAD_ARGS,
    ...FFMPEG_SAFE_INPUT_PROTOCOLS,
    "-i",
    optimizedFilePath,
    "-c",
    "copy",
    "-map",
    "0",
    "-segment_time",
    "58",
    "-f",
    "segment",
    "-reset_timestamps",
    "1",
    segmentPattern,
  ]);

  // Fix #8: immediately remove unsplit optimized file after segmentation
  await fs.promises.unlink(optimizedFilePath);

  const segmentFiles = (await fs.promises.readdir(jobDir))
    .filter((name) => /^status_part_\d+\.mp4$/.test(name))
    .sort();

  if (segmentFiles.length === 0) {
    throw new Error("Failed to split Status video into segments");
  }

  const totalParts = segmentFiles.length;
  return segmentFiles.map((name, idx) => ({
    filePath: path.join(jobDir, name),
    partNumber: idx + 1,
    totalParts,
  }));
}

/**
 * Render carousel slide images + optional background audio into a 1080x1920
 * WhatsApp Status HD slideshow MP4 (3.0s per slide) and auto-split if > 60s.
 * @returns {Promise<Array<{ filePath: string, partNumber: number, totalParts: number }>>}
 */
export async function buildCarouselStatusVideo(slides, audioPath, jobDir) {
  if (!Array.isArray(slides) || slides.length === 0) {
    throw new Error("No slides provided for Status slideshow");
  }

  const normPaths = new Array(slides.length);
  let slideCursor = 0;
  let aborted = false;
  const normWorker = async () => {
    while (slideCursor < slides.length && !aborted) {
      const i = slideCursor++;
      const normName = `norm_${String(i + 1).padStart(3, "0")}.jpg`;
      const normPath = path.join(jobDir, normName);
      try {
        await run("ffmpeg", [
          "-y",
          ...FFMPEG_THREAD_ARGS,
          ...FFMPEG_SAFE_INPUT_PROTOCOLS,
          "-i",
          slides[i],
          "-frames:v",
          "1",
          "-vf",
          "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p",
          "-q:v",
          "2",
          normPath,
        ]);
        normPaths[i] = { normName, normPath };
      } catch (err) {
        aborted = true;
        throw err;
      }
    }
  };
  const normResults = await Promise.allSettled(
    Array.from({ length: Math.min(2, slides.length) }, () => normWorker()),
  );
  const firstNormErr = normResults.find((r) => r.status === "rejected");
  if (firstNormErr) throw firstNormErr.reason;

  const concatLines = ["ffconcat version 1.0"];
  for (const item of normPaths) {
    concatLines.push(`file '${item.normName}'`);
    concatLines.push("duration 3.0");
  }
  concatLines.push(`file '${normPaths[normPaths.length - 1].normName}'`);

  const concatTxtPath = path.join(jobDir, "slides_concat.txt");
  await fs.promises.writeFile(concatTxtPath, `${concatLines.join("\n")}\n`);

  const totalDurationSec = slides.length * 3;
  const slideshowPath = path.join(jobDir, "carousel_status.mp4");
  const hasAudio = Boolean(audioPath && fs.existsSync(audioPath));
  const audioInputArgs = hasAudio
    ? [...FFMPEG_SAFE_INPUT_PROTOCOLS, "-stream_loop", "-1", "-i", audioPath]
    : ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100"];

  await run("ffmpeg", [
    "-y",
    ...FFMPEG_THREAD_ARGS,
    ...FFMPEG_SAFE_INPUT_PROTOCOLS,
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatTxtPath,
    ...audioInputArgs,
    "-t",
    String(totalDurationSec),
    "-c:v",
    "libx264",
    "-profile:v",
    "high",
    "-level:v",
    "4.2",
    "-r",
    "30",
    "-crf",
    "21",
    "-maxrate",
    "3800k",
    "-bufsize",
    "7600k",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ac",
    "2",
    "-shortest",
    "-movflags",
    "+faststart",
    slideshowPath,
  ]);

  for (const item of normPaths) {
    await fs.promises.unlink(item.normPath).catch(() => {});
  }

  return splitStatusIfOver60s(slideshowPath, jobDir);
}

/**
 * Download a WhatsApp-safe (H.264/AAC MP4) video or multi-slide photo carousel
 * for `.c <url>` or `.cdl` (`1` / `mp4`).
 */
export async function downloadVideo(url, preResolvedMeta = null) {
  const resolved = await resolveTikTokUrl(url);

  return withJobDir("", async (jobDir, cleanup) => {
    const tikwm = createTikTokFallbackController(url, resolved, () =>
      downloadTikTokViaTikWm(resolved.canonicalUrl, jobDir, {
        preferHd: true,
        resolveCarousel: resolveCarouselPost,
      }),
    );

    const finishTikWmVideo = async (tikwmRes) => {
      if (!tikwmRes) return null;
      if (tikwmRes.kind === "carousel" || tikwmRes.isGif) {
        return { ...tikwmRes, cleanup };
      }
      if (tikwmRes.filePath) {
        const filePath = await ensureWhatsAppCodecs(tikwmRes.filePath, jobDir);
        const sizeInMB = fs.statSync(filePath).size / (1024 * 1024);
        return { filePath, sizeInMB, cleanup };
      }
      return null;
    };

    if (preResolvedMeta?.slideUrls?.length) {
      const carousel = await resolveCarouselPost(
        resolved.canonicalUrl,
        jobDir,
        null,
        preResolvedMeta,
      );
      if (carousel) {
        return { ...carousel, cleanup };
      }
    }

    if (!resolved.isPhotoMode) {
      const preemptVideo = await finishTikWmVideo(await tikwm.tryPreempt());
      if (preemptVideo) return preemptVideo;

      try {
        const rawPath = await downloadRawToJobDir(resolved.canonicalUrl, jobDir, {
          maxDurationSec: 1800,
        });
        const filePath = await ensureWhatsAppCodecs(rawPath, jobDir);
        const sizeInMB = fs.statSync(filePath).size / (1024 * 1024);
        return { filePath, sizeInMB, cleanup };
      } catch (err) {
        if (err?.isContentBlock || err?.isAuthRequired || /NSFW or age-restricted/i.test(err?.message)) {
          throw err;
        }
        const fallbackVideo = await finishTikWmVideo(await tikwm.tryFallback());
        if (fallbackVideo) return fallbackVideo;

        if (!tikwm.shouldSkipCarouselAfterAttempt) {
          const rawCandidate = path.join(jobDir, "video.mp4");
          const carousel = await resolveCarouselPost(
            resolved.canonicalUrl,
            jobDir,
            fs.existsSync(rawCandidate) ? rawCandidate : null,
          );
          if (carousel) {
            return { ...carousel, cleanup };
          }
        }
        throw err;
      }
    }

    const carousel = await resolveCarouselPost(resolved.canonicalUrl, jobDir);
    if (!carousel) {
      throw userError("Could not extract slides from this photo post.");
    }
    return { ...carousel, cleanup };
  });
}

/**
 * Transcode raw video to WhatsApp Status HD sweet-spot specs (preserving native FPS),
 * immediately unlink raw file, and split into 58s segments if duration > 60s.
 * @returns {Promise<Array<{ filePath: string, partNumber: number, totalParts: number }>>}
 */
export async function optimizeAndSplitForStatus(rawFilePath, jobDir) {
  const { video } = await probeCodecs(rawFilePath);
  if (!video) {
    throw userError("No video found at that link.");
  }

  const optimizedFilePath = path.join(jobDir, "status_opt.mp4");
  await run("ffmpeg", [
    "-y",
    ...FFMPEG_THREAD_ARGS,
    ...FFMPEG_SAFE_INPUT_PROTOCOLS,
    "-i",
    rawFilePath,
    "-vf",
    STATUS_SCALE_FILTER,
    "-fps_mode",
    "passthrough",
    "-c:v",
    "libx264",
    "-profile:v",
    "high",
    "-level:v",
    "4.2",
    "-preset",
    "fast",
    "-crf",
    "21",
    "-maxrate",
    "4000k",
    "-bufsize",
    "8000k",
    "-pix_fmt",
    "yuv420p",
    "-force_key_frames",
    "expr:gte(t,n_forced*2)",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ac",
    "2",
    "-movflags",
    "+faststart",
    optimizedFilePath,
  ]);

  // Fix #8: immediately remove raw source file so two copies never sit on disk
  await fs.promises.unlink(rawFilePath);

  return splitStatusIfOver60s(optimizedFilePath, jobDir);
}

/**
 * Download, optimize for WhatsApp Status HD (preserving native FPS or building a
 * 1080x1920 slideshow from photo carousels), and auto-split if > 60s.
 * @returns {Promise<{ parts: Array<{ filePath: string, partNumber: number, totalParts: number }>, cleanup: () => Promise<void> }>}
 */
export async function downloadAndOptimizeForStatus(url) {
  const resolved = await resolveTikTokUrl(url);

  return withJobDir("", async (jobDir, cleanup) => {
    const tikwm = createTikTokFallbackController(url, resolved, () =>
      downloadTikTokViaTikWm(resolved.canonicalUrl, jobDir, {
        preferHd: true,
        resolveCarousel: resolveCarouselPost,
      }),
    );

    const finishTikWmStatus = async (tikwmRes) => {
      if (!tikwmRes) return null;
      if (tikwmRes.kind === "carousel") {
        const slideList = tikwmRes.slides || (tikwmRes.filePath ? [tikwmRes.filePath] : []);
        const parts = await buildCarouselStatusVideo(slideList, tikwmRes.audioPath || null, jobDir);
        return { parts, cleanup };
      }
      if (tikwmRes.filePath) {
        const parts = await optimizeAndSplitForStatus(tikwmRes.filePath, jobDir);
        return { parts, cleanup };
      }
      return null;
    };

    const finishCarouselStatus = async (carousel) => {
      if (carousel.isGif && carousel.filePath) {
        const parts = await optimizeAndSplitForStatus(carousel.filePath, jobDir);
        return { parts, cleanup };
      }
      const slideList = carousel.slides || (carousel.filePath ? [carousel.filePath] : []);
      const parts = await buildCarouselStatusVideo(slideList, carousel.audioPath || null, jobDir);
      return { parts, cleanup };
    };

    if (!resolved.isPhotoMode) {
      const preemptStatus = await finishTikWmStatus(await tikwm.tryPreempt());
      if (preemptStatus) return preemptStatus;

      try {
        const rawFilePath = await downloadRawToJobDir(resolved.canonicalUrl, jobDir, {
          maxDurationSec: 600,
        });
        const parts = await optimizeAndSplitForStatus(rawFilePath, jobDir);
        return { parts, cleanup };
      } catch (err) {
        if (err?.isContentBlock || err?.isAuthRequired || /NSFW or age-restricted/i.test(err?.message)) {
          throw err;
        }
        const fallbackStatus = await finishTikWmStatus(await tikwm.tryFallback());
        if (fallbackStatus) return fallbackStatus;

        if (!tikwm.shouldSkipCarouselAfterAttempt) {
          const rawCandidate = path.join(jobDir, "video.mp4");
          const carousel = await resolveCarouselPost(
            resolved.canonicalUrl,
            jobDir,
            fs.existsSync(rawCandidate) ? rawCandidate : null,
          );
          if (carousel) {
            return finishCarouselStatus(carousel);
          }
        }
        throw err;
      }
    }

    const carousel = await resolveCarouselPost(resolved.canonicalUrl, jobDir);
    if (!carousel) {
      throw userError("Could not extract slides from this photo post.");
    }
    return finishCarouselStatus(carousel);
  });
}

/**
 * Fast clipped downloader for `.cscs` sound stickers: downloads only the first
 * `maxDurationSec` seconds (or audio-only clip) at <=720p, skipping H.264/MP3 transcode.
 */
export async function downloadClipForSoundSticker(
  url,
  { maxDurationSec = 10, audioOnly = false } = {},
) {
  const resolved = await resolveTikTokUrl(url);

  return withJobDir("ssclip", async (jobDir, cleanup) => {
    const tikwm = createTikTokFallbackController(url, resolved, () =>
      downloadTikTokViaTikWm(resolved.canonicalUrl, jobDir, {
        preferHd: false,
        audioOnly,
        maxVideoBytes: 50 * 1024 * 1024,
        timeoutMs: 60_000,
        resolveCarousel: resolveCarouselPost,
      }),
    );

    const finishTikWmClip = (tikwmRes) => {
      if (!tikwmRes) return null;
      if (tikwmRes.kind === "carousel" || tikwmRes.isGif) {
        return { ...tikwmRes, cleanup };
      }
      if (tikwmRes.filePath) {
        return { filePath: tikwmRes.filePath, cleanup };
      }
      return null;
    };

    if (resolved.isPhotoMode) {
      if (audioOnly) {
        let filePath = null;
        const meta = await extractTikTokPhotoCarousel(resolved.canonicalUrl);
        if (meta?.audioUrl) {
          try {
            const rawAudio = path.join(jobDir, "carousel_audio_raw.bin");
            await downloadSafeBinary(meta.audioUrl, rawAudio, MAX_AUDIO_BYTES);
            filePath = rawAudio;
          } catch {
            filePath = null;
          }
        }
        if (!filePath) {
          const rewritten = await extractTikTokAudioViaVideoRewrite(resolved.canonicalUrl, jobDir);
          if (rewritten) filePath = rewritten.filePath;
        }
        if (!filePath) {
          throw userError("This TikTok photo post has no audio track.");
        }
        return { filePath, cleanup };
      }

      const carousel = await resolveCarouselPost(resolved.canonicalUrl, jobDir);
      if (!carousel) {
        throw userError("Could not extract slides from this photo post.");
      }
      return { ...carousel, cleanup };
    }

    const preemptClip = finishTikWmClip(await tikwm.tryPreempt());
    if (preemptClip) return preemptClip;

    const fmt = audioOnly
      ? "bestaudio/best"
      : "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best";
    const outputTemplate = path.join(jobDir, "clip.%(ext)s");
    const runSectioned = () =>
      run(
        "yt-dlp",
        [
          "--no-playlist",
          "--no-live-from-start",
          "--max-filesize",
          "150M",
          "--no-progress",
          "--download-sections",
          `*0-${maxDurationSec}`,
          ...getYtDlpSecurityArgs(true, "", jobDir),
          "-f",
          fmt,
          "--print",
          "after_move:title",
          "-o",
          outputTemplate,
          "--",
          resolved.canonicalUrl,
        ],
        60_000,
      );

    let out;
    try {
      out = await runSectioned();
    } catch (err) {
      if (err?.isContentBlock || err?.isAuthRequired || /NSFW or age-restricted/i.test(err?.message)) {
        throw err;
      }
      const staleClips = (await fs.promises.readdir(jobDir)).filter((f) => f.startsWith("clip."));
      await Promise.all(
        staleClips.map((f) => fs.promises.unlink(path.join(jobDir, f)).catch(() => {})),
      );
      // Retry without --download-sections for extractors that reject section ranges
      try {
        out = await run(
          "yt-dlp",
          [
            "--no-playlist",
            "--no-live-from-start",
            "--max-filesize",
            "100M",
            "--no-progress",
            ...getYtDlpSecurityArgs(true, "duration <? 600", jobDir),
            "-f",
            fmt,
            "--print",
            "after_move:title",
            "-o",
            outputTemplate,
            "--",
            resolved.canonicalUrl,
          ],
          90_000,
        );
      } catch (retryErr) {
        if (
          retryErr?.isContentBlock ||
          retryErr?.isAuthRequired ||
          /NSFW or age-restricted/i.test(retryErr?.message)
        ) {
          throw retryErr;
        }
        const fallbackClip = finishTikWmClip(await tikwm.tryFallback());
        if (fallbackClip) return fallbackClip;

        if (!audioOnly && !tikwm.shouldSkipCarouselAfterAttempt) {
          const rawCandidate = path.join(jobDir, "clip.mp4");
          const carousel = await resolveCarouselPost(
            resolved.canonicalUrl,
            jobDir,
            fs.existsSync(rawCandidate) ? rawCandidate : null,
          );
          if (carousel) {
            return { ...carousel, cleanup };
          }
        }
        throw retryErr;
      }
    }

    if (/does not pass filter/i.test(out || "")) {
      throw classifyMatchFilterError(out);
    }
    const printedTitle = (out || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
    assertSafeContentMetadata(printedTitle);

    const files = (await fs.promises.readdir(jobDir)).filter(
      (f) => f.startsWith("clip.") && !f.endsWith(".part") && !f.endsWith(".ytdl"),
    );
    if (files.length === 0) {
      throw userError("Could not download media. It may be unavailable or over the size limit.");
    }

    const clipPath = path.join(jobDir, files[0]);
    if (!audioOnly) {
      const { video } = await probeCodecs(clipPath);
      if (!video) {
        await fs.promises.unlink(clipPath).catch(() => {});
        const fallbackClip = finishTikWmClip(await tikwm.tryFallback());
        if (fallbackClip) return fallbackClip;

        if (!tikwm.shouldSkipCarouselAfterAttempt) {
          const carousel = await resolveCarouselPost(resolved.canonicalUrl, jobDir, null);
          if (carousel) {
            return { ...carousel, cleanup };
          }
        }
        throw userError("No video found at that link.");
      }
    }

    return {
      filePath: clipPath,
      cleanup,
    };
  });
}
