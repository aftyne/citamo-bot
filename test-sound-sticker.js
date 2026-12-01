// test-sound-sticker.js — unit and optional live-ffmpeg tests for the .cscs sound sticker pipeline
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { proto } from "@whiskeysockets/baileys";
import protobuf from "protobufjs/minimal.js";
import { TEMP_ROOT } from "./downloader.js";
import {
  createSoundSticker,
  installSoundStickerProtoPatch,
  SOUND_STICKER_AUDIO,
  SOUND_STICKER_EMOJI,
} from "./sticker.js";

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

function execFilePromise(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout, stderr });
    });
  });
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
      (err) => err?.isUserSafe === true && /No visual media/i.test(err.message),
    );
    await assert.rejects(
      () =>
        createSoundSticker({
          visualBuffer: Buffer.from("fake-image"),
          visualMime: "image/png",
        }),
      (err) => err?.isUserSafe === true && /No audio source/i.test(err.message),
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

        console.log("✅ Test 3 passed: live ffmpeg sound sticker creation & silent video NO_AUDIO detection");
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
