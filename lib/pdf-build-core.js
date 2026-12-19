import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PDFDocument, degrees } from "pdf-lib";
import { assertSafeLocalMediaHeader, sanitizeFileName, userError } from "./net-safety.js";

export const MAX_PDF_BYTES = 20 * 1024 * 1024;
export const MAX_CPDF_FILES = 20;
export const MAX_CPDF_PAGES = 100;
export const MAX_CPDF_INPUT_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_CPDF_OUTPUT_BYTES = 50 * 1024 * 1024;
export const MAX_PNG_WEBP_EDGE_PX = 4096;
export const MAX_PNG_WEBP_PIXELS = 16_777_216;

const A4_WIDTH_PT = 595.28;
const A4_HEIGHT_PT = 841.89;
const A4_MARGIN_PT = 24;
const MAX_FIT_PAGE_PT = 2000;
const MAX_IMAGE_EDGE_PX = 8192;
const MAX_IMAGE_PIXELS = 33_554_432;
const WEBP_FFMPEG_TIMEOUT_MS = 30_000;
const ANIMATED_IMAGE_REJECT_MSG =
  "Animated GIFs are not supported. Send static JPG, PNG, WebP, or PDF files.";

function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function assertPdfMagicBytes(filePath) {
  const fd = await fs.promises.open(filePath, "r");
  try {
    const buf = Buffer.alloc(1024);
    const { bytesRead } = await fd.read(buf, 0, 1024, 0);
    if (!buf.subarray(0, bytesRead).includes(Buffer.from("%PDF-"))) {
      throw userError("File is not a valid PDF.");
    }
  } finally {
    await fd.close();
  }
}

function parseLayoutAndNameTokens(tokens = []) {
  let layout = null;
  const nameParts = [];

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "fit" || lower === "original") {
      layout = "fit";
    } else if (lower === "a4") {
      layout = "a4";
    } else {
      nameParts.push(token);
    }
  }

  const customName = nameParts.join(" ").replace(/\.pdf$/i, "").trim();
  return { layout, customName };
}

export function parsePdfBuildArgs(tokens = []) {
  const clean = [];
  for (const raw of tokens) {
    const token = String(raw ?? "").trim();
    if (!token) continue;
    if (/^https?:\/\//i.test(token)) {
      throw userError("Links are not supported for .cpdf. Send images or PDF files directly.");
    }
    clean.push(token);
  }

  if (clean.length === 0) {
    return { action: "start_or_add", layout: null, customName: "" };
  }

  const first = clean[0].toLowerCase();
  if (first === "cancel" || first === "batal") {
    return { action: "cancel", layout: null, customName: "" };
  }
  if (first === "undo") {
    return { action: "undo", layout: null, customName: "" };
  }
  if (first === "status") {
    return { action: "status", layout: null, customName: "" };
  }
  if (first === "done" || first === "finish" || first === "build") {
    const parsed = parseLayoutAndNameTokens(clean.slice(1));
    return { action: "done", ...parsed };
  }

  const parsed = parseLayoutAndNameTokens(clean);
  return { action: "start_or_add", ...parsed };
}

