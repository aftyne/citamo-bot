// test-sticker.js — unit and live-ffmpeg tests for .csc args, transparency preservation, and nobg removal
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import webp from "node-webpmux";
import { TEMP_ROOT } from "../downloader.js";
import {
  createSticker,
  fetchImageFromUrl,
  isVideoPlatformUrl,
  parseStickerArgs,
  removeSolidBackgroundRgba,
} from "../sticker.js";

function execFilePromise(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout, stderr });
    });
  });
}

function makeRgbaCanvas(width, height, [r, g, b, a = 255]) {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    buf[p] = r;
    buf[p + 1] = g;
    buf[p + 2] = b;
    buf[p + 3] = a;
  }
  return buf;
}

function fillRect(buf, width, x0, y0, w, h, [r, g, b, a = 255]) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const p = (y * width + x) * 4;
      buf[p] = r;
      buf[p + 1] = g;
      buf[p + 2] = b;
      buf[p + 3] = a;
    }
  }
}

function pixelAlphaAt(rgba, width, x, y) {
  return rgba[(y * width + x) * 4 + 3];
}

async function decodeWebpToRgba(webpBuffer, tmpDir, name) {
  const webpPath = path.join(tmpDir, `${name}.webp`);
  const rgbaPath = path.join(tmpDir, `${name}.rgba`);
  await fs.promises.writeFile(webpPath, webpBuffer);
  await execFilePromise("ffmpeg", [
    "-y",
    "-i", webpPath,
    "-f", "rawvideo",
    "-pix_fmt", "rgba",
    rgbaPath,
  ]);
  return fs.promises.readFile(rgbaPath);
}

