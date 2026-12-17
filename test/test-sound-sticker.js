// test-sound-sticker.js — unit and optional live-ffmpeg tests for the .cscs sound sticker pipeline
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { proto } from "@whiskeysockets/baileys";
import webp from "node-webpmux";
import protobuf from "protobufjs/minimal.js";
import { TEMP_ROOT } from "../downloader.js";
import {
  createSoundSticker,
  installSoundStickerProtoPatch,
  parseSoundStickerArgs,
  SOUND_STICKER_AUDIO,
  SOUND_STICKER_DEFAULT_DURATION_SEC,
  SOUND_STICKER_EMOJI,
  SOUND_STICKER_MAX_DURATION_SEC,
} from "../sticker.js";

function dumpWireFields(buf) {
  const reader = protobuf.Reader.create(buf);
  const fields = [];
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      fields.push({ field, wire, value: reader.uint32() });
    } else if (wire === 2) {
      const bytes = Buffer.from(reader.bytes());
      fields.push({ field, wire, bytes });
    } else {
      reader.skipType(wire);
      fields.push({ field, wire });
    }
  }
  return fields;
}

async function execFilePromise(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout, stderr });
    });
  });
}

async function getWebpDurationSec(webpBuffer) {
  const img = new webp.Image();
  await img.load(webpBuffer);
  if (!img.hasAnim || !img.anim?.frames?.length) return 0;
  return img.anim.frames.reduce((sum, f) => sum + Number(f.delay || 0), 0) / 1000;
}

