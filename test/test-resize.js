import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  FFMPEG_SAFE_INPUT_PROTOCOLS,
  TEMP_ROOT,
  buildResizeCaption,
  buildResizeMenuText,
  computeResizedDimensions,
  estimateResizedBytes,
  formatByteSize,
  parseResizeArgs,
  parseResizePromptReply,
  probeImageForResize,
  resizeImage,
  run,
  withJobDir,
} from "../downloader.js";

function hasFfmpegBinary() {
  return new Promise((resolve) => {
    execFile("ffmpeg", ["-version"], { windowsHide: true }, (err) => resolve(!err));
  });
}

async function runTests() {
  // 1. parseResizeArgs: empty, presets, img flag, urls, order independence, rejections
  {
    assert.deepEqual(parseResizeArgs([]), { percent: null, asImage: false, url: null });
    assert.deepEqual(parseResizeArgs(["50%"]), { percent: 50, asImage: false, url: null });
    assert.deepEqual(parseResizeArgs(["50"]), { percent: 50, asImage: false, url: null });
    assert.deepEqual(parseResizeArgs(["img"]), { percent: null, asImage: true, url: null });
    assert.deepEqual(parseResizeArgs(["75%", "IMG", "https://pin.it/abc123"]), {
      percent: 75,
      asImage: true,
      url: "https://pin.it/abc123",
    });
    assert.deepEqual(parseResizeArgs(["https://example.com/a.png", "25", "img"]), {
      percent: 25,
      asImage: true,
      url: "https://example.com/a.png",
    });

    for (const bad of ["4", "4%", "0", "0%", "100", "100%", "150", "-10", "-10%"]) {
      assert.throws(
        () => parseResizeArgs([bad]),
        (err) => err?.isUserSafe === true && err?.code === "INVALID_PERCENT" && /5% and 99%/i.test(err.message),
      );
    }

    assert.throws(
      () => parseResizeArgs(["50%", "25%"]),
      (err) => err?.isUserSafe === true && /only one percentage/i.test(err.message),
    );
    assert.throws(
      () => parseResizeArgs(["https://a.com/1.png", "https://a.com/2.png"]),
      (err) => err?.isUserSafe === true && /only one link/i.test(err.message),
    );
    assert.throws(
      () => parseResizeArgs(["bogus"]),
      (err) => err?.isUserSafe === true && /Invalid option/i.test(err.message),
    );
    console.log("✅ Resize Test 1 passed: parseResizeArgs parsing & validation");
  }

  // 2. parseResizePromptReply: menu templates, direct custom %, custom step, invalid %, ignore unrelated chat
  {
    assert.deepEqual(parseResizePromptReply("1"), { kind: "resize", percent: 75, asImage: false });
    assert.deepEqual(parseResizePromptReply("2"), { kind: "resize", percent: 50, asImage: false });
    assert.deepEqual(parseResizePromptReply("3"), { kind: "resize", percent: 25, asImage: false });
    assert.deepEqual(parseResizePromptReply("4"), { kind: "custom", asImage: false });
    assert.deepEqual(parseResizePromptReply("custom"), { kind: "custom", asImage: false });
    assert.deepEqual(parseResizePromptReply("CUSTOM img"), { kind: "custom", asImage: true });
    assert.deepEqual(parseResizePromptReply("2 img"), { kind: "resize", percent: 50, asImage: true });
    assert.deepEqual(parseResizePromptReply("60%"), { kind: "resize", percent: 60, asImage: false });
    assert.deepEqual(parseResizePromptReply("60"), { kind: "resize", percent: 60, asImage: false });
    assert.deepEqual(parseResizePromptReply("60% IMG"), { kind: "resize", percent: 60, asImage: true });

    for (const bad of ["1%", "4%", "0", "0%", "100", "100%", "120"]) {
      assert.equal(parseResizePromptReply(bad).kind, "invalid_percent");
    }

    assert.equal(parseResizePromptReply("hello there").kind, "ignore");
    assert.equal(parseResizePromptReply("50% please").kind, "ignore");

    // awaitingCustom: true
    assert.deepEqual(parseResizePromptReply("5", { awaitingCustom: true }), {
      kind: "resize",
      percent: 5,
      asImage: false,
    });
    assert.deepEqual(parseResizePromptReply("99%", { awaitingCustom: true }), {
      kind: "resize",
      percent: 99,
      asImage: false,
    });
    assert.deepEqual(parseResizePromptReply("42 img", { awaitingCustom: true }), {
      kind: "resize",
      percent: 42,
      asImage: true,
    });
    assert.equal(parseResizePromptReply("4", { awaitingCustom: true }).kind, "invalid_percent");
    assert.equal(parseResizePromptReply("100", { awaitingCustom: true }).kind, "invalid_percent");
    assert.equal(parseResizePromptReply("0%", { awaitingCustom: true }).kind, "invalid_percent");
    assert.equal(parseResizePromptReply("never mind", { awaitingCustom: true }).kind, "ignore");
    console.log("✅ Resize Test 2 passed: parseResizePromptReply main & custom menu modes");
  }

  // 3. Dimensions, byte estimation, menu copy, and caption formatting
  {
    assert.deepEqual(computeResizedDimensions(1920, 1080, 75), { width: 1440, height: 810 });
    assert.deepEqual(computeResizedDimensions(1920, 1080, 50), { width: 960, height: 540 });
    assert.deepEqual(computeResizedDimensions(1920, 1080, 25), { width: 480, height: 270 });
    assert.deepEqual(computeResizedDimensions(10, 10, 5), { width: 1, height: 1 });

    const orig = 1_200_000;
    const est75 = estimateResizedBytes(orig, 75, "jpeg");
    const est50 = estimateResizedBytes(orig, 50, "jpeg");
    const est25 = estimateResizedBytes(orig, 25, "jpeg");
    assert.ok(est75 > est50 && est50 > est25 && est25 > 0 && est75 <= orig);
    assert.equal(estimateResizedBytes(0, 50, "jpeg"), 0);

    assert.equal(formatByteSize(512), "512 B");
    assert.equal(formatByteSize(512 * 1024), "512 KB");
    assert.equal(formatByteSize(1.5 * 1024 * 1024), "1.5 MB");

    const menu = buildResizeMenuText({ width: 1920, height: 1080, bytes: orig, format: "jpeg" });
    assert.ok(!menu.includes("\u2014"), "menu must not contain em dashes");
    assert.ok(menu.includes("`1` or `75%`: 1440x810 (~"));
    assert.ok(menu.includes("`2` or `50%`: 960x540 (~"));
    assert.ok(menu.includes("`3` or `25%`: 480x270 (~"));
    assert.ok(menu.includes("`4` or `custom`: Custom percentage (5-99%)"));

    assert.equal(
      buildResizeCaption({ percent: 50, width: 960, height: 540, bytes: 320 * 1024 }),
      "Resized 50% (960x540, 320 KB)",
    );
    console.log("✅ Resize Test 3 passed: dimension math, byte estimation, menu, & caption formatting");
  }

  // 4. FFmpeg integration: resize PNG (with alpha), JPEG, and static WebP cleanly
  const hasFfmpeg = await hasFfmpegBinary();
  if (!hasFfmpeg) {
    console.log("⏭️  Resize Test 4 skipped: ffmpeg not installed on local PATH (installed in Docker)");
  } else {
    await withJobDir("test_resize_fixtures", async (fixtureDir, cleanupFixtures) => {
      try {
        const pngPath = path.join(fixtureDir, "src.png");
        const jpgPath = path.join(fixtureDir, "src.jpg");
        const webpPath = path.join(fixtureDir, "src.webp");

        await run("ffmpeg", [
          "-y",
          "-f", "lavfi",
          "-i", "color=c=red@0.5:s=200x100:d=1",
          "-vf", "format=rgba",
          "-frames:v", "1",
          pngPath,
        ], 15_000);
        await run("ffmpeg", [
          "-y",
          "-f", "lavfi",
          "-i", "testsrc=size=320x240:rate=1",
          "-frames:v", "1",
          jpgPath,
        ], 15_000);
        await run("ffmpeg", [
          "-y",
          "-f", "lavfi",
          "-i", "color=c=blue:s=240x120:d=1",
          "-vf", "format=rgba",
          "-frames:v", "1",
          "-c:v", "libwebp",
          webpPath,
        ], 15_000);

        const pngBuf = fs.readFileSync(pngPath);
        const pngProbe = await probeImageForResize({
          buffer: pngBuf,
          mime: "image/png",
          fileName: "logo.png",
        });
        assert.equal(pngProbe.width, 200);
        assert.equal(pngProbe.height, 100);
        assert.equal(pngProbe.format, "png");

        const pngRes = await resizeImage({
          buffer: pngBuf,
          mime: "image/png",
          fileName: "logo.png",
          percent: 50,
        });
        try {
          assert.equal(pngRes.width, 100);
          assert.equal(pngRes.height, 50);
          assert.equal(pngRes.format, "png");
          assert.equal(pngRes.mime, "image/png");
          assert.equal(pngRes.fileName, "logo_50pct.png");
          assert.ok(pngRes.bytes > 0);
          const outProbeRaw = await run("ffprobe", [
            ...FFMPEG_SAFE_INPUT_PROTOCOLS,
            "-v", "error",
            "-show_entries", "stream=codec_name,width,height,pix_fmt",
            "-of", "json",
            pngRes.filePath,
          ], 10_000);
          const outStream = JSON.parse(outProbeRaw).streams[0];
          assert.equal(outStream.codec_name, "png");
          assert.equal(outStream.width, 100);
          assert.equal(outStream.height, 50);
          assert.ok(/rgba/i.test(outStream.pix_fmt));
        } finally {
          await pngRes.cleanup();
        }

        const jpgBuf = fs.readFileSync(jpgPath);
        const jpgRes75 = await resizeImage({ buffer: jpgBuf, mime: "image/jpeg", percent: 75 });
        const jpgRes25 = await resizeImage({ buffer: jpgBuf, mime: "image/jpeg", percent: 25 });
        try {
          assert.equal(jpgRes75.width, 240);
          assert.equal(jpgRes75.height, 180);
          assert.equal(jpgRes75.format, "jpeg");
          assert.equal(jpgRes75.fileName, "image_75pct.jpg");
          assert.equal(jpgRes25.width, 80);
          assert.equal(jpgRes25.height, 60);
          assert.ok(jpgRes25.bytes < jpgRes75.bytes);
        } finally {
          await jpgRes75.cleanup();
          await jpgRes25.cleanup();
        }

        const webpBuf = fs.readFileSync(webpPath);
        const webpRes = await resizeImage({ buffer: webpBuf, mime: "image/webp", percent: 50 });
        try {
          assert.equal(webpRes.width, 120);
          assert.equal(webpRes.height, 60);
          assert.equal(webpRes.format, "webp");
          assert.equal(webpRes.mime, "image/webp");
          assert.equal(webpRes.fileName, "image_50pct.webp");
        } finally {
          await webpRes.cleanup();
        }
      } finally {
        await cleanupFixtures();
      }
    });
    console.log("✅ Resize Test 4 passed: FFmpeg Lanczos resize for PNG (alpha), JPEG, & static WebP");
  }

  // 5. Reject animated GIF / animated WebP & fake playlist headers cleanly
  {
    const animWebpHeader = Buffer.alloc(24);
    Buffer.from("RIFF").copy(animWebpHeader, 0);
    Buffer.from("WEBP").copy(animWebpHeader, 8);
    Buffer.from("VP8X").copy(animWebpHeader, 12);
    animWebpHeader[20] = 0x02;

    await assert.rejects(
      () => resizeImage({ buffer: Buffer.from("GIF89a"), mime: "image/gif", percent: 50 }),
      (err) => err?.isUserSafe === true && /Animated images and GIFs/i.test(err.message),
    );
    await assert.rejects(
      () => resizeImage({ buffer: animWebpHeader, mime: "image/webp", percent: 50 }),
      (err) => err?.isUserSafe === true && /Animated images and GIFs/i.test(err.message),
    );
    await assert.rejects(
      () => resizeImage({ buffer: Buffer.from("#EXTM3U\nhttps://127.0.0.1/"), mime: "image/jpeg", percent: 50 }),
      (err) => err?.isUserSafe === true && /Unsupported or unsafe media file/i.test(err.message),
    );

    if (hasFfmpeg) {
      await withJobDir("test_resize_reject", async (fixtureDir, cleanupFixtures) => {
        try {
          const gifPath = path.join(fixtureDir, "anim.gif");
          const animWebpPath = path.join(fixtureDir, "anim.webp");
          await run("ffmpeg", [
            "-y",
            "-f", "lavfi",
            "-i", "testsrc=size=64x64:rate=10:duration=1",
            gifPath,
          ], 15_000);
          await run("ffmpeg", [
            "-y",
            "-f", "lavfi",
            "-i", "testsrc=size=64x64:rate=10:duration=1",
            "-c:v", "libwebp",
            animWebpPath,
          ], 15_000);

          await assert.rejects(
            () => resizeImage({ buffer: fs.readFileSync(gifPath), mime: "image/gif", percent: 50 }),
            (err) => err?.isUserSafe === true && /Animated images and GIFs/i.test(err.message),
          );
          await assert.rejects(
            () => resizeImage({ buffer: fs.readFileSync(animWebpPath), mime: "image/webp", percent: 50 }),
            (err) => err?.isUserSafe === true && /Animated images and GIFs/i.test(err.message),
          );
        } finally {
          await cleanupFixtures();
        }
      });
    }

    const leftover = fs.readdirSync(TEMP_ROOT);
    assert.deepEqual(leftover, [], `TEMP_ROOT must be empty, found: ${leftover.join(", ")}`);
    console.log("✅ Resize Test 5 passed: GIF, animated WebP, & unsafe header rejection + temp cleanup");
  }
}

runTests().catch((err) => {
  console.error("❌ Resize test suite failed:", err);
  process.exit(1);
});
