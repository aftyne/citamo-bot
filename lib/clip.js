// lib/clip.js — timestamp parser, range resolver, & 1080p H.264/AAC video clipper
import fs from "node:fs";
import path from "node:path";
import { assertSafeContentMetadata, userError } from "./net-safety.js";
import {
  FFMPEG_SAFE_INPUT_PROTOCOLS,
  FFMPEG_THREAD_ARGS,
  classifyMatchFilterError,
  getYtDlpSecurityArgs,
  probeCodecs,
  run,
  withJobDir,
} from "./process-runner.js";
import {
  createTikTokFallbackController,
  downloadTikTokViaTikWm,
  isPinterestUrl,
  resolvePinterestMedia,
  resolveTikTokUrl,
} from "./scrapers.js";

export const MAX_CLIP_INPUT_BYTES = 50 * 1024 * 1024;
export const MAX_CLIP_DURATION_SEC = 120;
export const MIN_CLIP_DURATION_SEC = 0.2;
export const MAX_CLIP_URL_FALLBACK_DURATION_SEC = 900;

const CLIP_FORMAT =
  "bestvideo[height<=1080][ext=mp4][vcodec^=avc]+bestaudio[ext=m4a]/bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080][ext=mp4]/best[height<=1080]/best";

const CLIP_SCALE_FILTER =
  "scale='if(gt(iw,ih),min(1920,iw),min(1080,iw))':'if(gt(iw,ih),min(1080,ih),min(1920,ih))':force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2";

const RANGE_SYNTAX_MSG =
  "Invalid time range. Examples: `0:10-0:30`, `0:10 +20s`, or `0:10-`.";

/**
 * Parse a timestamp (`SS`, `SSs`, `MM:SS`, `HH:MM:SS`, optional decimals) into seconds.
 */