async function runTests() {
  // 1. parseStickerArgs defaults, order-independence, case-insensitivity
  {
    assert.deepEqual(parseStickerArgs([]), { crop: false, removeBg: false, url: null });
    assert.deepEqual(parseStickerArgs(["crop"]), { crop: true, removeBg: false, url: null });
    assert.deepEqual(parseStickerArgs(["nobg"]), { crop: false, removeBg: true, url: null });
    assert.deepEqual(parseStickerArgs(["NoBg", "CROP", "https://example.com/a.png"]), {
      crop: true,
      removeBg: true,
      url: "https://example.com/a.png",
    });
    assert.deepEqual(parseStickerArgs(["https://example.com/b.jpg", "nobg"]), {
      crop: false,
      removeBg: true,
      url: "https://example.com/b.jpg",
    });
    console.log("✅ Sticker Test 1 passed: parseStickerArgs parsing & order-independence");
  }

  // 2. removeSolidBackgroundRgba unit tests
  {
    // 2a: Solid white background + red ring + enclosed white hole (interior white stays opaque)
    const w = 40;
    const h = 40;
    const whiteBg = makeRgbaCanvas(w, h, [255, 255, 255, 255]);
    fillRect(whiteBg, w, 10, 10, 20, 20, [220, 30, 30, 255]);
    fillRect(whiteBg, w, 15, 15, 10, 10, [255, 255, 255, 255]);
    const resWhite = removeSolidBackgroundRgba(whiteBg, w, h);
    assert.equal(resWhite.skippedAlreadyTransparent, false);
    assert.equal(pixelAlphaAt(whiteBg, w, 0, 0), 0);
    assert.equal(pixelAlphaAt(whiteBg, w, 39, 39), 0);
    assert.equal(pixelAlphaAt(whiteBg, w, 12, 12), 255);
    assert.equal(pixelAlphaAt(whiteBg, w, 20, 20), 255); // enclosed interior white preserved

    // 2b: Solid black background
    const blackBg = makeRgbaCanvas(w, h, [0, 0, 0, 255]);
    fillRect(blackBg, w, 10, 10, 20, 20, [30, 160, 240, 255]);
    const resBlack = removeSolidBackgroundRgba(blackBg, w, h);
    assert.equal(resBlack.skippedAlreadyTransparent, false);
    assert.equal(pixelAlphaAt(blackBg, w, 0, 0), 0);
    assert.equal(pixelAlphaAt(blackBg, w, 20, 20), 255);

    // 2c: Already-transparent RGBA buffer is kept intact
    const trans = makeRgbaCanvas(w, h, [0, 0, 0, 0]);
    fillRect(trans, w, 10, 10, 20, 20, [100, 200, 50, 255]);
    const snapshot = Buffer.from(trans);
    const resTrans = removeSolidBackgroundRgba(trans, w, h);
    assert.equal(resTrans.skippedAlreadyTransparent, true);
    assert.deepEqual(trans, snapshot);

    // 2d: Noisy / non-solid border rejects with clean message
    const noisy = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const p = i * 4;
      noisy[p] = (i * 73) % 256;
      noisy[p + 1] = (i * 151) % 256;
      noisy[p + 2] = (i * 211) % 256;
      noisy[p + 3] = 255;
    }
    assert.throws(
      () => removeSolidBackgroundRgba(noisy, w, h),
      (err) => err?.isUserSafe === true && /solid background/i.test(err.message),
    );

    // 2e: All-solid single-color buffer rejects cleanly
    const allSolid = makeRgbaCanvas(w, h, [240, 240, 240, 255]);
    assert.throws(
      () => removeSolidBackgroundRgba(allSolid, w, h),
      (err) => err?.isUserSafe === true && /single solid color/i.test(err.message),
    );

    console.log("✅ Sticker Test 2 passed: removeSolidBackgroundRgba white/black/transparent/noisy/solid guards");
  }

  // 4. isVideoPlatformUrl & fetchImageFromUrl(allowVideoClip: true) routing
  {
    assert.equal(isVideoPlatformUrl("https://vt.tiktok.com/ZSYabc123/"), true);
    assert.equal(isVideoPlatformUrl("https://www.tiktok.com/@user/video/123456"), true);
    assert.equal(isVideoPlatformUrl("https://instagram.com/reel/abc123"), true);
    assert.equal(isVideoPlatformUrl("https://youtu.be/dQw4w9WgXcQ"), true);
    assert.equal(isVideoPlatformUrl("https://i.redd.it/photo.png"), false);
    assert.equal(isVideoPlatformUrl("https://www.tiktok.com/thumb.jpg"), false);
    assert.equal(isVideoPlatformUrl("https://example.com/page"), false);
    assert.equal(isVideoPlatformUrl("http://127.0.0.1/video"), false);
    assert.equal(isVideoPlatformUrl("not-a-url"), false);

    const beforeDirs = new Set(fs.existsSync(TEMP_ROOT) ? fs.readdirSync(TEMP_ROOT) : []);
    const testDir = path.join(TEMP_ROOT, `test_vid_url_${crypto.randomUUID()}`);
    const jobDir = path.join(testDir, "job");
    const srcDir = path.join(testDir, "src");
    fs.mkdirSync(jobDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });

    try {
      const clipSrc = path.join(srcDir, "clip.mp4");
      await fs.promises.writeFile(clipSrc, Buffer.from("fake-mp4-bytes"));
      let clipCleaned = false;
      const vidRes = await fetchImageFromUrl("https://vt.tiktok.com/ZSYabc123/", jobDir, 0, {
        allowVideoClip: true,
        downloadClipFn: async (u, opts) => {
          assert.equal(u, "https://vt.tiktok.com/ZSYabc123/");
          assert.equal(opts.audioOnly, false);
          return {
            filePath: clipSrc,
            cleanup: async () => {
              clipCleaned = true;
            },
          };
        },
      });
      assert.equal(clipCleaned, true);
      assert.equal(vidRes.contentType, "video/mp4");
      assert.ok(vidRes.inputPath.startsWith(jobDir));
      assert.equal(fs.existsSync(vidRes.inputPath), true);

      const slideSrc = path.join(srcDir, "slide0.jpg");
      await fs.promises.writeFile(slideSrc, Buffer.from("fake-jpg-bytes"));
      let carouselCleaned = false;
      const carouselRes = await fetchImageFromUrl("https://www.tiktok.com/@u/photo/999", jobDir, 0, {
        allowVideoClip: true,
        downloadClipFn: async () => ({
          kind: "carousel",
          slides: [slideSrc],
          cleanup: async () => {
            carouselCleaned = true;
          },
        }),
      });
      assert.equal(carouselCleaned, true);
      assert.equal(carouselRes.contentType, "");
      assert.ok(carouselRes.inputPath.endsWith(".jpg"));
      assert.equal(fs.existsSync(carouselRes.inputPath), true);

      console.log("✅ Sticker Test 4 passed: isVideoPlatformUrl & fetchImageFromUrl(allowVideoClip) routing");
    } finally {
      await fs.promises.rm(testDir, { recursive: true, force: true });
      const afterDirs = new Set(fs.existsSync(TEMP_ROOT) ? fs.readdirSync(TEMP_ROOT) : []);
      assert.deepEqual([...afterDirs].filter((d) => !beforeDirs.has(d)), []);
    }
  }

  // 3. Live FFmpeg createSticker transparency & nobg integration
  {
    let hasFfmpeg = false;
    try {
      await execFilePromise("ffmpeg", ["-version"]);
      hasFfmpeg = true;
    } catch {
      hasFfmpeg = false;
    }

    if (!hasFfmpeg) {
      console.log("⏭️  Sticker Test 3 skipped: ffmpeg not installed on local PATH (installed in Docker)");
      return;
    }

    const beforeDirs = new Set(fs.existsSync(TEMP_ROOT) ? fs.readdirSync(TEMP_ROOT) : []);
    const tmpDir = path.join(TEMP_ROOT, `test_sticker_${crypto.randomUUID()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
      // 3a: Transparent PNG keeps alpha channel through createSticker
      const transPngRgba = path.join(tmpDir, "trans_src.rgba");
      const transPngPath = path.join(tmpDir, "trans_src.png");
      const transBuf = makeRgbaCanvas(200, 200, [0, 0, 0, 0]);
      fillRect(transBuf, 200, 50, 50, 100, 100, [220, 40, 40, 255]);
      await fs.promises.writeFile(transPngRgba, transBuf);
      await execFilePromise("ffmpeg", [
        "-y",
        "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "200x200", "-i", transPngRgba,
        "-vframes", "1",
        transPngPath,
      ]);
      const transPng = await fs.promises.readFile(transPngPath);

      const transWebp = await createSticker({ buffer: transPng, mime: "image/png" });
      assert.ok(transWebp.length <= 100 * 1024);
      const decodedTrans = await decodeWebpToRgba(transWebp, tmpDir, "out_trans");
      assert.ok(pixelAlphaAt(decodedTrans, 512, 10, 10) < 10);
      assert.ok(pixelAlphaAt(decodedTrans, 512, 256, 256) > 240);

      // 3b: Already-transparent PNG + removeBg: true still preserves transparency
      const transNobgWebp = await createSticker({
        buffer: transPng,
        mime: "image/png",
        removeBg: true,
      });
      const decodedTransNobg = await decodeWebpToRgba(transNobgWebp, tmpDir, "out_trans_nobg");
      assert.ok(pixelAlphaAt(decodedTransNobg, 512, 10, 10) < 10);
      assert.ok(pixelAlphaAt(decodedTransNobg, 512, 256, 256) > 240);

      // 3c: Flattened white-bg JPEG (non-square 400x200, red frame + inner white square) + removeBg: true
      const flatRgba = path.join(tmpDir, "flat_src.rgba");
      const flatJpgPath = path.join(tmpDir, "flat_src.jpg");
      const flatBuf = makeRgbaCanvas(400, 200, [255, 255, 255, 255]);
      fillRect(flatBuf, 400, 120, 40, 160, 120, [220, 30, 30, 255]);
      fillRect(flatBuf, 400, 160, 70, 80, 60, [255, 255, 255, 255]);
      await fs.promises.writeFile(flatRgba, flatBuf);
      await execFilePromise("ffmpeg", [
        "-y",
        "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "400x200", "-i", flatRgba,
        "-q:v", "2",
        flatJpgPath,
      ]);
      const flatJpg = await fs.promises.readFile(flatJpgPath);

      const flatNobgWebp = await createSticker({
        buffer: flatJpg,
        mime: "image/jpeg",
        removeBg: true,
      });
      assert.ok(flatNobgWebp.length <= 100 * 1024);
      const decodedFlatNobg = await decodeWebpToRgba(flatNobgWebp, tmpDir, "out_flat_nobg");
      // Corner & non-subject area transparent; red frame & interior white center opaque
      assert.ok(pixelAlphaAt(decodedFlatNobg, 512, 10, 10) < 10);
      assert.ok(pixelAlphaAt(decodedFlatNobg, 512, 50, 256) < 10);
      assert.ok(pixelAlphaAt(decodedFlatNobg, 512, 180, 256) > 240);
      assert.ok(pixelAlphaAt(decodedFlatNobg, 512, 256, 256) > 240);

      // 3d: Animated MP4 with removeBg: true rejects cleanly
      const animPath = path.join(tmpDir, "anim.mp4");
      await execFilePromise("ffmpeg", [
        "-y",
        "-f", "lavfi", "-i", "color=c=blue:s=200x200:d=1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        animPath,
      ]);
      const animMp4 = await fs.promises.readFile(animPath);
      await assert.rejects(
        () => createSticker({ buffer: animMp4, mime: "video/mp4", removeBg: true }),
        (err) => err?.isUserSafe === true && /static images/i.test(err.message),
      );

      // 3e: Busy multi-color JPEG (non-solid border) with removeBg: true rejects cleanly
      const busyRgba = path.join(tmpDir, "busy.rgba");
      const busyJpgPath = path.join(tmpDir, "busy.jpg");
      const busyBuf = makeRgbaCanvas(200, 200, [220, 40, 40, 255]);
      fillRect(busyBuf, 200, 100, 0, 100, 100, [40, 180, 60, 255]);
      fillRect(busyBuf, 200, 0, 100, 100, 100, [40, 80, 220, 255]);
      fillRect(busyBuf, 200, 100, 100, 100, 100, [230, 200, 30, 255]);
      await fs.promises.writeFile(busyRgba, busyBuf);
      await execFilePromise("ffmpeg", [
        "-y",
        "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "200x200", "-i", busyRgba,
        "-q:v", "2",
        busyJpgPath,
      ]);
      const busyJpg = await fs.promises.readFile(busyJpgPath);
      await assert.rejects(
        () => createSticker({ buffer: busyJpg, mime: "image/jpeg", removeBg: true }),
        (err) => err?.isUserSafe === true && /solid background/i.test(err.message),
      );

      // 3f: Transparent animated GIF preserves alpha channel (hqdn3d denoise skipped when hasAlpha=true)
      const transGifPath = path.join(tmpDir, "anim_trans.gif");
      await execFilePromise("ffmpeg", [
        "-y",
        "-f", "lavfi", "-i", "color=c=0x00000000:s=200x200:r=5:d=1,format=rgba",
        "-f", "lavfi", "-i", "color=c=green:s=80x80:r=5:d=1,format=rgba",
        "-filter_complex", "[0][1]overlay=x='60+n*5':y=60:shortest=1,split[s0][s1];[s0]palettegen=reserve_transparent=1[p];[s1][p]paletteuse=alpha_threshold=128",
        "-loop", "0",
        transGifPath,
      ]);
      const transGif = await fs.promises.readFile(transGifPath);
      const transAnimWebp = await createSticker({ buffer: transGif, mime: "image/gif" });
      assert.ok(transAnimWebp.length <= 500 * 1024);
      const animImg = new webp.Image();
      await animImg.load(transAnimWebp);
      assert.equal(animImg.hasAnim, true);
      const frame0Path = path.join(tmpDir, "anim_trans_f0.webp");
      await animImg._demuxFrame(frame0Path, animImg.anim.frames[0]);
      const decodedAnimTrans = await decodeWebpToRgba(await fs.promises.readFile(frame0Path), tmpDir, "out_anim_trans");
      assert.ok(pixelAlphaAt(decodedAnimTrans, 512, 10, 10) < 10);
      assert.ok(pixelAlphaAt(decodedAnimTrans, 512, 256, 256) > 240);

      console.log("✅ Sticker Test 3 passed: live ffmpeg PNG/GIF transparency, JPEG nobg, animated reject, & busy-bg reject");
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
      const afterDirs = new Set(fs.existsSync(TEMP_ROOT) ? fs.readdirSync(TEMP_ROOT) : []);
      const leaked = [...afterDirs].filter((d) => !beforeDirs.has(d) && d.startsWith("sticker_"));
      assert.deepEqual(leaked, []);
    }
  }
}

runTests().catch((err) => {
  console.error("❌ Sticker test suite failed:", err);
  process.exit(1);
});
