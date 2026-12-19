import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  downloadSafeToFile,
  run,
  runNodeWorker,
  sanitizeFileName,
  userError,
  withJobDir,
} from "./downloader.js";
import {
  assertPdfMagicBytes,
  buildPdfSummaryCaption,
  MAX_CPDF_FILES,
  MAX_CPDF_INPUT_TOTAL_BYTES,
  MAX_CPDF_OUTPUT_BYTES,
  MAX_CPDF_PAGES,
  MAX_PDF_BYTES,
  MAX_PNG_WEBP_EDGE_PX,
  MAX_PNG_WEBP_PIXELS,
  parsePdfBuildArgs,
  parsePdfSessionReply,
  sanitizePdfOutputName,
} from "./lib/pdf-build-core.js";

export {
  assertPdfMagicBytes,
  buildPdfSummaryCaption,
  MAX_CPDF_FILES,
  MAX_CPDF_INPUT_TOTAL_BYTES,
  MAX_CPDF_OUTPUT_BYTES,
  MAX_CPDF_PAGES,
  MAX_PDF_BYTES,
  MAX_PNG_WEBP_EDGE_PX,
  MAX_PNG_WEBP_PIXELS,
  parsePdfBuildArgs,
  parsePdfSessionReply,
  sanitizePdfOutputName,
};

export const MAX_PDF_PAGES = 10;
export const PDF_RENDER_DPI = 200;
export const PDF_BUILD_TIMEOUT_MS = 60_000;
export const PDF_WORKER_MAX_HEAP_MB = 768;
const MAX_RENDER_EDGE_PX = 4096;
const PDFINFO_TIMEOUT_MS = 15_000;
const PDFTOPPM_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const PDF_WORKER_PATH = fileURLToPath(new URL("./lib/pdf-build-worker.js", import.meta.url));

export function parsePdfArgs(tokens = []) {
  let asImage = false;
  let url = null;
  let pageRange = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "img") {
      asImage = true;
    } else if (!url && /^https?:\/\//i.test(token)) {
      url = token;
    } else if (/^\d+(?:-\d+)?$/.test(token)) {
      const parts = token.split("-");
      const start = Number(parts[0]);
      const end = parts.length === 2 ? Number(parts[1]) : start;
      if (start < 1 || end < start) {
        throw userError('Invalid page range. Use a page number or range like `2` or `1-5`.');
      }
      if (end - start + 1 > MAX_PDF_PAGES) {
        throw userError(`Maximum ${MAX_PDF_PAGES} pages per request (for example \`.cpng 1-${MAX_PDF_PAGES}\`).`);
      }
      pageRange = { start, end };
    }
  }

  return { asImage, url, pageRange };
}

export function parsePdfInfo(stdout = "") {
  const pagesMatch = String(stdout).match(/^Pages:\s*(\d+)/im);
  const totalPages = pagesMatch ? Number(pagesMatch[1]) : 0;

  let maxEdgePts = 0;
  const sizeRegex = /^Page(?:\s+\d+)?\s+size:\s*([\d.]+)\s*x\s*([\d.]+)\s*pts/gim;
  for (const m of String(stdout).matchAll(sizeRegex)) {
    maxEdgePts = Math.max(maxEdgePts, Number(m[1]), Number(m[2]));
  }

  return { totalPages, maxEdgePts };
}

export function resolvePageRange(totalPages, pageRange = null) {
  if (!Number.isInteger(totalPages) || totalPages < 1) {
    throw userError("Could not read pages from this PDF.");
  }

  if (!pageRange) {
    return {
      start: 1,
      end: Math.min(totalPages, MAX_PDF_PAGES),
      truncated: totalPages > MAX_PDF_PAGES,
    };
  }

  if (pageRange.start > totalPages || pageRange.end > totalPages) {
    throw userError(`PDF only has ${totalPages} page${totalPages === 1 ? "" : "s"}.`);
  }

  return {
    start: pageRange.start,
    end: pageRange.end,
    truncated: false,
  };
}