export function parseTimestamp(token) {
  const s = String(token ?? "").trim();
  if (!s) return null;

  let seconds = null;
  let m = s.match(/^(\d+(?:\.\d+)?)s?$/i);
  if (m) {
    seconds = Number(m[1]);
  } else if ((m = s.match(/^(\d{1,3}):([0-5]?\d(?:\.\d+)?)$/))) {
    seconds = Number(m[1]) * 60 + Number(m[2]);
  } else if ((m = s.match(/^(\d{1,2}):([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/))) {
    seconds = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }

  if (seconds === null || !Number.isFinite(seconds) || seconds < 0 || seconds > 86400) {
    return null;
  }
  return Math.round(seconds * 1000) / 1000;
}

/**
 * Parse `.cclip` / `.cc` arguments (timestamps and optional URL in any position).
 */
export function parseClipArgs(tokens = [], { allowUrl = true } = {}) {
  let url = null;
  const timeTokens = [];

  for (const raw of tokens) {
    const token = String(raw ?? "").trim();
    if (!token) continue;
    if (/^https?:\/\//i.test(token)) {
      if (!allowUrl) {
        throw userError("Send only the time range (e.g. `0:10-0:30`).");
      }
      if (url) {
        throw userError("Provide only one link.");
      }
      url = token;
    } else {
      timeTokens.push(token);
    }
  }

  if (timeTokens.length === 0) {
    return { url, startSec: null, endSec: null, durationSec: null, hasRange: false };
  }

  const normalized =
    timeTokens.length === 3 && timeTokens[1] === "-"
      ? [timeTokens[0], timeTokens[2]]
      : timeTokens;

  if (normalized.length === 1) {
    const t = normalized[0];
    if (t.includes("+")) {
      const parts = t.split("+");
      if (parts.length !== 2) throw userError(RANGE_SYNTAX_MSG);
      const startSec = parseTimestamp(parts[0]);
      const durationSec = parseTimestamp(parts[1]);
      if (startSec === null || durationSec === null || durationSec <= 0) {
        throw userError(RANGE_SYNTAX_MSG);
      }
      return { url, startSec, endSec: null, durationSec, hasRange: true };
    }

    if (t.includes("-")) {
      const parts = t.split("-");
      if (parts.length !== 2) throw userError(RANGE_SYNTAX_MSG);
      const [left, right] = parts;
      if (!left && !right) throw userError(RANGE_SYNTAX_MSG);

      if (!left) {
        const endSec = parseTimestamp(right);
        if (endSec === null || endSec <= 0) throw userError(RANGE_SYNTAX_MSG);
        return { url, startSec: 0, endSec, durationSec: null, hasRange: true };
      }

      if (!right) {
        const startSec = parseTimestamp(left);
        if (startSec === null) throw userError(RANGE_SYNTAX_MSG);
        return { url, startSec, endSec: null, durationSec: null, hasRange: true };
      }

      const startSec = parseTimestamp(left);
      const endSec = parseTimestamp(right);
      if (startSec === null || endSec === null) throw userError(RANGE_SYNTAX_MSG);
      if (endSec <= startSec) {
        throw userError("End time must be after start time.", { code: "INVALID_RANGE_ORDER" });
      }
      return { url, startSec, endSec, durationSec: null, hasRange: true };
    }

    const startSec = parseTimestamp(t);
    if (startSec === null) throw userError(RANGE_SYNTAX_MSG);
    return { url, startSec, endSec: null, durationSec: null, hasRange: true };
  }

  if (normalized.length === 2) {
    const [t1, t2] = normalized;
    if (t2.startsWith("+")) {
      const startSec = parseTimestamp(t1);
      const durationSec = parseTimestamp(t2.slice(1));
      if (startSec === null || durationSec === null || durationSec <= 0) {
        throw userError(RANGE_SYNTAX_MSG);
      }
      return { url, startSec, endSec: null, durationSec, hasRange: true };
    }

    const startSec = parseTimestamp(t1);
    const endSec = parseTimestamp(t2);
    if (startSec === null || endSec === null) throw userError(RANGE_SYNTAX_MSG);
    if (endSec <= startSec) {
      throw userError("End time must be after start time.", { code: "INVALID_RANGE_ORDER" });
    }
    return { url, startSec, endSec, durationSec: null, hasRange: true };
  }

  throw userError(RANGE_SYNTAX_MSG);
}

/**
 * Format seconds as `M:SS` or `H:MM:SS` (with `.d` when fractional).
 */
export function formatClipTimestamp(seconds) {
  const safeSec = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const totalTenths = Math.round(safeSec * 10);
  const whole = Math.floor(totalTenths / 10);
  const frac = totalTenths % 10;

  const hrs = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const fracSuffix = frac > 0 ? `.${frac}` : "";

  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}${fracSuffix}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}${fracSuffix}`;
}

/**
 * Clamp and validate a requested clip window against actual video duration and the 2-minute cap.
 */
export function resolveClipWindow({ startSec, endSec, durationSec }, videoDuration = 0) {
  const start = Number(startSec ?? 0);
  if (!Number.isFinite(start) || start < 0) {
    throw userError(RANGE_SYNTAX_MSG);
  }

  if (videoDuration > 0 && start >= videoDuration - 0.05) {
    throw userError(
      `Start time (${formatClipTimestamp(start)}) is past the video length (${formatClipTimestamp(videoDuration)}).`,
    );
  }

  let requestedEnd;
  if (durationSec !== null && durationSec !== undefined) {
    requestedEnd = start + durationSec;
  } else if (endSec !== null && endSec !== undefined) {
    requestedEnd = endSec;
  } else {
    requestedEnd = videoDuration > 0 ? videoDuration : start + MAX_CLIP_DURATION_SEC;
  }

  const clampedToVideo = videoDuration > 0 && requestedEnd > videoDuration + 0.05;
  const endAfterVideo = videoDuration > 0 ? Math.min(requestedEnd, videoDuration) : requestedEnd;

  const maxAllowedEnd = start + MAX_CLIP_DURATION_SEC;
  const cappedAtMax = endAfterVideo > maxAllowedEnd + 0.001;
  const finalEnd = Math.min(endAfterVideo, maxAllowedEnd);

  const finalDuration = Number((finalEnd - start).toFixed(3));
  if (finalDuration < MIN_CLIP_DURATION_SEC) {
    throw userError("Clip is too short (minimum 0.2s).");
  }

  return {
    startSec: Number(start.toFixed(3)),
    endSec: Number(finalEnd.toFixed(3)),
    durationSec: finalDuration,
    cappedAtMax,
    clampedToVideo,
  };
}

/**
 * Build a concise, mobile-scannable WhatsApp caption for a finished clip.
 */
export function buildClipCaption({ startSec, endSec, cappedAtMax = false, asDocument = false }) {
  const notes = [];
  if (cappedAtMax) notes.push("capped at 2:00");
  if (asDocument) notes.push("sent as document over 50 MB");
  const base = `Clip ${formatClipTimestamp(startSec)}-${formatClipTimestamp(endSec)}`;
  return notes.length > 0 ? `${base} (${notes.join(", ")})` : base;
}

async function encodeClipSegment(inputPath, jobDir, { localStartSec = 0, durationSec, hasAudio = true }) {
  const outPath = path.join(jobDir, "clip_out.mp4");
  const args = ["-y", ...FFMPEG_THREAD_ARGS, ...FFMPEG_SAFE_INPUT_PROTOCOLS];
  if (localStartSec > 0) {
    args.push("-ss", String(localStartSec));
  }
  args.push(
    "-i",
    inputPath,
    "-t",
    String(durationSec),
    "-map",
    "0:v:0",
    ...(hasAudio ? ["-map", "0:a:0?"] : []),
    "-vf",
    CLIP_SCALE_FILTER,
    "-c:v",
    "libx264",
    "-preset",
    "fast",
    "-crf",
    "22",
    "-pix_fmt",
    "yuv420p",
    ...(hasAudio ? ["-c:a", "aac", "-b:a", "128k", "-ac", "2"] : ["-an"]),
    "-movflags",
    "+faststart",
    outPath,
  );

  await run("ffmpeg", args);

  if (!fs.existsSync(outPath)) {
    throw userError("Failed to encode video clip.");
  }
  const stat = await fs.promises.stat(outPath);
  if (stat.size === 0) {
    throw userError("Failed to encode video clip.");
  }
  return {
    filePath: outPath,
    sizeInMB: stat.size / (1024 * 1024),
  };
}

/**
 * Probe a local video file and encode a frame-accurate 1080p H.264/AAC clip.
 */
export async function clipLocalVideo(
  inputPath,
  range,
  { existingJobDir = null, existingCleanup = null, unlinkInputAfter = true } = {},
) {
  const runInDir = async (jobDir, cleanup) => {
    const { video, audio, duration } = await probeCodecs(inputPath);
    if (!video) {
      throw userError("No video stream found.");
    }
    const win = resolveClipWindow(range, duration);
    const encoded = await encodeClipSegment(inputPath, jobDir, {
      localStartSec: win.startSec,
      durationSec: win.durationSec,
      hasAudio: Boolean(audio),
    });
    if (unlinkInputAfter) {
      await fs.promises.unlink(inputPath).catch(() => {});
    }
    return {
      ...encoded,
      ...win,
      cleanup,
    };
  };

  if (existingJobDir) {
    const cleanup =
      existingCleanup ||
      (() =>
        fs.promises.rm(existingJobDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 200,
        }));
    try {
      return await runInDir(existingJobDir, cleanup);
    } catch (err) {
      await cleanup().catch(() => {});
      throw err;
    }
  }

  return withJobDir("clip", runInDir);
}

/**
 * Download and clip a remote video URL using `--download-sections` (with full-download
 * and TikWM fallbacks) and encode to frame-accurate 1080p H.264/AAC MP4.
 */
export async function downloadAndClipUrl(url, range) {
  const resolved = await resolveTikTokUrl(url);
  if (resolved.isPhotoMode) {
    throw userError("Only video links can be clipped.");
  }

  if (isPinterestUrl(url) || isPinterestUrl(resolved.canonicalUrl)) {
    try {
      const pinMeta = await resolvePinterestMedia(resolved.canonicalUrl);
      if (pinMeta && (pinMeta.kind === "image" || pinMeta.kind === "carousel")) {
        throw userError("Only video links can be clipped.");
      }
    } catch (err) {
      if (
        err?.isUserSafe ||
        err?.isContentBlock ||
        /NSFW or age-restricted|Blocked|Unsupported|Raw IP/i.test(err?.message)
      ) {
        throw err;
      }
    }
  }

  return withJobDir("clip", async (jobDir, cleanup) => {
    const tikwm = createTikTokFallbackController(url, resolved, () =>
      downloadTikTokViaTikWm(resolved.canonicalUrl, jobDir, {
        preferHd: true,
        maxVideoBytes: 150 * 1024 * 1024,
        resolveCarousel: null,
      }),
    );

    const requestedEnd =
      range.durationSec !== null && range.durationSec !== undefined
        ? range.startSec + range.durationSec
        : range.endSec !== null && range.endSec !== undefined
          ? range.endSec
          : range.startSec + MAX_CLIP_DURATION_SEC;
    const dlEnd = Number(Math.min(requestedEnd, range.startSec + MAX_CLIP_DURATION_SEC).toFixed(3));
    const preCapped = requestedEnd - range.startSec > MAX_CLIP_DURATION_SEC + 0.001;

    const finishFullFile = async (rawPath) => {
      const { video, audio, duration } = await probeCodecs(rawPath);
      if (!video) {
        await fs.promises.unlink(rawPath).catch(() => {});
        throw userError("Only video links can be clipped.");
      }
      const win = resolveClipWindow(range, duration);
      const encoded = await encodeClipSegment(rawPath, jobDir, {
        localStartSec: win.startSec,
        durationSec: win.durationSec,
        hasAudio: Boolean(audio),
      });
      await fs.promises.unlink(rawPath).catch(() => {});
      return {
        ...encoded,
        ...win,
        cleanup,
      };
    };

    const preemptRes = await tikwm.tryPreempt();
    if (preemptRes) {
      if (preemptRes.kind === "carousel") {
        throw userError("Only video links can be clipped.");
      }
      if (preemptRes.filePath) {
        return finishFullFile(preemptRes.filePath);
      }
    }

    const outputTemplate = path.join(jobDir, "raw.%(ext)s");
    const runSectioned = () =>
      run("yt-dlp", [
        "--no-playlist",
        "--no-live-from-start",
        "--max-filesize",
        "150M",
        "--no-progress",
        "--download-sections",
        `*${range.startSec}-${dlEnd}`,
        "--force-keyframes-at-cuts",
        ...getYtDlpSecurityArgs(true, "", jobDir),
        "-f",
        CLIP_FORMAT,
        "--merge-output-format",
        "mp4",
        "--print",
        "after_move:title",
        "--print",
        "after_move:duration",
        "-o",
        outputTemplate,
        "--",
        resolved.canonicalUrl,
      ]);

    const runFullFallback = () =>
      run("yt-dlp", [
        "--no-playlist",
        "--no-live-from-start",
        "--max-filesize",
        "150M",
        "--no-progress",
        ...getYtDlpSecurityArgs(true, `duration <? ${MAX_CLIP_URL_FALLBACK_DURATION_SEC}`, jobDir),
        "-f",
        CLIP_FORMAT,
        "--merge-output-format",
        "mp4",
        "--print",
        "after_move:title",
        "--print",
        "after_move:duration",
        "-o",
        outputTemplate,
        "--",
        resolved.canonicalUrl,
      ]);

    const clearRawFiles = async () => {
      const stale = (await fs.promises.readdir(jobDir)).filter((f) => f.startsWith("raw."));
      await Promise.all(stale.map((f) => fs.promises.unlink(path.join(jobDir, f)).catch(() => {})));
    };

    let out;
    let usedSections = true;
    try {
      out = await runSectioned();
    } catch (err) {
      if (err?.isContentBlock || err?.isAuthRequired || /NSFW or age-restricted/i.test(err?.message)) {
        throw err;
      }
      await clearRawFiles();
      usedSections = false;
      try {
        out = await runFullFallback();
      } catch (retryErr) {
        if (
          retryErr?.isContentBlock ||
          retryErr?.isAuthRequired ||
          /NSFW or age-restricted/i.test(retryErr?.message)
        ) {
          throw retryErr;
        }
        const fallbackRes = await tikwm.tryFallback();
        if (fallbackRes) {
          if (fallbackRes.kind === "carousel") {
            throw userError("Only video links can be clipped.");
          }
          if (fallbackRes.filePath) {
            return finishFullFile(fallbackRes.filePath);
          }
        }
        throw retryErr;
      }
    }

    if (/does not pass filter/i.test(out || "")) {
      throw classifyMatchFilterError(out);
    }

    const lines = (out || "").trim().split(/\r?\n/).filter(Boolean);
    let sourceDuration = 0;
    let printedTitle = "";
    if (lines.length >= 2) {
      const lastLine = lines[lines.length - 1].trim();
      if (/^\d+(?:\.\d+)?$/.test(lastLine)) {
        sourceDuration = Number(lastLine);
        printedTitle = lines.slice(0, -1).join(" ");
      } else if (/^(?:na|none)$/i.test(lastLine)) {
        printedTitle = lines.slice(0, -1).join(" ");
      } else {
        printedTitle = lines.join(" ");
      }
    } else if (lines.length === 1) {
      printedTitle = lines[0];
    }
    assertSafeContentMetadata(printedTitle);

    const files = (await fs.promises.readdir(jobDir)).filter(
      (f) => f.startsWith("raw.") && !f.endsWith(".part") && !f.endsWith(".ytdl"),
    );
    if (files.length === 0) {
      throw userError("Could not download video. It may be unavailable or over 150 MB.");
    }

    const rawPath = path.join(jobDir, files[0]);
    if (!usedSections) {
      return finishFullFile(rawPath);
    }

    const probed = await probeCodecs(rawPath);
    if (!probed.video) {
      await fs.promises.unlink(rawPath).catch(() => {});
      throw userError("Only video links can be clipped.");
    }

    if (sourceDuration > 0 && range.startSec >= sourceDuration - 0.05) {
      await fs.promises.unlink(rawPath).catch(() => {});
      throw userError(
        `Start time (${formatClipTimestamp(range.startSec)}) is past the video length (${formatClipTimestamp(sourceDuration)}).`,
      );
    }

    const appearsFullVideo =
      range.startSec > 0 &&
      sourceDuration > 0 &&
      Math.abs(probed.duration - sourceDuration) < 1.5 &&
      probed.duration > dlEnd - range.startSec + 3;

    if (appearsFullVideo) {
      return finishFullFile(rawPath);
    }

    const effectiveSourceDuration =
      sourceDuration > 0 ? sourceDuration : range.startSec + probed.duration;
    const win = resolveClipWindow(range, effectiveSourceDuration);
    const actualClipDuration = Number(Math.min(win.durationSec, probed.duration).toFixed(3));
    if (actualClipDuration < MIN_CLIP_DURATION_SEC) {
      await fs.promises.unlink(rawPath).catch(() => {});
      throw userError("Clip is too short (minimum 0.2s).");
    }

    const encoded = await encodeClipSegment(rawPath, jobDir, {
      localStartSec: 0,
      durationSec: actualClipDuration,
      hasAudio: Boolean(probed.audio),
    });
    await fs.promises.unlink(rawPath).catch(() => {});

    const cappedAtMax =
      win.cappedAtMax || (preCapped && (!sourceDuration || requestedEnd <= sourceDuration + 0.05));

    return {
      ...encoded,
      startSec: win.startSec,
      endSec: Number((win.startSec + actualClipDuration).toFixed(3)),
      durationSec: actualClipDuration,
      cappedAtMax,
      clampedToVideo: win.clampedToVideo,
      cleanup,
    };
  });
}