export function parsePdfSessionReply(text = "") {
  const tokens = String(text ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return { kind: "ignore" };

  const first = tokens[0].toLowerCase();
  if (tokens.length === 1) {
    if (first === "cancel" || first === "batal") return { kind: "cancel" };
    if (first === "undo") return { kind: "undo" };
    if (first === "status") return { kind: "status" };
  }

  if (first === "done" || first === "finish") {
    const rest = tokens.slice(1);
    if (rest.length > 6 || rest.join(" ").length > 80) {
      return { kind: "ignore" };
    }
    if (rest.some((t) => /^https?:\/\//i.test(t))) {
      return { kind: "ignore" };
    }
    const { layout, customName } = parseLayoutAndNameTokens(rest);
    return { kind: "done", layout, customName };
  }

  return { kind: "ignore" };
}

function sanitizePdfBase(raw = "") {
  const withoutDir = String(raw || "")
    .replace(/\.pdf$/i, "")
    .replace(/\.+/g, (m) => (m.length > 1 ? "" : "."))
    .trim();
  const baseName = withoutDir ? path.basename(withoutDir.replace(/\\/g, "/")).trim() : "";
  if (!baseName) return "";
  const sanitized = sanitizeFileName(baseName);
  if (sanitized === "audio" && !/^audio$/i.test(baseName)) return "";
  return sanitized.slice(0, 60).replace(/[. _]+$/, "");
}

export function sanitizePdfOutputName(rawName = "", fallbackBase = "document") {
  const cleanFallback = sanitizePdfBase(fallbackBase) || "document";
  const cleanCustom = sanitizePdfBase(rawName);
  const finalBase = cleanCustom || cleanFallback;
  return `${finalBase}.pdf`;
}

export function buildPdfSummaryCaption({ pageCount, imageCount = 0, pdfCount = 0, bytes = 0 }) {
  const size = formatByteSize(bytes);
  const pageWord = `${pageCount} page${pageCount === 1 ? "" : "s"}`;
  const detail = `${pageWord}${size ? `, ${size}` : ""}`;
  if (pdfCount > 0 && imageCount > 0) {
    return `Combined ${pdfCount} PDF${pdfCount === 1 ? "" : "s"} + ${imageCount} image${imageCount === 1 ? "" : "s"} (${detail})`;
  }
  if (pdfCount > 0) {
    return `Merged ${pdfCount} PDF${pdfCount === 1 ? "" : "s"} (${detail})`;
  }
  return `Created PDF (${detail})`;
}

function walkWebpRiff(buf) {
  if (
    !Buffer.isBuffer(buf) ||
    buf.length < 12 ||
    buf.subarray(0, 4).toString("ascii") !== "RIFF" ||
    buf.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    return null;
  }

  let isAnimated = false;
  let hasAlpha = false;
  let sawKnownImageChunk = false;
  let maxWidth = 0;
  let maxHeight = 0;
  let offset = 12;

  while (offset + 8 <= buf.length) {
    const fourCC = buf.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const availEnd = Math.min(dataStart + chunkSize, buf.length);
    const availLen = availEnd - dataStart;

    if (fourCC === "VP8X") {
      sawKnownImageChunk = true;
      if (availLen >= 10) {
        const flags = buf[dataStart];
        if ((flags & 0x02) !== 0) isAnimated = true;
        if ((flags & 0x10) !== 0) hasAlpha = true;
        const w = 1 + (buf[dataStart + 4] | (buf[dataStart + 5] << 8) | (buf[dataStart + 6] << 16));
        const h = 1 + (buf[dataStart + 7] | (buf[dataStart + 8] << 8) | (buf[dataStart + 9] << 16));
        if (w > maxWidth) maxWidth = w;
        if (h > maxHeight) maxHeight = h;
      }
    } else if (fourCC === "VP8 ") {
      sawKnownImageChunk = true;
      if (
        availLen >= 10 &&
        buf[dataStart + 3] === 0x9d &&
        buf[dataStart + 4] === 0x01 &&
        buf[dataStart + 5] === 0x2a
      ) {
        const w = buf.readUInt16LE(dataStart + 6) & 0x3fff;
        const h = buf.readUInt16LE(dataStart + 8) & 0x3fff;
        if (w > maxWidth) maxWidth = w;
        if (h > maxHeight) maxHeight = h;
      }
    } else if (fourCC === "VP8L") {
      sawKnownImageChunk = true;
      if (availLen >= 5 && buf[dataStart] === 0x2f) {
        const bits = buf.readUInt32LE(dataStart + 1);
        if (((bits >>> 28) & 1) === 1) hasAlpha = true;
        const w = (bits & 0x3fff) + 1;
        const h = ((bits >>> 14) & 0x3fff) + 1;
        if (w > maxWidth) maxWidth = w;
        if (h > maxHeight) maxHeight = h;
      }
    } else if (fourCC === "ALPH") {
      hasAlpha = true;
    } else if (fourCC === "ANIM") {
      isAnimated = true;
    } else if (fourCC === "ANMF") {
      isAnimated = true;
      if (availLen >= 12) {
        const w = 1 + (buf[dataStart + 6] | (buf[dataStart + 7] << 8) | (buf[dataStart + 8] << 16));
        const h = 1 + (buf[dataStart + 9] | (buf[dataStart + 10] << 8) | (buf[dataStart + 11] << 16));
        if (w > maxWidth) maxWidth = w;
        if (h > maxHeight) maxHeight = h;
      }
    }

    const paddedSize = chunkSize + (chunkSize & 1);
    const nextOffset = dataStart + paddedSize;
    if (nextOffset <= offset || nextOffset > buf.length) break;
    offset = nextOffset;
  }

  return {
    isAnimated,
    hasAlpha: sawKnownImageChunk ? hasAlpha : true,
    width: maxWidth,
    height: maxHeight,
  };
}

export function detectImageFormatFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  const sig6 = buf.subarray(0, 6).toString("ascii");
  if (sig6 === "GIF87a" || sig6 === "GIF89a") return "gif";
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "png";
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "jpeg";
  }
  const webpInfo = walkWebpRiff(buf);
  if (webpInfo) {
    return webpInfo.isAnimated ? "animated_webp" : "webp";
  }
  return null;
}

