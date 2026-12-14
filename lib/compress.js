import fs from "node:fs";
import path from "node:path";
import { assertSafeLocalMediaHeader, sanitizeFileName, userError } from "./net-safety.js";
import {
  FFMPEG_SAFE_INPUT_PROTOCOLS,
  FFMPEG_THREAD_ARGS,
  UNSAFE_FFMPEG_FORMATS,
  run,
  withJobDir,
} from "./process-runner.js";
import { formatByteSize, probeStaticImage } from "./resize.js";

export const MAX_COMPRESS_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_COMPRESS_VIDEO_BYTES = 50 * 1024 * 1024;
export const MAX_COMPRESS_VIDEO_DURATION_SEC = 600;
export const MIN_IMAGE_TARGET_BYTES = 20 * 1024;
export const MAX_IMAGE_TARGET_BYTES = 15 * 1024 * 1024;
export const MIN_VIDEO_TARGET_BYTES = 500 * 1024;
export const MAX_VIDEO_TARGET_BYTES = 48 * 1024 * 1024;
export const IMAGE_COMPRESS_PRESETS = [200 * 1024, 500 * 1024, 1024 * 1024];
export const VIDEO_COMPRESS_PRESETS = [5 * 1024 * 1024, 10 * 1024 * 1024, 25 * 1024 * 1024];

const FFPROBE_TIMEOUT_MS = 15_000;
const FFMPEG_IMAGE_TIMEOUT_MS = 30_000;
const FFMPEG_VIDEO_PASS_TIMEOUT_MS = 120_000;
const NULL_SINK = process.platform === "win32" ? "NUL" : "/dev/null";

export function parseByteSizeToken(raw = "") {
  const m = String(raw ?? "")
    .trim()
    .match(/^(\d+(?:\.\d+)?)(kb|k|mb|m)$/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = m[2].toLowerCase();
  const multiplier = unit.startsWith("m") ? 1024 * 1024 : 1024;
  const bytes = Math.round(num * multiplier);
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
}

function mergeSplitSizeTokens(tokens = []) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const cur = String(tokens[i] ?? "").trim();
    if (!cur) continue;
    const next = i + 1 < tokens.length ? String(tokens[i + 1] ?? "").trim() : "";
    if (/^\d+(?:\.\d+)?$/.test(cur) && /^(?:kb|k|mb|m)$/i.test(next)) {
      out.push(`${cur}${next}`);
      i += 1;
    } else {
      out.push(cur);
    }
  }
  return out;
}

export function parseCompressArgs(tokens = []) {
  const merged = mergeSplitSizeTokens(tokens);
  let targetBytes = null;
  let asInline = false;

  for (const token of merged) {
    if (/^https?:\/\//i.test(token)) {
      throw userError(
        "Links are not supported for .ccomp. Reply to or caption an image or video.",
      );
    }
    const lower = token.toLowerCase();
    if (lower === "img" || lower === "vid" || lower === "inline") {
      asInline = true;
      continue;
    }
    const parsedSize = parseByteSizeToken(token);
    if (parsedSize !== null) {
      if (targetBytes !== null) {
        throw userError("Provide only one target size.");
      }
      targetBytes = parsedSize;
      continue;
    }
    throw userError(
      "Invalid option. Use a target size like `500kb` or `10mb`, and optional `img` or `vid`.",
    );
  }

  return { targetBytes, asInline };
}

function roundNicePresetBytes(rawBytes) {
  if (rawBytes < 200 * 1024) {
    return Math.round(rawBytes / (10 * 1024)) * (10 * 1024);
  }
  if (rawBytes < 1024 * 1024) {
    return Math.round(rawBytes / (50 * 1024)) * (50 * 1024);
  }
  if (rawBytes < 5 * 1024 * 1024) {
    return Math.round(rawBytes / (100 * 1024)) * (100 * 1024);
  }
  return Math.round(rawBytes / (512 * 1024)) * (512 * 1024);
}

