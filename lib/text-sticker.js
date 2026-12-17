import fs from "node:fs";
import path from "node:path";
import {
  FFMPEG_THREAD_ARGS,
  run,
  userError,
  withJobDir,
} from "../downloader.js";
import { addStickerExif } from "../sticker.js";

export const MAX_TEXT_STICKER_CHARS = 120;
const STATIC_MAX_BYTES = 98 * 1024;
const TEXT_STICKER_FFMPEG_TIMEOUT_MS = 30_000;

const FONT_CANDIDATES = [
  { path: "/usr/share/fonts/truetype/liberation/LiberationSansNarrow-Regular.ttf", isNarrow: true },
  { path: "C:\\Windows\\Fonts\\ARIALN.TTF", isNarrow: true },
  { path: "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf", isNarrow: false },
  { path: "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf", isNarrow: false },
  { path: "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", isNarrow: false },
  { path: "C:\\Windows\\Fonts\\arial.ttf", isNarrow: false },
];

const ttfMetricsCache = new Map();

export function sanitizeTextStickerInput(rawText) {
  if (typeof rawText !== "string") {
    throw userError("Send some text for the sticker (emojis are not supported in text stickers).");
  }

  let normalized = rawText
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE0E\uFE0F]/g, "")
    .replace(/\p{Extended_Pictographic}/gu, "");

  const rawLines = normalized.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim());

  while (rawLines.length > 0 && rawLines[0] === "") rawLines.shift();
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();

  const collapsed = [];
  let prevBlank = false;
  for (const line of rawLines) {
    if (line === "") {
      if (!prevBlank) {
        collapsed.push("");
        prevBlank = true;
      }
    } else {
      collapsed.push(line);
      prevBlank = false;
    }
  }

  const cleaned = collapsed.join("\n");
  if (!cleaned) {
    throw userError("Send some text for the sticker (emojis are not supported in text stickers).");
  }
  if (cleaned.length > MAX_TEXT_STICKER_CHARS) {
    throw userError(`Text is too long (max ${MAX_TEXT_STICKER_CHARS} characters).`);
  }
  return cleaned;
}

export function resolveTextStickerFont() {
  for (const candidate of FONT_CANDIDATES) {
    try {
      if (fs.existsSync(candidate.path)) {
        return { fontPath: candidate.path, isNarrow: candidate.isNarrow };
      }
    } catch {}
  }
  throw userError("No font available for text stickers.");
}

export function parseTtfMetrics(fontPath) {
  const cached = ttfMetricsCache.get(fontPath);
  if (cached) return cached;

  const buf = fs.readFileSync(fontPath);
  const numTables = buf.readUInt16BE(4);
  const tables = new Map();
  for (let i = 0; i < numTables; i++) {
    const off = 12 + i * 16;
    const tag = buf.toString("ascii", off, off + 4);
    tables.set(tag, {
      offset: buf.readUInt32BE(off + 8),
      length: buf.readUInt32BE(off + 12),
    });
  }

  const head = tables.get("head");
  const hhea = tables.get("hhea");
  const hmtx = tables.get("hmtx");
  const cmap = tables.get("cmap");
  if (!head || !hhea || !hmtx || !cmap) {
    throw new Error(`Invalid TTF font tables in ${fontPath}`);
  }

  const unitsPerEm = buf.readUInt16BE(head.offset + 18) || 1000;
  const ascender = buf.readInt16BE(hhea.offset + 4);
  const descender = buf.readInt16BE(hhea.offset + 6);
  const numberOfHMetrics = buf.readUInt16BE(hhea.offset + 34);

  const numSubtables = buf.readUInt16BE(cmap.offset + 2);
  let chosenSubOff = -1;
  let fallbackSubOff = -1;
  for (let i = 0; i < numSubtables; i++) {
    const recOff = cmap.offset + 4 + i * 8;
    const platformId = buf.readUInt16BE(recOff);
    const encodingId = buf.readUInt16BE(recOff + 2);
    const subOff = cmap.offset + buf.readUInt32BE(recOff + 4);
    const format = buf.readUInt16BE(subOff);
    if (format !== 4) continue;
    if ((platformId === 3 && encodingId === 1) || platformId === 0) {
      chosenSubOff = subOff;
      break;
    }
    if (fallbackSubOff === -1) fallbackSubOff = subOff;
  }

  const subOff = chosenSubOff !== -1 ? chosenSubOff : fallbackSubOff;
  if (subOff === -1) {
    throw new Error(`Unsupported cmap format in ${fontPath}`);
  }

  const segCount = buf.readUInt16BE(subOff + 6) / 2;
  const endCodeOff = subOff + 14;
  const startCodeOff = endCodeOff + segCount * 2 + 2;
  const idDeltaOff = startCodeOff + segCount * 2;
  const idRangeOffsetOff = idDeltaOff + segCount * 2;

  const segments = new Array(segCount);
  for (let i = 0; i < segCount; i++) {
    segments[i] = {
      endCode: buf.readUInt16BE(endCodeOff + i * 2),
      startCode: buf.readUInt16BE(startCodeOff + i * 2),
      idDelta: buf.readInt16BE(idDeltaOff + i * 2),
      idRangeOffset: buf.readUInt16BE(idRangeOffsetOff + i * 2),
      rangePos: idRangeOffsetOff + i * 2,
    };
  }

  function getGlyphId(codePoint) {
    if (codePoint > 0xffff) return 0;
    let lo = 0;
    let hi = segments.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const seg = segments[mid];
      if (codePoint < seg.startCode) {
        hi = mid - 1;
      } else if (codePoint > seg.endCode) {
        lo = mid + 1;
      } else {
        if (seg.idRangeOffset === 0) {
          return (codePoint + seg.idDelta) & 0xffff;
        }
        const glyphOff = seg.rangePos + seg.idRangeOffset + (codePoint - seg.startCode) * 2;
        if (glyphOff + 2 > buf.length) return 0;
        const gid = buf.readUInt16BE(glyphOff);
        return gid === 0 ? 0 : (gid + seg.idDelta) & 0xffff;
      }
    }
    return 0;
  }

  function getAdvanceUnits(codePoint) {
    const gid = getGlyphId(codePoint);
    if (gid === 0 && codePoint !== 32) {
      return Math.round(unitsPerEm * 0.55);
    }
    const clampedIdx = Math.min(gid, Math.max(0, numberOfHMetrics - 1));
    return buf.readUInt16BE(hmtx.offset + clampedIdx * 4);
  }

  function measureWord(word, fontSize) {
    if (!word) return 0;
    let totalUnits = 0;
    for (const ch of word) {
      totalUnits += getAdvanceUnits(ch.codePointAt(0));
    }
    return (totalUnits * fontSize) / unitsPerEm;
  }

  const metrics = { unitsPerEm, ascender, descender, measureWord };
  ttfMetricsCache.set(fontPath, metrics);
  return metrics;
}

