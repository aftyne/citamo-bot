// test-compress.js — unit and FFmpeg integration tests for the .ccomp target-size compressor
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildCompressCaption,
  buildCompressMenuText,
  calculateVideoBitratePlan,
  compressImageToTarget,
  compressVideoToTarget,
  parseByteSizeToken,
  parseCompressArgs,
  parseCompressPromptReply,
  probeCodecs,
  probeVideoForCompress,
  run,
  selectCompressPresets,
  TEMP_ROOT,
} from "../downloader.js";

function hasFfmpegBinary() {
  return new Promise((resolve) => {
    execFile("ffmpeg", ["-version"], { windowsHide: true }, (err) => resolve(!err));
  });
}

async function runTests() {
  // 1. parseByteSizeToken & parseCompressArgs
  {
    assert.equal(parseByteSizeToken("500kb"), 500 * 1024);
    assert.equal(parseByteSizeToken("500K"), 500 * 1024);
    assert.equal(parseByteSizeToken("2.5MB"), Math.round(2.5 * 1024 * 1024));
    assert.equal(parseByteSizeToken("10m"), 10 * 1024 * 1024);
    assert.equal(parseByteSizeToken("0kb"), null);
    assert.equal(parseByteSizeToken("-5mb"), null);
    assert.equal(parseByteSizeToken("500"), null);

    assert.deepEqual(parseCompressArgs([]), { targetBytes: null, asInline: false });
    assert.deepEqual(parseCompressArgs(["500kb"]), { targetBytes: 500 * 1024, asInline: false });
    assert.deepEqual(parseCompressArgs(["500", "kb", "img"]), {
      targetBytes: 500 * 1024,
      asInline: true,
    });
    assert.deepEqual(parseCompressArgs(["vid", "10", "MB"]), {
      targetBytes: 10 * 1024 * 1024,
      asInline: true,
    });

    for (const bad of [
      ["https://example.com/a.jpg"],
      ["500kb", "1mb"],
      ["500"],
      ["wat"],
    ]) {
      assert.throws(
        () => parseCompressArgs(bad),
        (err) => err?.isUserSafe === true,
        `Expected userSafe error for args: ${bad.join(" ")}`,
      );
    }
    console.log("✅ Compress Test 1 passed: parseByteSizeToken & parseCompressArgs");
  }

  // 2. selectCompressPresets, buildCompressMenuText, & parseCompressPromptReply
  {
    assert.deepEqual(selectCompressPresets("image", 3 * 1024 * 1024), [
      200 * 1024,
      500 * 1024,
      1024 * 1024,
    ]);
    assert.deepEqual(selectCompressPresets("video", 40 * 1024 * 1024), [
      5 * 1024 * 1024,
      10 * 1024 * 1024,
      25 * 1024 * 1024,
    ]);

    // Small file fallback presets should all be strictly below original size
    const smallImgPresets = selectCompressPresets("image", 180 * 1024);
    assert.ok(smallImgPresets.length >= 2);
    assert.ok(smallImgPresets.every((p) => p < 180 * 1024 && p >= 20 * 1024));

    const smallVidPresets = selectCompressPresets("video", 4 * 1024 * 1024);
    assert.ok(smallVidPresets.length >= 2);
    assert.ok(smallVidPresets.every((p) => p < 4 * 1024 * 1024 && p >= 500 * 1024));

    const presets = [200 * 1024, 500 * 1024, 1024 * 1024];
    const menu = buildCompressMenuText({
      mediaKind: "image",
      origBytes: 2 * 1024 * 1024,
      width: 1920,
      height: 1080,
      presets,
    });
    assert.ok(menu.includes("*Image* (1920x1080, 2.0 MB)"));
    assert.ok(menu.includes("`1`: `200 KB`"));
    assert.ok(menu.includes("`4` or `custom`"));
    assert.equal(menu.includes("\u2014"), false);

    assert.deepEqual(parseCompressPromptReply("1", { presets }), {
      kind: "compress",
      targetBytes: 200 * 1024,
      asInline: false,
    });
    assert.deepEqual(parseCompressPromptReply("2 img", { presets }), {
      kind: "compress",
      targetBytes: 500 * 1024,
      asInline: true,
    });
    assert.deepEqual(parseCompressPromptReply("4", { presets }), {
      kind: "custom",
      asInline: false,
    });
    assert.deepEqual(parseCompressPromptReply("custom vid", { presets }), {
      kind: "custom",
      asInline: true,
    });
    assert.deepEqual(parseCompressPromptReply("350 kb", { presets }), {
      kind: "compress",
      targetBytes: 350 * 1024,
      asInline: false,
    });
    assert.deepEqual(parseCompressPromptReply("hello group", { presets }), { kind: "ignore" });

    assert.deepEqual(
      parseCompressPromptReply("1.5 mb img", { presets, awaitingCustom: true }),
      { kind: "compress", targetBytes: Math.round(1.5 * 1024 * 1024), asInline: true },
    );
    assert.equal(
      parseCompressPromptReply("500", { presets, awaitingCustom: true }).kind,
      "invalid_size",
    );
    console.log("✅ Compress Test 2 passed: presets, menu formatting, & prompt replies");
  }

  // 3. calculateVideoBitratePlan & buildCompressCaption
  {
    const hdPlan = calculateVideoBitratePlan({
      durationSec: 10,
      targetBytes: 5 * 1024 * 1024,
      hasAudio: true,
    });
    assert.equal(hdPlan.audioKbps, 128);
    assert.equal(hdPlan.label, "1080p");
    assert.ok(hdPlan.videoKbps > 3000);

    const lowPlan = calculateVideoBitratePlan({
      durationSec: 30,
      targetBytes: 1024 * 1024,
      hasAudio: true,
    });
    assert.equal(lowPlan.label, "360p");
    assert.ok(lowPlan.videoKbps >= 64);

    assert.throws(
      () =>
        calculateVideoBitratePlan({
          durationSec: 600,
          targetBytes: 500 * 1024,
          hasAudio: true,
        }),
      (err) => err?.isUserSafe === true && /too small/i.test(err.message),
    );

    const imgCap = buildCompressCaption({
      mediaKind: "image",
      origBytes: 1500 * 1024,
      bytes: 400 * 1024,
      format: "jpeg",
      width: 1200,
      height: 800,
    });
    assert.ok(imgCap.includes("JPEG, 1200x800"));
    assert.equal(imgCap.includes("\u2014"), false);

    const vidCap = buildCompressCaption({
      mediaKind: "video",
      origBytes: 20 * 1024 * 1024,
      bytes: 5 * 1024 * 1024,
      resolutionLabel: "720p",
    });
    assert.ok(vidCap.includes("MP4, 720p"));
    assert.equal(vidCap.includes("\u2014"), false);
    console.log("✅ Compress Test 3 passed: video bitrate plan & caption formatting");
  }

  // 4. Live FFmpeg image + video compression tests (guarded cleanly if FFmpeg absent)
  const hasFfmpeg = await hasFfmpegBinary();
  if (!hasFfmpeg) {
    console.log("⏭️  Compress Test 4 skipped: ffmpeg not installed on local PATH");
  } else {
    const tmpDir = path.join(TEMP_ROOT, `test_ccomp_${crypto.randomUUID()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
      // A. Noisy JPEG (>40 KB) -> <= 30 KB
      const jpgPath = path.join(tmpDir, "noisy.jpg");
      await run("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=640x480:d=1,noise=alls=60:allf=u",
        "-frames:v",
        "1",
        "-q:v",
        "2",
        jpgPath,
      ]);
      const jpgStat = fs.statSync(jpgPath);
      assert.ok(jpgStat.size > 35 * 1024, `Expected large noisy JPG, got ${jpgStat.size}`);
      const jpgRes = await compressImageToTarget({
        filePath: jpgPath,
        fileName: "photo.jpg",
        targetBytes: 30 * 1024,
      });
      try {
        assert.equal(jpgRes.format, "jpeg");
        assert.ok(jpgRes.bytes <= 30 * 1024);
        assert.ok(fs.existsSync(jpgRes.filePath));
      } finally {
        await jpgRes.cleanup();
      }

      // Already under target rejection
      await assert.rejects(
        () =>
          compressImageToTarget({
            filePath: jpgPath,
            fileName: "photo.jpg",
            targetBytes: 10 * 1024 * 1024,
          }),
        (err) => err?.isUserSafe === true && err?.code === "ALREADY_UNDER_TARGET",
      );

      // B. Opaque PNG -> auto-converted to JPG <= 25 KB
      const opaquePngPath = path.join(tmpDir, "opaque.png");
      await run("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=400x400:d=1,noise=alls=60:allf=u",
        "-frames:v",
        "1",
        "-c:v",
        "png",
        opaquePngPath,
      ]);
      const opaquePngRes = await compressImageToTarget({
        filePath: opaquePngPath,
        fileName: "screen.png",
        targetBytes: 25 * 1024,
      });
      try {
        assert.equal(opaquePngRes.format, "jpeg");
        assert.equal(opaquePngRes.mime, "image/jpeg");
        assert.ok(opaquePngRes.bytes <= 25 * 1024);
      } finally {
        await opaquePngRes.cleanup();
      }

      // C. Transparent PNG -> preserved as PNG <= 25 KB
      const alphaPngPath = path.join(tmpDir, "alpha.png");
      await run("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=256x256:d=1,noise=alls=40:allf=u,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,128),0,200)'",
        "-frames:v",
        "1",
        "-c:v",
        "png",
        alphaPngPath,
      ]);
      const alphaPngStat = fs.statSync(alphaPngPath);
      assert.ok(alphaPngStat.size > 30 * 1024, `Expected large alpha PNG, got ${alphaPngStat.size}`);
      const alphaPngRes = await compressImageToTarget({
        filePath: alphaPngPath,
        fileName: "badge.png",
        targetBytes: 25 * 1024,
      });
      try {
        assert.equal(alphaPngRes.format, "png");
        assert.equal(alphaPngRes.mime, "image/png");
        assert.ok(alphaPngRes.bytes <= 25 * 1024);
      } finally {
        await alphaPngRes.cleanup();
      }

      // D. Static WebP -> preserved as WebP <= 25 KB
      const webpPath = path.join(tmpDir, "static.webp");
      await run("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=640x480:d=1,noise=alls=80:allf=t",
        "-frames:v",
        "1",
        "-c:v",
        "libwebp",
        "-lossless",
        "1",
        webpPath,
      ]);
      const webpRes = await compressImageToTarget({
        filePath: webpPath,
        fileName: "pic.webp",
        targetBytes: 25 * 1024,
      });
      try {
        assert.equal(webpRes.format, "webp");
        assert.equal(webpRes.mime, "image/webp");
        assert.ok(webpRes.bytes <= 25 * 1024);
      } finally {
        await webpRes.cleanup();
      }

      // E. 3s noisy video + audio (>700 KB) -> compressed <= 600 KB valid H.264/AAC MP4
      const vidPath = path.join(tmpDir, "noisy.mp4");
      await run("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=640x360:rate=25:duration=3",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=3",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-b:v",
        "2500k",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        vidPath,
      ]);
      const vidStat = fs.statSync(vidPath);
      assert.ok(vidStat.size > 650 * 1024, `Expected large noisy MP4, got ${vidStat.size}`);
      const vidRes = await compressVideoToTarget({
        filePath: vidPath,
        fileName: "clip.mp4",
        targetBytes: 600 * 1024,
      });
      try {
        assert.equal(vidRes.format, "mp4");
        assert.ok(vidRes.bytes <= 600 * 1024);
        const codecs = await probeCodecs(vidRes.filePath);
        assert.equal(codecs.video, "h264");
        assert.equal(codecs.audio, "aac");
      } finally {
        await vidRes.cleanup();
      }

      // F. Dual-stream decompression bomb (>8192px on second stream) rejected by probeVideoForCompress
      const dualPath = path.join(tmpDir, "dual_bomb.mkv");
      await run("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=64x64:d=0.1",
        "-f",
        "lavfi",
        "-i",
        "color=c=red:s=9000x16:d=0.1",
        "-map",
        "0:v",
        "-map",
        "1:v",
        "-c:v",
        "png",
        dualPath,
      ]);
      await assert.rejects(
        () => probeVideoForCompress(dualPath),
        (err) => err?.isUserSafe === true && /too large/i.test(err.message),
      );
      console.log("✅ Compress Test 4 passed: FFmpeg JPEG, opaque/alpha PNG, WebP, 2-pass MP4, & 8192px guard");
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  }

  // 5. Unconditional security, range validation, & temp cleanup
  {
    const beforeTemp = new Set(fs.readdirSync(TEMP_ROOT));

    await assert.rejects(
      () =>
        compressImageToTarget({
          buffer: Buffer.from("x"),
          targetBytes: 10 * 1024,
        }),
      (err) => err?.isUserSafe === true && err?.code === "INVALID_TARGET_RANGE",
    );

    const extm3uDir = path.join(TEMP_ROOT, `test_ccomp_unsafe_${crypto.randomUUID()}`);
    fs.mkdirSync(extm3uDir, { recursive: true });
    try {
      const m3uPath = path.join(extm3uDir, "bad.jpg");
      fs.writeFileSync(m3uPath, "#EXTM3U\n#EXTINF:-1\nhttp://127.0.0.1/\n");
      await assert.rejects(
        () =>
          compressImageToTarget({
            filePath: m3uPath,
            targetBytes: 100 * 1024,
          }),
        (err) => err?.isUserSafe === true && /unsafe/i.test(err.message),
      );
      await assert.rejects(
        () =>
          compressVideoToTarget({
            filePath: m3uPath,
            targetBytes: 1024 * 1024,
          }),
        (err) => err?.isUserSafe === true && /unsafe/i.test(err.message),
      );
    } finally {
      await fs.promises.rm(extm3uDir, { recursive: true, force: true });
    }

    await assert.rejects(
      () =>
        compressImageToTarget({
          buffer: Buffer.from("GIF89a1234567890"),
          mime: "image/gif",
          fileName: "a.gif",
          targetBytes: 50 * 1024,
        }),
      (err) => err?.isUserSafe === true && /Animated/i.test(err.message),
    );

    const animWebp = Buffer.alloc(24);
    animWebp.write("RIFF", 0, "ascii");
    animWebp.write("WEBP", 8, "ascii");
    animWebp.write("VP8X", 12, "ascii");
    animWebp[20] = 0x02;
    await assert.rejects(
      () =>
        compressImageToTarget({
          buffer: animWebp,
          mime: "image/webp",
          fileName: "anim.webp",
          targetBytes: 50 * 1024,
        }),
      (err) => err?.isUserSafe === true && /Animated/i.test(err.message),
    );

    const afterTemp = new Set(fs.readdirSync(TEMP_ROOT));
    assert.deepEqual([...afterTemp].filter((d) => !beforeTemp.has(d)), []);
    console.log("✅ Compress Test 5 passed: unsafe headers, GIF/anim-WebP, range guards, & cleanup");
  }
}

runTests().catch((err) => {
  console.error("❌ Compress test suite failed:", err);
  process.exit(1);
});
