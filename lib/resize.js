import fs from "node:fs";
import path from "node:path";
import {
  assertSafeLocalMediaHeader,
  downloadSafeToFile,
  sanitizeFileName,
  userError,
} from "./net-safety.js";
import {
  FFMPEG_SAFE_INPUT_PROTOCOLS,
  FFMPEG_THREAD_ARGS,
  UNSAFE_FFMPEG_FORMATS,
  run,
  withJobDir,
} from "./process-runner.js";
import { isPinterestUrl, resolvePinterestMedia } from "./scrapers.js";

export const MAX_RESIZE_BYTES = 20 * 1024 * 1024;
export const MIN_RESIZE_PERCENT = 5;
export const MAX_RESIZE_PERCENT = 99;
export const RESIZE_PRESETS = [75, 50, 25];

const MAX_RESIZE_EDGE = 8192;
const MAX_RESIZE_PIXELS = 33_554_432;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const FFPROBE_TIMEOUT_MS = 15_000;
const FFMPEG_TIMEOUT_MS = 45_000;

const ANIMATED_REJECT_MSG =
  "Animated images and GIFs cannot be resized. Send a static JPG, PNG, or WebP.";

const ALLOWED_RESIZE_MIMES = new Map([
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
]);

const ALLOWED_RESIZE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp"]);

export function parseResizeArgs(tokens = []) {
  let percent = null;
  let asImage = false;
  let url = null;

  for (const raw of tokens) {
    const token = String(raw ?? "").trim();
    if (!token) continue;
    const lower = token.toLowerCase();

    if (lower === "img") {
      asImage = true;
    } else if (/^https?:\/\//i.test(token)) {
      if (url) {
        throw userError("Provide only one link.");
      }
      url = token;
    } else {
      const m = token.match(/^(-?\d+)%?$/);
      if (m) {
        if (percent !== null) {
          throw userError("Provide only one percentage (5-99%).");
        }
        const n = Number(m[1]);
        if (n < MIN_RESIZE_PERCENT || n > MAX_RESIZE_PERCENT) {
          throw userError(
            `Percentage must be between ${MIN_RESIZE_PERCENT}% and ${MAX_RESIZE_PERCENT}%.`,
            { code: "INVALID_PERCENT" },
          );
        }
        percent = n;
      } else {
        throw userError(
          `Invalid option. Use a percentage from ${MIN_RESIZE_PERCENT}% to ${MAX_RESIZE_PERCENT}%, optional \`img\`, and an optional link.`,
        );
      }
    }
  }

  return { percent, asImage, url };
}

export function parseResizePromptReply(text = "", { awaitingCustom = false } = {}) {
  const tokens = String(text ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return { kind: "ignore" };

  let asImage = false;
  const remaining = [];
  for (const token of tokens) {
    if (token.toLowerCase() === "img") {
      asImage = true;
    } else {
      remaining.push(token);
    }
  }

  if (remaining.length !== 1) return { kind: "ignore" };
  const tok = remaining[0].toLowerCase();

  if (!awaitingCustom) {
    if (tok === "1") return { kind: "resize", percent: RESIZE_PRESETS[0], asImage };
    if (tok === "2") return { kind: "resize", percent: RESIZE_PRESETS[1], asImage };
    if (tok === "3") return { kind: "resize", percent: RESIZE_PRESETS[2], asImage };
    if (tok === "4" || tok === "custom") return { kind: "custom", asImage };

    const m = tok.match(/^(-?\d+)(%?)$/);
    if (!m) return { kind: "ignore" };
    const n = Number(m[1]);
    const hasPct = m[2] === "%";
    if (n >= MIN_RESIZE_PERCENT && n <= MAX_RESIZE_PERCENT) {
      return { kind: "resize", percent: n, asImage };
    }
    if (hasPct || n <= 0 || n > MAX_RESIZE_PERCENT) {
      return {
        kind: "invalid_percent",
        message: `Percentage must be between ${MIN_RESIZE_PERCENT}% and ${MAX_RESIZE_PERCENT}%.`,
      };
    }
    return { kind: "ignore" };
  }

  const m = tok.match(/^(-?\d+)%?$/);
  if (!m) return { kind: "ignore" };
  const n = Number(m[1]);
  if (n >= MIN_RESIZE_PERCENT && n <= MAX_RESIZE_PERCENT) {
    return { kind: "resize", percent: n, asImage };
  }
  return {
    kind: "invalid_percent",
    message: `Percentage must be between ${MIN_RESIZE_PERCENT}% and ${MAX_RESIZE_PERCENT}%.`,
  };
}

export function computeResizedDimensions(width, height, percent) {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    !Number.isInteger(percent) ||
    percent < MIN_RESIZE_PERCENT ||
    percent > MAX_RESIZE_PERCENT
  ) {
    throw userError("Could not calculate resized image dimensions.");
  }

  return {
    width: Math.max(1, Math.round((width * percent) / 100)),
    height: Math.max(1, Math.round((height * percent) / 100)),
  };
}

