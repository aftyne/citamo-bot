// pdf.js — Poppler (pdfinfo / pdftoppm) PDF-to-PNG conversion pipeline
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  assertSafePublicUrl,
  run,
  sanitizeFileName,
  TEMP_ROOT,
  userError,
} from "./downloader.js";

export const MAX_PDF_BYTES = 20 * 1024 * 1024;
export const MAX_PDF_PAGES = 10;
export const PDF_RENDER_DPI = 200;
const MAX_RENDER_EDGE_PX = 4096;
const PDFINFO_TIMEOUT_MS = 15_000;
const PDFTOPPM_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;

/**
 * Parse `.cpng` order-independent arguments: optional `img` flag, page/range (`N` or `N-M`), and URL.
 */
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
        throw userError('Invalid page range. Use a page number or range like "2" or "1-5".');
      }
      if (end - start + 1 > MAX_PDF_PAGES) {
        throw userError(`Maximum ${MAX_PDF_PAGES} pages per request (e.g., .cpng 1-${MAX_PDF_PAGES}).`);
      }
      pageRange = { start, end };
    }
  }

  return { asImage, url, pageRange };
}

/**
 * Extract total page count and largest page dimension (in points) from `pdfinfo` output.
 */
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

/**
 * Validate or compute default 1-based page bounds against the PDF's total page count.
 */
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

/**
 * Verify that the file starts with a `%PDF-` signature within its first 1 KB.
 */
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

/**
 * Download a public PDF URL safely with redirect SSRF checks and a 20 MB streaming ceiling.
 */
export async function fetchPdfFromUrl(url, jobDir, { allowLoopbackForTests = false } = {}) {
  let currentUrl = url;
  let parsed;
  let res;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    parsed = await assertSafePublicUrl(currentUrl, {
      allowAnyPublicDomain: true,
      allowLoopbackForTests,
    });
    res = await fetch(currentUrl, {
      redirect: "manual",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept: "application/pdf,*/*;q=0.8",
      },
    });

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get("location");
      res.body?.cancel?.().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) {
        throw userError("Too many or invalid redirects");
      }
      currentUrl = new URL(location, parsed).toString();
      continue;
    }
    break;
  }

  if (!res.ok) {
    res.body?.cancel?.().catch(() => {});
    if (res.status === 404) throw userError("PDF link not found (404).");
    if (res.status === 403) throw userError("PDF link denied access.");
    throw new Error(`Failed to fetch PDF URL (HTTP ${res.status})`);
  }

  const contentLength = Number(res.headers.get("content-length") || 0);
  if (contentLength > MAX_PDF_BYTES) {
    res.body?.cancel?.().catch(() => {});
    throw userError("PDF exceeds 20 MB limit.");
  }

  const inputPath = path.join(jobDir, "input.pdf");
  const writer = fs.createWriteStream(inputPath);
  let totalBytes = 0;

  try {
    if (!res.body) throw new Error("Empty response body");
    for await (const chunk of res.body) {
      totalBytes += chunk.length;
      if (totalBytes > MAX_PDF_BYTES) {
        throw userError("PDF exceeds 20 MB limit.");
      }
      if (!writer.write(chunk)) {
        await new Promise((resolve, reject) => {
          writer.once("drain", resolve);
          writer.once("error", reject);
        });
      }
    }
    await new Promise((resolve, reject) => {
      writer.end(resolve);
      writer.once("error", reject);
    });
  } catch (err) {
    res.body?.cancel?.().catch(() => {});
    writer.destroy();
    throw err;
  }

  let baseName = "document";
  try {
    const rawBase = decodeURIComponent(path.posix.basename(parsed.pathname) || "");
    if (rawBase && rawBase !== "/") {
      baseName = rawBase.replace(/\.pdf$/i, "") || "document";
    }
  } catch {
    // keep default baseName
  }

  return { inputPath, baseName };
}

async function runPoppler(cmd, args, timeoutMs) {
  try {
    return await run(cmd, args, timeoutMs);
  } catch (err) {
    const raw = err?.rawStderr || "";
    if (/Incorrect password/i.test(raw)) {
      throw userError("PDF is password-protected and cannot be converted.");
    }
    if (/Syntax Error|May not be a PDF|Couldn't open/i.test(raw)) {
      throw userError("PDF file is corrupted or unsupported.");
    }
    throw err;
  }
}

/**
 * Convert a PDF buffer or public URL into high-quality PNG files in an isolated temp folder.
 */
export async function convertPdfToPngs({
  buffer,
  url,
  fileName = "",
  pageRange = null,
  allowLoopbackForTests = false,
}) {
  const jobDir = path.join(TEMP_ROOT, `pdf_${crypto.randomUUID()}`);
  fs.mkdirSync(jobDir, { recursive: true });
  const cleanup = () =>
    fs.promises.rm(jobDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

  try {
    let inputPath;
    let rawBase = (fileName || "").replace(/\.pdf$/i, "");

    if (buffer) {
      if (buffer.length > MAX_PDF_BYTES) {
        throw userError("PDF exceeds 20 MB limit.");
      }
      inputPath = path.join(jobDir, "input.pdf");
      await fs.promises.writeFile(inputPath, buffer);
    } else if (url) {
      const fetched = await fetchPdfFromUrl(url, jobDir, { allowLoopbackForTests });
      inputPath = fetched.inputPath;
      rawBase = rawBase || fetched.baseName;
    } else {
      throw userError("No PDF file or URL provided.");
    }

    await assertPdfMagicBytes(inputPath);

    const infoOut = await runPoppler("pdfinfo", [inputPath], PDFINFO_TIMEOUT_MS);
    const { totalPages, maxEdgePts } = parsePdfInfo(infoOut);
    const { start, end, truncated } = resolvePageRange(totalPages, pageRange);

    let effectiveMaxEdgePts = maxEdgePts;
    if (start > 1 || end > 1) {
      const rangeInfoOut = await runPoppler(
        "pdfinfo",
        ["-f", String(start), "-l", String(end), inputPath],
        PDFINFO_TIMEOUT_MS,
      );
      effectiveMaxEdgePts = Math.max(effectiveMaxEdgePts, parsePdfInfo(rangeInfoOut).maxEdgePts);
    }

    const estMaxPx = effectiveMaxEdgePts ? (effectiveMaxEdgePts / 72) * PDF_RENDER_DPI : 0;
    const scaleArgs =
      effectiveMaxEdgePts <= 0 || estMaxPx > MAX_RENDER_EDGE_PX
        ? ["-scale-to", String(MAX_RENDER_EDGE_PX)]
        : ["-r", String(PDF_RENDER_DPI)];

    const outPrefix = path.join(jobDir, "page");
    await runPoppler(
      "pdftoppm",
      ["-png", ...scaleArgs, "-f", String(start), "-l", String(end), inputPath, outPrefix],
      PDFTOPPM_TIMEOUT_MS,
    );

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
      cleanup,
    };
  } catch (err) {
    await cleanup().catch(() => {});
    throw err;
  }
}