function splitLongWord(word, metrics, fontSize, maxWidth) {
  const chunks = [];
  let current = "";
  for (const ch of word) {
    const next = current + ch;
    if (current && metrics.measureWord(next, fontSize) > maxWidth) {
      chunks.push(current);
      current = ch;
    } else {
      current = next;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function wrapLinesAtSize(paragraphs, metrics, fontSize, innerW, allowHardSplit) {
  const minSpace = Math.max(fontSize * 0.22, metrics.measureWord(" ", fontSize));
  const lines = [];

  for (const para of paragraphs) {
    if (para === "") {
      lines.push([]);
      continue;
    }
    const rawWords = para.split(" ").filter(Boolean);
    const words = [];
    for (const w of rawWords) {
      if (metrics.measureWord(w, fontSize) <= innerW) {
        words.push(w);
      } else if (allowHardSplit) {
        words.push(...splitLongWord(w, metrics, fontSize, innerW));
      } else {
        return null;
      }
    }

    let current = [];
    let currentW = 0;
    for (const w of words) {
      const wWidth = metrics.measureWord(w, fontSize);
      if (current.length === 0) {
        current.push({ text: w, width: wWidth });
        currentW = wWidth;
      } else if (currentW + minSpace + wWidth <= innerW) {
        current.push({ text: w, width: wWidth });
        currentW += minSpace + wWidth;
      } else {
        lines.push(current);
        current = [{ text: w, width: wWidth }];
        currentW = wWidth;
      }
    }
    if (current.length > 0) {
      lines.push(current);
    }
  }

  return lines;
}

export function layoutTextSticker(
  text,
  metrics,
  {
    canvasW = 512,
    canvasH = 512,
    marginX = 40,
    marginY = 38,
    minFontSize = 22,
    maxFontSize = 148,
    minUnbrokenFontSize = 48,
  } = {},
) {
  const innerW = canvasW - marginX * 2;
  const innerH = canvasH - marginY * 2;
  const paragraphs = String(text ?? "").split("\n");

  const measureBlock = (fontSize, allowHardSplit) => {
    const lines = wrapLinesAtSize(paragraphs, metrics, fontSize, innerW, allowHardSplit);
    if (!lines || lines.length === 0) return null;
    const lineStep = Math.round(fontSize * 1.12);
    const ascPx = Math.round(fontSize * (metrics.ascender / metrics.unitsPerEm) * 0.85);
    const descPx = Math.round(fontSize * (Math.abs(metrics.descender) / metrics.unitsPerEm));
    const blockH = (lines.length - 1) * lineStep + ascPx + descPx;
    return { lines, lineStep, ascPx, descPx, blockH };
  };

  const searchBest = (allowHardSplit) => {
    let found = null;
    let lo = minFontSize;
    let hi = maxFontSize;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cand = measureBlock(mid, allowHardSplit);
      if (cand && cand.blockH <= innerH) {
        found = { fontSize: mid, ...cand };
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  };

  let best = searchBest(false);
  if (!best || best.fontSize < minUnbrokenFontSize) {
    const splitBest = searchBest(true);
    if (splitBest && (!best || splitBest.fontSize > best.fontSize)) {
      best = splitBest;
    }
  }

  if (!best) {
    const fallback = measureBlock(minFontSize, true);
    best = { fontSize: minFontSize, ...fallback };
  }

  const topY = Math.max(marginY, Math.round((canvasH - best.blockH) / 2));
  const placedWords = [];

  for (let i = 0; i < best.lines.length; i++) {
    const lineWords = best.lines[i];
    if (lineWords.length === 0) continue;
    const baselineY = topY + best.ascPx + i * best.lineStep;

    if (lineWords.length === 1) {
      placedWords.push({
        text: lineWords[0].text,
        width: lineWords[0].width,
        x: marginX,
        baselineY,
      });
      continue;
    }

    const totalWordsW = lineWords.reduce((sum, w) => sum + w.width, 0);
    const gap = Math.max(0, (innerW - totalWordsW) / (lineWords.length - 1));
    let cursor = 0;
    for (let k = 0; k < lineWords.length; k++) {
      const w = lineWords[k];
      placedWords.push({
        text: w.text,
        width: w.width,
        x: Math.round(marginX + cursor),
        baselineY,
      });
      cursor += w.width + gap;
    }
  }

  return {
    fontSize: best.fontSize,
    canvasW,
    canvasH,
    marginX,
    innerW,
    lines: best.lines,
    words: placedWords,
  };
}

function escapeDrawtextPath(filePath) {
  return String(filePath)
    .replace(/\\/g, "/")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'");
}

export async function createTextSticker(
  rawText,
  {
    packName = "Citamo Bot",
    author = "citamo-bot",
    fontPath: overrideFontPath = null,
  } = {},
) {
  const text = sanitizeTextStickerInput(rawText);
  const resolved = overrideFontPath
    ? { fontPath: overrideFontPath, isNarrow: false }
    : resolveTextStickerFont();
  const metrics = parseTtfMetrics(resolved.fontPath);

  const canvasW = resolved.isNarrow ? 512 : Math.round(512 / 0.84);
  const canvasH = 512;
  const marginX = resolved.isNarrow ? 40 : Math.round(40 / 0.84);
  const layout = layoutTextSticker(text, metrics, { canvasW, canvasH, marginX });

  return withJobDir("textsticker", async (jobDir, cleanup) => {
    try {
      const escFont = escapeDrawtextPath(resolved.fontPath);
      const drawFilters = [];

      for (let i = 0; i < layout.words.length; i++) {
        const w = layout.words[i];
        const wordPath = path.join(jobDir, `w_${i}.txt`);
        await fs.promises.writeFile(wordPath, w.text, "utf-8");
        const escWordPath = escapeDrawtextPath(wordPath);
        drawFilters.push(
          `drawtext=fontfile='${escFont}':textfile='${escWordPath}':expansion=none:fontsize=${layout.fontSize}:fontcolor=black:x=${w.x}:y=${w.baselineY}-ascent`,
        );
      }

      const vfParts = [...drawFilters];
      if (!resolved.isNarrow) {
        vfParts.push("scale=512:512:flags=lanczos");
      }
      vfParts.push("gblur=sigma=1.2", "format=rgba");
      const vfGraph = vfParts.join(",");

      const outputPath = path.join(jobDir, "sticker.webp");
      for (const q of [85, 65, 45]) {
        await run(
          "ffmpeg",
          [
            "-y",
            ...FFMPEG_THREAD_ARGS,
            "-f",
            "lavfi",
            "-i",
            `color=c=white:s=${canvasW}x${canvasH}:d=1`,
            "-vf",
            vfGraph,
            "-frames:v",
            "1",
            "-c:v",
            "libwebp",
            "-lossless",
            "0",
            "-compression_level",
            "6",
            "-q:v",
            String(q),
            "-map_metadata",
            "-1",
            outputPath,
          ],
          TEXT_STICKER_FFMPEG_TIMEOUT_MS,
        );
        const { size } = await fs.promises.stat(outputPath);
        if (size <= STATIC_MAX_BYTES) break;
      }

      const rawWebp = await fs.promises.readFile(outputPath);
      const finalBuffer = await addStickerExif(rawWebp, { packName, author });
      if (finalBuffer.length > 100 * 1024) {
        throw userError("Sticker is too large for WhatsApp (max 100 KB). Try shorter text.");
      }
      return finalBuffer;
    } finally {
      await cleanup().catch(() => {});
    }
  });
}