export function estimateResizedBytes(origBytes, percent, format = "jpeg") {
  if (!Number.isFinite(origBytes) || origBytes <= 0) return 0;
  const scale = percent / 100;
  const exp = format === "png" ? 1.85 : 1.75;
  const raw = Math.round(origBytes * scale ** exp);
  const floor = Math.min(origBytes, origBytes >= 1024 ? 1024 : 1);
  return Math.min(origBytes, Math.max(floor, raw));
}

export function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function buildResizeMenuText({ width, height, bytes = 0, format = "jpeg" }) {
  const origSize = formatByteSize(bytes);
  const header = `*Image* (${width}x${height}${origSize ? `, ${origSize}` : ""})`;
  const lines = RESIZE_PRESETS.map((pct, idx) => {
    const dim = computeResizedDimensions(width, height, pct);
    const estBytes = estimateResizedBytes(bytes, pct, format);
    const estText = estBytes > 0 ? ` (~${formatByteSize(estBytes)})` : "";
    return `\`${idx + 1}\` or \`${pct}%\`: ${dim.width}x${dim.height}${estText}`;
  });
  lines.push("`4` or `custom`: Custom percentage (5-99%)");

  return (
    `${header}\n\n` +
    `Reply with:\n` +
    `${lines.join("\n")}\n\n` +
    `_Reply \`cancel\` to stop. Expires in 2 minutes._`
  );
}

export function buildResizeCaption({ percent, width, height, bytes }) {
  const sizeText = formatByteSize(bytes);
  return `Resized ${percent}% (${width}x${height}${sizeText ? `, ${sizeText}` : ""})`;
}

async function hasAnimatedWebpHeader(filePath) {
  let fd = null;
  try {
    fd = await fs.promises.open(filePath, "r");
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fd.read(buf, 0, 512, 0);
    const header = buf.subarray(0, bytesRead);
    const hasVp8xAnimBit =
      header.length >= 21 &&
      header.subarray(0, 4).toString("ascii") === "RIFF" &&
      header.subarray(8, 12).toString("ascii") === "WEBP" &&
      header.subarray(12, 16).toString("ascii") === "VP8X" &&
      (header[20] & 0x02) !== 0;
    return (
      hasVp8xAnimBit ||
      header.includes(Buffer.from("ANIM")) ||
      header.includes(Buffer.from("ANMF"))
    );
  } catch {
    return false;
  } finally {
    await fd?.close().catch(() => {});
  }
}

