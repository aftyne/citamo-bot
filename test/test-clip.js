// test-clip.js — unit and FFmpeg integration tests for .cclip / .cc
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  TEMP_ROOT,
  buildClipCaption,
  clipLocalVideo,
  formatClipTimestamp,
  parseClipArgs,
  probeCodecs,
  resolveClipWindow,
  withJobDir,
} from "../downloader.js";
import { downloadTikTokViaTikWm } from "../lib/scrapers.js";

function execFilePromise(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout, stderr });
    });
  });
}

async function runTests() {
  // 1. parseClipArgs: timestamp formats, URL positions, open-ended, +duration, errors
  {
    assert.deepEqual(parseClipArgs(["0:10-0:30"]), {
      url: null,
      startSec: 10,
      endSec: 30,
      durationSec: null,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs(["0:10", "0:30"]), {
      url: null,
      startSec: 10,
      endSec: 30,
      durationSec: null,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs(["0:10", "-", "0:30"]), {
      url: null,
      startSec: 10,
      endSec: 30,
      durationSec: null,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs(["10s", "25.5"]), {
      url: null,
      startSec: 10,
      endSec: 25.5,
      durationSec: null,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs(["1:02:03-1:03:00"]), {
      url: null,
      startSec: 3723,
      endSec: 3780,
      durationSec: null,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs(["0:10", "+20s"]), {
      url: null,
      startSec: 10,
      endSec: null,
      durationSec: 20,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs(["0:10+20s"]), {
      url: null,
      startSec: 10,
      endSec: null,
      durationSec: 20,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs(["0:10-"]), {
      url: null,
      startSec: 10,
      endSec: null,
      durationSec: null,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs(["0:10"]), {
      url: null,
      startSec: 10,
      endSec: null,
      durationSec: null,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs(["-0:30"]), {
      url: null,
      startSec: 0,
      endSec: 30,
      durationSec: null,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs(["https://youtu.be/abc", "0:10-0:30"]), {
      url: "https://youtu.be/abc",
      startSec: 10,
      endSec: 30,
      durationSec: null,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs(["0:10", "+20s", "https://youtu.be/abc"]), {
      url: "https://youtu.be/abc",
      startSec: 10,
      endSec: null,
      durationSec: 20,
      hasRange: true,
    });

    assert.deepEqual(parseClipArgs([]), {
      url: null,
      startSec: null,
      endSec: null,
      durationSec: null,
      hasRange: false,
    });

    assert.deepEqual(parseClipArgs(["https://youtu.be/abc"]), {
      url: "https://youtu.be/abc",
      startSec: null,
      endSec: null,
      durationSec: null,
      hasRange: false,
    });

    assert.throws(
      () => parseClipArgs(["0:30-0:10"]),
      (err) => err?.isUserSafe === true && err.code === "INVALID_RANGE_ORDER",
    );
    assert.throws(
      () => parseClipArgs(["0:30", "0:30"]),
      (err) => err?.isUserSafe === true && err.code === "INVALID_RANGE_ORDER",
    );
    assert.throws(
      () => parseClipArgs(["0:10", "+0s"]),
      (err) => err?.isUserSafe === true,
    );
    assert.throws(
      () => parseClipArgs(["foo", "bar"]),
      (err) => err?.isUserSafe === true,
    );
    assert.throws(
      () => parseClipArgs(["https://a.com", "https://b.com", "0:10-0:20"]),
      (err) => err?.isUserSafe === true,
    );
    assert.throws(
      () => parseClipArgs(["0:10-0:20", "https://a.com"], { allowUrl: false }),
      (err) => err?.isUserSafe === true,
    );
    console.log("✅ Clip Test 1 passed: parseClipArgs syntax, URL positions, & validation");
  }

  // 2. resolveClipWindow: clamping to video length & 2-minute max cap
  {
    assert.deepEqual(resolveClipWindow({ startSec: 10, endSec: 30, durationSec: null }, 60), {
      startSec: 10,
      endSec: 30,
      durationSec: 20,
      cappedAtMax: false,
      clampedToVideo: false,
    });

    // End past video length clamps to video duration
    assert.deepEqual(resolveClipWindow({ startSec: 40, endSec: 90, durationSec: null }, 55), {
      startSec: 40,
      endSec: 55,
      durationSec: 15,
      cappedAtMax: false,
      clampedToVideo: true,
    });

    // Open-ended over 2 min auto-caps at +120s
    assert.deepEqual(resolveClipWindow({ startSec: 10, endSec: null, durationSec: null }, 300), {
      startSec: 10,
      endSec: 130,
      durationSec: 120,
      cappedAtMax: true,
      clampedToVideo: false,
    });

    // Explicit range over 2 min auto-caps at +120s
    assert.deepEqual(resolveClipWindow({ startSec: 0, endSec: 180, durationSec: null }, 300), {
      startSec: 0,
      endSec: 120,
      durationSec: 120,
      cappedAtMax: true,
      clampedToVideo: false,
    });

    // Explicit range over 2 min on a short video (90s) clamps to 90s without claiming 2:00 cap
    assert.deepEqual(resolveClipWindow({ startSec: 0, endSec: 180, durationSec: null }, 90), {
      startSec: 0,
      endSec: 90,
      durationSec: 90,
      cappedAtMax: false,
      clampedToVideo: true,
    });

    // Start past video length errors
    assert.throws(
      () => resolveClipWindow({ startSec: 60, endSec: 70, durationSec: null }, 60),
      (err) => err?.isUserSafe === true && /past the video length/i.test(err.message),
    );

    // Too short errors
    assert.throws(
      () => resolveClipWindow({ startSec: 10, endSec: 10.1, durationSec: null }, 60),
      (err) => err?.isUserSafe === true && /too short/i.test(err.message),
    );
    console.log("✅ Clip Test 2 passed: resolveClipWindow clamping, 2-min cap, & bounds");
  }

  // 3. formatClipTimestamp & buildClipCaption formatting + copy hygiene
  {
    assert.equal(formatClipTimestamp(0), "0:00");
    assert.equal(formatClipTimestamp(10), "0:10");
    assert.equal(formatClipTimestamp(130), "2:10");
    assert.equal(formatClipTimestamp(3725), "1:02:05");
    assert.equal(formatClipTimestamp(10.5), "0:10.5");

    const c1 = buildClipCaption({ startSec: 10, endSec: 30, cappedAtMax: false, asDocument: false });
    const c2 = buildClipCaption({ startSec: 10, endSec: 130, cappedAtMax: true, asDocument: false });
    const c3 = buildClipCaption({ startSec: 0, endSec: 120, cappedAtMax: true, asDocument: true });
    assert.equal(c1, "Clip 0:10-0:30");
    assert.equal(c2, "Clip 0:10-2:10 (capped at 2:00)");
    assert.equal(c3, "Clip 0:00-2:00 (capped at 2:00, sent as document over 50 MB)");

    for (const c of [c1, c2, c3]) {
      assert.equal(c.includes("\u2014"), false, "Caption must not contain em dash");
      assert.equal(/\p{Extended_Pictographic}/u.test(c), false, "Caption must not contain emojis");
    }
    console.log("✅ Clip Test 3 passed: formatClipTimestamp & buildClipCaption hygiene");
  }

  // 4. FFmpeg integration: audio+video clip encoding, silent video clip, & unsafe header rejection
  {
    let hasFfmpeg = true;
    try {
      await execFilePromise("ffmpeg", ["-version"]);
    } catch {
      hasFfmpeg = false;
    }

    if (!hasFfmpeg) {
      console.log("⚠️ Clip Test 4 skipped: ffmpeg binary not found on PATH");
    } else {
      // 4a. Audio + video 10s MP4 -> clip 0:02-0:06
      await withJobDir("cliptest", async (srcDir, cleanupSrc) => {
        try {
          const avPath = path.join(srcDir, "av.mp4");
          await execFilePromise("ffmpeg", [
            "-y",
            "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=10:r=24",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=10",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac",
            avPath,
          ]);

          const res = await clipLocalVideo(avPath, { startSec: 2, endSec: 6, durationSec: null });
          try {
            assert.equal(fs.existsSync(avPath), false, "Source video must be unlinked after clip");
            assert.equal(fs.existsSync(res.filePath), true);
            const codecs = await probeCodecs(res.filePath);
            assert.equal(codecs.video, "h264");
            assert.equal(codecs.audio, "aac");
            assert.ok(codecs.duration >= 3.7 && codecs.duration <= 4.3, `Unexpected duration: ${codecs.duration}`);
          } finally {
            await res.cleanup();
          }
        } finally {
          await cleanupSrc();
        }
      });

      // 4b. Silent video-only 8s MP4 -> clip 0:01-0:04
      await withJobDir("cliptest", async (srcDir, cleanupSrc) => {
        try {
          const silentPath = path.join(srcDir, "silent.mp4");
          await execFilePromise("ffmpeg", [
            "-y",
            "-f", "lavfi", "-i", "color=c=red:s=320x240:d=8:r=24",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-an",
            silentPath,
          ]);

          const res = await clipLocalVideo(silentPath, { startSec: 1, endSec: 4, durationSec: null });
          try {
            const codecs = await probeCodecs(res.filePath);
            assert.equal(codecs.video, "h264");
            assert.equal(codecs.audio, null);
            assert.ok(codecs.duration >= 2.7 && codecs.duration <= 3.3, `Unexpected duration: ${codecs.duration}`);
          } finally {
            await res.cleanup();
          }
        } finally {
          await cleanupSrc();
        }
      });

      // 4c. Unsafe #EXTM3U playlist header disguised as .mp4 rejected before FFmpeg runs
      await withJobDir("cliptest", async (srcDir, cleanupSrc) => {
        try {
          const fakePath = path.join(srcDir, "evil.mp4");
          await fs.promises.writeFile(fakePath, "#EXTM3U\n#EXTINF:10,\nhttp://127.0.0.1/secret\n");
          await assert.rejects(
            () => clipLocalVideo(fakePath, { startSec: 0, endSec: 5, durationSec: null }),
            (err) => err?.isUserSafe === true,
          );
        } finally {
          await cleanupSrc();
        }
      });

      console.log("✅ Clip Test 4 passed: FFmpeg A/V clip, silent clip, & unsafe header rejection");
    }
  }

  // 5. downloadTikTokViaTikWm returns carousel metadata even when resolveCarousel is null
  {
    const res = await downloadTikTokViaTikWm("https://www.tiktok.com/@u/video/1", TEMP_ROOT, {
      resolveCarousel: null,
      fetchMetaFn: async () => ({
        kind: "carousel",
        title: "Photo Post",
        slideUrls: ["https://cdn.example/1.jpg"],
        audioUrl: null,
      }),
    });
    assert.deepEqual(res, { kind: "carousel", title: "Photo Post" });
    console.log("✅ Clip Test 5 passed: downloadTikTokViaTikWm carousel guard when resolveCarousel is null");
  }

  // Confirm temp/ is clean
  assert.deepEqual(fs.readdirSync(TEMP_ROOT), []);
}

runTests().catch((err) => {
  console.error("❌ Clip test suite failed:", err);
  process.exit(1);
});