export async function fetchPdfFromUrl(url, jobDir, { allowLoopbackForTests = false } = {}) {
  const dl = await downloadSafeToFile(url, {
    destPath: path.join(jobDir, "input.pdf"),
    maxBytes: MAX_PDF_BYTES,
    timeoutMs: FETCH_TIMEOUT_MS,
    maxRedirects: MAX_REDIRECTS,
    allowAnyPublicDomain: true,
    allowLoopbackForTests,
    headers: {
      Accept: "application/pdf,*/*;q=0.8",
    },
    redirectErrorMsg: "Too many or invalid redirects.",
    sizeErrorMsg: "PDF is over the 20 MB limit.",
    onResponse: ({ res }) => {
      if (!res.ok) {
        res.body?.cancel?.().catch(() => {});
        if (res.status === 404) throw userError("PDF link not found (404).");
        if (res.status === 403) throw userError("PDF link returned access denied.");
        throw new Error(`Failed to fetch PDF URL (HTTP ${res.status})`);
      }
    },
  });

  let baseName = "document";
  try {
    const rawBase = decodeURIComponent(path.posix.basename(dl.parsed.pathname) || "");
    if (rawBase && rawBase !== "/") {
      baseName = rawBase.replace(/\.pdf$/i, "") || "document";
    }
  } catch {}

  return { inputPath: dl.destPath, baseName };
}

async function runPoppler(cmd, args, timeoutMs, runFn = run) {
  try {
    return await runFn(cmd, args, timeoutMs);
  } catch (err) {
    const raw = err?.rawStderr || "";
    if (/Incorrect password/i.test(raw)) {
      throw userError("This PDF is password-protected.");
    }
    if (/Syntax Error|May not be a PDF|Couldn't open/i.test(raw)) {
      throw userError("Could not read this PDF.");
    }
    throw err;
  }
}

export async function convertPdfToPngs({
  filePath = "",
  buffer,
  url,
  fileName = "",
  pageRange = null,
  allowLoopbackForTests = false,
  existingJobDir = null,
  existingCleanup = null,
  runFn = run,
}) {
  const execute = async (jobDir, cleanup) => {
    const safeCleanup = () => cleanup().catch(() => {});

    let inputPath;
    let rawBase = (fileName || "").replace(/\.pdf$/i, "");
    let deleteInput = false;

    if (filePath) {
      const stat = await fs.promises.stat(filePath);
      if (stat.size > MAX_PDF_BYTES) {
        throw userError("PDF is over the 20 MB limit.");
      }
      inputPath = filePath;
      deleteInput = path.resolve(filePath).startsWith(path.resolve(jobDir) + path.sep);
    } else if (buffer) {
      if (buffer.length > MAX_PDF_BYTES) {
        throw userError("PDF is over the 20 MB limit.");
      }
      inputPath = path.join(jobDir, "input.pdf");
      await fs.promises.writeFile(inputPath, buffer);
      deleteInput = true;
    } else if (url) {
      const fetched = await fetchPdfFromUrl(url, jobDir, { allowLoopbackForTests });
      inputPath = fetched.inputPath;
      rawBase = rawBase || fetched.baseName;
      deleteInput = true;
    } else {
      throw userError("No PDF file or URL provided.");
    }

    let totalPages = 0;
    let start = 1;
    let end = 1;
    let truncated = false;

    try {
      await assertPdfMagicBytes(inputPath);

      const initialInfoArgs = pageRange
        ? ["-f", String(pageRange.start), "-l", String(pageRange.end), inputPath]
        : ["-f", "1", "-l", String(MAX_PDF_PAGES), inputPath];

      let parsedInfo;
      try {
        const infoOut = await runPoppler("pdfinfo", initialInfoArgs, PDFINFO_TIMEOUT_MS, runFn);
        parsedInfo = parsePdfInfo(infoOut);
      } catch (err) {
        if (err?.isUserSafe || !pageRange) throw err;
        const fallbackOut = await runPoppler("pdfinfo", [inputPath], PDFINFO_TIMEOUT_MS, runFn);
        parsedInfo = parsePdfInfo(fallbackOut);
      }

      if (pageRange && parsedInfo.totalPages < 1) {
        const fallbackOut = await runPoppler("pdfinfo", [inputPath], PDFINFO_TIMEOUT_MS, runFn);
        parsedInfo = parsePdfInfo(fallbackOut);
      }

      totalPages = parsedInfo.totalPages;
      ({ start, end, truncated } = resolvePageRange(totalPages, pageRange));
      const clampedEnd = Math.min(end, totalPages);

      const effectiveMaxEdgePts = parsedInfo.maxEdgePts;
      const estMaxPx = effectiveMaxEdgePts ? (effectiveMaxEdgePts / 72) * PDF_RENDER_DPI : 0;
      const scaleArgs =
        effectiveMaxEdgePts <= 0 || estMaxPx > MAX_RENDER_EDGE_PX
          ? ["-scale-to", String(MAX_RENDER_EDGE_PX)]
          : ["-r", String(PDF_RENDER_DPI)];

      const outPrefix = path.join(jobDir, "page");
      await runPoppler(
        "pdftoppm",
        ["-png", ...scaleArgs, "-f", String(start), "-l", String(clampedEnd), inputPath, outPrefix],
        PDFTOPPM_TIMEOUT_MS,
        runFn,
      );
    } finally {
      if (deleteInput) {
        await fs.promises.unlink(inputPath).catch(() => {});
      }
    }

    const files = (await fs.promises.readdir(jobDir))
      .filter((f) => /^page-\d+\.png$/i.test(f))
      .sort((a, b) => {
        const na = Number(a.match(/^page-(\d+)\.png$/i)[1]);
        const nb = Number(b.match(/^page-(\d+)\.png$/i)[1]);
        return na - nb;
      });

    if (files.length === 0) {
      throw new Error("pdftoppm produced no PNG files");
    }

    const sanitized = sanitizeFileName(rawBase || "document");
    const safeBase = sanitized === "audio" && !/^audio$/i.test(rawBase) ? "document" : sanitized;

    const pages = files.map((file, idx) => {
      const pageNumMatch = file.match(/^page-(\d+)\.png$/i);
      const pageNumber = pageNumMatch ? Number(pageNumMatch[1]) : start + idx;
      return {
        pageNumber,
        filePath: path.join(jobDir, file),
        fileName: `${safeBase}_p${pageNumber}.png`,
      };
    });

    return {
      pages,
      totalPages,
      startPage: start,
      endPage: end,
      truncated,
      cleanup: safeCleanup,
    };
  };

  if (existingJobDir && existingCleanup) {
    try {
      return await execute(existingJobDir, existingCleanup);
    } catch (err) {
      await existingCleanup().catch(() => {});
      throw err;
    }
  }

  return withJobDir("pdf", execute);
}