export function inspectWebpHeader(buf) {
  const webpInfo = walkWebpRiff(buf);
  if (!webpInfo) {
    return { hasAlpha: true, width: 0, height: 0 };
  }
  return {
    hasAlpha: webpInfo.hasAlpha,
    width: webpInfo.width,
    height: webpInfo.height,
  };
}

function readPngDimensions(buf) {
  if (
    !Buffer.isBuffer(buf) ||
    buf.length < 24 ||
    buf.subarray(12, 16).toString("ascii") !== "IHDR"
  ) {
    return null;
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function readJpegExifOrientation(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return 1;
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1];
      offset += 2;
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      if (
        marker === 0xe1 &&
        segLen >= 16 &&
        buf.subarray(offset + 2, offset + 8).toString("ascii") === "Exif\0\0"
      ) {
        const tiffStart = offset + 8;
        const endian = buf.subarray(tiffStart, tiffStart + 2).toString("ascii");
        if (endian !== "II" && endian !== "MM") return 1;
        const le = endian === "II";
        const readU16 = (pos) => (le ? buf.readUInt16LE(pos) : buf.readUInt16BE(pos));
        const readU32 = (pos) => (le ? buf.readUInt32LE(pos) : buf.readUInt32BE(pos));
        if (readU16(tiffStart + 2) !== 42) return 1;
        const ifdOffset = tiffStart + readU32(tiffStart + 4);
        if (ifdOffset + 2 > buf.length) return 1;
        const entries = readU16(ifdOffset);
        for (let i = 0; i < entries; i++) {
          const entryPos = ifdOffset + 2 + i * 12;
          if (entryPos + 12 > buf.length) break;
          if (readU16(entryPos) === 0x0112) {
            const val = readU16(entryPos + 8);
            return val === 1 || val === 3 || val === 6 || val === 8 ? val : 1;
          }
        }
        return 1;
      }
      offset += segLen;
    }
  } catch {}
  return 1;
}

function assertSafeImageDimensions(
  width,
  height,
  { maxEdge = MAX_IMAGE_EDGE_PX, maxPixels = MAX_IMAGE_PIXELS, maxMpLabel = "32 MP" } = {},
) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw userError("Unsupported or unreadable image file.");
  }
  if (width > maxEdge || height > maxEdge || width * height > maxPixels) {
    throw userError(`Image is too large (max ${maxEdge}px or ${maxMpLabel}).`);
  }
}