export function selectCompressPresets(mediaKind, origBytes = 0) {
  const base = mediaKind === "video" ? VIDEO_COMPRESS_PRESETS : IMAGE_COMPRESS_PRESETS;
  const minTarget = mediaKind === "video" ? MIN_VIDEO_TARGET_BYTES : MIN_IMAGE_TARGET_BYTES;
  if (!Number.isFinite(origBytes) || origBytes <= 0) {
    return [...base];
  }

  const ceiling = Math.floor(origBytes * 0.95);
  const filtered = base.filter((p) => p < ceiling && p >= minTarget);
  if (filtered.length >= 3 || origBytes <= minTarget * 1.15) {
    return filtered;
  }

  const seen = new Set(filtered);
  const strictCap = Math.floor(origBytes * 0.92);
  for (const frac of [0.25, 0.5, 0.75]) {
    let candidate = roundNicePresetBytes(origBytes * frac);
    candidate = Math.max(minTarget, candidate);
    if (candidate < strictCap && candidate < ceiling) {
      seen.add(candidate);
    }
  }

  const sorted = [...seen].sort((a, b) => a - b);
  if (sorted.length <= 3) return sorted;
  return [sorted[0], sorted[Math.floor(sorted.length / 2)], sorted[sorted.length - 1]];
}

