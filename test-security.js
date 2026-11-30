// test-security.js — offline security regression suite (F1, F4, F6, F7)
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  assertSafePublicUrl,
  redactUrlCredentials,
  resolveTikTokUrl,
  TEMP_ROOT,
} from "./downloader.js";
import { parsePdfInfo, PDF_RENDER_DPI } from "./pdf.js";
import { fetchImageFromUrl } from "./sticker.js";

async function runTests() {
  // 1. F1: t.co removal + shortener redirect SSRF & loop prevention
  {
    await assert.rejects(
      () => assertSafePublicUrl("https://t.co/xyz123"),
      (err) => err?.isUserSafe === true && /Unsupported domain/i.test(err.message),
    );

    const server = http.createServer((req, res) => {
      if (req.url === "/ssrf-meta") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data" });
        res.end();
      } else if (req.url === "/grabber") {
        res.writeHead(302, { Location: "https://grabify.link/track" });
        res.end();
      } else if (req.url?.startsWith("/loop/")) {
        const n = Number(req.url.slice(6)) || 0;
        res.writeHead(302, { Location: `/loop/${n + 1}` });
        res.end();
      } else {
        res.writeHead(200);
        res.end("ok");
      }
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      await assert.rejects(
        () => resolveTikTokUrl(`${base}/ssrf-meta`, { allowLoopbackForTests: true }),
        (err) => err?.isUserSafe === true && /Blocked private/i.test(err.message),
      );
      await assert.rejects(
        () => resolveTikTokUrl(`${base}/grabber`, { allowLoopbackForTests: true }),
        (err) => err?.isUserSafe === true && /IP grabber/i.test(err.message),
      );
      await assert.rejects(
        () => resolveTikTokUrl(`${base}/loop/0`, { allowLoopbackForTests: true }),
        (err) => err?.isUserSafe === true && /Too many or invalid redirects/i.test(err.message),
      );
    } finally {
      server.close();
    }
    console.log("✅ Security Test 1 passed: F1 t.co blocked + shortener SSRF & loop blocked");
  }

  // 2. F4: Multi-page pdfinfo oversized-dimension detection (> 4096 px guard)
  {
    const infoOut = [
      "Title: Poster",
      "Pages: 2",
      "Page 1 size: 595 x 842 pts (A4)",
      "Page 2 size: 14400 x 14400 pts",
    ].join("\n");
    const parsed = parsePdfInfo(infoOut);
    assert.equal(parsed.totalPages, 2);
    assert.equal(parsed.maxEdgePts, 14400);
    assert.ok((parsed.maxEdgePts / 72) * PDF_RENDER_DPI > 4096);
    console.log("✅ Security Test 2 passed: F4 multi-page maxEdgePts catches oversized page 2");
  }

  // 3. F6: Cyclic text/html og:image fallback stops at depth 1 (no infinite recursion)
  {
    let requestCount = 0;
    let base = "";
    const server = http.createServer((req, res) => {
      requestCount++;
      const next = req.url === "/a" ? "/b" : "/a";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<meta property="og:image" content="${base}${next}">`);
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    base = `http://127.0.0.1:${port}`;
    const jobDir = path.join(TEMP_ROOT, `sec_img_${crypto.randomUUID()}`);
    fs.mkdirSync(jobDir, { recursive: true });
    const prevAllow = process.env.ALLOW_LOOPBACK_TESTS;
    process.env.ALLOW_LOOPBACK_TESTS = "1";

    try {
      await assert.rejects(
        () => fetchImageFromUrl(`${base}/a`, jobDir, 0, { allowLoopbackForTests: true }),
        (err) => err?.isUserSafe === true && /supported image/i.test(err.message),
      );
      assert.ok(requestCount <= 6, `Expected bounded requests (got ${requestCount})`);
    } finally {
      if (prevAllow === undefined) {
        delete process.env.ALLOW_LOOPBACK_TESTS;
      } else {
        process.env.ALLOW_LOOPBACK_TESTS = prevAllow;
      }
      await fs.promises.rm(jobDir, { recursive: true, force: true });
      server.close();
    }
    console.log("✅ Security Test 3 passed: F6 cyclic HTML og:image recursion capped cleanly");
  }

  // 4. F7: Proxy URL credential redaction
  {
    const sample =
      "ERROR: Unable to download via proxy http://alice:s3cr3t@proxy.internal:8080 and socks5h://bob:pw@10.0.0.5:1080";
    const cleaned = redactUrlCredentials(sample);
    assert.ok(!cleaned.includes("alice"));
    assert.ok(!cleaned.includes("s3cr3t"));
    assert.ok(!cleaned.includes("bob"));
    assert.ok(cleaned.includes("http://[REDACTED]@proxy.internal:8080"));
    assert.ok(cleaned.includes("socks5h://[REDACTED]@10.0.0.5:1080"));

    const safeUrl = "Downloading https://www.youtube.com/watch?v=jNQXAC9IVRw";
    assert.equal(redactUrlCredentials(safeUrl), safeUrl);
    console.log("✅ Security Test 4 passed: F7 proxy credentials redacted from logs");
  }
}

runTests().catch((err) => {
  console.error("❌ Security test suite failed:", err);
  process.exit(1);
});
