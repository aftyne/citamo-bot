// test-pdf.js — unit and local-HTTP tests for the .cpng PDF-to-PNG pipeline
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { assertSafePublicUrl, TEMP_ROOT } from "./downloader.js";
import {
  assertPdfMagicBytes,
  convertPdfToPngs,
  fetchPdfFromUrl,
  MAX_PDF_BYTES,
  PDF_RENDER_DPI,
  parsePdfArgs,
  parsePdfInfo,
  resolvePageRange,
} from "./pdf.js";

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
  })();
}

runTests().catch((err) => {
  console.error("❌ PDF test suite failed:", err);
  process.exit(1);
});