function runFfmpegInWorker(args, timeoutMs = WEBP_FFMPEG_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const child = execFile(
      "ffmpeg",
      ["-protocol_whitelist", "file,pipe", "-threads", "3", ...args],
      {
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        detached: false,
      },
      (err, stdout, stderr) => {
        clearTimeout(timer);
        if (timedOut) {
          return reject(
            userError(`Timed out after ${timeoutMs / 1000}s.`, { isTimeout: true }),
          );
        }
        if (err) {
          const procErr = new Error("ffmpeg process failed");
          procErr.rawStderr = stderr || err.message || "";
          return reject(procErr);
        }
        resolve(stdout);
      },
    );

    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32" && child.pid) {
        execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
      } else {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }, timeoutMs);
  });
}

async function normalizeImageToPngWithFfmpeg(inputPath, outPngPath) {
  await runFfmpegInWorker([
    "-y",
    "-i",
    inputPath,
    "-frames:v",
    "1",
    "-an",
    "-sn",
    "-dn",
    "-pix_fmt",
    "rgba",
    "-c:v",
    "png",
    "-compression_level",
    "6",
    outPngPath,
  ]);
}

async function normalizeOpaqueWebpToJpegWithFfmpeg(inputPath, outJpgPath) {
  await runFfmpegInWorker([
    "-y",
    "-i",
    inputPath,
    "-frames:v",
    "1",
    "-an",
    "-sn",
    "-dn",
    "-vf",
    "format=yuvj420p",
    "-c:v",
    "mjpeg",
    "-q:v",
    "3",
    outJpgPath,
  ]);
}

function drawEmbeddedImageOnPage(outPdf, embedded, { layout, orientation = 1 }) {
  const rotated90 = orientation === 6 || orientation === 8;
  const dispW = rotated90 ? embedded.height : embedded.width;
  const dispH = rotated90 ? embedded.width : embedded.height;

  let pageW;
  let pageH;
  let drawW;
  let drawH;
  let boxX;
  let boxY;

  if (layout === "fit") {
    const maxEdge = Math.max(dispW, dispH);
    const scale = maxEdge > MAX_FIT_PAGE_PT ? MAX_FIT_PAGE_PT / maxEdge : 1;
    pageW = dispW * scale;
    pageH = dispH * scale;
    drawW = pageW;
    drawH = pageH;
    boxX = 0;
    boxY = 0;
  } else {
    const landscape = dispW > dispH;
    pageW = landscape ? A4_HEIGHT_PT : A4_WIDTH_PT;
    pageH = landscape ? A4_WIDTH_PT : A4_HEIGHT_PT;
    const maxW = pageW - 2 * A4_MARGIN_PT;
    const maxH = pageH - 2 * A4_MARGIN_PT;
    const scale = Math.min(maxW / dispW, maxH / dispH);
    drawW = dispW * scale;
    drawH = dispH * scale;
    boxX = (pageW - drawW) / 2;
    boxY = (pageH - drawH) / 2;
  }

  const page = outPdf.addPage([pageW, pageH]);
  if (orientation === 3) {
    page.drawImage(embedded, {
      x: boxX + drawW,
      y: boxY + drawH,
      width: drawW,
      height: drawH,
      rotate: degrees(180),
    });
  } else if (orientation === 6) {
    page.drawImage(embedded, {
      x: boxX,
      y: boxY + drawH,
      width: drawH,
      height: drawW,
      rotate: degrees(-90),
    });
  } else if (orientation === 8) {
    page.drawImage(embedded, {
      x: boxX + drawW,
      y: boxY,
      width: drawH,
      height: drawW,
      rotate: degrees(90),
    });
  } else {
    page.drawImage(embedded, { x: boxX, y: boxY, width: drawW, height: drawH });
  }
}

