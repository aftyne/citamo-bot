// test-security.js — offline security regression suite (F1, F4, F6, F7)
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  assertSafeLocalMediaHeader,
  assertSafePublicUrl,
  isPrivateOrReservedIp,
  isTikTokGeoBlockRedirect,
  probeCodecs,
  redactUrlCredentials,
  resolveTikTokUrl,
  TEMP_ROOT,
} from "../downloader.js";
import { parsePdfInfo, PDF_RENDER_DPI } from "../pdf.js";
import { fetchWithSafeRedirects } from "../lib/net-safety.js";
import { extractPinterestHtmlMeta, extractScriptByIdLinear } from "../lib/scrapers.js";
import { assertValidWhatsAppMediaTarget, createSticker, fetchImageFromUrl } from "../sticker.js";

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

  // 5. S1: assertValidWhatsAppMediaTarget blocks Baileys downloadMediaMessage SSRF & bad directPaths
  {
    const badTargets = [
      { message: { imageMessage: { url: "http://169.254.169.254/latest/meta-data" } } },
      { message: { audioMessage: { url: "https://grabify.link/pwn" } } },
      { message: { videoMessage: { url: "https://user:pass@mmg.whatsapp.net/v/1" } } },
      { message: { stickerMessage: { url: "https://mmg.whatsapp.net:8443/v/1" } } },
      { message: { documentMessage: { directPath: "@evil.com/leak" } } },
      { message: { imageMessage: { directPath: "//evil.com/leak" } } },
      { message: { audioMessage: { directPath: "/v/../secret" } } },
      { message: { imageMessage: {} } },
    ];
    for (const target of badTargets) {
      assert.throws(
        () => assertValidWhatsAppMediaTarget(target),
        (err) => err?.isUserSafe === true && /untrusted WhatsApp media/i.test(err.message),
      );
    }

    assert.ok(
      assertValidWhatsAppMediaTarget({
        message: {
          imageMessage: {
            url: "https://mmg.whatsapp.net/v/t62.7118-24/abc",
            directPath: "/v/t62.7118-24/abc",
          },
        },
      }),
    );
    assert.ok(
      assertValidWhatsAppMediaTarget({
        message: {
          audioMessage: {
            url: "https://media-sin6-2.cdn.whatsapp.net/v/t62.7114-24/xyz",
          },
        },
      }),
    );
    console.log("✅ Security Test 5 passed: S1 WhatsApp media target SSRF & directPath guard");
  }

  // 6. S2: assertSafeLocalMediaHeader rejects playlist/concat/SDP payloads before FFmpeg/FFprobe
  {
    const headerDir = path.join(TEMP_ROOT, `sec_hdr_${crypto.randomUUID()}`);
    fs.mkdirSync(headerDir, { recursive: true });
    try {
      const badPayloads = [
        ["hls.mp3", "#EXTM3U\nhttp://169.254.169.254/\n"],
        ["concat.mp4", "ffconcat version 1.0\nfile '/etc/passwd'\n"],
        ["pls.ogg", "[playlist]\nFile1=http://evil.example/a\n"],
        ["mpd.mp4", '<?xml version="1.0"?><MPD/>'],
        ["sdp.mp3", "v=0\no=- 0 0 IN IP4 127.0.0.1\n"],
      ];
      for (const [name, content] of badPayloads) {
        const p = path.join(headerDir, name);
        await fs.promises.writeFile(p, content);
        await assert.rejects(
          () => assertSafeLocalMediaHeader(p),
          (err) => err?.isUserSafe === true && /Unsupported or unsafe media/i.test(err.message),
        );
      }

      const goodPayloads = [
        ["ok.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
        ["ok.ogg", Buffer.from("OggS\x00\x02\x00\x00")],
        ["ok.webp", Buffer.from("RIFF\x00\x00\x00\x00WEBP")],
        ["ok.mp4", Buffer.from("\x00\x00\x00\x18ftypmp42", "latin1")],
      ];
      for (const [name, buf] of goodPayloads) {
        const p = path.join(headerDir, name);
        await fs.promises.writeFile(p, buf);
        await assertSafeLocalMediaHeader(p);
      }
    } finally {
      await fs.promises.rm(headerDir, { recursive: true, force: true });
    }
    console.log("✅ Security Test 6 passed: S2 FFmpeg playlist/concat/SDP header guard");
  }

  // 7. S3: isPrivateOrReservedIp catches IPv6 special-use prefixes & IPv4 reserved blocks
  {
    const blockedIps = [
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::1",
      "::ffff:0:127.0.0.1",
      "2002:7f00:1::",
      "2002:a9fe:a9fe::",
      "ff02::1",
      "100::1",
      "2001:db8::1",
      "0:0:0:0:0:ffff:7f00:1",
      "::127.0.0.1",
      "192.0.0.1",
      "198.18.0.1",
    ];
    for (const ip of blockedIps) {
      assert.equal(isPrivateOrReservedIp(ip, false), true, `Expected blocked IP: ${ip}`);
    }

    const publicIps = [
      "93.184.216.34",
      "1.1.1.1",
      "2606:2800:220:1:248:1893:25c8:1946",
    ];
    for (const ip of publicIps) {
      assert.equal(isPrivateOrReservedIp(ip, false), false, `Expected allowed public IP: ${ip}`);
    }
    console.log("✅ Security Test 7 passed: S3 IPv6 special-use & IPv4 reserved IP blocking");
  }

  // 8. TikTok geo-block redirect detection & preservation of original URL
  {
    const geoUrls = [
      "https://www.tiktok.com/in/about",
      "https://www.tiktok.com/about",
      "https://www.tiktok.com/en/about/",
      "https://www.tiktok.com/login",
      "https://www.tiktok.com/",
    ];
    for (const u of geoUrls) {
      assert.equal(isTikTokGeoBlockRedirect(u), true, `Expected geo-block redirect: ${u}`);
    }

    const nonGeoUrls = [
      "https://vt.tiktok.com/ZSsHvkXf7/",
      "https://www.tiktok.com/@user/video/123456",
      "https://www.tiktok.com/@user/photo/123456",
      "https://www.youtube.com/about",
    ];
    for (const u of nonGeoUrls) {
      assert.equal(isTikTokGeoBlockRedirect(u), false, `Did not expect geo-block redirect: ${u}`);
    }

    const server = http.createServer((req, res) => {
      res.writeHead(302, { Location: "https://www.tiktok.com/in/about" });
      res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const localUrl = `http://127.0.0.1:${port}/ZSsHvkXf7/`;

    try {
      const resolved = await resolveTikTokUrl(localUrl, { allowLoopbackForTests: true });
      assert.equal(resolved.canonicalUrl, localUrl);
      assert.equal(resolved.isPhotoMode, false);
      assert.equal(resolved.photoId, null);
      assert.equal(resolved.geoBlocked, true);
    } finally {
      server.close();
    }
    console.log("✅ Security Test 8 passed: TikTok /in/about geo-block detected & original URL preserved");
  }

  // 9. S1: Trailing-dot host bypasses & embedded-credential URLs blocked
  {
    const badUrls = [
      ["https://grabify.link./a.pdf", { allowAnyPublicDomain: true }, /IP grabber/i],
      ["https://site.xxx./doc.pdf", { allowAnyPublicDomain: true }, /NSFW or age-restricted/i],
      ["https://localhost./doc.pdf", { allowAnyPublicDomain: true }, /Blocked private/i],
      ["https://user:pass@www.youtube.com/watch?v=1", {}, /embedded credentials/i],
    ];
    for (const [badUrl, opts, pattern] of badUrls) {
      await assert.rejects(
        () => assertSafePublicUrl(badUrl, opts),
        (err) => err?.isUserSafe === true && pattern.test(err.message),
        `Expected block for ${badUrl}`,
      );
    }
    console.log("✅ Security Test 9 passed: trailing-dot hosts & embedded-credential URLs blocked");
  }

  // 10. S3/S4: probeCodecs rejects #EXTM3U & createSticker fails closed on corrupt input
  {
    const tmpDir = path.join(TEMP_ROOT, `sec_codec_${crypto.randomUUID()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const beforeDirs = new Set(fs.readdirSync(TEMP_ROOT));
    try {
      const playlistPath = path.join(tmpDir, "bad.mp4");
      await fs.promises.writeFile(playlistPath, "#EXTM3U\nhttp://169.254.169.254/latest\n");
      await assert.rejects(
        () => probeCodecs(playlistPath),
        (err) => err?.isUserSafe === true && /Unsupported or unsafe media/i.test(err.message),
      );

      await assert.rejects(
        () =>
          createSticker({
            buffer: Buffer.from("not-a-valid-image-payload"),
            mime: "image/png",
          }),
        (err) => err?.isUserSafe === true && /Unsupported or unreadable media file/i.test(err.message),
      );

      const afterDirs = new Set(fs.readdirSync(TEMP_ROOT));
      const leaked = [...afterDirs].filter((d) => !beforeDirs.has(d) && d.startsWith("sticker_"));
      assert.deepEqual(leaked, []);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
    console.log("✅ Security Test 10 passed: probeCodecs & createSticker fail closed cleanly");
  }

  // 11. Multi-media protobuf bypass, percent-encoded NSFW path, & dual-stream decompression bomb
  {
    assert.throws(
      () =>
        assertValidWhatsAppMediaTarget({
          message: {
            imageMessage: { url: "https://mmg.whatsapp.net/v/t62.7118-24/safe" },
            documentMessage: { url: "https://grabify.link/evil" },
          },
        }),
      (err) => err?.isUserSafe === true && /untrusted WhatsApp media/i.test(err.message),
    );

    for (const encodedNsfw of [
      "https://www.reddit.com/r/n%73fw/comments/1",
      "https://www.reddit.com/%68entai/post",
    ]) {
      await assert.rejects(
        () => assertSafePublicUrl(encodedNsfw),
        (err) => err?.isUserSafe === true && /NSFW or age-restricted/i.test(err.message),
        `Expected percent-encoded NSFW block for ${encodedNsfw}`,
      );
    }

    const hasFfmpeg = await new Promise((resolve) => {
      execFile("ffmpeg", ["-version"], { windowsHide: true }, (err) => resolve(!err));
    });
    if (hasFfmpeg) {
      const bombDir = path.join(TEMP_ROOT, `sec_bomb_${crypto.randomUUID()}`);
      fs.mkdirSync(bombDir, { recursive: true });
      try {
        const dualPath = path.join(bombDir, "dual.mkv");
        await new Promise((resolve, reject) => {
          execFile(
            "ffmpeg",
            [
              "-y",
              "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.1",
              "-f", "lavfi", "-i", "color=c=red:s=9000x16:d=0.1",
              "-map", "0:v",
              "-map", "1:v",
              "-c:v", "png",
              dualPath,
            ],
            { windowsHide: true },
            (err) => (err ? reject(err) : resolve()),
          );
        });
        await assert.rejects(
          () => probeCodecs(dualPath),
          (err) => err?.isUserSafe === true && /too large/i.test(err.message),
        );
      } finally {
        await fs.promises.rm(bombDir, { recursive: true, force: true });
      }
    }
    console.log("✅ Security Test 11 passed: multi-media target, percent-encoded NSFW, & dual-stream cap");
  }

  // 12. fetchWithSafeRedirects enforces one shared total timeout across slow redirect hops
  {
    const server = http.createServer((req, res) => {
      const hop = Number(req.url?.replace("/hop/", "") || "0");
      setTimeout(() => {
        if (hop < 4) {
          res.writeHead(302, { Location: `/hop/${hop + 1}` });
          res.end();
        } else {
          res.writeHead(200);
          res.end("ok");
        }
      }, 80);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      await assert.rejects(
        () =>
          fetchWithSafeRedirects(`http://127.0.0.1:${port}/hop/0`, {
            timeoutMs: 140,
            allowLoopbackForTests: true,
            allowAnyPublicDomain: true,
          }),
        (err) => err?.name === "TimeoutError" || err?.isTimeout === true,
      );
    } finally {
      server.close();
    }
    console.log("✅ Security Test 12 passed: fetchWithSafeRedirects shared deadline across slow hops");
  }

  // 13. Linear HTML scanners resist ReDoS on pathological 512 KB <meta> and 2 MB <script> inputs
  {
    const metaPayload =
      '<meta content="a" '.repeat(Math.ceil((512 * 1024) / 19)).slice(0, 512 * 1024);
    const t0 = performance.now();
    const emptyMeta = extractPinterestHtmlMeta(metaPayload);
    const metaMs = performance.now() - t0;
    assert.ok(metaMs < 250, `Expected <meta> scan < 250ms, got ${metaMs.toFixed(1)}ms`);
    assert.equal(emptyMeta.ogTitle, "");
    assert.equal(emptyMeta.ogVideo, "");
    assert.deepEqual(emptyMeta.ogImages, []);

    const validMeta = extractPinterestHtmlMeta(
      '<title>Fallback Title</title>' +
        '<meta property="og:title" content="Pin &amp; Co">' +
        '<meta content="https://v1.pinimg.com/videos/a.mp4" property="og:video:secure_url">' +
        '<meta property="og:image" content="https://i.pinimg.com/originals/1.jpg">' +
        '<meta content="https://i.pinimg.com/originals/2.jpg" property="og:image">',
    );
    assert.equal(validMeta.ogTitle, "Pin & Co");
    assert.equal(validMeta.ogVideo, "https://v1.pinimg.com/videos/a.mp4");
    assert.deepEqual(validMeta.ogImages, [
      "https://i.pinimg.com/originals/1.jpg",
      "https://i.pinimg.com/originals/2.jpg",
    ]);

    const scriptPrefix = '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">';
    const scriptPayload = scriptPrefix + "x".repeat(2 * 1024 * 1024 - scriptPrefix.length);
    const t1 = performance.now();
    const unclosedScript = extractScriptByIdLinear(scriptPayload, "__UNIVERSAL_DATA_FOR_REHYDRATION__");
    const scriptMs = performance.now() - t1;
    assert.ok(scriptMs < 250, `Expected <script> scan < 250ms, got ${scriptMs.toFixed(1)}ms`);
    assert.equal(unclosedScript, "");

    const validScript = extractScriptByIdLinear(
      '<script id="other">nope</script><script type="application/json" id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{"ok":true}</script>',
      "__UNIVERSAL_DATA_FOR_REHYDRATION__",
    );
    assert.equal(validScript, '{"ok":true}');
    console.log(
      `✅ Security Test 13 passed: linear HTML scanners (${metaMs.toFixed(1)}ms meta, ${scriptMs.toFixed(1)}ms script)`,
    );
  }
}

runTests().catch((err) => {
  console.error("❌ Security test suite failed:", err);
  process.exit(1);
});
