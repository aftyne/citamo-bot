// test-pdf.js — unit and local-HTTP tests for the .cpng PDF-to-PNG pipeline
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { PDFDocument } from "pdf-lib";
import { assertSafePublicUrl, run, runNodeWorker, TEMP_ROOT } from "../downloader.js";
import { detectImageFormatFromBuffer, inspectWebpHeader } from "../lib/pdf-build-core.js";
import {
  assertPdfMagicBytes,
  buildMergedPdf,
  buildPdfSummaryCaption,
  convertPdfToPngs,
  fetchPdfFromUrl,
  MAX_CPDF_FILES,
  MAX_PDF_BYTES,
  PDF_RENDER_DPI,
  parsePdfArgs,
  parsePdfBuildArgs,
  parsePdfInfo,
  parsePdfSessionReply,
  resolvePageRange,
  sanitizePdfOutputName,
} from "../pdf.js";

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function makeTestPng(width = 2, height = 2) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const row = Buffer.alloc(1 + width * 4, 255);
  row[0] = 0; // filter none
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", zlib.deflateSync(raw)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Valid minimal 1x1 baseline JPEG
const TEST_JPEG_1X1 = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

function runTests() {
  return (async () => {
    // 1. parsePdfArgs
    {
      assert.deepEqual(parsePdfArgs([]), { asImage: false, url: null, pageRange: null });
      assert.deepEqual(parsePdfArgs(["IMG", "3", "https://example.com/a.pdf"]), {
        asImage: true,
        url: "https://example.com/a.pdf",
        pageRange: { start: 3, end: 3 },
      });
      assert.deepEqual(parsePdfArgs(["https://example.com/b.pdf", "2-5", "img"]), {
        asImage: true,
        url: "https://example.com/b.pdf",
        pageRange: { start: 2, end: 5 },
      });

      for (const bad of [["0"], ["5-2"], ["1-11"]]) {
        assert.throws(
          () => parsePdfArgs(bad),
          (err) => err?.isUserSafe === true,
          `Expected userSafe error for args: ${bad.join(" ")}`,
        );
      }
      console.log("✅ Test 1 passed: parsePdfArgs");
    }

    // 2. parsePdfInfo & resolvePageRange
    {
      const a4 = parsePdfInfo("Title: Sample\nPages: 14\nPage size: 595 x 842 pts (A4)\n");
      assert.equal(a4.totalPages, 14);
      assert.equal(a4.maxEdgePts, 842);
      assert.ok((a4.maxEdgePts / 72) * PDF_RENDER_DPI <= 4096);

      const poster = parsePdfInfo("Pages: 1\nPage size: 3000 x 2000 pts\n");
      assert.equal(poster.maxEdgePts, 3000);
      assert.ok((poster.maxEdgePts / 72) * PDF_RENDER_DPI > 4096);

      assert.deepEqual(resolvePageRange(14, null), { start: 1, end: 10, truncated: true });
      assert.deepEqual(resolvePageRange(4, null), { start: 1, end: 4, truncated: false });
      assert.deepEqual(resolvePageRange(14, { start: 11, end: 14 }), {
        start: 11,
        end: 14,
        truncated: false,
      });

      assert.throws(
        () => resolvePageRange(4, { start: 3, end: 5 }),
        (err) => err?.isUserSafe === true,
      );
      assert.throws(
        () => resolvePageRange(0, null),
        (err) => err?.isUserSafe === true,
      );
      console.log("✅ Test 2 passed: parsePdfInfo & resolvePageRange");
    }

    // 3. assertSafePublicUrl with allowAnyPublicDomain
    {
      const blocked = [
        "http://127.0.0.1/a.pdf",
        "http://localhost/a.pdf",
        "http://169.254.169.254/a.pdf",
        "http://1.1.1.1/a.pdf",
        "https://grabify.link/a.pdf",
        "https://pornhub.com/a.pdf",
      ];
      for (const badUrl of blocked) {
        await assert.rejects(
          () => assertSafePublicUrl(badUrl, { allowLoopbackForTests: false, allowAnyPublicDomain: true }),
          (err) => err?.isUserSafe === true,
          `Expected block for ${badUrl}`,
        );
      }

      // Default (social media allowlist) still rejects arbitrary domains before DNS lookup
      await assert.rejects(
        () => assertSafePublicUrl("https://example.org/doc.pdf"),
        (err) => err?.isUserSafe === true && /Unsupported domain/i.test(err.message),
      );

      // Loopback allowed explicitly for local test server
      const okParsed = await assertSafePublicUrl("http://127.0.0.1:8080/doc.pdf", {
        allowLoopbackForTests: true,
        allowAnyPublicDomain: true,
      });
      assert.equal(okParsed.hostname, "127.0.0.1");
      console.log("✅ Test 3 passed: assertSafePublicUrl rules");
    }

    // 4. Local loopback HTTP fetchPdfFromUrl + assertPdfMagicBytes + cleanup
    {
      const server = http.createServer((req, res) => {
        if (req.url === "/valid.pdf") {
          res.writeHead(200, { "Content-Type": "application/pdf" });
          res.end("%PDF-1.4\n%fake-pdf-body\n%%EOF\n");
        } else if (req.url === "/not-a-pdf.bin") {
          res.writeHead(200, { "Content-Type": "application/pdf" });
          res.end("<html>not a pdf</html>");
        } else if (req.url === "/too-big.pdf") {
          res.writeHead(200, {
            "Content-Type": "application/pdf",
            "Content-Length": String(MAX_PDF_BYTES + 1024),
          });
          res.end("%PDF-1.4");
        } else if (req.url === "/ssrf-redirect.pdf") {
          res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data" });
          res.end();
        } else {
          res.writeHead(404);
          res.end();
        }
      });

      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      const base = `http://127.0.0.1:${port}`;
      const jobDir = path.join(TEMP_ROOT, `test_pdf_${crypto.randomUUID()}`);
      fs.mkdirSync(jobDir, { recursive: true });

      try {
        const fetched = await fetchPdfFromUrl(`${base}/valid.pdf`, jobDir, {
          allowLoopbackForTests: true,
        });
        assert.equal(fetched.baseName, "valid");
        await assertPdfMagicBytes(fetched.inputPath);

        const badFetch = await fetchPdfFromUrl(`${base}/not-a-pdf.bin`, jobDir, {
          allowLoopbackForTests: true,
        });
        await assert.rejects(
          () => assertPdfMagicBytes(badFetch.inputPath),
          (err) => err?.isUserSafe === true && /not a valid PDF/i.test(err.message),
        );

        await assert.rejects(
          () => fetchPdfFromUrl(`${base}/too-big.pdf`, jobDir, { allowLoopbackForTests: true }),
          (err) => err?.isUserSafe === true && /20 MB/i.test(err.message),
        );

        await assert.rejects(
          () => fetchPdfFromUrl(`${base}/ssrf-redirect.pdf`, jobDir, { allowLoopbackForTests: true }),
          (err) => err?.isUserSafe === true && /Blocked private/i.test(err.message),
        );

        // Verify convertPdfToPngs cleans up its job directory when validation fails
        const beforeDirs = new Set(fs.readdirSync(TEMP_ROOT));
        await assert.rejects(
          () =>
            convertPdfToPngs({
              buffer: Buffer.from("not-a-pdf"),
              fileName: "broken.pdf",
            }),
          (err) => err?.isUserSafe === true,
        );
        const afterDirs = new Set(fs.readdirSync(TEMP_ROOT));
        assert.deepEqual([...afterDirs].filter((d) => !beforeDirs.has(d)), []);
      } finally {
        await fs.promises.rm(jobDir, { recursive: true, force: true });
        server.close();
      }
      console.log("✅ Test 4 passed: fetchPdfFromUrl, magic bytes, SSRF redirect, & cleanup");
    }

    // 5. Optional live pdftoppm binary check (runs if Poppler is installed)
    {
      const hasPdftoppm = await new Promise((resolve) => {
        execFile("pdftoppm", ["-v"], { windowsHide: true }, (err) => resolve(!err));
      });
      if (!hasPdftoppm) {
        console.log("⏭️  Test 5 skipped: pdftoppm not installed on local PATH (installed in Docker)");
      } else {
        // Minimal valid single-page PDF
        const minimalPdf = Buffer.from(
          "%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n" +
            "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n" +
            "3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>endobj\n" +
            "xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n" +
            "trailer<< /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n",
        );
        const res = await convertPdfToPngs({ buffer: minimalPdf, fileName: "unit.pdf" });
        try {
          assert.equal(res.pages.length, 1);
          assert.equal(res.pages[0].fileName, "unit_p1.png");
          assert.ok(fs.existsSync(res.pages[0].filePath));
        } finally {
          await res.cleanup();
        }
        console.log("✅ Test 5 passed: live pdftoppm conversion");
      }
    }

    // 6. parsePdfBuildArgs, parsePdfSessionReply, sanitizePdfOutputName, buildPdfSummaryCaption
    {
      assert.deepEqual(parsePdfBuildArgs([]), {
        action: "start_or_add",
        layout: null,
        customName: "",
      });
      assert.deepEqual(parsePdfBuildArgs(["FIT", "My", "Scan.pdf"]), {
        action: "start_or_add",
        layout: "fit",
        customName: "My Scan",
      });
      assert.deepEqual(parsePdfBuildArgs(["done", "original", "Invoice.pdf"]), {
        action: "done",
        layout: "fit",
        customName: "Invoice",
      });
      assert.deepEqual(parsePdfBuildArgs(["a4"]), {
        action: "start_or_add",
        layout: "a4",
        customName: "",
      });
      assert.equal(parsePdfBuildArgs(["undo"]).action, "undo");
      assert.equal(parsePdfBuildArgs(["status"]).action, "status");
      assert.equal(parsePdfBuildArgs(["batal"]).action, "cancel");

      assert.throws(
        () => parsePdfBuildArgs(["https://example.com/a.pdf"]),
        (err) => err?.isUserSafe === true && /Links are not supported/i.test(err.message),
      );

      assert.deepEqual(parsePdfSessionReply("cancel"), { kind: "cancel" });
      assert.deepEqual(parsePdfSessionReply("batal"), { kind: "cancel" });
      assert.deepEqual(parsePdfSessionReply("undo"), { kind: "undo" });
      assert.deepEqual(parsePdfSessionReply("status"), { kind: "status" });
      assert.deepEqual(parsePdfSessionReply("done"), {
        kind: "done",
        layout: null,
        customName: "",
      });
      assert.deepEqual(parsePdfSessionReply("done fit Tax Return.pdf"), {
        kind: "done",
        layout: "fit",
        customName: "Tax Return",
      });
      assert.equal(parsePdfSessionReply("done with this conversation and moving on to another topic today please").kind, "ignore");
      assert.equal(parsePdfSessionReply("hello everyone").kind, "ignore");

      assert.equal(sanitizePdfOutputName("../evil/../../report.pdf", "fallback"), "report.pdf");
      assert.equal(sanitizePdfOutputName("", "notes.pdf"), "notes.pdf");
      assert.equal(sanitizePdfOutputName("...", "..."), "document.pdf");

      assert.equal(
        buildPdfSummaryCaption({ pageCount: 3, imageCount: 3, pdfCount: 0, bytes: 2048 }),
        "Created PDF (3 pages, 2 KB)",
      );
      assert.equal(
        buildPdfSummaryCaption({ pageCount: 5, imageCount: 0, pdfCount: 2, bytes: 1024 }),
        "Merged 2 PDFs (5 pages, 1 KB)",
      );
      assert.equal(
        buildPdfSummaryCaption({ pageCount: 4, imageCount: 2, pdfCount: 1, bytes: 1024 }),
        "Combined 1 PDF + 2 images (4 pages, 1 KB)",
      );
      console.log("✅ Test 6 passed: .cpdf arg/reply parsers, filename sanitizer, & captions");
    }

    // 7. buildMergedPdf pure-JS tests (images->PDF A4 & fit, PDF merge, mixed, rejections, cleanup)
    {
      const portraitPng = makeTestPng(100, 200);
      const landscapePng = makeTestPng(200, 100);

      // A4 portrait vs landscape orientation
      const a4Res = await buildMergedPdf({
        items: [
          { kind: "image", buffer: portraitPng, fileName: "p.png" },
          { kind: "image", buffer: landscapePng, fileName: "l.png" },
        ],
        layout: "a4",
      });
      try {
        const doc = await PDFDocument.load(fs.readFileSync(a4Res.filePath));
        assert.equal(doc.getPageCount(), 2);
        const s0 = doc.getPage(0).getSize();
        const s1 = doc.getPage(1).getSize();
        assert.ok(Math.abs(s0.width - 595.28) < 1 && Math.abs(s0.height - 841.89) < 1);
        assert.ok(Math.abs(s1.width - 841.89) < 1 && Math.abs(s1.height - 595.28) < 1);
        assert.equal(a4Res.fileName, "p.pdf");
      } finally {
        await a4Res.cleanup();
      }

      // Fit layout matches image exact size
      const fitRes = await buildMergedPdf({
        items: [{ kind: "image", buffer: landscapePng, fileName: "fit.png" }],
        layout: "fit",
      });
      try {
        const doc = await PDFDocument.load(fs.readFileSync(fitRes.filePath));
        const s0 = doc.getPage(0).getSize();
        assert.equal(s0.width, 200);
        assert.equal(s0.height, 100);
      } finally {
        await fitRes.cleanup();
      }

      // Merge 2 PDFs
      const pdfA = await PDFDocument.create();
      pdfA.addPage([200, 200]);
      const pdfB = await PDFDocument.create();
      pdfB.addPage([300, 300]);
      pdfB.addPage([300, 300]);
      const pdfABuf = Buffer.from(await pdfA.save());
      const pdfBBuf = Buffer.from(await pdfB.save());

      const mergeRes = await buildMergedPdf({
        items: [
          { kind: "pdf", buffer: pdfABuf, fileName: "first_doc.pdf" },
          { kind: "pdf", buffer: pdfBBuf, fileName: "second_doc.pdf" },
        ],
      });
      try {
        assert.equal(mergeRes.pageCount, 3);
        assert.equal(mergeRes.pdfCount, 2);
        assert.equal(mergeRes.imageCount, 0);
        assert.equal(mergeRes.fileName, "first_doc.pdf");
        const loaded = await PDFDocument.load(fs.readFileSync(mergeRes.filePath));
        assert.equal(loaded.getPageCount(), 3);
      } finally {
        await mergeRes.cleanup();
      }

      // Mixed batch (PNG + 2-page PDF + JPEG) with custom name
      const mixedRes = await buildMergedPdf({
        items: [
          { kind: "image", buffer: portraitPng, fileName: "img1.png" },
          { kind: "pdf", buffer: pdfBBuf, fileName: "middle.pdf" },
          { kind: "image", buffer: TEST_JPEG_1X1, fileName: "img2.jpg" },
        ],
        customName: "My Report",
      });
      try {
        assert.equal(mixedRes.pageCount, 4);
        assert.equal(mixedRes.imageCount, 2);
        assert.equal(mixedRes.pdfCount, 1);
        assert.equal(mixedRes.fileName, "My Report.pdf");
        const loaded = await PDFDocument.load(fs.readFileSync(mixedRes.filePath));
        assert.equal(loaded.getPageCount(), 4);
      } finally {
        await mixedRes.cleanup();
      }

      // Validation rejections, 16 MP cap, TEMP_ROOT sentinel safety, worker timeout, & cleanup
      const beforeTemp = new Set(fs.readdirSync(TEMP_ROOT));
      const sentinelFile = path.join(TEMP_ROOT, `test_sentinel_${crypto.randomUUID()}.txt`);
      fs.writeFileSync(sentinelFile, "keep-me");
      try {
        const sentinelRes = await buildMergedPdf({
          items: [{ kind: "image", buffer: portraitPng, fileName: "keep.png" }],
        });
        try {
          assert.equal(fs.existsSync(sentinelFile), true);
          assert.equal(fs.readFileSync(sentinelFile, "utf8"), "keep-me");
        } finally {
          await sentinelRes.cleanup();
        }
      } finally {
        fs.rmSync(sentinelFile, { force: true });
      }

      // Synthetic 5000x4000 (20 MP > 16 MP) PNG IHDR rejected before embedPng
      const bigPng = makeTestPng(1, 1);
      const ihdrOffset = bigPng.indexOf(Buffer.from("IHDR")) + 4;
      bigPng.writeUInt32BE(5000, ihdrOffset);
      bigPng.writeUInt32BE(4000, ihdrOffset + 4);
      await assert.rejects(
        () => buildMergedPdf({ items: [{ kind: "image", buffer: bigPng, fileName: "huge.png" }] }),
        (err) => err?.isUserSafe === true && /16 MP/i.test(err.message),
      );

      // Synthetic non-animated 5000x4000 VP8X WebP rejected before FFmpeg
      const bigWebp = Buffer.alloc(30);
      bigWebp.write("RIFF", 0, "ascii");
      bigWebp.write("WEBP", 8, "ascii");
      bigWebp.write("VP8X", 12, "ascii");
      bigWebp.writeUInt32LE(10, 16);
      bigWebp[20] = 0x00;
      const wMinus1 = 5000 - 1;
      const hMinus1 = 4000 - 1;
      bigWebp[24] = wMinus1 & 0xff;
      bigWebp[25] = (wMinus1 >> 8) & 0xff;
      bigWebp[26] = (wMinus1 >> 16) & 0xff;
      bigWebp[27] = hMinus1 & 0xff;
      bigWebp[28] = (hMinus1 >> 8) & 0xff;
      bigWebp[29] = (hMinus1 >> 16) & 0xff;
      await assert.rejects(
        () => buildMergedPdf({ items: [{ kind: "image", buffer: bigWebp, fileName: "huge.webp" }] }),
        (err) => err?.isUserSafe === true && /16 MP/i.test(err.message),
      );

      // runNodeWorker hard timeout kills hanging worker cleanly
      const hangDir = path.join(TEMP_ROOT, `test_hang_${crypto.randomUUID()}`);
      fs.mkdirSync(hangDir, { recursive: true });
      const hangScript = path.join(hangDir, "hang.mjs");
      fs.writeFileSync(hangScript, "setTimeout(() => {}, 30000);\n");
      try {
        await assert.rejects(
          () =>
            runNodeWorker(
              hangScript,
              {},
              { timeoutMs: 150, maxOldSpaceMb: 128, timeoutMsg: "Timed out cleanly." },
            ),
          (err) => err?.isUserSafe === true && err?.isTimeout === true,
        );
      } finally {
        await fs.promises.rm(hangDir, { recursive: true, force: true });
      }

      await assert.rejects(
        () => buildMergedPdf({ items: [] }),
        (err) => err?.isUserSafe === true,
      );
      await assert.rejects(
        () => buildMergedPdf({ items: [{ kind: "pdf", buffer: pdfABuf, fileName: "solo.pdf" }] }),
        (err) => err?.isUserSafe === true && /at least 1 more/i.test(err.message),
      );
      await assert.rejects(
        () =>
          buildMergedPdf({
            items: Array.from({ length: MAX_CPDF_FILES + 1 }, (_, i) => ({
              kind: "image",
              buffer: portraitPng,
              fileName: `p${i}.png`,
            })),
          }),
        (err) => err?.isUserSafe === true && /20 files/i.test(err.message),
      );

      const pdf51 = await PDFDocument.create();
      for (let i = 0; i < 51; i++) pdf51.addPage([100, 100]);
      const pdf51Buf = Buffer.from(await pdf51.save());
      await assert.rejects(
        () =>
          buildMergedPdf({
            items: [
              { kind: "pdf", buffer: pdf51Buf, fileName: "a.pdf" },
              { kind: "pdf", buffer: pdf51Buf, fileName: "b.pdf" },
            ],
          }),
        (err) => err?.isUserSafe === true && /100-page limit/i.test(err.message),
      );

      await assert.rejects(
        () => buildMergedPdf({ items: [{ kind: "image", buffer: Buffer.from("GIF89a1234567890"), fileName: "a.gif" }] }),
        (err) => err?.isUserSafe === true && /GIF/i.test(err.message),
      );

      const animWebp = Buffer.alloc(30);
      animWebp.write("RIFF", 0, "ascii");
      animWebp.writeUInt32LE(22, 4);
      animWebp.write("WEBP", 8, "ascii");
      animWebp.write("VP8X", 12, "ascii");
      animWebp.writeUInt32LE(10, 16);
      animWebp[20] = 0x02;
      await assert.rejects(
        () => buildMergedPdf({ items: [{ kind: "image", buffer: animWebp, fileName: "a.webp" }] }),
        (err) => err?.isUserSafe === true && /Animated WebP/i.test(err.message),
      );

      await assert.rejects(
        () => buildMergedPdf({ items: [{ kind: "image", buffer: Buffer.from("#EXTM3U\n#EXTINF:-1\nhttp://127.0.0.1/\n"), fileName: "bad.jpg" }] }),
        (err) => err?.isUserSafe === true && /unsafe/i.test(err.message),
      );

      await assert.rejects(
        () => buildMergedPdf({ items: [{ kind: "pdf", buffer: Buffer.from("%PDF-1.4\ncorrupt"), fileName: "bad.pdf" }] }),
        (err) => err?.isUserSafe === true,
      );

      // Zero-dimension malformed WebP fails closed before FFmpeg
      const zeroDimWebp = Buffer.from("RIFF\x10\x00\x00\x00WEBPJUNK\x04\x00\x00\x00test", "latin1");
      await assert.rejects(
        () => buildMergedPdf({ items: [{ kind: "image", buffer: zeroDimWebp, fileName: "bad.webp" }] }),
        (err) => err?.isUserSafe === true && /could not be read/i.test(err.message),
      );

      // Streamed filePath rejection cleans up existingJobDir cleanly
      const streamDir = path.join(TEMP_ROOT, `test_pdf_stream_${crypto.randomUUID()}`);
      fs.mkdirSync(streamDir, { recursive: true });
      const streamInput = path.join(streamDir, "input.pdf");
      fs.writeFileSync(streamInput, "not-a-pdf");
      await assert.rejects(
        () =>
          convertPdfToPngs({
            filePath: streamInput,
            fileName: "bad.pdf",
            existingJobDir: streamDir,
            existingCleanup: () => fs.promises.rm(streamDir, { recursive: true, force: true }),
          }),
        (err) => err?.isUserSafe === true && /not a valid PDF/i.test(err.message),
      );
      assert.equal(fs.existsSync(streamDir), false);

      const afterTemp = new Set(fs.readdirSync(TEMP_ROOT));
      assert.deepEqual([...afterTemp].filter((d) => !beforeTemp.has(d)), []);
      console.log("✅ Test 7 passed: buildMergedPdf worker isolation, 16 MP cap, timeout kill, & cleanup");
    }

    // 8. Optional FFmpeg static WebP -> PDF check (opaque -> JPEG, alpha -> PNG)
    {
      const hasFfmpeg = await new Promise((resolve) => {
        execFile("ffmpeg", ["-version"], { windowsHide: true }, (err) => resolve(!err));
      });
      if (!hasFfmpeg) {
        console.log("⏭️  Test 8 skipped: ffmpeg not installed on local PATH");
      } else {
        const tmpWebpDir = path.join(TEMP_ROOT, `test_cpdf_webp_${crypto.randomUUID()}`);
        fs.mkdirSync(tmpWebpDir, { recursive: true });
        try {
          const opaqueWebpPath = path.join(tmpWebpDir, "opaque.webp");
          await run("ffmpeg", [
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=32x24:d=1",
            "-frames:v",
            "1",
            "-c:v",
            "libwebp",
            opaqueWebpPath,
          ]);
          const opaqueRes = await buildMergedPdf({
            items: [{ kind: "image", filePath: opaqueWebpPath, fileName: "photo.webp" }],
            layout: "fit",
          });
          try {
            assert.equal(opaqueRes.pageCount, 1);
            assert.equal(opaqueRes.fileName, "photo.pdf");
            const opaquePdfBuf = fs.readFileSync(opaqueRes.filePath);
            assert.ok(opaquePdfBuf.includes(Buffer.from("/DCTDecode")), "Expected opaque WebP to embed as JPEG");
            const loaded = await PDFDocument.load(opaquePdfBuf);
            assert.equal(loaded.getPageCount(), 1);
          } finally {
            await opaqueRes.cleanup();
          }

          const alphaWebpPath = path.join(tmpWebpDir, "alpha.webp");
          await run("ffmpeg", [
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue@0.5:s=32x24:d=1,format=rgba",
            "-frames:v",
            "1",
            "-c:v",
            "libwebp",
            "-lossless",
            "1",
            alphaWebpPath,
          ]);
          const alphaRes = await buildMergedPdf({
            items: [{ kind: "image", filePath: alphaWebpPath, fileName: "sticker.webp" }],
            layout: "fit",
          });
          try {
            assert.equal(alphaRes.pageCount, 1);
            const alphaPdfBuf = fs.readFileSync(alphaRes.filePath);
            assert.equal(alphaPdfBuf.includes(Buffer.from("/DCTDecode")), false, "Expected transparent WebP to stay PNG");
            assert.ok(alphaPdfBuf.includes(Buffer.from("/SMask")), "Expected transparent WebP alpha SMask in PDF");
            const loaded = await PDFDocument.load(alphaPdfBuf);
            assert.equal(loaded.getPageCount(), 1);
          } finally {
            await alphaRes.cleanup();
          }
        } finally {
          await fs.promises.rm(tmpWebpDir, { recursive: true, force: true });
        }
        console.log("✅ Test 8 passed: buildMergedPdf opaque WebP->JPEG & alpha WebP->PNG via FFmpeg");
      }
    }

    // 9. RIFF WebP chunk walker (spoofed VP8X, >512B ANIM/ANMF, corrupt chunks) & single-call pdfinfo
    {
      const makeRiffChunk = (fourCC, payload) => {
        const header = Buffer.alloc(8);
        header.write(fourCC, 0, "ascii");
        header.writeUInt32LE(payload.length, 4);
        const pad = payload.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
        return Buffer.concat([header, payload, pad]);
      };
      const wrapWebp = (chunks) => {
        const body = Buffer.concat([Buffer.from("WEBP", "ascii"), ...chunks]);
        const riff = Buffer.alloc(8);
        riff.write("RIFF", 0, "ascii");
        riff.writeUInt32LE(body.length, 4);
        return Buffer.concat([riff, body]);
      };
      const makeVp8x = (w, h, flags = 0) => {
        const p = Buffer.alloc(10);
        p[0] = flags;
        p.writeUIntLE(w - 1, 4, 3);
        p.writeUIntLE(h - 1, 7, 3);
        return makeRiffChunk("VP8X", p);
      };
      const makeVp8l = (w, h, alpha = false) => {
        const p = Buffer.alloc(5);
        p[0] = 0x2f;
        const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14) | (alpha ? 1 << 28 : 0);
        p.writeUInt32LE(bits >>> 0, 1);
        return makeRiffChunk("VP8L", p);
      };

      const spoofedWebp = wrapWebp([makeVp8x(64, 64, 0), makeVp8l(5000, 5000, false)]);
      assert.equal(detectImageFormatFromBuffer(spoofedWebp), "webp");
      const spoofedInfo = inspectWebpHeader(spoofedWebp);
      assert.equal(spoofedInfo.width, 5000);
      assert.equal(spoofedInfo.height, 5000);

      const tmpDir = path.join(TEMP_ROOT, `test_pdf_webp_${crypto.randomUUID()}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      try {
        const spoofedPath = path.join(tmpDir, "spoofed.webp");
        await fs.promises.writeFile(spoofedPath, spoofedWebp);
        await assert.rejects(
          () => buildMergedPdf({ items: [{ kind: "image", filePath: spoofedPath, fileName: "s.webp" }] }),
          (err) => err?.isUserSafe === true && /too large|dimensions|4096/i.test(err.message),
        );

        // ANIM placed past 512 bytes behind an odd-length 701-byte EXIF chunk
        const animBehindExif = wrapWebp([
          makeVp8x(64, 64, 0x08),
          makeRiffChunk("EXIF", Buffer.alloc(701, 0x41)),
          makeRiffChunk("ANIM", Buffer.alloc(6)),
          makeVp8l(64, 64, false),
        ]);
        assert.equal(detectImageFormatFromBuffer(animBehindExif), "animated_webp");
        const animPath = path.join(tmpDir, "anim_late.webp");
        await fs.promises.writeFile(animPath, animBehindExif);
        await assert.rejects(
          () => buildMergedPdf({ items: [{ kind: "image", filePath: animPath, fileName: "a.webp" }] }),
          (err) => err?.isUserSafe === true && /Animated WebP/i.test(err.message),
        );

        // Truncated/overflow chunk size does not throw or loop
        const hugeChunk = Buffer.alloc(20);
        hugeChunk.write("RIFF", 0, "ascii");
        hugeChunk.writeUInt32LE(12, 4);
        hugeChunk.write("WEBP", 8, "ascii");
        hugeChunk.write("EXIF", 12, "ascii");
        hugeChunk.writeUInt32LE(0xffffffff, 16);
        assert.equal(detectImageFormatFromBuffer(hugeChunk), "webp");
        assert.deepEqual(inspectWebpHeader(hugeChunk), { hasAlpha: true, width: 0, height: 0 });

        // Single-call pdfinfo with -f/-l + fallback when start > totalPages
        const pdfPath = path.join(tmpDir, "sample.pdf");
        await fs.promises.writeFile(pdfPath, "%PDF-1.4\n%%EOF\n");

        const calls1 = [];
        const res = await convertPdfToPngs({
          filePath: pdfPath,
          fileName: "sample.pdf",
          pageRange: { start: 2, end: 4 },
          runFn: async (cmd, args) => {
            calls1.push({ cmd, args });
            if (cmd === "pdfinfo") {
              return "Pages: 5\nPage 2 size: 595 x 842 pts\nPage 3 size: 595 x 842 pts\nPage 4 size: 595 x 842 pts\n";
            }
            if (cmd === "pdftoppm") {
              const outPrefix = args[args.length - 1];
              await fs.promises.writeFile(`${outPrefix}-2.png`, Buffer.from("png"));
              return "";
            }
            throw new Error(`Unexpected command: ${cmd}`);
          },
        });
        try {
          const pdfinfoCalls = calls1.filter((c) => c.cmd === "pdfinfo");
          assert.equal(pdfinfoCalls.length, 1);
          assert.deepEqual(pdfinfoCalls[0].args.slice(0, 4), ["-f", "2", "-l", "4"]);
          assert.equal(res.totalPages, 5);
          assert.equal(res.startPage, 2);
          assert.equal(res.endPage, 4);
          assert.equal(res.truncated, false);
        } finally {
          await res.cleanup();
        }

        // start > totalPages: pdfinfo -f 5 -l 7 fails -> falls back to plain pdfinfo -> clean userError
        const calls2 = [];
        await assert.rejects(
          () =>
            convertPdfToPngs({
              filePath: pdfPath,
              fileName: "sample.pdf",
              pageRange: { start: 5, end: 7 },
              runFn: async (cmd, args) => {
                calls2.push({ cmd, args });
                if (cmd === "pdfinfo" && args.includes("-f")) {
                  throw Object.assign(new Error("out of range"), { rawStderr: "Wrong page range given" });
                }
                if (cmd === "pdfinfo") {
                  return "Pages: 3\nPage size: 595 x 842 pts\n";
                }
                throw new Error(`Unexpected command: ${cmd}`);
              },
            }),
          (err) => err?.isUserSafe === true && /PDF only has 3 pages/i.test(err.message),
        );
        assert.equal(calls2.filter((c) => c.cmd === "pdfinfo").length, 2);
      } finally {
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
      }
      console.log("✅ Test 9 passed: RIFF WebP chunk walker guards & single-call pdfinfo range/fallback");
    }
  })();
}

runTests().catch((err) => {
  console.error("❌ PDF test suite failed:", err);
  process.exit(1);
});