export async function buildMergedPdfInDir({
  items = [],
  layout = "a4",
  customName = "",
  jobDir,
}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw userError("No files added yet.");
  }
  if (items.length > MAX_CPDF_FILES) {
    throw userError("Maximum 20 files per PDF.");
  }
  if (items.length === 1 && items[0]?.kind === "pdf") {
    throw userError("Add at least 1 more PDF or image to merge.");
  }
  if (!jobDir) {
    throw new Error("jobDir is required");
  }

  const effectiveLayout = layout === "fit" ? "fit" : "a4";
  const resolvedJobDir = path.resolve(jobDir);
  const pngWebpCap = {
    maxEdge: MAX_PNG_WEBP_EDGE_PX,
    maxPixels: MAX_PNG_WEBP_PIXELS,
    maxMpLabel: "16 MP",
  };

  const outPdf = await PDFDocument.create();
  let totalPages = 0;
  let imageCount = 0;
  let pdfCount = 0;
  let firstPdfBaseName = "";
  let firstImageBaseName = "";

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || (item.kind !== "pdf" && item.kind !== "image")) {
      throw userError("Only static JPG, PNG, WebP, and PDF files are supported.");
    }

    const itemPath = item.filePath || "";
    if (!itemPath) {
      throw userError("No input file provided.");
    }
    const deleteInputAfterUse = path
      .resolve(itemPath)
      .startsWith(resolvedJobDir + path.sep);

    try {
      const stat = await fs.promises.stat(itemPath);
      if (stat.size <= 0) {
        throw userError("One of the uploaded files is empty.");
      }
      if (stat.size > MAX_PDF_BYTES) {
        throw userError("File is over the 20 MB limit.");
      }

      if (item.kind === "pdf") {
        await assertPdfMagicBytes(itemPath);
        const bytes = await fs.promises.readFile(itemPath);
        let srcPdf;
        try {
          srcPdf = await PDFDocument.load(bytes, { ignoreEncryption: false });
        } catch (err) {
          if (err?.name === "EncryptedPDFError" || /encrypt/i.test(err?.message || "")) {
            throw userError("One of the PDFs is password-protected.");
          }
          throw userError("One of the PDFs could not be read.");
        }

        const srcPageCount = srcPdf.getPageCount();
        if (srcPageCount < 1) {
          throw userError("One of the PDFs has no pages.");
        }
        if (totalPages + srcPageCount > MAX_CPDF_PAGES) {
          throw userError(`Combined PDF exceeds the ${MAX_CPDF_PAGES}-page limit.`);
        }

        const copied = await outPdf.copyPages(srcPdf, srcPdf.getPageIndices());
        for (const page of copied) {
          outPdf.addPage(page);
        }

        if (!firstPdfBaseName && item.fileName) {
          firstPdfBaseName = String(item.fileName).replace(/\.pdf$/i, "");
        }
        pdfCount += 1;
        totalPages += srcPageCount;
      } else {
        if (totalPages + 1 > MAX_CPDF_PAGES) {
          throw userError(`Combined PDF exceeds the ${MAX_CPDF_PAGES}-page limit.`);
        }

        await assertSafeLocalMediaHeader(itemPath);
        const buf = await fs.promises.readFile(itemPath);
        const fmt = detectImageFormatFromBuffer(buf);

        if (fmt === "gif") {
          throw userError(ANIMATED_IMAGE_REJECT_MSG);
        }
        if (fmt === "animated_webp") {
          throw userError(
            "Animated WebP images are not supported. Send static JPG, PNG, WebP, or PDF files.",
          );
        }

        let embedded;
        let orientation = 1;

        if (fmt === "jpeg") {
          orientation = readJpegExifOrientation(buf);
          try {
            embedded = await outPdf.embedJpg(buf);
          } catch {
            throw userError("One of the images could not be read.");
          }
          assertSafeImageDimensions(embedded.width, embedded.height);
        } else if (fmt === "png") {
          const pngDim = readPngDimensions(buf);
          if (pngDim) assertSafeImageDimensions(pngDim.width, pngDim.height, pngWebpCap);
          try {
            embedded = await outPdf.embedPng(buf);
          } catch {
            const normPath = path.join(jobDir, `norm_${i}.png`);
            try {
              await normalizeImageToPngWithFfmpeg(itemPath, normPath);
              const normBuf = await fs.promises.readFile(normPath);
              const normDim = readPngDimensions(normBuf);
              if (normDim) assertSafeImageDimensions(normDim.width, normDim.height, pngWebpCap);
              embedded = await outPdf.embedPng(normBuf);
            } catch (normErr) {
              if (normErr?.isUserSafe) throw normErr;
              throw userError("One of the images could not be read.");
            } finally {
              await fs.promises.unlink(normPath).catch(() => {});
            }
          }
          assertSafeImageDimensions(embedded.width, embedded.height, pngWebpCap);
        } else if (fmt === "webp") {
          const webpInfo = inspectWebpHeader(buf);
          if (webpInfo.width <= 0 || webpInfo.height <= 0) {
            throw userError("One of the images could not be read.");
          }
          assertSafeImageDimensions(webpInfo.width, webpInfo.height, pngWebpCap);

          if (!webpInfo.hasAlpha) {
            const webpJpgPath = path.join(jobDir, `webp_${i}.jpg`);
            try {
              await normalizeOpaqueWebpToJpegWithFfmpeg(itemPath, webpJpgPath);
              const jpgBuf = await fs.promises.readFile(webpJpgPath);
              embedded = await outPdf.embedJpg(jpgBuf);
            } catch (webpErr) {
              if (webpErr?.isUserSafe) throw webpErr;
              throw userError("One of the images could not be read.");
            } finally {
              await fs.promises.unlink(webpJpgPath).catch(() => {});
            }
            assertSafeImageDimensions(embedded.width, embedded.height, pngWebpCap);
          } else {
            const webpPngPath = path.join(jobDir, `webp_${i}.png`);
            try {
              await normalizeImageToPngWithFfmpeg(itemPath, webpPngPath);
              const pngBuf = await fs.promises.readFile(webpPngPath);
              const pngDim = readPngDimensions(pngBuf);
              if (pngDim) assertSafeImageDimensions(pngDim.width, pngDim.height, pngWebpCap);
              embedded = await outPdf.embedPng(pngBuf);
            } catch (webpErr) {
              if (webpErr?.isUserSafe) throw webpErr;
              throw userError("One of the images could not be read.");
            } finally {
              await fs.promises.unlink(webpPngPath).catch(() => {});
            }
            assertSafeImageDimensions(embedded.width, embedded.height, pngWebpCap);
          }
        } else {
          throw userError("Only static JPG, PNG, WebP, and PDF files are supported.");
        }

        drawEmbeddedImageOnPage(outPdf, embedded, { layout: effectiveLayout, orientation });
        if (!firstImageBaseName && item.fileName) {
          firstImageBaseName = String(item.fileName).replace(/\.[^.]+$/, "");
        }
        imageCount += 1;
        totalPages += 1;
      }
    } finally {
      if (deleteInputAfterUse) {
        await fs.promises.unlink(itemPath).catch(() => {});
      }
    }
  }

  const savedBytes = await outPdf.save({ useObjectStreams: false });
  if (savedBytes.length > MAX_CPDF_OUTPUT_BYTES) {
    throw userError("Combined PDF is over the 50 MB WhatsApp limit.");
  }

  const outputPath = path.join(jobDir, "output.pdf");
  await fs.promises.writeFile(outputPath, savedBytes);

  const fallbackBase = firstPdfBaseName || firstImageBaseName || "document";
  const fileName = sanitizePdfOutputName(customName, fallbackBase);

  return {
    filePath: outputPath,
    fileName,
    pageCount: totalPages,
    imageCount,
    pdfCount,
    bytes: savedBytes.length,
    layout: effectiveLayout,
  };
}