export async function probeStaticImage(filePath, mimeHint = "") {
  await assertSafeLocalMediaHeader(filePath);

  const lowerMime = (mimeHint || "").split(";")[0].trim().toLowerCase();
  const extHint = path.extname(filePath).toLowerCase();
  if (lowerMime === "image/gif" || extHint === ".gif") {
    throw userError(ANIMATED_REJECT_MSG);
  }
  if (lowerMime === "image/webp" || extHint === ".webp") {
    if (await hasAnimatedWebpHeader(filePath)) {
      throw userError(ANIMATED_REJECT_MSG);
    }
  }

  let parsed;
  try {
    const out = await run(
      "ffprobe",
      [
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        "-v",
        "error",
        "-show_entries",
        "format=format_name,duration:stream=codec_type,codec_name,width,height,nb_frames,pix_fmt:stream_side_data=rotation",
        "-of",
        "json",
        filePath,
      ],
      FFPROBE_TIMEOUT_MS,
    );
    parsed = JSON.parse(out);
  } catch (err) {
    if (err?.isUserSafe) throw err;
    throw userError("Unsupported or unreadable image file.");
  }

  const formatName = String(parsed.format?.format_name || "").toLowerCase();
  const formatTokens = formatName
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (formatTokens.some((t) => UNSAFE_FFMPEG_FORMATS.has(t))) {
    throw userError("Unsupported or unsafe media file.");
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStreams = streams.filter((s) => s.codec_type === "video");
  if (videoStreams.length === 0) {
    throw userError("Only static JPG, PNG, and WebP images are supported.");
  }

  for (const vs of videoStreams) {
    const w = Number(vs?.width || 0);
    const h = Number(vs?.height || 0);
    if (w <= 0 || h <= 0) {
      throw userError("Unsupported or unreadable image file.");
    }
    if (w > MAX_RESIZE_EDGE || h > MAX_RESIZE_EDGE || w * h > MAX_RESIZE_PIXELS) {
      throw userError("Image is too large (max 8192px or 32 MP).");
    }
  }

  const vs = videoStreams[0];
  const codec = String(vs.codec_name || "").toLowerCase();
  const nbFrames = Number(vs.nb_frames || 0);

  if (codec === "gif" || formatTokens.includes("gif") || nbFrames > 1) {
    throw userError(ANIMATED_REJECT_MSG);
  }

  let formatInfo;
  if (codec === "mjpeg") {
    formatInfo = { format: "jpeg", mime: "image/jpeg", ext: ".jpg" };
  } else if (codec === "png") {
    formatInfo = { format: "png", mime: "image/png", ext: ".png" };
  } else if (codec === "webp") {
    formatInfo = { format: "webp", mime: "image/webp", ext: ".webp" };
  } else {
    throw userError("Only static JPG, PNG, and WebP images are supported.");
  }

  let width = Number(vs.width);
  let height = Number(vs.height);
  const rotationSideData = Array.isArray(vs.side_data_list)
    ? vs.side_data_list.find((d) => Number.isFinite(Number(d?.rotation)))
    : null;
  if (rotationSideData) {
    const rot = Math.abs(Math.round(Number(rotationSideData.rotation))) % 180;
    if (rot === 90) {
      [width, height] = [height, width];
    }
  }

  const stat = await fs.promises.stat(filePath);
  return {
    width,
    height,
    bytes: stat.size,
    pixFmt: String(vs.pix_fmt || "").toLowerCase(),
    ...formatInfo,
  };
}

export async function fetchStaticImageFromUrl(
  url,
  jobDir,
  depth = 0,
  { allowLoopbackForTests = false } = {},
) {
  let currentUrl = url;

  if (isPinterestUrl(currentUrl) && !/\.(jpe?g|png|webp|gif)(\?|$)/i.test(currentUrl)) {
    const pinMeta = await resolvePinterestMedia(currentUrl);
    if (pinMeta?.kind === "video") {
      throw userError(
        "Pinterest video Pins cannot be resized. Send a static image or image link.",
      );
    }
    if (pinMeta?.images?.length > 0) {
      currentUrl = pinMeta.images[0];
    }
  }

  let contentType = "";
  let extFromMime = null;
  let urlExt = "";

  const dl = await downloadSafeToFile(currentUrl, {
    maxBytes: MAX_RESIZE_BYTES,
    timeoutMs: FETCH_TIMEOUT_MS,
    maxRedirects: MAX_REDIRECTS,
    allowLoopbackForTests,
    headers: {
      Accept: "image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8",
    },
    redirectErrorMsg: "Too many or invalid redirects.",
    sizeErrorMsg: "Image is over the 20 MB resize limit.",
    resolveDestPath: () => {
      const ext = extFromMime || (urlExt === ".jpeg" ? ".jpg" : urlExt) || ".jpg";
      return path.join(jobDir, `source${ext}`);
    },
    onResponse: async ({ res, parsed, currentUrl: finalUrl }) => {
      if (!res.ok) {
        res.body?.cancel?.().catch(() => {});
        if (res.status === 404) throw userError("Image link not found (404).");
        if (res.status === 403) throw userError("Image link returned access denied.");
        throw new Error(`Failed to fetch image URL (HTTP ${res.status})`);
      }

      contentType = (res.headers.get("content-type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      urlExt = path.extname(parsed.pathname).toLowerCase();

      if (contentType === "image/gif" || urlExt === ".gif") {
        res.body?.cancel?.().catch(() => {});
        throw userError(ANIMATED_REJECT_MSG);
      }

      extFromMime = ALLOWED_RESIZE_MIMES.get(contentType);
      const hasValidExt = ALLOWED_RESIZE_EXTS.has(urlExt);

      if (!extFromMime && !hasValidExt) {
        res.body?.cancel?.().catch(() => {});
        if (contentType === "text/html" && depth < 1) {
          const pageMeta = await resolvePinterestMedia(finalUrl);
          if (pageMeta?.kind === "video") {
            throw userError(
              "Pinterest video Pins cannot be resized. Send a static image or image link.",
            );
          }
          if (pageMeta?.images?.length > 0 && pageMeta.images[0] !== finalUrl) {
            return {
              earlyReturn: await fetchStaticImageFromUrl(pageMeta.images[0], jobDir, depth + 1, {
                allowLoopbackForTests,
              }),
            };
          }
        }
        throw userError("Link is not a supported image (JPG, PNG, or WebP).");
      }

      if (!res.body) {
        throw userError("Image link returned an empty file.");
      }
    },
  });

  if (dl.earlyReturn) return dl.earlyReturn;

  let baseName = "";
  try {
    const rawBase = decodeURIComponent(path.posix.basename(dl.parsed.pathname) || "");
    if (rawBase && rawBase !== "/") {
      baseName = rawBase.replace(/\.(jpe?g|png|webp)$/i, "");
    }
  } catch {}

  return {
    inputPath: dl.destPath,
    resolvedUrl: dl.currentUrl,
    baseName,
    mime: contentType || (extFromMime ? contentType : ""),
  };
}

function buildSafeBaseName(rawName) {
  const stripped = String(rawName || "").replace(/\.(jpe?g|png|webp)$/i, "").trim();
  if (!stripped) return "image";
  const sanitized = sanitizeFileName(stripped);
  return sanitized === "audio" && !/^audio$/i.test(stripped) ? "image" : sanitized;
}

function buildResizedFilename(rawName, percent, ext) {
  const safeBase = buildSafeBaseName(rawName);
  return `${safeBase}_${percent}pct${ext}`;
}

async function prepareInputInJobDir(
  jobDir,
  { filePath = "", buffer, url, mime = "", fileName = "", allowLoopbackForTests = false },
) {
  const lowerMime = (mime || "").split(";")[0].trim().toLowerCase();

  if (filePath) {
    const stat = await fs.promises.stat(filePath);
    if (stat.size > MAX_RESIZE_BYTES) {
      throw userError("Image is over the 20 MB resize limit.");
    }
    const deleteInput = path.resolve(filePath).startsWith(path.resolve(jobDir) + path.sep);
    return {
      inputPath: filePath,
      resolvedUrl: null,
      baseName: fileName,
      mimeHint: lowerMime,
      deleteInput,
    };
  }

  if (buffer) {
    if (buffer.length > MAX_RESIZE_BYTES) {
      throw userError("Image is over the 20 MB resize limit.");
    }
    const rawExt = path.extname(fileName || "").toLowerCase();
    const ext =
      ALLOWED_RESIZE_MIMES.get(lowerMime) ||
      (ALLOWED_RESIZE_EXTS.has(rawExt) ? (rawExt === ".jpeg" ? ".jpg" : rawExt) : ".img");
    const inputPath = path.join(jobDir, `source${ext}`);
    await fs.promises.writeFile(inputPath, buffer);
    return {
      inputPath,
      resolvedUrl: null,
      baseName: fileName,
      mimeHint: lowerMime,
      deleteInput: true,
    };
  }

  if (url) {
    const fetched = await fetchStaticImageFromUrl(url, jobDir, 0, { allowLoopbackForTests });
    return {
      inputPath: fetched.inputPath,
      resolvedUrl: fetched.resolvedUrl,
      baseName: fileName || fetched.baseName,
      mimeHint: mime || fetched.mime,
      deleteInput: true,
    };
  }

  throw userError("No image or link provided.");
}

export async function probeImageForResize({
  filePath = "",
  buffer,
  url,
  mime = "",
  fileName = "",
  allowLoopbackForTests = false,
  existingJobDir = null,
  existingCleanup = null,
}) {
  const execute = async (jobDir, cleanup) => {
    try {
      const prepared = await prepareInputInJobDir(jobDir, {
        filePath,
        buffer,
        url,
        mime,
        fileName,
        allowLoopbackForTests,
      });
      const probed = await probeStaticImage(prepared.inputPath, prepared.mimeHint);
      return {
        ...probed,
        fileName: prepared.baseName || "",
        resolvedUrl: prepared.resolvedUrl || url || null,
      };
    } finally {
      await cleanup().catch(() => {});
    }
  };

  if (existingJobDir && existingCleanup) {
    return execute(existingJobDir, existingCleanup);
  }

  return withJobDir("resize_probe", execute);
}

function selectJpegQuality(origBytes, width, height) {
  const pixels = width * height;
  if (!origBytes || !pixels) return "4";
  const bpp = (origBytes * 8) / pixels;
  if (bpp >= 2.5) return "3";
  if (bpp < 1.2) return "5";
  return "4";
}

export async function resizeImage({
  filePath = "",
  buffer,
  url,
  mime = "",
  fileName = "",
  percent,
  allowLoopbackForTests = false,
  existingJobDir = null,
  existingCleanup = null,
}) {
  if (!Number.isInteger(percent) || percent < MIN_RESIZE_PERCENT || percent > MAX_RESIZE_PERCENT) {
    throw userError(
      `Percentage must be between ${MIN_RESIZE_PERCENT}% and ${MAX_RESIZE_PERCENT}%.`,
      { code: "INVALID_PERCENT" },
    );
  }

  const execute = async (jobDir, cleanup) => {
    const safeCleanup = () => cleanup().catch(() => {});
    const prepared = await prepareInputInJobDir(jobDir, {
      filePath,
      buffer,
      url,
      mime,
      fileName,
      allowLoopbackForTests,
    });
    try {
      const probed = await probeStaticImage(prepared.inputPath, prepared.mimeHint);
      const { width, height } = computeResizedDimensions(probed.width, probed.height, percent);
      const outputPath = path.join(jobDir, `resized${probed.ext}`);

      const vfBase = `scale=${width}:${height}:flags=lanczos`;
      let encodeArgs;
      if (probed.format === "jpeg") {
        encodeArgs = [
          "-vf",
          `${vfBase},format=yuvj420p`,
          "-c:v",
          "mjpeg",
          "-q:v",
          selectJpegQuality(probed.bytes, probed.width, probed.height),
        ];
      } else if (probed.format === "png") {
        encodeArgs = ["-vf", vfBase, "-c:v", "png", "-compression_level", "6"];
      } else {
        encodeArgs = [
          "-vf",
          vfBase,
          "-c:v",
          "libwebp",
          "-quality",
          "85",
          "-compression_level",
          "4",
        ];
      }

      await run(
        "ffmpeg",
        [
          ...FFMPEG_SAFE_INPUT_PROTOCOLS,
          ...FFMPEG_THREAD_ARGS,
          "-y",
          "-i",
          prepared.inputPath,
          "-frames:v",
          "1",
          "-an",
          "-sn",
          "-dn",
          ...encodeArgs,
          outputPath,
        ],
        FFMPEG_TIMEOUT_MS,
      );

      const outStat = await fs.promises.stat(outputPath).catch(() => null);
      if (!outStat || outStat.size <= 0) {
        throw new Error("Resized image output is empty.");
      }

      return {
        filePath: outputPath,
        fileName: buildResizedFilename(prepared.baseName, percent, probed.ext),
        mime: probed.mime,
        format: probed.format,
        width,
        height,
        origWidth: probed.width,
        origHeight: probed.height,
        bytes: outStat.size,
        origBytes: probed.bytes,
        percent,
        cleanup: safeCleanup,
      };
    } finally {
      if (prepared.deleteInput) {
        await fs.promises.unlink(prepared.inputPath).catch(() => {});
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

  return withJobDir("resize", execute);
}
