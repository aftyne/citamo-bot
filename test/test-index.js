// test-index.js — unit tests for withJobSlot concurrency cap and downloadMediaCapped
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { promisify } from "node:util";
import { probeCodecs, TEMP_ROOT, withJobDir } from "../downloader.js";
import {
  clearOtherPendingMenus,
  createBoundedTtlMap,
  downloadMediaCapped,
  downloadMediaToFileCapped,
  extractClipVideoNode,
  extractCompressMediaNode,
  extractPdfBuildInputNode,
  extractResizeImageNode,
  extractStickerMediaNode,
  getQuotedContext,
  withJobSlot,
  withPdfBuildSlot,
} from "../index.js";
import { createClipHandlers } from "../lib/commands/clip.js";
import { createCompressHandlers } from "../lib/commands/compress.js";
import { createDownloadHandlers } from "../lib/commands/download.js";
import { createPdfHandlers } from "../lib/commands/pdf.js";
import { createResizeHandlers } from "../lib/commands/resize.js";
import { createStickerHandlers } from "../lib/commands/sticker.js";

const execFilePromise = promisify(execFile);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function runTests() {
  // 1. withJobSlot enforces MAX_CONCURRENT_JOBS = 2 across handoffs and preserves FIFO order
  {
    let inFlight = 0;
    let peakInFlight = 0;
    const startOrder = [];

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        withJobSlot(async () => {
          startOrder.push(i);
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
          return i * 2;
        }),
      ),
    );

    assert.equal(peakInFlight, 2);
    assert.equal(inFlight, 0);
    assert.deepEqual(startOrder, [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(results, [0, 2, 4, 6, 8, 10]);
    console.log("✅ Index Test 1 passed: withJobSlot concurrency cap (2) & FIFO ordering");
  }

  // 2. withJobSlot releases slots cleanly on error without leaking or over-admitting
  {
    let inFlight = 0;
    let peakInFlight = 0;

    const jobs = [0, 1, 2, 3].map((i) =>
      withJobSlot(async () => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        if (i === 0) throw new Error("boom");
        return i;
      }),
    );

    await assert.rejects(() => jobs[0], { message: "boom" });
    assert.deepEqual(await Promise.all([jobs[1], jobs[2], jobs[3]]), [1, 2, 3]);
    assert.equal(peakInFlight, 2);
    assert.equal(inFlight, 0);

    // Follow-up check: verify semaphore count stays exact after an error handoff
    let followUpInFlight = 0;
    let followUpPeak = 0;
    const gate = deferred();
    const followUp = [0, 1].map(() =>
      withJobSlot(async () => {
        followUpInFlight += 1;
        followUpPeak = Math.max(followUpPeak, followUpInFlight);
        await gate.promise;
        followUpInFlight -= 1;
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(followUpInFlight, 2);
    gate.resolve();
    await Promise.all(followUp);
    assert.equal(followUpPeak, 2);
    console.log("✅ Index Test 2 passed: withJobSlot error handoff & slot count integrity");
  }

  // 3. withJobSlot rejects with "Bot is busy" once MAX_QUEUED_JOBS = 10 are waiting
  {
    const gate = deferred();
    let inFlight = 0;
    let peakInFlight = 0;

    // 2 active + 10 queued = 12 accepted
    const accepted = Array.from({ length: 12 }, (_, i) =>
      withJobSlot(async () => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await gate.promise;
        inFlight -= 1;
        return i;
      }),
    );

    // Allow the first 2 tasks to enter fn() and wait on gate
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(inFlight, 2);

    await assert.rejects(
      () => withJobSlot(async () => "should-not-run"),
      (err) => err?.isUserSafe === true && /Bot is busy/i.test(err.message),
    );

    gate.resolve();
    const settled = await Promise.all(accepted);
    assert.equal(settled.length, 12);
    assert.equal(peakInFlight, 2);
    assert.equal(inFlight, 0);
    console.log("✅ Index Test 3 passed: withJobSlot queue overflow cap (10 queued)");
  }

  // 4. downloadMediaCapped rejects untrusted targets before touching socket or download stream
  {
    let getSockCalled = false;
    let downloadCalled = false;
    const badTarget = {
      message: { imageMessage: { url: "http://169.254.169.254/latest/meta-data" } },
    };

    await assert.rejects(
      () =>
        downloadMediaCapped(badTarget, 100, "Too large.", {
          getSock: async () => {
            getSockCalled = true;
            return { updateMediaMessage: () => {} };
          },
          downloadStream: async () => {
            downloadCalled = true;
            return Readable.from([]);
          },
        }),
      (err) => err?.isUserSafe === true && /untrusted WhatsApp media/i.test(err.message),
    );
    assert.equal(getSockCalled, false);
    assert.equal(downloadCalled, false);
    console.log("✅ Index Test 4 passed: downloadMediaCapped blocks untrusted targets early");
  }

  // 5. downloadMediaCapped streams valid media within cap and at exact byte boundary
  {
    const validTarget = {
      message: {
        imageMessage: { url: "https://mmg.whatsapp.net/v/t62.7118-24/test" },
      },
    };
    const mockGetSock = async () => ({ updateMediaMessage: () => {} });

    const buf1 = await downloadMediaCapped(validTarget, 100, "Too large.", {
      getSock: mockGetSock,
      downloadStream: async () => Readable.from([Buffer.from("hello "), Buffer.from("world")]),
    });
    assert.deepEqual(buf1, Buffer.from("hello world"));

    const buf2 = await downloadMediaCapped(validTarget, 11, "Too large.", {
      getSock: mockGetSock,
      downloadStream: async () => Readable.from([Buffer.from("hello "), Buffer.from("world")]),
    });
    assert.deepEqual(buf2, Buffer.from("hello world"));
    console.log("✅ Index Test 5 passed: downloadMediaCapped streaming happy path & exact boundary");
  }

  // 6. downloadMediaCapped aborts and destroys stream when cap is exceeded
  {
    const validTarget = {
      message: {
        stickerMessage: { url: "https://mmg.whatsapp.net/v/t62.15575-24/sticker" },
      },
    };
    let capturedStream;

    await assert.rejects(
      () =>
        downloadMediaCapped(validTarget, 10, "Over 10 bytes.", {
          getSock: async () => ({ updateMediaMessage: () => {} }),
          downloadStream: async () => {
            capturedStream = Readable.from([
              Buffer.alloc(6, 1),
              Buffer.alloc(6, 2),
              Buffer.alloc(6, 3),
            ]);
            return capturedStream;
          },
        }),
      (err) => err?.isUserSafe === true && err.message === "Over 10 bytes.",
    );
    assert.equal(capturedStream.destroyed, true);
    console.log("✅ Index Test 6 passed: downloadMediaCapped destroys oversized stream");
  }

  // 7. downloadMediaCapped times out during stream acquisition and mid-stream stall
  {
    const validTarget = {
      message: {
        audioMessage: { url: "https://mmg.whatsapp.net/v/t62.7114-24/audio" },
      },
    };
    const mockGetSock = async () => ({ updateMediaMessage: () => {} });

    // Subtest A: stream acquisition never resolves
    await assert.rejects(
      () =>
        downloadMediaCapped(validTarget, 100, "Too large.", {
          getSock: mockGetSock,
          downloadStream: () => new Promise(() => {}),
          timeoutMs: 50,
        }),
      (err) => err?.isUserSafe === true && /timed out/i.test(err.message),
    );

    // Subtest B: stream starts then stalls without ending
    const stalled = new PassThrough();
    await assert.rejects(
      () =>
        downloadMediaCapped(validTarget, 100, "Too large.", {
          getSock: mockGetSock,
          downloadStream: async () => {
            stalled.write(Buffer.from("partial"));
            return stalled;
          },
          timeoutMs: 50,
        }),
      (err) => err?.isUserSafe === true && /timed out/i.test(err.message),
    );
    assert.equal(stalled.destroyed, true);
    console.log("✅ Index Test 7 passed: downloadMediaCapped acquisition & mid-stream timeouts");
  }

  // 8. createBoundedTtlMap enforces maxSize eviction, delete cancellation, and TTL expiry
  {
    const expired = [];
    const map = createBoundedTtlMap({
      maxSize: 2,
      ttlMs: 30,
      onExpire: (k, v) => expired.push([k, v]),
    });

    map.set("a", 1);
    map.set("b", 2);
    assert.equal(map.size, 2);

    // Inserting a 3rd key evicts oldest ("a") and cancels its timer
    map.set("c", 3);
    assert.equal(map.has("a"), false);
    assert.equal(map.get("b"), 2);
    assert.equal(map.get("c"), 3);
    assert.equal(map.size, 2);

    // Overwriting "b" updates value cleanly without incrementing size; delete cancels timer
    map.set("b", 20);
    assert.equal(map.get("b"), 20);
    assert.equal(map.size, 2);
    assert.equal(map.delete("b"), true);
    assert.equal(map.has("b"), false);

    // Wait for "c" to expire via TTL; evicted "a" and deleted "b" must NOT fire onExpire
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(map.has("c"), false);
    assert.equal(map.size, 0);
    assert.deepEqual(expired, [["c", 3]]);
    console.log("✅ Index Test 8 passed: createBoundedTtlMap eviction, cancel, & TTL expiry");
  }

  // 9. getQuotedContext extracts quoted message & target key uniformly across message types
  {
    const msgFromText = {
      key: { remoteJid: "group@g.us" },
      message: {
        extendedTextMessage: {
          text: ".csc",
          contextInfo: {
            stanzaId: "STANZA-1",
            participant: "alice@s.whatsapp.net",
            quotedMessage: { imageMessage: { mimetype: "image/jpeg" } },
          },
        },
      },
    };
    const q1 = getQuotedContext(msgFromText);
    assert.ok(q1);
    assert.deepEqual(q1.quotedTargetMsg.key, {
      remoteJid: "group@g.us",
      id: "STANZA-1",
      participant: "alice@s.whatsapp.net",
    });
    assert.ok(q1.quotedMessage.imageMessage);

    const msgFromImg = {
      key: { remoteJid: "bob@s.whatsapp.net" },
      message: {
        imageMessage: {
          caption: ".cscs",
          contextInfo: {
            stanzaId: "STANZA-2",
            participant: "bob@s.whatsapp.net",
            quotedMessage: { audioMessage: { mimetype: "audio/ogg" } },
          },
        },
      },
    };
    const q2 = getQuotedContext(msgFromImg);
    assert.ok(q2);
    assert.equal(q2.quotedTargetMsg.key.id, "STANZA-2");
    assert.ok(q2.quotedMessage.audioMessage);

    assert.equal(getQuotedContext({ key: { remoteJid: "x" }, message: { conversation: "hi" } }), null);
    assert.equal(getQuotedContext(null), null);
    console.log("✅ Index Test 9 passed: getQuotedContext extraction across message types");
  }

  // 10. extractStickerMediaNode accepts image documents (PNG/WebP/GIF/JPEG) & ignores non-image docs
  {
    assert.deepEqual(
      extractStickerMediaNode({
        documentMessage: { mimetype: "image/png; charset=binary", fileName: "logo.png", fileLength: "1234" },
      }),
      { mime: "image/png", fileLength: 1234, isAnimated: null },
    );
    assert.deepEqual(
      extractStickerMediaNode({
        documentMessage: { mimetype: "image/webp", fileName: "anim.webp", fileLength: 2048 },
      }),
      { mime: "image/webp", fileLength: 2048, isAnimated: null },
    );
    assert.deepEqual(
      extractStickerMediaNode({
        documentMessage: { mimetype: "image/gif", fileName: "loop.gif", fileLength: 4096 },
      }),
      { mime: "image/gif", fileLength: 4096, isAnimated: true },
    );
    assert.deepEqual(
      extractStickerMediaNode({
        documentMessage: { mimetype: "image/jpg", fileName: "photo.jpg", fileLength: 512 },
      }),
      { mime: "image/jpeg", fileLength: 512, isAnimated: null },
    );
    assert.deepEqual(
      extractStickerMediaNode({
        documentMessage: { mimetype: "application/octet-stream", fileName: "transparent.PNG", fileLength: 999 },
      }),
      { mime: "image/png", fileLength: 999, isAnimated: null },
    );

    assert.equal(
      extractStickerMediaNode({
        documentMessage: { mimetype: "application/pdf", fileName: "file.pdf", fileLength: 1000 },
      }),
      null,
    );
    assert.equal(
      extractStickerMediaNode({
        documentMessage: { mimetype: "audio/mpeg", fileName: "song.mp3", fileLength: 1000 },
      }),
      null,
    );
    assert.equal(
      extractStickerMediaNode({
        documentMessage: { mimetype: "application/zip", fileName: "archive.zip", fileLength: 1000 },
      }),
      null,
    );

    assert.deepEqual(
      extractStickerMediaNode({ imageMessage: { mimetype: "image/jpeg", fileLength: 100 } }),
      { mime: "image/jpeg", fileLength: 100, isAnimated: null },
    );
    assert.deepEqual(
      extractStickerMediaNode({ videoMessage: { mimetype: "video/mp4", fileLength: 200 } }),
      { mime: "video/mp4", fileLength: 200, isAnimated: true },
    );
    assert.deepEqual(
      extractStickerMediaNode({ stickerMessage: { mimetype: "image/webp", fileLength: 300, isAnimated: true } }),
      { mime: "image/webp", fileLength: 300, isAnimated: true },
    );
    console.log("✅ Index Test 10 passed: extractStickerMediaNode document image & regression checks");
  }

  // 11. extractClipVideoNode accepts regular videos & video docs, rejects GIFs & non-videos
  {
    assert.deepEqual(
      extractClipVideoNode({ videoMessage: { mimetype: "video/mp4", fileLength: 5000, seconds: 12 } }),
      { kind: "video", mime: "video/mp4", fileLength: 5000, seconds: 12, ext: ".mp4" },
    );
    assert.deepEqual(
      extractClipVideoNode({ videoMessage: { mimetype: "video/mp4", fileLength: 2000, gifPlayback: true } }),
      { kind: "gif", fileLength: 2000 },
    );
    assert.deepEqual(
      extractClipVideoNode({
        documentMessage: { mimetype: "video/quicktime", fileName: "clip.mov", fileLength: "8000" },
      }),
      { kind: "video", mime: "video/quicktime", fileLength: 8000, seconds: 0, ext: ".mov" },
    );
    assert.deepEqual(
      extractClipVideoNode({
        documentMessage: { mimetype: "application/octet-stream", fileName: "movie.MKV", fileLength: 9000 },
      }),
      { kind: "video", mime: "video/x-matroska", fileLength: 9000, seconds: 0, ext: ".mkv" },
    );
    assert.equal(
      extractClipVideoNode({
        documentMessage: { mimetype: "application/pdf", fileName: "doc.pdf", fileLength: 1000 },
      }),
      null,
    );
    assert.equal(
      extractClipVideoNode({ imageMessage: { mimetype: "image/jpeg", fileLength: 1000 } }),
      null,
    );
    console.log("✅ Index Test 11 passed: extractClipVideoNode video/doc/GIF checks");
  }

  // 12. downloadMediaToFileCapped blocks untrusted targets, streams to disk, and cleans up on oversize
  {
    const badTarget = {
      message: { videoMessage: { url: "http://127.0.0.1/evil.mp4" } },
    };
    const badPath = path.join(TEMP_ROOT, "test_bad_clip.mp4");
    await assert.rejects(
      () =>
        downloadMediaToFileCapped(badTarget, badPath, 100, "Too large.", {
          getSock: async () => ({ updateMediaMessage: () => {} }),
          downloadStream: async () => Readable.from([Buffer.from("x")]),
        }),
      (err) => err?.isUserSafe === true && /untrusted WhatsApp media/i.test(err.message),
    );
    assert.equal(fs.existsSync(badPath), false);

    const validTarget = {
      message: { videoMessage: { url: "https://mmg.whatsapp.net/v/t62.7161-24/video" } },
    };
    const mockGetSock = async () => ({ updateMediaMessage: () => {} });

    const okPath = path.join(TEMP_ROOT, "test_ok_clip.mp4");
    try {
      const bytes = await downloadMediaToFileCapped(validTarget, okPath, 20, "Too large.", {
        getSock: mockGetSock,
        downloadStream: async () => Readable.from([Buffer.from("hello "), Buffer.from("video")]),
      });
      assert.equal(bytes, 11);
      assert.equal(fs.readFileSync(okPath, "utf8"), "hello video");
    } finally {
      fs.rmSync(okPath, { force: true });
    }

    const overPath = path.join(TEMP_ROOT, "test_over_clip.mp4");
    let capturedStream;
    await assert.rejects(
      () =>
        downloadMediaToFileCapped(validTarget, overPath, 10, "Over 10 bytes.", {
          getSock: mockGetSock,
          downloadStream: async () => {
            capturedStream = Readable.from([Buffer.alloc(6, 1), Buffer.alloc(6, 2)]);
            return capturedStream;
          },
        }),
      (err) => err?.isUserSafe === true && err.message === "Over 10 bytes.",
    );
    assert.equal(capturedStream.destroyed, true);
    assert.equal(fs.existsSync(overPath), false);
    console.log("✅ Index Test 12 passed: downloadMediaToFileCapped streaming, cap, & cleanup");
  }

  // 13. downloadMediaToFileCapped handles ENOENT write-stream failure, timeout cleanup, & late stream destroy
  {
    const validTarget = {
      message: { videoMessage: { url: "https://mmg.whatsapp.net/v/t62.7161-24/video" } },
    };
    const mockGetSock = async () => ({ updateMediaMessage: () => {} });

    const missingParentPath = path.join(TEMP_ROOT, "nonexistent_parent_dir_xyz", "out.mp4");
    await assert.rejects(
      () =>
        downloadMediaToFileCapped(validTarget, missingParentPath, 100, "Too large.", {
          getSock: mockGetSock,
          downloadStream: async () => Readable.from([Buffer.from("payload")]),
        }),
      (err) => err?.code === "ENOENT",
    );

    const stalledPath = path.join(TEMP_ROOT, "test_timeout_clip.mp4");
    const stalled = new PassThrough();
    await assert.rejects(
      () =>
        downloadMediaToFileCapped(validTarget, stalledPath, 100, "Too large.", {
          getSock: mockGetSock,
          downloadStream: async () => {
            stalled.write(Buffer.from("partial"));
            return stalled;
          },
          timeoutMs: 50,
        }),
      (err) => err?.isUserSafe === true && /timed out/i.test(err.message),
    );
    assert.equal(stalled.destroyed, true);
    assert.equal(fs.existsSync(stalledPath), false);

    const lateStreamA = new PassThrough();
    await assert.rejects(
      () =>
        downloadMediaCapped(validTarget, 100, "Too large.", {
          getSock: mockGetSock,
          downloadStream: () => new Promise((r) => setTimeout(() => r(lateStreamA), 60)),
          timeoutMs: 25,
        }),
      (err) => err?.isUserSafe === true && /timed out/i.test(err.message),
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(lateStreamA.destroyed, true);

    const lateStreamB = new PassThrough();
    const lateFilePath = path.join(TEMP_ROOT, "test_late_clip.mp4");
    await assert.rejects(
      () =>
        downloadMediaToFileCapped(validTarget, lateFilePath, 100, "Too large.", {
          getSock: mockGetSock,
          downloadStream: () => new Promise((r) => setTimeout(() => r(lateStreamB), 60)),
          timeoutMs: 25,
        }),
      (err) => err?.isUserSafe === true && /timed out/i.test(err.message),
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(lateStreamB.destroyed, true);
    assert.equal(fs.existsSync(lateFilePath), false);
    console.log("✅ Index Test 13 passed: write-stream ENOENT safety, timeout cleanup, & late stream destroy");
  }

  // 14. extractResizeImageNode accepts static images & image docs, flags GIFs, rejects non-images
  {
    assert.deepEqual(
      extractResizeImageNode({
        imageMessage: { mimetype: "image/jpeg", fileLength: 12345, width: 1920, height: 1080 },
      }),
      { kind: "image", mime: "image/jpeg", fileLength: 12345, width: 1920, height: 1080, fileName: "" },
    );
    assert.deepEqual(
      extractResizeImageNode({
        documentMessage: { mimetype: "image/png", fileName: "shot.png", fileLength: "54321" },
      }),
      { kind: "image", mime: "image/png", fileLength: 54321, width: 0, height: 0, fileName: "shot.png" },
    );
    assert.deepEqual(
      extractResizeImageNode({
        documentMessage: { mimetype: "application/octet-stream", fileName: "pic.WEBP", fileLength: 2048 },
      }),
      { kind: "image", mime: "image/webp", fileLength: 2048, width: 0, height: 0, fileName: "pic.WEBP" },
    );
    assert.deepEqual(
      extractResizeImageNode({
        documentMessage: { mimetype: "image/gif", fileName: "anim.gif", fileLength: 999 },
      }),
      { kind: "gif", fileLength: 999 },
    );
    assert.deepEqual(
      extractResizeImageNode({
        videoMessage: { mimetype: "video/mp4", fileLength: 888, gifPlayback: true },
      }),
      { kind: "gif", fileLength: 888 },
    );
    assert.equal(
      extractResizeImageNode({
        documentMessage: { mimetype: "application/pdf", fileName: "doc.pdf", fileLength: 1000 },
      }),
      null,
    );
    assert.equal(
      extractResizeImageNode({
        stickerMessage: { mimetype: "image/webp", fileLength: 500 },
      }),
      null,
    );
    console.log("✅ Index Test 14 passed: extractResizeImageNode image/doc/GIF checks");
  }

  // 15. extractPdfBuildInputNode accepts photos, image docs, PDFs; flags GIFs; rejects non-supported types
  {
    assert.deepEqual(
      extractPdfBuildInputNode({
        imageMessage: { mimetype: "image/jpeg", fileLength: 1024 },
      }),
      { kind: "image", mime: "image/jpeg", fileLength: 1024, fileName: "" },
    );
    assert.deepEqual(
      extractPdfBuildInputNode({
        documentMessage: { mimetype: "image/png", fileName: "scan.png", fileLength: 2048 },
      }),
      { kind: "image", mime: "image/png", fileLength: 2048, fileName: "scan.png" },
    );
    assert.deepEqual(
      extractPdfBuildInputNode({
        documentMessage: { mimetype: "application/octet-stream", fileName: "pic.WEBP", fileLength: 3000 },
      }),
      { kind: "image", mime: "image/webp", fileLength: 3000, fileName: "pic.WEBP" },
    );
    assert.deepEqual(
      extractPdfBuildInputNode({
        documentMessage: { mimetype: "application/pdf", fileName: "bill.pdf", fileLength: 4096 },
      }),
      { kind: "pdf", mime: "application/pdf", fileLength: 4096, fileName: "bill.pdf" },
    );
    assert.deepEqual(
      extractPdfBuildInputNode({
        documentMessage: { mimetype: "application/octet-stream", fileName: "CONTRACT.PDF", fileLength: 5000 },
      }),
      { kind: "pdf", mime: "application/pdf", fileLength: 5000, fileName: "CONTRACT.PDF" },
    );
    assert.deepEqual(
      extractPdfBuildInputNode({
        documentMessage: { mimetype: "image/gif", fileName: "loop.gif", fileLength: 999 },
      }),
      { kind: "gif", fileLength: 999 },
    );
    assert.deepEqual(
      extractPdfBuildInputNode({
        videoMessage: { mimetype: "video/mp4", fileLength: 888, gifPlayback: true },
      }),
      { kind: "gif", fileLength: 888 },
    );
    assert.equal(
      extractPdfBuildInputNode({
        documentMessage: { mimetype: "application/zip", fileName: "archive.zip", fileLength: 1000 },
      }),
      null,
    );
    assert.equal(
      extractPdfBuildInputNode({
        videoMessage: { mimetype: "video/mp4", fileLength: 1000, gifPlayback: false },
      }),
      null,
    );
    assert.equal(
      extractPdfBuildInputNode({
        stickerMessage: { mimetype: "image/webp", fileLength: 500 },
      }),
      null,
    );
    console.log("✅ Index Test 15 passed: extractPdfBuildInputNode image/PDF/GIF checks");
  }

  // 16. withPdfBuildSlot enforces max 1 concurrent build, error release, queue cap 5, & global slot coexistence
  {
    let inFlight = 0;
    let peakInFlight = 0;
    const order = [];
    const seq = await Promise.all(
      [0, 1, 2].map((i) =>
        withPdfBuildSlot(async () => {
          order.push(i);
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
          if (i === 0) throw new Error("pdf-boom");
          return i;
        }).catch((e) => e.message),
      ),
    );
    assert.equal(peakInFlight, 1);
    assert.equal(inFlight, 0);
    assert.deepEqual(order, [0, 1, 2]);
    assert.deepEqual(seq, ["pdf-boom", 1, 2]);

    // Queue cap = 5 (1 active + 5 waiting = 6 accepted, 7th rejected)
    const gate = deferred();
    let capInFlight = 0;
    const accepted = Array.from({ length: 6 }, (_, i) =>
      withPdfBuildSlot(async () => {
        capInFlight += 1;
        await gate.promise;
        capInFlight -= 1;
        return i;
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(capInFlight, 1);
    await assert.rejects(
      () => withPdfBuildSlot(async () => "too-many"),
      (err) => err?.isUserSafe === true && /Bot is busy/i.test(err.message),
    );
    gate.resolve();
    assert.equal((await Promise.all(accepted)).length, 6);

    // Waiting 2nd PDF job does NOT starve global slot (other command runs concurrently on 2nd slot)
    const pdfGate = deferred();
    const otherGate = deferred();
    let globalActive = 0;
    let globalPeak = 0;
    let pdfActive = 0;
    let pdfPeak = 0;
    let otherRanWhilePdfWaiting = false;

    const pdf1 = withPdfBuildSlot(() =>
      withJobSlot(async () => {
        pdfActive += 1;
        globalActive += 1;
        pdfPeak = Math.max(pdfPeak, pdfActive);
        globalPeak = Math.max(globalPeak, globalActive);
        await pdfGate.promise;
        pdfActive -= 1;
        globalActive -= 1;
        return "pdf1";
      }),
    );

    const pdf2 = withPdfBuildSlot(() =>
      withJobSlot(async () => {
        pdfActive += 1;
        globalActive += 1;
        pdfPeak = Math.max(pdfPeak, pdfActive);
        globalPeak = Math.max(globalPeak, globalActive);
        await new Promise((r) => setTimeout(r, 10));
        pdfActive -= 1;
        globalActive -= 1;
        return "pdf2";
      }),
    );

    await new Promise((r) => setTimeout(r, 15));
    const otherJob = withJobSlot(async () => {
      globalActive += 1;
      globalPeak = Math.max(globalPeak, globalActive);
      otherRanWhilePdfWaiting = pdfActive === 1 && globalActive === 2;
      await otherGate.promise;
      globalActive -= 1;
      return "other";
    });

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(otherRanWhilePdfWaiting, true);
    otherGate.resolve();
    pdfGate.resolve();
    assert.deepEqual(await Promise.all([pdf1, pdf2, otherJob]), ["pdf1", "pdf2", "other"]);
    assert.equal(pdfPeak, 1);
    assert.equal(globalPeak, 2);
    console.log("✅ Index Test 16 passed: withPdfBuildSlot max 1, queue cap, & global slot coexistence");
  }

  // 17. extractCompressMediaNode accepts static images, image docs, videos, video docs; flags GIFs; rejects PDFs/stickers
  {
    assert.deepEqual(
      extractCompressMediaNode({
        imageMessage: { mimetype: "image/jpeg", fileLength: 1024, width: 800, height: 600 },
      }),
      { kind: "image", mime: "image/jpeg", fileLength: 1024, width: 800, height: 600, fileName: "" },
    );
    assert.deepEqual(
      extractCompressMediaNode({
        documentMessage: { mimetype: "image/png", fileName: "shot.png", fileLength: 2048 },
      }),
      { kind: "image", mime: "image/png", fileLength: 2048, width: 0, height: 0, fileName: "shot.png" },
    );
    assert.deepEqual(
      extractCompressMediaNode({
        videoMessage: { mimetype: "video/mp4", fileLength: 5000, seconds: 15 },
      }),
      { kind: "video", mime: "video/mp4", fileLength: 5000, seconds: 15, ext: ".mp4", fileName: "" },
    );
    assert.deepEqual(
      extractCompressMediaNode({
        documentMessage: { mimetype: "video/quicktime", fileName: "clip.mov", fileLength: 8000 },
      }),
      { kind: "video", mime: "video/quicktime", fileLength: 8000, seconds: 0, ext: ".mov", fileName: "clip.mov" },
    );
    assert.deepEqual(
      extractCompressMediaNode({
        videoMessage: { mimetype: "video/mp4", fileLength: 999, gifPlayback: true },
      }),
      { kind: "gif", fileLength: 999 },
    );
    assert.deepEqual(
      extractCompressMediaNode({
        documentMessage: { mimetype: "image/gif", fileName: "loop.gif", fileLength: 888 },
      }),
      { kind: "gif", fileLength: 888 },
    );
    assert.equal(
      extractCompressMediaNode({
        documentMessage: { mimetype: "application/pdf", fileName: "doc.pdf", fileLength: 1000 },
      }),
      null,
    );
    assert.equal(
      extractCompressMediaNode({
        stickerMessage: { mimetype: "image/webp", fileLength: 500 },
      }),
      null,
    );
    console.log("✅ Index Test 17 passed: extractCompressMediaNode image/video/GIF checks");
  }

  // 18. View-once quote rejection across dot commands, pending menu superseding, .cdl cancel, & silentErrors ❌ reaction
  {
    const sent = [];
    const errors = [];
    let dlCalled = 0;

    const makeMockCtx = () => ({
      INLINE_LIMIT_MB: 50,
      createBoundedTtlMap,
      checkJobRateLimit: () => ({ limited: false, shouldWarn: false }),
      withJobSlot: async (fn) => fn(),
      withPdfBuildSlot: async (fn) => fn(),
      sendSafe: async (jid, payload) => {
        sent.push({ jid, payload });
        return { key: { id: `sent_${sent.length}` } };
      },
      sendSoundStickerSafe: async () => {},
      replyError: async (msg, err, meta) => {
        errors.push({ msg, err, meta });
        sent.push({ jid: msg.key.remoteJid, payload: { react: { text: "❌", key: msg.key } } });
      },
      formatUserError: (err, prefix, fallback) =>
        err?.isUserSafe && err.message ? `${prefix}: ${err.message}` : fallback,
      formatDuration: () => "",
      safeLogUrl: (u) => String(u || ""),
      downloadMediaCapped: async () => {
        dlCalled += 1;
        return Buffer.from("x");
      },
      downloadMediaToFileCapped: async () => {
        dlCalled += 1;
        return 1;
      },
      getQuotedContext,
      extractAudioMediaNode: (u) =>
        u?.audioMessage ? { mime: "audio/ogg", fileLength: 1000, seconds: 2 } : null,
      extractStickerMediaNode,
      extractPdfDocumentNode: () => null,
      extractClipVideoNode,
      extractResizeImageNode,
      extractPdfBuildInputNode,
      extractCompressMediaNode,
    });

    const ctx = makeMockCtx();
    const dlCmd = createDownloadHandlers(ctx);
    const stCmd = createStickerHandlers(ctx);
    const pdfCmd = createPdfHandlers(ctx);
    const clipCmd = createClipHandlers(ctx);
    const rsCmd = createResizeHandlers(ctx);
    const compCmd = createCompressHandlers(ctx);
    const allHandlers = [dlCmd, stCmd, pdfCmd, clipCmd, rsCmd, compCmd];

    const makeQuotedMsg = (quotedRaw, text = ".csc") => ({
      key: { remoteJid: "628111@s.whatsapp.net", id: `m_${sent.length}_${errors.length}` },
      message: {
        extendedTextMessage: {
          text,
          contextInfo: {
            stanzaId: "q1",
            participant: "628222@s.whatsapp.net",
            quotedMessage: quotedRaw,
          },
        },
      },
    });

    const voWrappedImg = { viewOnceMessageV2: { message: { imageMessage: { mimetype: "image/jpeg", fileLength: 1000 } } } };
    const voDirectImg = { imageMessage: { mimetype: "image/jpeg", fileLength: 1000, viewOnce: true } };
    const voWrappedVid = { viewOnceMessageV2: { message: { videoMessage: { mimetype: "video/mp4", fileLength: 1000, seconds: 5 } } } };
    const voDirectVid = { videoMessage: { mimetype: "video/mp4", fileLength: 1000, seconds: 5, viewOnce: true } };

    for (const [label, fn] of [
      [".csc wrapped", () => stCmd.handleSticker(makeQuotedMsg(voWrappedImg), makeQuotedMsg(voWrappedImg).message, [])],
      [".csc direct", () => stCmd.handleSticker(makeQuotedMsg(voDirectImg), makeQuotedMsg(voDirectImg).message, [])],
      [".cscs wrapped", () => stCmd.handleSoundSticker(makeQuotedMsg(voWrappedVid), makeQuotedMsg(voWrappedVid).message, "k1", [])],
      [".crs wrapped", () => rsCmd.handleResize(makeQuotedMsg(voWrappedImg), makeQuotedMsg(voWrappedImg).message, "k1", [])],
      [".ccomp direct", () => compCmd.handleCompress(makeQuotedMsg(voDirectImg), makeQuotedMsg(voDirectImg).message, "k1", [])],
      [".cpdf wrapped", () => pdfCmd.handlePdfBuild(makeQuotedMsg(voWrappedImg), makeQuotedMsg(voWrappedImg).message, "k1", "u1", [])],
      [".cclip direct", () => clipCmd.handleClip(makeQuotedMsg(voDirectVid), makeQuotedMsg(voDirectVid).message, "k1", ["0:00-0:02"])],
    ]) {
      const before = errors.length;
      fn();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(errors.length, before + 1, `${label} should reject view-once quote`);
      assert.match(errors.at(-1).err.message, /View-once media cannot be extracted/i, label);
    }
    assert.equal(dlCalled, 0, "View-once quote must never download media");

    // Cross-command superseding: .cdl -> .crs clears pending .cdl, .cscs -> .cpdf clears pending .cscs
    const menuKey = "628111@s.whatsapp.net_628111@s.whatsapp.net";
    const imgMsg = {
      key: { remoteJid: "628111@s.whatsapp.net", id: "img_rs" },
      message: { imageMessage: { mimetype: "image/jpeg", fileLength: 1000, width: 100, height: 100 } },
    };
    clearOtherPendingMenus(menuKey, dlCmd, allHandlers);
    dlCmd.handleCdl(
      { key: { remoteJid: "628111@s.whatsapp.net", id: "cdl_1" } },
      menuKey,
      [".cdl", "http://127.0.0.1:1/bad"],
    );
    await new Promise((r) => setTimeout(r, 10));
    clearOtherPendingMenus(menuKey, rsCmd, allHandlers);
    assert.equal(
      dlCmd.handlePending({
        msg: { key: { remoteJid: "628111@s.whatsapp.net", id: "r1" } },
        menuKey,
        choice: "1",
      }),
      false,
    );

    // .cscs -> .cpdf superseding
    stCmd.handleSoundSticker(imgMsg, imgMsg.message, menuKey, []);
    await new Promise((r) => setTimeout(r, 15));
    clearOtherPendingMenus(menuKey, pdfCmd, allHandlers);
    assert.equal(
      stCmd.handlePending({
        msg: { key: { remoteJid: "628111@s.whatsapp.net", id: "r2" } },
        content: { audioMessage: { mimetype: "audio/ogg", fileLength: 500 } },
        remoteJid: "628111@s.whatsapp.net",
        menuKey,
        trimmed: "",
        choice: "",
      }),
      false,
    );

    // .cdl cancel/batal via handlePending (trigger a menu with a stubbed download/probe would need network,
    // so verify clearPending works cleanly across all 6 handlers)
    for (const h of allHandlers) {
      assert.equal(typeof h.clearPending, "function");
      h.clearPending(menuKey);
    }

    // silentErrors reacts with ❌ on AI tool failures (test download, sticker, sound sticker, text sticker, clip, resize, compress)
    const testToolFail = async (label, runFn) => {
      sent.length = 0;
      const res = await runFn();
      assert.equal(res.ok, false, `${label} should return ok:false`);
      assert.ok(
        sent.some((s) => s.payload?.react?.text === "❌"),
        `${label} should react with ❌`,
      );
      assert.ok(
        sent.every((s) => !s.payload?.text),
        `${label} should not send a chat error bubble when silentErrors=true`,
      );
    };

    const failMsg = { key: { remoteJid: "628111@s.whatsapp.net", id: "ai_fail" } };
    await testToolFail("runToolDownload", () =>
      dlCmd.runToolDownload(failMsg, { url: "http://127.0.0.1:1/nope.mp4", audioOnly: false }),
    );
    await testToolFail("runToolSticker", () =>
      stCmd.runToolSticker(failMsg, {
        targetMsg: null,
        mediaInfo: { fileLength: 99 * 1024 * 1024 },
        url: null,
      }),
    );
    await testToolFail("runToolSoundSticker", () =>
      stCmd.runToolSoundSticker(failMsg, {}),
    );
    await testToolFail("runToolTextSticker", () =>
      stCmd.runToolTextSticker(failMsg, { text: "😭😭😭" }),
    );
    await testToolFail("runToolClip", () =>
      clipCmd.runToolClip(failMsg, {
        url: "http://127.0.0.1:1/nope.mp4",
        parsedRange: { startSec: 0, endSec: 2, durationSec: null, hasRange: true },
      }),
    );
    await testToolFail("runToolResize", () =>
      rsCmd.runToolResize(failMsg, {
        targetMsg: failMsg,
        mediaInfo: { kind: "image", mime: "image/jpeg", fileLength: 99 * 1024 * 1024 },
        percent: 50,
      }),
    );
    await testToolFail("runToolCompress", () =>
      compCmd.runToolCompress(failMsg, {
        targetMsg: failMsg,
        mediaInfo: { kind: "image", mime: "image/jpeg", fileLength: 99 * 1024 * 1024 },
        targetBytes: 100 * 1024,
      }),
    );

    console.log("✅ Index Test 18 passed: view-once quotes blocked, menu superseding, & silentErrors ❌ reactions");
  }

  // 19. .cmp3 routing, input guards, local MP3 extraction, & unchanged .c / .cdl routing
  {
    const jid = "628111@s.whatsapp.net";
    const sent = [];
    const errors = [];
    let downloads = [];
    let sourcePath = null;
    let sentAudio = null;
    const cmd = createDownloadHandlers({
      INLINE_LIMIT_MB: 50,
      createBoundedTtlMap,
      withJobSlot: async (fn) => fn(),
      sendSafe: async (_jid, payload) => {
        if (payload.audio) {
          sentAudio = { ...payload, codecs: await probeCodecs(payload.audio.url) };
        }
        sent.push(payload);
      },
      replyError: async (_msg, err, meta) => errors.push({ err, meta }),
      formatDuration: () => "",
      safeLogUrl: (u) => String(u || ""),
      downloadMediaToFileCapped: async (target, dest) => {
        downloads.push(target);
        if (!sourcePath) throw new Error("stub download");
        fs.copyFileSync(sourcePath, dest);
      },
      getQuotedContext,
      extractClipVideoNode,
    });
    const key = { remoteJid: jid, id: "cmp3_1" };
    const reset = () => {
      sent.length = 0;
      errors.length = 0;
      downloads = [];
      sentAudio = null;
    };
    const runCmp3 = async (content, text = ".cmp3") => {
      reset();
      await cmd.handleCmp3({ key, message: content }, content, text.split(" "));
    };
    const quote = (quotedMessage) => ({
      extendedTextMessage: {
        text: ".cmp3",
        contextInfo: { stanzaId: "q1", participant: "628222@s.whatsapp.net", quotedMessage },
      },
    });
    const video = (extra = {}) => ({
      videoMessage: { mimetype: "video/mp4", fileLength: 1000, seconds: 2, ...extra },
    });
    const cmp3Dirs = () => fs.readdirSync(TEMP_ROOT).filter((d) => d.startsWith("cmp3_"));

    // No input, non-link text, and a quoted image all show usage
    for (const [content, text] of [
      [{ conversation: ".cmp3" }, ".cmp3"],
      [{ conversation: ".cmp3 hello" }, ".cmp3 hello"],
      [quote({ imageMessage: { mimetype: "image/jpeg", fileLength: 1000 } }), ".cmp3"],
    ]) {
      await runCmp3(content, text);
      assert.match(sent[0].text, /^Usage: `\.cmp3 <url>`/);
      assert.equal(errors.length + downloads.length, 0);
    }

    // Guards reject before any download
    for (const [content, pattern] of [
      [video({ gifPlayback: true }), /GIFs have no audio/],
      [quote(video({ gifPlayback: true })), /GIFs have no audio/],
      [quote(video({ viewOnce: true })), /View-once media cannot be extracted/],
      [quote({ viewOnceMessageV2: { message: video() } }), /View-once media cannot be extracted/],
      [quote(video({ fileLength: 51 * 1024 * 1024 })), /over the 50 MB limit/],
    ]) {
      await runCmp3(content);
      assert.match(errors[0].err.message, pattern);
      assert.equal(errors[0].err.isUserSafe, true);
      assert.equal(downloads.length, 0);
    }

    // An attached video wins over a link, and a failed download leaves no temp files
    await runCmp3(video({ caption: ".cmp3 http://127.0.0.1:1/a" }), ".cmp3 http://127.0.0.1:1/a");
    assert.equal(downloads.length, 1);
    assert.equal(errors[0].meta.logLabel, "Command .cmp3 failed");
    assert.deepEqual(cmp3Dirs(), []);

    // Links use the existing MP3 path; .c and every .cdl form keep their routes
    const badUrl = "http://127.0.0.1:1/bad";
    const waitForError = async () => {
      for (let i = 0; i < 100 && errors.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      return errors[0]?.meta.logLabel;
    };
    await runCmp3({ conversation: `.cmp3 ${badUrl}` }, `.cmp3 ${badUrl}`);
    assert.match(await waitForError(), /\.cdl \(mp3\)/);
    for (const [run, label] of [
      [() => cmd.handleC({ key }, [".c", badUrl]), /\.cdl \(mp4\)/],
      [() => cmd.handleCdl({ key }, "k", [".cdl", "mp4", badUrl]), /\.cdl \(mp4\)/],
      [() => cmd.handleCdl({ key }, "k", [".cdl", "mp3", badUrl]), /\.cdl \(mp3\)/],
      [() => cmd.handleCdl({ key }, "k", [".cdl", badUrl]), /\.cdl menu/],
    ]) {
      reset();
      run();
      assert.match(await waitForError(), label);
    }

    const hasFfmpeg = await execFilePromise("ffmpeg", ["-version"]).then(() => true, () => false);
    if (!hasFfmpeg) {
      console.log("⚠️ Index Test 19 MP3 extraction skipped: ffmpeg binary not found on PATH");
    } else {
      await withJobDir("indextest", async (srcDir, cleanupSrc) => {
        try {
          const picture = ["-y", "-f", "lavfi", "-i", "color=c=blue:s=160x120:d=2:r=10"];
          const avPath = path.join(srcDir, "av.mp4");
          const silentPath = path.join(srcDir, "silent.mp4");
          await execFilePromise("ffmpeg", [
            ...picture, "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", avPath,
          ]);
          await execFilePromise("ffmpeg", [
            ...picture, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", silentPath,
          ]);

          // Caption, reply, and video-document reply each produce a real audio-only MP3
          sourcePath = avPath;
          for (const content of [
            video({ caption: ".cmp3" }),
            quote(video()),
            quote({ documentMessage: { mimetype: "video/mp4", fileName: "a.mp4", fileLength: 1000 } }),
          ]) {
            await runCmp3(content);
            assert.equal(errors.length, 0, errors[0]?.err?.message);
            assert.equal(sentAudio.mimetype, "audio/mpeg");
            assert.equal(sentAudio.fileName, "audio.mp3");
            assert.equal(sentAudio.codecs.audio, "mp3");
            assert.equal(sentAudio.codecs.video, null);
            assert.ok(Math.abs(sentAudio.codecs.duration - 2) < 0.3);
            assert.equal(sent.at(-1).react.text, "✅");
            assert.deepEqual(cmp3Dirs(), []);
          }

          sourcePath = silentPath;
          await runCmp3(quote(video()));
          assert.equal(errors[0].err.message, "No audio track found in this video.");
          assert.equal(sentAudio, null);

          sourcePath = path.join(srcDir, "playlist.mp4");
          fs.writeFileSync(sourcePath, "#EXTM3U\nhttp://127.0.0.1/x");
          await runCmp3(quote(video()));
          assert.match(errors[0].err.message, /Unsupported or unsafe media file/);
          assert.deepEqual(cmp3Dirs(), []);
        } finally {
          await cleanupSrc();
        }
      });
    }

    console.log("✅ Index Test 19 passed: .cmp3 routing, guards, MP3 extraction, & unchanged .c/.cdl routes");
  }
}

runTests().catch((err) => {
  console.error("❌ Index test suite failed:", err);
  process.exit(1);
});