function formatDurationShort(durationSec = 0) {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return "";
  const rounded = Math.round(durationSec);
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function buildCompressMenuText({
  mediaKind,
  origBytes = 0,
  width = 0,
  height = 0,
  durationSec = 0,
  presets = [],
}) {
  const sizeText = formatByteSize(origBytes);
  let header;
  if (mediaKind === "video") {
    const durText = formatDurationShort(durationSec);
    const meta = [durText, sizeText].filter(Boolean).join(", ");
    header = `*Video*${meta ? ` (${meta})` : ""}`;
  } else {
    const dimText = width > 0 && height > 0 ? `${width}x${height}` : "";
    const meta = [dimText, sizeText].filter(Boolean).join(", ");
    header = `*Image*${meta ? ` (${meta})` : ""}`;
  }

  const lines = presets.map((p, idx) => `\`${idx + 1}\`: \`${formatByteSize(p)}\``);
  const rangeText = mediaKind === "video" ? "500 KB - 48 MB" : "20 KB - 15 MB";
  const example = mediaKind === "video" ? "8mb" : "350kb";
  lines.push(`\`${presets.length + 1}\` or \`custom\`: Custom size (${rangeText})`);

  return (
    `${header}\n\n` +
    `Reply with target size:\n` +
    `${lines.join("\n")}\n\n` +
    `_Or reply directly with a size (e.g. \`${example}\`). Reply \`cancel\` to stop. Expires in 2 minutes._`
  );
}

export function parseCompressPromptReply(
  text = "",
  { presets = [], awaitingCustom = false } = {},
) {
  const merged = mergeSplitSizeTokens(String(text ?? "").trim().split(/\s+/).filter(Boolean));
  if (merged.length === 0) return { kind: "ignore" };

  let asInline = false;
  const remaining = [];
  for (const token of merged) {
    const lower = token.toLowerCase();
    if (lower === "img" || lower === "vid" || lower === "inline") {
      asInline = true;
    } else {
      remaining.push(token);
    }
  }

  if (remaining.length !== 1) return { kind: "ignore" };
  const tok = remaining[0].toLowerCase();

  if (!awaitingCustom) {
    if (/^\d+$/.test(tok)) {
      const idx = Number(tok) - 1;
      if (idx >= 0 && idx < presets.length) {
        return { kind: "compress", targetBytes: presets[idx], asInline };
      }
      if (Number(tok) === presets.length + 1) {
        return { kind: "custom", asInline };
      }
      return { kind: "ignore" };
    }
    if (tok === "custom") {
      return { kind: "custom", asInline };
    }
    const directBytes = parseByteSizeToken(tok);
    if (directBytes !== null) {
      return { kind: "compress", targetBytes: directBytes, asInline };
    }
    return { kind: "ignore" };
  }

  const customBytes = parseByteSizeToken(tok);
  if (customBytes !== null) {
    return { kind: "compress", targetBytes: customBytes, asInline };
  }
  if (/^\d+(?:\.\d+)?$/.test(tok)) {
    return {
      kind: "invalid_size",
      message: "Include a unit like `500kb` or `2mb`.",
    };
  }
  return { kind: "ignore" };
}

export function calculateVideoBitratePlan({ durationSec, targetBytes, hasAudio = true }) {
  if (
    !Number.isFinite(targetBytes) ||
    targetBytes < MIN_VIDEO_TARGET_BYTES ||
    targetBytes > MAX_VIDEO_TARGET_BYTES
  ) {
    throw userError("Video target size must be between 500 KB and 48 MB.", {
      code: "INVALID_TARGET_RANGE",
    });
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw userError("Could not read video duration.");
  }

  const effectiveBytes = targetBytes * 0.94;
  const totalKbps = (effectiveBytes * 8) / (durationSec * 1000);
  const audioKbps = !hasAudio
    ? 0
    : totalKbps >= 900
      ? 128
      : totalKbps >= 450
        ? 96
        : totalKbps >= 220
          ? 64
          : 48;
  const videoKbps = Math.floor(totalKbps - audioKbps);

  if (videoKbps < 64) {
    const minPracticalBytes = Math.ceil(
      ((64 + (hasAudio ? 48 : 0)) * 1000 * durationSec) / (8 * 0.94),
    );
    throw userError(
      `Target ${formatByteSize(targetBytes)} is too small for a ${formatDurationShort(durationSec)} video. Try at least ${formatByteSize(minPracticalBytes)}.`,
    );
  }

  let cap;
  if (videoKbps >= 1600) {
    cap = { maxLong: 1920, maxShort: 1080, label: "1080p" };
  } else if (videoKbps >= 700) {
    cap = { maxLong: 1280, maxShort: 720, label: "720p" };
  } else if (videoKbps >= 300) {
    cap = { maxLong: 854, maxShort: 480, label: "480p" };
  } else {
    cap = { maxLong: 640, maxShort: 360, label: "360p" };
  }

  return { videoKbps, audioKbps, ...cap };
}

export function buildCompressCaption({
  mediaKind,
  origBytes,
  bytes,
  format = "",
  width = 0,
  height = 0,
  resolutionLabel = "",
}) {
  const from = formatByteSize(origBytes);
  const to = formatByteSize(bytes);
  if (mediaKind === "video") {
    return `Compressed ${from} -> ${to} (MP4${resolutionLabel ? `, ${resolutionLabel}` : ""})`;
  }
  const fmtUpper = (format || "jpg").toUpperCase();
  const dim = width > 0 && height > 0 ? `, ${width}x${height}` : "";
  return `Compressed ${from} -> ${to} (${fmtUpper}${dim})`;
}

function buildSafeBaseName(rawName, fallback) {
  const stripped = String(rawName || "")
    .replace(/\.[^.]+$/, "")
    .trim();
  if (!stripped) return fallback;
  const sanitized = sanitizeFileName(stripped);
  return sanitized === "audio" && !/^audio$/i.test(stripped) ? fallback : sanitized;
}

async function detectPngHasTransparency(filePath, pixFmtHint = "") {
  try {
    let pixFmt = String(pixFmtHint || "").trim().toLowerCase();
    if (!pixFmt) {
      pixFmt = (
        await run(
          "ffprobe",
          [
            ...FFMPEG_SAFE_INPUT_PROTOCOLS,
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=pix_fmt",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            filePath,
          ],
          FFPROBE_TIMEOUT_MS,
        )
      )
        .trim()
        .toLowerCase();
    }

    if (pixFmt && pixFmt !== "pal8" && !pixFmt.includes("a")) {
      return false;
    }

    const metaOut = await run(
      "ffmpeg",
      [
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        ...FFMPEG_THREAD_ARGS,
        "-i",
        filePath,
        "-vf",
        "format=rgba,alphaextract,signalstats,metadata=mode=print:file=-",
        "-frames:v",
        "1",
        "-f",
        "null",
        NULL_SINK,
      ],
      FFPROBE_TIMEOUT_MS,
    );
    const match = metaOut.match(/lavfi\.signalstats\.YMIN=(\d+(?:\.\d+)?)/);
    if (!match) return true;
    return Number(match[1]) < 255;
  } catch {
    return true;
  }
}

async function encodeImageCandidate(inputPath, outPath, { outFormat, scale, quality }) {
  const scaleExpr =
    scale < 0.999 ? `scale='max(2,round(iw*${scale}))':-2:flags=lanczos` : "scale=iw:ih";

  if (outFormat === "jpeg") {
    await run(
      "ffmpeg",
      [
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        ...FFMPEG_THREAD_ARGS,
        "-y",
        "-i",
        inputPath,
        "-frames:v",
        "1",
        "-an",
        "-sn",
        "-dn",
        "-vf",
        `${scaleExpr},format=yuvj420p`,
        "-c:v",
        "mjpeg",
        "-q:v",
        String(quality),
        outPath,
      ],
      FFMPEG_IMAGE_TIMEOUT_MS,
    );
  } else if (outFormat === "webp") {
    await run(
      "ffmpeg",
      [
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        ...FFMPEG_THREAD_ARGS,
        "-y",
        "-i",
        inputPath,
        "-frames:v",
        "1",
        "-an",
        "-sn",
        "-dn",
        "-vf",
        scaleExpr,
        "-c:v",
        "libwebp",
        "-quality",
        String(quality),
        "-compression_level",
        "4",
        outPath,
      ],
      FFMPEG_IMAGE_TIMEOUT_MS,
    );
  } else {
    const fc =
      scale < 0.999
        ? `[0:v]${scaleExpr}[s];[s]split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse=alpha_threshold=128`
        : `[0:v]split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse=alpha_threshold=128`;
    await run(
      "ffmpeg",
      [
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        ...FFMPEG_THREAD_ARGS,
        "-y",
        "-i",
        inputPath,
        "-filter_complex",
        fc,
        "-frames:v",
        "1",
        "-an",
        "-sn",
        "-dn",
        "-c:v",
        "png",
        "-compression_level",
        "9",
        outPath,
      ],
      FFMPEG_IMAGE_TIMEOUT_MS,
    );
  }

  const stat = await fs.promises.stat(outPath);
  return stat.size;
}

export async function compressImageToTarget({
  filePath = "",
  buffer = null,
  mime = "",
  fileName = "",
  targetBytes,
  existingJobDir = null,
  existingCleanup = null,
}) {
  if (
    !Number.isFinite(targetBytes) ||
    targetBytes < MIN_IMAGE_TARGET_BYTES ||
    targetBytes > MAX_IMAGE_TARGET_BYTES
  ) {
    throw userError("Image target size must be between 20 KB and 15 MB.", {
      code: "INVALID_TARGET_RANGE",
    });
  }

  const execute = async (jobDir, cleanup) => {
    const safeCleanup = () => cleanup().catch(() => {});
    let inputPath = filePath;
    let deleteInput = false;

    if (!inputPath && Buffer.isBuffer(buffer)) {
      if (buffer.length > MAX_COMPRESS_IMAGE_BYTES) {
        throw userError("Image is over the 20 MB limit.");
      }
      inputPath = path.join(jobDir, "input.img");
      await fs.promises.writeFile(inputPath, buffer);
      deleteInput = true;
    } else if (inputPath && path.resolve(inputPath).startsWith(path.resolve(jobDir) + path.sep)) {
      deleteInput = true;
    }

    if (!inputPath) {
      throw userError("No image provided.");
    }

    let probed;
    try {
      probed = await probeStaticImage(inputPath, mime);
      if (probed.bytes <= targetBytes) {
        throw userError(
          `Image is already ${formatByteSize(probed.bytes)} (under your ${formatByteSize(targetBytes)} target).`,
          { code: "ALREADY_UNDER_TARGET" },
        );
      }

      let outFormat = probed.format;
      if (outFormat === "png") {
        const hasAlpha = await detectPngHasTransparency(inputPath, probed.pixFmt);
        if (!hasAlpha) outFormat = "jpeg";
      }

      const outExt =
        outFormat === "jpeg" ? ".jpg" : outFormat === "webp" ? ".webp" : ".png";
      const outMime =
        outFormat === "jpeg"
          ? "image/jpeg"
          : outFormat === "webp"
            ? "image/webp"
            : "image/png";

      let winnerPath = null;
      let winnerSize = 0;
      let smallestSize = Infinity;
      let seq = 0;

      const tryCand = async (scale, quality) => {
        seq += 1;
        const candPath = path.join(jobDir, `cand_${seq}${outExt}`);
        const size = await encodeImageCandidate(inputPath, candPath, {
          outFormat,
          scale,
          quality,
        });
        if (size < smallestSize) smallestSize = size;
        if (size <= targetBytes) {
          if (winnerPath) await fs.promises.unlink(winnerPath).catch(() => {});
          winnerPath = candPath;
          winnerSize = size;
          return true;
        }
        await fs.promises.unlink(candPath).catch(() => {});
        return false;
      };

      const scales =
        outFormat === "png"
          ? [1.0, 0.85, 0.7, 0.55, 0.4, 0.28, 0.2, 0.14]
          : [1.0, 0.85, 0.7, 0.55, 0.4, 0.28, 0.2];

      const findSharpestScale = async (quality) => {
        if (await tryCand(scales[0], quality)) {
          return scales[0];
        }
        let lo = 1;
        let hi = scales.length - 1;
        let bestScale = null;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (await tryCand(scales[mid], quality)) {
            bestScale = scales[mid];
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
        return bestScale;
      };

      const earlyStopBytes = targetBytes * 0.92;

      if (outFormat === "jpeg") {
        const bestScale = await findSharpestScale(24);
        if (bestScale !== null) {
          if (winnerSize < earlyStopBytes && !(await tryCand(bestScale, 3))) {
            let lo = 3;
            let hi = 24;
            for (let step = 0; step < 4 && lo + 1 < hi && winnerSize < earlyStopBytes; step++) {
              const mid = Math.floor((lo + hi) / 2);
              if (await tryCand(bestScale, mid)) {
                hi = mid;
              } else {
                lo = mid;
              }
            }
          }
        }
        if (!winnerPath) await tryCand(0.15, 31);
      } else if (outFormat === "webp") {
        const bestScale = await findSharpestScale(20);
        if (bestScale !== null) {
          if (winnerSize < earlyStopBytes && !(await tryCand(bestScale, 85))) {
            let lo = 20;
            let hi = 85;
            for (let step = 0; step < 4 && hi - lo > 3 && winnerSize < earlyStopBytes; step++) {
              const mid = Math.ceil((lo + hi) / 2);
              if (await tryCand(bestScale, mid)) {
                lo = mid;
              } else {
                hi = mid;
              }
            }
          }
        }
        if (!winnerPath) await tryCand(0.15, 12);
      } else {
        await findSharpestScale(0);
      }

      if (!winnerPath) {
        const achievedText = Number.isFinite(smallestSize)
          ? ` (smallest achieved: ${formatByteSize(smallestSize)})`
          : "";
        throw userError(
          `Could not compress image under ${formatByteSize(targetBytes)}${achievedText}.`,
        );
      }

      const finalPath = path.join(jobDir, `compressed${outExt}`);
      await fs.promises.rename(winnerPath, finalPath);
      const outProbed = await probeStaticImage(finalPath, outMime);
      const safeBase = buildSafeBaseName(fileName, "image");

      return {
        filePath: finalPath,
        fileName: `${safeBase}_compressed${outExt}`,
        mime: outMime,
        format: outFormat,
        width: outProbed.width,
        height: outProbed.height,
        origBytes: probed.bytes,
        bytes: winnerSize,
        cleanup: safeCleanup,
      };
    } finally {
      if (deleteInput) {
        await fs.promises.unlink(inputPath).catch(() => {});
      }
    }
  };

  if (existingJobDir && existingCleanup) {
    try {
      return await execute(existingJobDir, existingCleanup);
    } catch (err) {
      await existingCleanup().catch(() => {});
      throw err;
    }
  }

  return withJobDir("compress_img", execute);
}

export async function probeVideoForCompress(filePath) {
  await assertSafeLocalMediaHeader(filePath);

  let parsed;
  try {
    const out = await run(
      "ffprobe",
      [
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        "-v",
        "error",
        "-show_entries",
        "format=format_name,duration:stream=codec_type,codec_name,width,height:stream_side_data=rotation",
        "-of",
        "json",
        filePath,
      ],
      FFPROBE_TIMEOUT_MS,
    );
    parsed = JSON.parse(out);
  } catch (err) {
    if (err?.isUserSafe) throw err;
    throw userError("Unsupported or unreadable video file.");
  }

  const formatTokens = String(parsed.format?.format_name || "")
    .toLowerCase()
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (formatTokens.some((t) => UNSAFE_FFMPEG_FORMATS.has(t))) {
    throw userError("Unsupported or unsafe media file.");
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStreams = streams.filter((s) => s.codec_type === "video");
  if (videoStreams.length === 0) {
    throw userError("Only regular videos (MP4, MOV, MKV, WebM) can be compressed.");
  }
  for (const vs of videoStreams) {
    const w = Number(vs?.width || 0);
    const h = Number(vs?.height || 0);
    if (w > 8192 || h > 8192 || w * h > 33_554_432) {
      throw userError("Video resolution is too large (max 8192px or 32 MP).");
    }
  }
  const videoStream = videoStreams[0];
  if (String(videoStream.codec_name || "").toLowerCase() === "gif") {
    throw userError("Only regular videos (MP4, MOV, MKV, WebM) can be compressed.");
  }

  const durationSec = Number(parsed.format?.duration || 0);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw userError("Could not read video duration.");
  }
  if (durationSec > MAX_COMPRESS_VIDEO_DURATION_SEC) {
    throw userError("Video is over the 10-minute limit. Trim it first with `.cclip`.");
  }

  let width = Number(videoStream.width || 0);
  let height = Number(videoStream.height || 0);
  const rotationSideData = Array.isArray(videoStream.side_data_list)
    ? videoStream.side_data_list.find((d) => Number.isFinite(Number(d?.rotation)))
    : null;
  if (rotationSideData) {
    const rot = Math.abs(Math.round(Number(rotationSideData.rotation))) % 180;
    if (rot === 90) {
      [width, height] = [height, width];
    }
  }

  const hasAudio = streams.some((s) => s.codec_type === "audio");
  const stat = await fs.promises.stat(filePath);
  return {
    width,
    height,
    durationSec,
    hasAudio,
    bytes: stat.size,
  };
}

export async function compressVideoToTarget({
  filePath,
  fileName = "",
  targetBytes,
  existingJobDir = null,
  existingCleanup = null,
}) {
  if (!filePath) {
    throw userError("No video provided.");
  }

  const execute = async (jobDir, cleanup) => {
    const safeCleanup = () => cleanup().catch(() => {});
    const resolvedJobDir = path.resolve(jobDir);
    const deleteInput = path.resolve(filePath).startsWith(resolvedJobDir + path.sep);
    const passLogPrefix = path.join(jobDir, "x264pass");

    try {
      const probed = await probeVideoForCompress(filePath);
      const plan = calculateVideoBitratePlan({
        durationSec: probed.durationSec,
        targetBytes,
        hasAudio: probed.hasAudio,
      });

      if (probed.bytes <= targetBytes) {
        throw userError(
          `Video is already ${formatByteSize(probed.bytes)} (under your ${formatByteSize(targetBytes)} target).`,
          { code: "ALREADY_UNDER_TARGET" },
        );
      }

      const scaleFilter =
        `scale='if(gt(iw,ih),min(${plan.maxLong},iw),min(${plan.maxShort},iw))':` +
        `'if(gt(iw,ih),min(${plan.maxShort},ih),min(${plan.maxLong},ih))':force_original_aspect_ratio=decrease,` +
        `pad=ceil(iw/2)*2:ceil(ih/2)*2`;
      const audioArgs = probed.hasAudio
        ? ["-c:a", "aac", "-b:a", `${plan.audioKbps}k`, "-ac", "2"]
        : ["-an"];
      const outPath = path.join(jobDir, "compressed.mp4");

      const runPass1 = (videoKbps) =>
        run(
          "ffmpeg",
          [
            ...FFMPEG_SAFE_INPUT_PROTOCOLS,
            ...FFMPEG_THREAD_ARGS,
            "-y",
            "-i",
            filePath,
            "-map",
            "0:v:0",
            "-sn",
            "-dn",
            "-vf",
            scaleFilter,
            "-c:v",
            "libx264",
            "-preset",
            "fast",
            "-b:v",
            `${videoKbps}k`,
            "-pass",
            "1",
            "-passlogfile",
            passLogPrefix,
            "-pix_fmt",
            "yuv420p",
            "-an",
            "-f",
            "mp4",
            NULL_SINK,
          ],
          FFMPEG_VIDEO_PASS_TIMEOUT_MS,
        );

      const runPass2 = (videoKbps) =>
        run(
          "ffmpeg",
          [
            ...FFMPEG_SAFE_INPUT_PROTOCOLS,
            ...FFMPEG_THREAD_ARGS,
            "-y",
            "-i",
            filePath,
            "-map",
            "0:v:0",
            ...(probed.hasAudio ? ["-map", "0:a:0?"] : []),
            "-sn",
            "-dn",
            "-vf",
            scaleFilter,
            "-c:v",
            "libx264",
            "-preset",
            "fast",
            "-b:v",
            `${videoKbps}k`,
            "-pass",
            "2",
            "-passlogfile",
            passLogPrefix,
            "-pix_fmt",
            "yuv420p",
            ...audioArgs,
            "-movflags",
            "+faststart",
            outPath,
          ],
          FFMPEG_VIDEO_PASS_TIMEOUT_MS,
        );

      await runPass1(plan.videoKbps);
      await runPass2(plan.videoKbps);

      let outStat = await fs.promises.stat(outPath).catch(() => null);
      if (!outStat || outStat.size <= 0) {
        throw new Error("Compressed video output is empty.");
      }

      if (outStat.size > targetBytes) {
        const retryKbps = Math.max(
          64,
          Math.floor(plan.videoKbps * (targetBytes / outStat.size) * 0.9),
        );
        await runPass2(retryKbps);
        outStat = await fs.promises.stat(outPath);
      }

      if (outStat.size > targetBytes) {
        throw userError(
          `Could not compress video under ${formatByteSize(targetBytes)} (smallest achieved: ${formatByteSize(outStat.size)}).`,
        );
      }

      const srcShortEdge = Math.min(probed.width || 0, probed.height || 0);
      const effectiveShort = srcShortEdge > 0 ? Math.min(srcShortEdge, plan.maxShort) : plan.maxShort;
      const resolutionLabel = `${effectiveShort}p`;
      const safeBase = buildSafeBaseName(fileName, "video");

      return {
        filePath: outPath,
        fileName: `${safeBase}_compressed.mp4`,
        mime: "video/mp4",
        format: "mp4",
        origBytes: probed.bytes,
        bytes: outStat.size,
        resolutionLabel,
        durationSec: probed.durationSec,
        cleanup: safeCleanup,
      };
    } finally {
      if (deleteInput) {
        await fs.promises.unlink(filePath).catch(() => {});
      }
      const files = await fs.promises.readdir(jobDir).catch(() => []);
      for (const f of files) {
        if (f.startsWith("x264pass")) {
          await fs.promises.unlink(path.join(jobDir, f)).catch(() => {});
        }
      }
    }
  };

  if (existingJobDir && existingCleanup) {
    try {
      return await execute(existingJobDir, existingCleanup);
    } catch (err) {
      await existingCleanup().catch(() => {});
      throw err;
    }
  }

  return withJobDir("compress_vid", execute);
}