export async function buildMergedPdf({
  items = [],
  layout = "a4",
  customName = "",
  existingJobDir = null,
  existingCleanup = null,
  timeoutMs = PDF_BUILD_TIMEOUT_MS,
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

  const execute = async (jobDir, cleanup) => {
    const safeCleanup = () => cleanup().catch(() => {});
    const workerItems = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || (item.kind !== "pdf" && item.kind !== "image")) {
        throw userError("Only static JPG, PNG, WebP, and PDF files are supported.");
      }

      let itemPath = item.filePath || "";
      if (!itemPath && Buffer.isBuffer(item.buffer)) {
        if (item.buffer.length > MAX_PDF_BYTES) {
          throw userError("File is over the 20 MB limit.");
        }
        itemPath = path.join(jobDir, `in_${i}.bin`);
        await fs.promises.writeFile(itemPath, item.buffer);
      }

      if (!itemPath) {
        throw userError("No input file provided.");
      }

      workerItems.push({
        kind: item.kind,
        filePath: itemPath,
        fileName: item.fileName || "",
      });
    }

    const result = await runNodeWorker(
      PDF_WORKER_PATH,
      { items: workerItems, layout, customName, jobDir },
      {
        timeoutMs,
        maxOldSpaceMb: PDF_WORKER_MAX_HEAP_MB,
        timeoutMsg: `PDF build timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s. Try fewer or smaller files.`,
      },
    );

    return {
      ...result,
      cleanup: safeCleanup,
    };
  };

  if (existingJobDir && existingCleanup) {
    try {
      return await execute(existingJobDir, existingCleanup);
    } catch (err) {
      await existingCleanup().catch(() => {});
      throw err;
    }
  }

  return withJobDir("cpdf", execute);
}