async function runTests() {
  // 1. Protobuf wire encoding (installSoundStickerProtoPatch) + idempotency + DSM + normal message safety
  {
    installSoundStickerProtoPatch(proto);
    installSoundStickerProtoPatch(proto); // verify idempotent

    const stickerMsg = proto.Message.StickerMessage.create({
      url: "https://mmg.whatsapp.net/v/t62.15575-24/sticker.enc",
      mimetype: "image/webp",
      isAnimated: true,
      width: 512,
      height: 512,
      fileLength: 12345,
    });
    stickerMsg[SOUND_STICKER_AUDIO] = proto.Message.AudioMessage.create({
      url: "https://mmg.whatsapp.net/v/t62.7114-24/audio.enc",
      mimetype: "audio/ogg; codecs=opus",
      seconds: 5,
      ptt: false,
      fileLength: 6789,
    });
    stickerMsg[SOUND_STICKER_EMOJI] = "🎵";

    const msg = proto.Message.create({
      stickerMessage: stickerMsg,
      messageContextInfo: { messageSecret: Buffer.alloc(32, 7) },
    });

    const encoded = proto.Message.encode(msg).finish();
    const topFields = dumpWireFields(encoded);
    assert.ok(topFields.some((f) => f.field === 35), "Expected messageContextInfo (field 35)");
    assert.ok(topFields.some((f) => f.field === 134), "Expected wrapper field 134");
    assert.ok(!topFields.some((f) => f.field === 26), "Did not expect top-level stickerMessage (field 26)");

    const f134 = topFields.find((f) => f.field === 134);
    const f134Inner = dumpWireFields(f134.bytes);
    assert.equal(f134Inner.length, 1);
    assert.equal(f134Inner[0].field, 1);

    const f1Inner = dumpWireFields(f134Inner[0].bytes);
    assert.equal(f1Inner.length, 1);
    assert.equal(f1Inner[0].field, 26);

    const decodedSticker = proto.Message.StickerMessage.decode(f1Inner[0].bytes);
    assert.equal(decodedSticker.url, "https://mmg.whatsapp.net/v/t62.15575-24/sticker.enc");
    assert.equal(decodedSticker.mimetype, "image/webp");
    assert.equal(decodedSticker.isAnimated, true);
    assert.equal(decodedSticker.width, 512);
    assert.equal(decodedSticker.height, 512);

    const stickerWire = dumpWireFields(f1Inner[0].bytes);
    const f24 = stickerWire.find((f) => f.field === 24);
    const f25 = stickerWire.find((f) => f.field === 25);
    const f26 = stickerWire.find((f) => f.field === 26);
    assert.ok(f24 && f24.wire === 0 && f24.value === 0, "Expected field 24 varint 0");
    assert.ok(f25 && f25.bytes.toString("utf-8") === "🎵", "Expected field 25 UTF-8 emoji");
    assert.ok(f26 && f26.wire === 2, "Expected field 26 AudioMessage");

    const decodedAudio = proto.Message.AudioMessage.decode(f26.bytes);
    assert.equal(decodedAudio.url, "https://mmg.whatsapp.net/v/t62.7114-24/audio.enc");
    assert.equal(decodedAudio.mimetype, "audio/ogg; codecs=opus");
    assert.equal(decodedAudio.seconds, 5);
    assert.equal(decodedAudio.ptt, false);

    // DeviceSentMessage nested encode should also emit field 134
    const dsmEncoded = proto.Message.encode({
      deviceSentMessage: { destinationJid: "12345@s.whatsapp.net", message: msg },
    }).finish();
    const dsmTop = dumpWireFields(dsmEncoded);
    const dsmField31 = dsmTop.find((f) => f.field === 31);
    assert.ok(dsmField31, "Expected DeviceSentMessage field 31");
    const dsmInner = dumpWireFields(dsmField31.bytes);
    const dsmMsgField = dsmInner.find((f) => f.field === 2);
    assert.ok(dsmMsgField, "Expected DeviceSentMessage.message field 2");
    const dsmMsgFields = dumpWireFields(dsmMsgField.bytes);
    assert.ok(dsmMsgFields.some((f) => f.field === 134), "Expected field 134 inside DeviceSentMessage");
    assert.ok(!dsmMsgFields.some((f) => f.field === 26), "Did not expect field 26 inside DeviceSentMessage");

    // Normal sticker (no symbol) must encode at field 26 without field 134
    const plainStickerBytes = proto.Message.encode(
      proto.Message.create({
        stickerMessage: {
          url: "https://mmg.whatsapp.net/plain",
          mimetype: "image/webp",
        },
      }),
    ).finish();
    const plainFields = dumpWireFields(plainStickerBytes);
    assert.ok(plainFields.some((f) => f.field === 26), "Expected plain sticker at field 26");
    assert.ok(!plainFields.some((f) => f.field === 134), "Did not expect field 134 on plain sticker");

    // Normal conversation text must encode at field 1 without field 134
    const textBytes = proto.Message.encode(
      proto.Message.create({ conversation: "hello" }),
    ).finish();
    const textFields = dumpWireFields(textBytes);
    assert.ok(textFields.some((f) => f.field === 1), "Expected conversation at field 1");
    assert.ok(!textFields.some((f) => f.field === 134), "Did not expect field 134 on text message");

    console.log("✅ Test 1 passed: installSoundStickerProtoPatch wire format & regression checks");
  }

  // 2. createSoundSticker validation & temp directory cleanup
  {
    const beforeDirs = new Set(
      fs.existsSync(TEMP_ROOT) ? fs.readdirSync(TEMP_ROOT) : [],
    );

    await assert.rejects(
      () => createSoundSticker({}),
      (err) => err?.isUserSafe === true && /image, GIF, or video/i.test(err.message),
    );
    await assert.rejects(
      () =>
        createSoundSticker({
          visualBuffer: Buffer.from("fake-image"),
          visualMime: "image/png",
        }),
      (err) => err?.isUserSafe === true && /voice note, audio file, or video/i.test(err.message),
    );
    await assert.rejects(
      () =>
        createSoundSticker({
          visualBuffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          visualMime: "image/png",
          audioBuffer: Buffer.from("#EXTM3U\nhttp://grabify.link/pwn\n"),
          audioMime: "audio/mpeg",
        }),
      (err) => err?.isUserSafe === true && /Unsupported or unsafe media/i.test(err.message),
    );

    const afterDirs = new Set(
      fs.existsSync(TEMP_ROOT) ? fs.readdirSync(TEMP_ROOT) : [],
    );
    const leaked = [...afterDirs].filter(
      (d) => !beforeDirs.has(d) && d.startsWith("soundsticker_"),
    );
    assert.deepEqual(leaked, []);
    console.log("✅ Test 2 passed: createSoundSticker validation & temp dir cleanup");
  }

  // 2b. parseSoundStickerArgs defaults, order-independence, start timestamps, and 1-10s validation
  {
    assert.deepEqual(parseSoundStickerArgs([]), {
      crop: false,
      url: null,
      durationSec: SOUND_STICKER_DEFAULT_DURATION_SEC,
      startSec: 0,
    });
    assert.equal(SOUND_STICKER_DEFAULT_DURATION_SEC, 6);
    assert.equal(SOUND_STICKER_MAX_DURATION_SEC, 10);

    assert.deepEqual(parseSoundStickerArgs(["10s"]), {
      crop: false,
      url: null,
      durationSec: 10,
      startSec: 0,
    });
    assert.deepEqual(parseSoundStickerArgs(["10"]), {
      crop: false,
      url: null,
      durationSec: 10,
      startSec: 0,
    });
    assert.deepEqual(parseSoundStickerArgs(["8s", "crop", "https://example.com/v.mp4"]), {
      crop: true,
      url: "https://example.com/v.mp4",
      durationSec: 8,
      startSec: 0,
    });
    assert.deepEqual(parseSoundStickerArgs(["crop", "https://example.com/v.mp4", "1"]), {
      crop: true,
      url: "https://example.com/v.mp4",
      durationSec: 1,
      startSec: 0,
    });

    assert.deepEqual(parseSoundStickerArgs(["11"]), {
      crop: false,
      url: null,
      durationSec: 10,
      startSec: 0,
    });
    assert.deepEqual(parseSoundStickerArgs(["15s"]), {
      crop: false,
      url: null,
      durationSec: 10,
      startSec: 0,
    });
    assert.deepEqual(parseSoundStickerArgs(["999s", "crop"]), {
      crop: true,
      url: null,
      durationSec: 10,
      startSec: 0,
    });

    // Start timestamp, range, and offset+duration parsing
    assert.deepEqual(parseSoundStickerArgs(["0:15"]), {
      crop: false,
      url: null,
      durationSec: SOUND_STICKER_DEFAULT_DURATION_SEC,
      startSec: 15,
    });
    assert.deepEqual(parseSoundStickerArgs(["crop", "0:15", "8s", "https://example.com/v.mp4"]), {
      crop: true,
      url: "https://example.com/v.mp4",
      durationSec: 8,
      startSec: 15,
    });
    assert.deepEqual(parseSoundStickerArgs(["1:05.5", "4s"]), {
      crop: false,
      url: null,
      durationSec: 4,
      startSec: 65.5,
    });
    assert.deepEqual(parseSoundStickerArgs(["0:15-0:23"]), {
      crop: false,
      url: null,
      durationSec: 8,
      startSec: 15,
    });
    assert.deepEqual(parseSoundStickerArgs(["15s-21s"]), {
      crop: false,
      url: null,
      durationSec: 6,
      startSec: 15,
    });
    assert.deepEqual(parseSoundStickerArgs(["0:15-0:40"]), {
      crop: false,
      url: null,
      durationSec: 10,
      startSec: 15,
    });
    assert.deepEqual(parseSoundStickerArgs(["0:15+8s"]), {
      crop: false,
      url: null,
      durationSec: 8,
      startSec: 15,
    });
    assert.deepEqual(parseSoundStickerArgs(["0:15", "+8s"]), {
      crop: false,
      url: null,
      durationSec: 8,
      startSec: 15,
    });

    for (const bad of ["0", "0s", "-3", "-3s", "3.5s", "0:15-0:15.5", "+0s"]) {
      assert.throws(
        () => parseSoundStickerArgs([bad]),
        (err) => err?.isUserSafe === true && /1 to 10 seconds/i.test(err.message),
        `Expected invalid duration "${bad}" to throw`,
      );
    }

    assert.throws(
      () => parseSoundStickerArgs(["0:20-0:15"]),
      (err) => err?.isUserSafe === true && /after start time/i.test(err.message),
    );
    for (const badStart of ["0:99", "-0:10", "0:15-abc"]) {
      assert.throws(
        () => parseSoundStickerArgs([badStart]),
        (err) => err?.isUserSafe === true && /Invalid start time/i.test(err.message),
        `Expected invalid start "${badStart}" to throw`,
      );
    }

    console.log("✅ Test 2b passed: parseSoundStickerArgs defaults, start timestamps, >10s clamping, & validation");
  }

  // 3. Optional live ffmpeg test (skips gracefully if ffmpeg is absent on local PATH)
  {
    let hasFfmpeg = false;
    try {
      await execFilePromise("ffmpeg", ["-version"]);
      hasFfmpeg = true;
    } catch {
      hasFfmpeg = false;
    }

    if (!hasFfmpeg) {
      console.log("⏭️  Test 3 skipped: ffmpeg not installed on local PATH (installed in Docker)");
    } else {
      const tmpDir = path.join(TEMP_ROOT, `test_ss_live_${crypto.randomUUID()}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      try {
        const vidWithAudioPath = path.join(tmpDir, "with_audio.mp4");
        const silentVidPath = path.join(tmpDir, "silent.mp4");

        await execFilePromise("ffmpeg", [
          "-y",
          "-f", "lavfi", "-i", "color=c=blue:s=640x360:d=2",
          "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
          "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-c:a", "aac",
          vidWithAudioPath,
        ]);
        await execFilePromise("ffmpeg", [
          "-y",
          "-f", "lavfi", "-i", "color=c=red:s=640x360:d=2",
          "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-an",
          silentVidPath,
        ]);

        const vidWithAudio = await fs.promises.readFile(vidWithAudioPath);
        const res = await createSoundSticker({
          visualBuffer: vidWithAudio,
          visualMime: "video/mp4",
          sameVideoSource: true,
        });

        assert.equal(res.stickerBuffer.subarray(0, 4).toString("ascii"), "RIFF");
        assert.ok(res.stickerBuffer.includes(Buffer.from("WEBP")));
        assert.ok(res.stickerBuffer.includes(Buffer.from("EXIF")));
        assert.ok(res.stickerBuffer.length <= 500 * 1024);

        assert.equal(res.audioBuffer.subarray(0, 4).toString("ascii"), "OggS");
        assert.ok(res.audioBuffer.includes(Buffer.from("OpusHead")));
        assert.ok(res.audioBuffer.length <= 900 * 1024);

        assert.equal(res.isAnimated, true);
        assert.ok(res.audioSeconds >= 1 && res.audioSeconds <= 6);

        const silentVid = await fs.promises.readFile(silentVidPath);
        await assert.rejects(
          () =>
            createSoundSticker({
              visualBuffer: silentVid,
              visualMime: "video/mp4",
              sameVideoSource: true,
            }),
          (err) => err?.isUserSafe === true && err?.code === "NO_AUDIO",
        );

        // Extended 12s & 8s sources: default 6s vs opt-in 10s, source-length clamping, & dense noise fallback
        const longVidPath = path.join(tmpDir, "long_with_audio.mp4");
        const eightSecVidPath = path.join(tmpDir, "eight_sec_motion.mp4");
        const staticPngPath = path.join(tmpDir, "static.png");
        const longAudioPath = path.join(tmpDir, "long_audio.mp3");
        const denseNoisePath = path.join(tmpDir, "dense_noise.mp4");

        await execFilePromise("ffmpeg", [
          "-y",
          "-f", "lavfi", "-i", "color=c=green:s=640x360:d=12",
          "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
          "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-c:a", "aac",
          longVidPath,
        ]);
        await execFilePromise("ffmpeg", [
          "-y",
          "-f", "lavfi", "-i", "testsrc2=s=512x512:r=15:d=8",
          "-f", "lavfi", "-i", "sine=frequency=480:duration=8",
          "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-c:a", "aac",
          eightSecVidPath,
        ]);
        await execFilePromise("ffmpeg", [
          "-y",
          "-f", "lavfi", "-i", "color=c=orange:s=512x512:d=1",
          "-vframes", "1",
          staticPngPath,
        ]);
        await execFilePromise("ffmpeg", [
          "-y",
          "-f", "lavfi", "-i", "sine=frequency=520:duration=12",
          "-c:a", "libmp3lame", "-q:a", "4",
          longAudioPath,
        ]);
        await execFilePromise("ffmpeg", [
          "-y",
          "-f", "lavfi", "-i", "nullsrc=s=512x512:r=15:d=12,noise=alls=100:allf=t+u",
          "-f", "lavfi", "-i", "sine=frequency=660:duration=12",
          "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-c:a", "aac",
          denseNoisePath,
        ]);

        const longVid = await fs.promises.readFile(longVidPath);
        const eightSecVid = await fs.promises.readFile(eightSecVidPath);
        const staticPng = await fs.promises.readFile(staticPngPath);
        const longAudio = await fs.promises.readFile(longAudioPath);
        const denseNoise = await fs.promises.readFile(denseNoisePath);

        const defVidRes = await createSoundSticker({
          visualBuffer: longVid,
          visualMime: "video/mp4",
          sameVideoSource: true,
        });
        assert.equal(defVidRes.audioSeconds, 6);
        assert.ok(defVidRes.stickerBuffer.length <= 500 * 1024);

        const defImgRes = await createSoundSticker({
          visualBuffer: staticPng,
          visualMime: "image/png",
          audioBuffer: longAudio,
          audioMime: "audio/mpeg",
        });
        assert.equal(defImgRes.audioSeconds, 6);
        assert.equal(defImgRes.isAnimated, false);

        const tenVidRes = await createSoundSticker({
          visualBuffer: longVid,
          visualMime: "video/mp4",
          sameVideoSource: true,
          maxDurationSec: 10,
        });
        assert.equal(tenVidRes.audioSeconds, 10);
        assert.equal(tenVidRes.isAnimated, true);
        assert.ok(tenVidRes.stickerBuffer.length <= 500 * 1024);

        const eightWithTenRes = await createSoundSticker({
          visualBuffer: eightSecVid,
          visualMime: "video/mp4",
          sameVideoSource: true,
          maxDurationSec: 10,
        });
        assert.equal(eightWithTenRes.audioSeconds, 8);
        assert.ok(eightWithTenRes.stickerBuffer.length <= 500 * 1024);
        assert.ok((await getWebpDurationSec(eightWithTenRes.stickerBuffer)) >= 7.5);
        console.log(
          `[Test 3] 8s motion sticker size=${(eightWithTenRes.stickerBuffer.length / 1024).toFixed(1)}KB`,
        );

        const eightWithFifteenRes = await createSoundSticker({
          visualBuffer: eightSecVid,
          visualMime: "video/mp4",
          sameVideoSource: true,
          maxDurationSec: 15,
        });
        assert.equal(eightWithFifteenRes.audioSeconds, 8);
        assert.ok(eightWithFifteenRes.stickerBuffer.length <= 500 * 1024);
        assert.ok((await getWebpDurationSec(eightWithFifteenRes.stickerBuffer)) >= 7.5);

        const tenImgRes = await createSoundSticker({
          visualBuffer: staticPng,
          visualMime: "image/png",
          audioBuffer: longAudio,
          audioMime: "audio/mpeg",
          maxDurationSec: 10,
        });
        assert.equal(tenImgRes.audioSeconds, 10);
        assert.equal(tenImgRes.isAnimated, false);

        const fifteenImgRes = await createSoundSticker({
          visualBuffer: staticPng,
          visualMime: "image/png",
          audioBuffer: longAudio,
          audioMime: "audio/mpeg",
          maxDurationSec: 15,
        });
        assert.equal(fifteenImgRes.audioSeconds, 10);
        assert.equal(fifteenImgRes.isAnimated, false);

        const denseRes = await createSoundSticker({
          visualBuffer: denseNoise,
          visualMime: "video/mp4",
          sameVideoSource: true,
          maxDurationSec: 10,
        });
        assert.equal(denseRes.audioSeconds, 10);
        assert.ok(denseRes.stickerBuffer.length <= 500 * 1024);
        console.log(
          `[Test 3] 12s dense noise (10s req) sticker size=${(denseRes.stickerBuffer.length / 1024).toFixed(1)}KB`,
        );

        for (const badDur of [0, -2]) {
          await assert.rejects(
            () =>
              createSoundSticker({
                visualBuffer: staticPng,
                visualMime: "image/png",
                audioBuffer: longAudio,
                audioMime: "audio/mpeg",
                maxDurationSec: badDur,
              }),
            (err) => err?.isUserSafe === true && /1 to 10 seconds/i.test(err.message),
          );
        }

        // Start timestamp seeking on video & separate static+audio
        const sixSecVidPath = path.join(tmpDir, "six_sec.mp4");
        await execFilePromise("ffmpeg", [
          "-y",
          "-f", "lavfi", "-i", "color=c=red:s=320x240:r=15:d=6",
          "-f", "lavfi", "-i", "sine=frequency=520:duration=6",
          "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-c:a", "aac",
          sixSecVidPath,
        ]);

        const seekVidRes = await createSoundSticker({
          visualPath: sixSecVidPath,
          visualMime: "video/mp4",
          sameVideoSource: true,
          startSec: 3,
          maxDurationSec: 6,
        });
        assert.equal(seekVidRes.isAnimated, true);
        assert.ok(seekVidRes.audioSeconds >= 2 && seekVidRes.audioSeconds <= 4);
        assert.ok(seekVidRes.stickerBuffer.length <= 500 * 1024);
        assert.ok(seekVidRes.audioBuffer.length > 0);
        const seekWebpDur = await getWebpDurationSec(seekVidRes.stickerBuffer);
        assert.ok(seekWebpDur > 2.0 && seekWebpDur <= 3.6, `Expected ~3s WebP from startSec=3, got ${seekWebpDur}s`);

        await assert.rejects(
          () =>
            createSoundSticker({
              visualPath: sixSecVidPath,
              visualMime: "video/mp4",
              sameVideoSource: true,
              startSec: 10,
              maxDurationSec: 6,
            }),
          (err) => err?.isUserSafe === true && /past the video length/i.test(err.message),
        );

        const seekAudioOnlyRes = await createSoundSticker({
          visualBuffer: staticPng,
          visualMime: "image/png",
          audioPath: sixSecVidPath,
          audioMime: "video/mp4",
          audioStartSec: 3,
          maxDurationSec: 2,
        });
        assert.equal(seekAudioOnlyRes.isAnimated, false);
        assert.ok(seekAudioOnlyRes.audioSeconds >= 1 && seekAudioOnlyRes.audioSeconds <= 2);
        assert.ok(seekAudioOnlyRes.stickerBuffer.length <= 100 * 1024);

        console.log("✅ Test 3 passed: live ffmpeg sound sticker creation, seeking, clamping, >10s cap, & dense noise fallback");
      } finally {
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
      }
    }
  }
}

runTests().catch((err) => {
  console.error("❌ Sound sticker test suite failed:", err);
  process.exit(1);
});
