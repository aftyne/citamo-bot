// sticker.js — WhatsApp 512x512 WebP sticker pipeline with size-stepping & EXIF metadata
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import webp from 'node-webpmux';
import {
  assertSafeLocalMediaHeader,
  assertSafePublicUrl,
  downloadVideo,
  FFMPEG_SAFE_INPUT_PROTOCOLS,
  isPinterestUrl,
  resolvePinterestMedia,
  run,
  TEMP_ROOT,
  UNSAFE_FFMPEG_FORMATS,
  userError,
} from './downloader.js';

const MAX_FETCH_BYTES = 15 * 1024 * 1024; // 15 MB download ceiling
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const STATIC_MAX_BYTES = 98 * 1024; // < 100 KB target for static stickers
const ANIMATED_MAX_BYTES = 485 * 1024; // < 500 KB target (with EXIF headroom) for animated stickers
export const MAX_STICKER_CONVERT_BYTES = 2 * 1024 * 1024; // 2 MB max input sticker size for .cimg/.cvid/.cgif
export const MAX_SOUND_STICKER_AUDIO_BYTES = 15 * 1024 * 1024; // 15 MB incoming audio ceiling
const SOUND_STICKER_AUDIO_MAX_BYTES = 900 * 1024; // < ~983 KB / 1 MB WhatsApp sound-sticker audio limit
export const SOUND_STICKER_DEFAULT_DURATION_SEC = 6;
export const SOUND_STICKER_MAX_DURATION_SEC = 10;
const MAX_ANIMATED_FRAMES = 150;
const MAX_OUTPUT_DURATION_SEC = 10;
const MAX_STICKER_INPUT_EDGE = 8192;
const MAX_STICKER_INPUT_PIXELS = 33_554_432; // 32 MP decompression-bomb ceiling
const STICKER_FFPROBE_TIMEOUT_MS = 15_000;
const STICKER_FFMPEG_TIMEOUT_MS = 45_000;
const WA_MEDIA_HOST_REGEX = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.whatsapp\.net$/i;
const WA_DIRECT_PATH_REGEX = /^\/(?!\/)[^\s@\\]+$/;

export const SOUND_STICKER_AUDIO = Symbol('soundStickerAudio');
export const SOUND_STICKER_EMOJI = Symbol('soundStickerEmoji');

/**
 * Validate that a WhatsApp media message's `url` and/or `directPath` point only
 * to an HTTPS `*.whatsapp.net` host (no credentials, non-standard ports, or `@` authority bypasses).
 */
export function assertValidWhatsAppMediaTarget(targetMsg) {
  const msg = targetMsg?.message || targetMsg;
  const media =
    msg?.imageMessage ||
    msg?.videoMessage ||
    msg?.audioMessage ||
    msg?.stickerMessage ||
    msg?.documentMessage;

  if (!media || (!media.url && !media.directPath)) {
    throw userError('Invalid or untrusted WhatsApp media link.');
  }

  if (media.url) {
    let parsed;
    try {
      parsed = new URL(media.url);
    } catch {
      throw userError('Invalid or untrusted WhatsApp media link.');
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      (parsed.port && parsed.port !== '443') ||
      !WA_MEDIA_HOST_REGEX.test(parsed.hostname)
    ) {
      throw userError('Invalid or untrusted WhatsApp media link.');
    }
  }

  if (media.directPath !== undefined && media.directPath !== null && media.directPath !== '') {
    if (
      typeof media.directPath !== 'string' ||
      !WA_DIRECT_PATH_REGEX.test(media.directPath) ||
      media.directPath.includes('..') ||
      /[\x00-\x1f\x7f]/.test(media.directPath)
    ) {
      throw userError('Invalid or untrusted WhatsApp media link.');
    }
  }

  return media;
}

/**
 * Idempotently patch Baileys `proto.Message.encode` so StickerMessages tagged with
 * `[SOUND_STICKER_AUDIO]` serialize inside WhatsApp's field 134 wrapper with nested audio (field 26).
 */
export function installSoundStickerProtoPatch(proto) {
  if (!proto?.Message?.encode || proto.Message.encode._isSoundStickerPatched) return;
  const originalEncode = proto.Message.encode.bind(proto.Message);

  function encodeWithSoundSticker(m, w) {
    const sticker = m?.stickerMessage;
    const audioMsg = sticker?.[SOUND_STICKER_AUDIO];
    if (!audioMsg) {
      return originalEncode(m, w);
    }

    const rest = {};
    for (const key of Object.keys(m)) {
      if (key !== 'stickerMessage') rest[key] = m[key];
    }

    const writer = originalEncode(rest, w);
    // Field 134 (FutureProofMessage wrapper, wire type 2): (134 << 3) | 2 = 1074
    writer.uint32(1074).fork();
    // Field 1 (FutureProofMessage.message, wire type 2): (1 << 3) | 2 = 10
    writer.uint32(10).fork();
    // Field 26 (Message.stickerMessage, wire type 2): (26 << 3) | 2 = 210
    writer.uint32(210).fork();
    proto.Message.StickerMessage.encode(sticker, writer);
    // Field 24 (varint 0): (24 << 3) | 0 = 192
    writer.uint32(192).uint32(0);
    // Field 25 (optional UTF-8 emoji string, wire type 2): (25 << 3) | 2 = 202
    const emoji = sticker[SOUND_STICKER_EMOJI];
    if (typeof emoji === 'string' && emoji.length > 0) {
      writer.uint32(202).string(emoji);
    }
    // Field 26 (nested AudioMessage, wire type 2): (26 << 3) | 2 = 210
    proto.Message.AudioMessage.encode(audioMsg, writer.uint32(210).fork()).ldelim();
    writer.ldelim();
    writer.ldelim();
    writer.ldelim();
    return writer;
  }

  encodeWithSoundSticker._isSoundStickerPatched = true;
  proto.Message.encode = encodeWithSoundSticker;
}

const ALLOWED_IMAGE_MIMES = new Map([
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);

const ALLOWED_AUDIO_MIMES = new Map([
  ['audio/ogg', '.ogg'],
  ['audio/opus', '.ogg'],
  ['audio/mpeg', '.mp3'],
  ['audio/mp3', '.mp3'],
  ['audio/mp4', '.m4a'],
  ['audio/aac', '.aac'],
  ['audio/wav', '.wav'],
  ['audio/x-wav', '.wav'],
  ['audio/flac', '.flac'],
  ['audio/webm', '.webm'],
]);

const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

const VIDEO_PLATFORM_HOSTS = [
  'youtube.com',
  'youtu.be',
  'tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com',
  'instagram.com',
  'facebook.com',
  'fb.watch',
  'twitter.com',
  'x.com',
  'reddit.com',
  'redd.it',
  'vimeo.com',
  'dailymotion.com',
  'twitch.tv',
  'bilibili.com',
  'streamable.com',
];

const FIT_FILTER =
  'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000';
const CROP_FILTER =
  'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba';

/**
 * Inspect whether an input file is animated (GIF, multi-frame WebP, or video).
 */
export async function isAnimatedMedia(filePath, mimeHint = '') {
  const lowerMime = (mimeHint || '').toLowerCase();
  const ext = path.extname(filePath).toLowerCase();

  if (lowerMime === 'image/gif' || lowerMime.startsWith('video/') || ext === '.gif' || ext === '.mp4' || ext === '.webm') {
    return true;
  }

  // Check WebP RIFF header for ANIM / ANMF chunks before invoking ffprobe
  if (lowerMime === 'image/webp' || ext === '.webp') {
    try {
      const fd = await fs.promises.open(filePath, 'r');
      const buf = Buffer.alloc(64);
      const { bytesRead } = await fd.read(buf, 0, 64, 0);
      await fd.close();
      const headerSlice = buf.subarray(0, bytesRead);
      if (headerSlice.includes(Buffer.from('ANIM')) || headerSlice.includes(Buffer.from('ANMF'))) {
        return true;
      }
    } catch {
      // fall through to ffprobe
    }
  }

  try {
    const out = await run(
      'ffprobe',
      [
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        '-v', 'error',
        '-select_streams', 'v:0',
        '-count_frames',
        '-show_entries', 'stream=nb_read_frames,nb_frames:format=duration',
        '-of', 'json',
        filePath,
      ],
      STICKER_FFPROBE_TIMEOUT_MS,
    );
    const parsed = JSON.parse(out);
    const stream = parsed.streams?.[0] || {};
    const frames = Number(stream.nb_read_frames || stream.nb_frames || 1);
    const duration = Number(parsed.format?.duration || 0);
    return frames > 1 || duration > 0.1;
  } catch {
    return false;
  }
}

/**
 * Single-pass safe media probe for sticker inputs: checks playlist/concat headers,
 * rejects unsafe FFmpeg demuxers, enforces 8192px / 32 MP decompression-bomb caps,
 * and returns animation + audio stream metadata.
 */
async function probeStickerMedia(filePath, mimeHint = '', { skipHeaderCheck = false } = {}) {
  if (!skipHeaderCheck) {
    await assertSafeLocalMediaHeader(filePath);
  }

  const lowerMime = (mimeHint || '').split(';')[0].trim().toLowerCase();
  const ext = path.extname(filePath).toLowerCase();
  let hintAnimated =
    lowerMime === 'image/gif' ||
    lowerMime.startsWith('video/') ||
    ext === '.gif' ||
    ext === '.mp4' ||
    ext === '.webm';

  if (!hintAnimated && (lowerMime === 'image/webp' || ext === '.webp')) {
    try {
      const fd = await fs.promises.open(filePath, 'r');
      const buf = Buffer.alloc(64);
      const { bytesRead } = await fd.read(buf, 0, 64, 0);
      await fd.close();
      const headerSlice = buf.subarray(0, bytesRead);
      if (headerSlice.includes(Buffer.from('ANIM')) || headerSlice.includes(Buffer.from('ANMF'))) {
        hintAnimated = true;
      }
    } catch {
      // fall through
    }
  }

  let parsed;
  try {
    const out = await run(
      'ffprobe',
      [
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        '-v', 'error',
        '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,width,height,nb_frames',
        '-of', 'json',
        filePath,
      ],
      STICKER_FFPROBE_TIMEOUT_MS,
    );
    parsed = JSON.parse(out);
  } catch (err) {
    if (err?.isUserSafe) throw err;
    throw userError('Unsupported or unreadable media file.');
  }

  const formatName = String(parsed.format?.format_name || '').toLowerCase();
  const formatTokens = formatName.split(',').map((t) => t.trim()).filter(Boolean);
  if (formatTokens.some((t) => UNSAFE_FFMPEG_FORMATS.has(t))) {
    throw userError('Unsupported or unsafe media file.');
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const width = Number(videoStream?.width || 0);
  const height = Number(videoStream?.height || 0);
  if (!videoStream || width <= 0 || height <= 0) {
    throw userError('Unsupported or unreadable media file.');
  }
  if (
    width > MAX_STICKER_INPUT_EDGE ||
    height > MAX_STICKER_INPUT_EDGE ||
    width * height > MAX_STICKER_INPUT_PIXELS
  ) {
    throw userError('Image is too large (max 8192px or 32 MP).');
  }

  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const dur = Number(parsed.format?.duration || 0);
  const nbFrames = Number(videoStream?.nb_frames || 0);
  const isAnimated =
    hintAnimated ||
    nbFrames > 1 ||
    (Number.isFinite(dur) && dur > 0.1 && !formatTokens.includes('image2') && !formatTokens.includes('png_pipe') && !formatTokens.includes('jpeg_pipe'));

  return {
    formatName,
    width,
    height,
    hasAudio: Boolean(audioStream),
    audioDurationSec: Number.isFinite(dur) && dur > 0 ? dur : 0,
    isAnimated,
  };
}

/**
 * Safely fetch an image/GIF from an http(s) URL with a 15s timeout and 15 MB ceiling.
 * @returns {Promise<{ inputPath: string, isAnimated: boolean }>}
 */
export async function fetchImageFromUrl(
  url,
  jobDir,
  depth = 0,
  { allowLoopbackForTests = false, skipAnimatedProbe = false } = {},
) {
  let currentUrl = url;

  if (isPinterestUrl(currentUrl) && !/\.(jpe?g|png|webp|gif)(\?|$)/i.test(currentUrl)) {
    const pinMeta = await resolvePinterestMedia(currentUrl);
    if (pinMeta?.kind === 'video') {
      const vidMedia = await downloadVideo(pinMeta.canonicalUrl || currentUrl);
      try {
        const srcVid = vidMedia.filePath || vidMedia.slides?.[0];
        if (!srcVid) {
          throw userError('Could not extract video from that Pinterest Pin.');
        }
        const inputPath = path.join(jobDir, `source${path.extname(srcVid) || '.mp4'}`);
        await fs.promises.copyFile(srcVid, inputPath);
        const isAnimated = skipAnimatedProbe ? false : await isAnimatedMedia(inputPath, 'video/mp4');
        return { inputPath, isAnimated, contentType: 'video/mp4' };
      } finally {
        await vidMedia.cleanup?.();
      }
    }
    if (pinMeta?.images?.length > 0) {
      currentUrl = pinMeta.images[0];
    }
  }

  let parsed;
  let res;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    parsed = await assertSafePublicUrl(currentUrl, { allowLoopbackForTests });
    res = await fetch(currentUrl, {
      redirect: 'manual',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      },
    });

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      res.body?.cancel?.().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) {
        throw userError('Too many or invalid redirects.');
      }
      currentUrl = new URL(location, parsed).toString();
      continue;
    }
    break;
  }

  if (!res.ok) {
    res.body?.cancel?.().catch(() => {});
    throw new Error(`Failed to fetch image URL (HTTP ${res.status})`);
  }

  const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const urlExt = path.extname(parsed.pathname).toLowerCase();

  const extFromMime = ALLOWED_IMAGE_MIMES.get(contentType);
  const hasValidExt = ALLOWED_IMAGE_EXTS.has(urlExt);

  if (!extFromMime && !hasValidExt) {
    res.body?.cancel?.().catch(() => {});
    if (contentType === 'text/html') {
      const bareHost = parsed.hostname.replace(/^www\./i, '').replace(/\.+$/, '').toLowerCase();
      if (VIDEO_PLATFORM_HOSTS.some((h) => bareHost === h || bareHost.endsWith(`.${h}`))) {
        throw userError(
          'That link is a video page, not an image. Use `.cscs <url>` for a sound sticker, or send the media directly.',
        );
      }
      const pageMeta = await resolvePinterestMedia(currentUrl);
      if (pageMeta?.kind === 'video') {
        const vidMedia = await downloadVideo(pageMeta.canonicalUrl || currentUrl);
        try {
          const srcVid = vidMedia.filePath || vidMedia.slides?.[0];
          if (!srcVid) {
            throw userError('Could not extract video from that page.');
          }
          const inputPath = path.join(jobDir, `source${path.extname(srcVid) || '.mp4'}`);
          await fs.promises.copyFile(srcVid, inputPath);
          const isAnimated = skipAnimatedProbe ? false : await isAnimatedMedia(inputPath, 'video/mp4');
          return { inputPath, isAnimated, contentType: 'video/mp4' };
        } finally {
          await vidMedia.cleanup?.();
        }
      }
      if (depth < 1 && pageMeta?.images?.length > 0 && pageMeta.images[0] !== currentUrl) {
        return fetchImageFromUrl(pageMeta.images[0], jobDir, depth + 1, {
          allowLoopbackForTests,
          skipAnimatedProbe,
        });
      }
    }
    throw userError('Link is not a supported image (JPEG, PNG, WebP, or GIF).');
  }

  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > MAX_FETCH_BYTES) {
    res.body?.cancel?.().catch(() => {});
    throw userError('Image is over the 15 MB limit.');
  }

  if (!res.body) {
    throw userError('Image link returned an empty file.');
  }

  const finalExt = extFromMime || (urlExt === '.jpeg' ? '.jpg' : urlExt) || '.img';
  const inputPath = path.join(jobDir, `source${finalExt}`);
  const writer = fs.createWriteStream(inputPath);
  let totalBytes = 0;

  try {
    for await (const chunk of res.body) {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_FETCH_BYTES) {
        throw userError('Image is over the 15 MB limit.');
      }
      if (!writer.write(chunk)) {
        await new Promise((resolve, reject) => {
          writer.once('drain', resolve);
          writer.once('error', reject);
        });
      }
    }
    await new Promise((resolve, reject) => {
      writer.end(resolve);
      writer.once('error', reject);
    });
  } catch (err) {
    res.body?.cancel?.().catch(() => {});
    writer.destroy();
    throw err;
  }

  const isAnimated = skipAnimatedProbe ? false : await isAnimatedMedia(inputPath, contentType);
  return { inputPath, isAnimated, contentType };
}

function buildAnimatedFilter(innerSize, crop, fps) {
  if (innerSize === 512) {
    return `${crop ? CROP_FILTER : FIT_FILTER},fps=${fps}`;
  }
  return crop
    ? `scale=${innerSize}:${innerSize}:force_original_aspect_ratio=increase,crop=${innerSize}:${innerSize},scale=512:512,format=rgba,fps=${fps}`
    : `scale=${innerSize}:${innerSize}:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,fps=${fps}`;
}

/**
 * Convert an image or short clip into a 512x512 WhatsApp WebP sticker,
 * stepping down encoding quality to respect <100 KB (static) or <500 KB (animated).
 */
export async function convertToStickerWebp(
  inputPath,
  outputPath,
  { isAnimated = false, crop = false, maxDurationSec = 6 } = {},
) {
  const baseFilter = crop ? CROP_FILTER : FIT_FILTER;

  if (!isAnimated) {
    const qualities = [80, 55, 35, 15];
    for (const q of qualities) {
      await run(
        'ffmpeg',
        [
          '-y',
          ...FFMPEG_SAFE_INPUT_PROTOCOLS,
          '-i', inputPath,
          '-vf', baseFilter,
          '-vframes', '1',
          '-c:v', 'libwebp',
          '-lossless', '0',
          '-compression_level', '6',
          '-q:v', String(q),
          '-map_metadata', '-1',
          '-an',
          outputPath,
        ],
        STICKER_FFMPEG_TIMEOUT_MS,
      );
      const { size } = await fs.promises.stat(outputPath);
      if (size <= STATIC_MAX_BYTES) {
        return outputPath;
      }
    }
    return outputPath;
  }

  // Animated pipeline (< 500 KB ceiling); preserve 512px@15fps for <=6s, step down for 7-10s
  const passes =
    maxDurationSec <= 6
      ? [
          ...[65, 45, 25, 12].map((q) => ({ duration: maxDurationSec, innerSize: 512, fps: 15, compressionLevel: 4, quality: q })),
          { duration: Math.min(maxDurationSec, 5), innerSize: 384, fps: 10, compressionLevel: 6, quality: 10 },
        ]
      : [
          ...[55, 35, 18].map((q) => ({ duration: maxDurationSec, innerSize: 512, fps: 12, compressionLevel: 4, quality: q })),
          ...[25, 12].map((q) => ({ duration: maxDurationSec, innerSize: 384, fps: 10, compressionLevel: 5, quality: q })),
          { duration: maxDurationSec, innerSize: 320, fps: 8, compressionLevel: 6, quality: 10 },
          // Fallback to shorter WebP loop if dense 7-10s footage still exceeds 485 KB
          { duration: 6, innerSize: 384, fps: 10, compressionLevel: 6, quality: 12 },
          { duration: 5, innerSize: 384, fps: 10, compressionLevel: 6, quality: 10 },
        ];

  for (const pass of passes) {
    await run(
      'ffmpeg',
      [
        '-y',
        '-t', String(pass.duration),
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        '-i', inputPath,
        '-vf', buildAnimatedFilter(pass.innerSize, crop, pass.fps),
        '-loop', '0',
        '-c:v', 'libwebp',
        '-lossless', '0',
        '-compression_level', String(pass.compressionLevel),
        '-q:v', String(pass.quality),
        '-preset', 'default',
        '-map_metadata', '-1',
        '-an',
        outputPath,
      ],
      STICKER_FFMPEG_TIMEOUT_MS,
    );
    const { size } = await fs.promises.stat(outputPath);
    if (size <= ANIMATED_MAX_BYTES) {
      return outputPath;
    }
  }
  return outputPath;
}

async function applyStickerExifAndDuration(
  webpBuffer,
  {
    packId = 'citamo-bot-pack',
    packName = 'Citamo Bot',
    author = 'citamo-bot',
    emojis = ['✨'],
  } = {},
) {
  const jsonPayload = Buffer.from(
    JSON.stringify({
      'sticker-pack-id': packId,
      'sticker-pack-name': packName,
      'sticker-pack-publisher': author,
      emojis,
    }),
    'utf-8',
  );

  // Standard 22-byte little-endian TIFF header used by WhatsApp for sticker EXIF
  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  exifAttr.writeUInt32LE(jsonPayload.length, 14);

  const exifBuffer = Buffer.concat([exifAttr, jsonPayload]);
  const img = new webp.Image();
  await img.load(webpBuffer);

  let animDurationSec = null;
  if (img.hasAnim && img.anim?.frames?.length) {
    const totalMs = img.anim.frames.reduce(
      (sum, f) => sum + Math.min(1000, Math.max(20, Number(f.delay) || 66)),
      0,
    );
    if (totalMs > 0) animDurationSec = totalMs / 1000;
  }

  img.exif = exifBuffer;
  return {
    buffer: await img.save(null),
    animDurationSec,
  };
}

/**
 * Inject WhatsApp Sticker Pack EXIF metadata into a WebP buffer via node-webpmux.
 */
export async function addStickerExif(webpBuffer, options = {}) {
  const { buffer } = await applyStickerExifAndDuration(webpBuffer, options);
  return buffer;
}

/**
 * Full sticker job pipeline with guaranteed `./temp/sticker_<jobId>/` cleanup.
 * Accepts either `{ buffer, mime, ext, isAnimated, crop }` or `{ url, crop }`.
 * @returns {Promise<Buffer>} Final WebP sticker buffer with WhatsApp EXIF
 */
export async function createSticker({
  buffer = null,
  mime = '',
  ext = '',
  isAnimated = null,
  url = null,
  crop = false,
  packName = 'Citamo Bot',
  author = 'citamo-bot',
} = {}) {
  const jobDir = path.join(TEMP_ROOT, `sticker_${crypto.randomUUID()}`);
  fs.mkdirSync(jobDir, { recursive: true });

  try {
    let inputPath;
    let animated = isAnimated === true;

    if (buffer) {
      const normMime = (mime || '').split(';')[0].trim().toLowerCase();
      const safeExt = ext || ALLOWED_IMAGE_MIMES.get(normMime) || (normMime.startsWith('video/') ? '.mp4' : '.bin');
      inputPath = path.join(jobDir, `input${safeExt}`);
      await fs.promises.writeFile(inputPath, buffer);
      const probe = await probeStickerMedia(inputPath, normMime);
      if (!animated) animated = probe.isAnimated;
    } else if (url) {
      const fetched = await fetchImageFromUrl(url, jobDir, 0, { skipAnimatedProbe: true });
      inputPath = fetched.inputPath;
      const probe = await probeStickerMedia(inputPath, fetched.contentType);
      animated = fetched.isAnimated || probe.isAnimated;
    } else {
      throw userError('Send an image, GIF, or image link.');
    }

    const outputPath = path.join(jobDir, 'sticker.webp');
    await convertToStickerWebp(inputPath, outputPath, { isAnimated: animated, crop });

    const rawWebp = await fs.promises.readFile(outputPath);
    const finalBuffer = await addStickerExif(rawWebp, { packName, author });
    const maxBytes = (animated ? 500 : 100) * 1024;
    if (finalBuffer.length > maxBytes) {
      throw userError('Sticker is too large for WhatsApp (max 100 KB static, 500 KB animated). Try a shorter clip.');
    }
    return finalBuffer;
  } finally {
    await fs.promises.rm(jobDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

/**
 * Convert a WhatsApp WebP sticker buffer into a static PNG ('img'), H.264 MP4 ('vid'),
 * or looping MP4 GIF ('gif') using node-webpmux to unpack ANIM/ANMF chunks safely.
 * @param {Buffer} stickerBuffer
 * @param {'img' | 'vid' | 'gif'} targetFormat
 * @returns {Promise<{ filePath: string, mimetype: string, isGifPlayback: boolean, cleanup: () => Promise<void> }>}
 */
export async function convertStickerToMedia(stickerBuffer, targetFormat) {
  if (!Buffer.isBuffer(stickerBuffer) || stickerBuffer.length === 0) {
    throw userError('Could not read that sticker.');
  }
  if (stickerBuffer.length > MAX_STICKER_CONVERT_BYTES) {
    throw userError('Sticker is over the 2 MB conversion limit.');
  }
  if (targetFormat !== 'img' && targetFormat !== 'vid' && targetFormat !== 'gif') {
    throw userError(`Unsupported target format: ${targetFormat}`);
  }

  const jobDir = path.join(TEMP_ROOT, `st2media_${crypto.randomUUID()}`);
  fs.mkdirSync(jobDir, { recursive: true });
  const cleanup = () =>
    fs.promises.rm(jobDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});

  try {
    const img = new webp.Image();
    await img.load(stickerBuffer);

    if (img.width > 2048 || img.height > 2048) {
      throw userError('Sticker is too large (max 2048x2048).');
    }

    if (targetFormat === 'img') {
      const singleFrameWebp = path.join(jobDir, 'frame_000.webp');
      if (img.hasAnim && img.anim?.frames?.length > 0) {
        await img._demuxFrame(singleFrameWebp, img.anim.frames[0]);
      } else {
        await fs.promises.writeFile(singleFrameWebp, stickerBuffer);
      }

      const outputPng = path.join(jobDir, 'output.png');
      await run(
        'ffmpeg',
        [
          '-y',
          ...FFMPEG_SAFE_INPUT_PROTOCOLS,
          '-i', singleFrameWebp,
          '-frames:v', '1',
          '-vf', "scale='min(1024,iw)':'min(1024,ih)':force_original_aspect_ratio=decrease",
          outputPng,
        ],
        STICKER_FFMPEG_TIMEOUT_MS,
      );

      return {
        filePath: outputPng,
        mimetype: 'image/png',
        isGifPlayback: false,
        cleanup,
      };
    }

    if (!img.hasAnim || !img.anim?.frames?.length) {
      throw userError('Static sticker. Use `.cimg` to save it as a PNG.');
    }

    const rawFrames = img.anim.frames.slice(0, MAX_ANIMATED_FRAMES);
    const extracted = [];
    let cycleDuration = 0;

    for (let i = 0; i < rawFrames.length; i++) {
      if (cycleDuration >= MAX_OUTPUT_DURATION_SEC && extracted.length > 0) break;
      const frame = rawFrames[i];
      if (Number(frame.width || 0) > 2048 || Number(frame.height || 0) > 2048) {
        throw userError('Sticker is too large (max 2048x2048).');
      }
      const delayMs = Math.min(1000, Math.max(20, Number(frame.delay) || 66));
      const delaySec = Number((delayMs / 1000).toFixed(3));
      const baseName = `frame_${String(i).padStart(3, '0')}`;
      const webpFile = `${baseName}.webp`;
      await img._demuxFrame(path.join(jobDir, webpFile), frame);
      extracted.push({ baseName, webpFile, delaySec });
      cycleDuration += delaySec;
    }

    if (extracted.length === 0) {
      throw userError('Could not read frames from that animated sticker.');
    }

    const loops =
      cycleDuration > 0 && cycleDuration < 3
        ? Math.min(3, Math.max(2, Math.ceil(3 / cycleDuration)))
        : 1;

    const buildConcatManifest = (ext) => {
      const lines = ['ffconcat version 1.0'];
      let totalDur = 0;
      let lastFile = `${extracted[0].baseName}.${ext}`;
      for (let l = 0; l < loops; l++) {
        for (const item of extracted) {
          if (totalDur >= MAX_OUTPUT_DURATION_SEC && lines.length > 1) break;
          lastFile = `${item.baseName}.${ext}`;
          lines.push(`file '${lastFile}'`);
          lines.push(`duration ${item.delaySec}`);
          totalDur += item.delaySec;
        }
      }
      lines.push(`file '${lastFile}'`);
      return `${lines.join('\n')}\n`;
    };

    const framesTxtPath = path.join(jobDir, 'frames.txt');
    const outputMp4 = path.join(jobDir, 'output.mp4');
    const encodeArgs = [
      '-y',
      ...FFMPEG_SAFE_INPUT_PROTOCOLS,
      '-f', 'concat',
      '-safe', '0',
      '-i', framesTxtPath,
      '-t', String(MAX_OUTPUT_DURATION_SEC),
      '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p',
      '-r', '30',
      '-c:v', 'libx264',
      '-profile:v', 'high',
      '-level:v', '4.1',
      '-preset', 'fast',
      '-crf', '20',
      '-an',
      '-movflags', '+faststart',
      outputMp4,
    ];

    await fs.promises.writeFile(framesTxtPath, buildConcatManifest('webp'));
    try {
      await run('ffmpeg', encodeArgs, STICKER_FFMPEG_TIMEOUT_MS);
    } catch {
      // Fallback: decode single-frame WebPs to PNG if mixed VP8/VP8L chunks fail in concat demuxer
      let frameCursor = 0;
      const frameWorker = async () => {
        while (frameCursor < extracted.length) {
          const item = extracted[frameCursor++];
          await run(
            'ffmpeg',
            [
              '-y',
              ...FFMPEG_SAFE_INPUT_PROTOCOLS,
              '-i', path.join(jobDir, item.webpFile),
              '-frames:v', '1',
              path.join(jobDir, `${item.baseName}.png`),
            ],
            STICKER_FFMPEG_TIMEOUT_MS,
          );
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, extracted.length) }, () => frameWorker()));
      await fs.promises.writeFile(framesTxtPath, buildConcatManifest('png'));
      await run('ffmpeg', encodeArgs, STICKER_FFMPEG_TIMEOUT_MS);
    }

    return {
      filePath: outputMp4,
      mimetype: 'video/mp4',
      isGifPlayback: targetFormat === 'gif',
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Probe whether a media file contains an audio stream and its duration in seconds.
 * @returns {Promise<{ hasAudio: boolean, durationSec: number }>}
 */
export async function probeAudioStream(filePath, { skipHeaderCheck = false } = {}) {
  if (!skipHeaderCheck) {
    await assertSafeLocalMediaHeader(filePath);
  }
  try {
    const out = await run(
      'ffprobe',
      [
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        '-v', 'error',
        '-show_entries', 'format=format_name,duration,start_time:stream=codec_type,codec_name,sample_rate,channels:stream_tags',
        '-of', 'json',
        filePath,
      ],
      STICKER_FFPROBE_TIMEOUT_MS,
    );
    const parsed = JSON.parse(out);
    const formatTokens = String(parsed.format?.format_name || '')
      .toLowerCase()
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (formatTokens.some((t) => UNSAFE_FFMPEG_FORMATS.has(t))) {
      throw userError('Unsupported or unsafe media file.');
    }
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const hasAudio = Boolean(audioStream);
    const dur = Number(parsed.format?.duration ?? 0);
    const startTimeRaw = Number(parsed.format?.start_time);
    return {
      hasAudio,
      durationSec: Number.isFinite(dur) && dur > 0 ? dur : 0,
      startTime: Number.isFinite(startTimeRaw) ? startTimeRaw : null,
      codec: audioStream?.codec_name ?? null,
      sampleRate: audioStream?.sample_rate ? Number(audioStream.sample_rate) : null,
      channels: audioStream?.channels ? Number(audioStream.channels) : null,
      tagKeys: Object.keys(audioStream?.tags || {}),
    };
  } catch (err) {
    if (err?.isUserSafe) throw err;
    return {
      hasAudio: false,
      durationSec: 0,
      startTime: null,
      codec: null,
      sampleRate: null,
      channels: null,
      tagKeys: [],
    };
  }
}

/**
 * Parse `.cscs` order-independent arguments: optional `crop`, optional duration (`1`-`10` / `1s`-`10s`), and URL.
 */
export function parseSoundStickerArgs(tokens = []) {
  let crop = false;
  let url = null;
  let durationSec = SOUND_STICKER_DEFAULT_DURATION_SEC;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === 'crop') {
      crop = true;
    } else if (!url && /^https?:\/\//i.test(token)) {
      url = token;
    } else if (/^-?\d+(?:\.\d+)?s?$/i.test(token)) {
      if (!/^\d+s?$/i.test(token)) {
        throw userError('Sound sticker duration must be 1 to 10 seconds (for example `.cscs 10s`).');
      }
      const n = Number.parseInt(token, 10);
      if (n < 1 || n > SOUND_STICKER_MAX_DURATION_SEC) {
        throw userError('Sound sticker duration must be 1 to 10 seconds (for example `.cscs 10s`).');
      }
      durationSec = n;
    }
  }

  return { crop, url, durationSec };
}

/**
 * Transcode an audio or video source's first audio stream into WhatsApp-compatible
 * Ogg/Opus (`audio/ogg; codecs=opus`) capped under `SOUND_STICKER_AUDIO_MAX_BYTES`.
 */
export async function convertToSoundStickerAudio(
  inputPath,
  outputPath,
  { maxDurationSec = SOUND_STICKER_DEFAULT_DURATION_SEC, skipProbe = false } = {},
) {
  if (!skipProbe) {
    const probe = await probeAudioStream(inputPath);
    if (!probe.hasAudio) {
      const err = userError('This media has no audio track.');
      err.code = 'NO_AUDIO';
      throw err;
    }
  }

  const bitrates = ['48k', '32k', '24k', '16k'];
  for (const bitrate of bitrates) {
    await run(
      'ffmpeg',
      [
        '-y',
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        '-i', inputPath,
        '-t', String(maxDurationSec),
        '-vn',
        '-sn',
        '-dn',
        '-map', '0:a:0',
        '-map_metadata', '-1',
        '-map_metadata:s:a', '-1',
        '-map_chapters', '-1',
        '-af', 'aresample=async=1:first_pts=0,asetpts=N/SR/TB',
        '-c:a', 'libopus',
        '-ar', '48000',
        '-ac', '1',
        '-b:a', bitrate,
        '-application', 'audio',
        '-f', 'ogg',
        outputPath,
      ],
      STICKER_FFMPEG_TIMEOUT_MS,
    );

    const { size } = await fs.promises.stat(outputPath);
    if (size > 0 && size <= SOUND_STICKER_AUDIO_MAX_BYTES) {
      const outProbe = await probeAudioStream(outputPath);
      const seconds = Math.max(
        1,
        Math.min(Math.ceil(maxDurationSec), Math.round(outProbe.durationSec || 1)),
      );
      return {
        outputPath,
        seconds,
        debugMeta: {
          bitrate,
          sizeBytes: size,
          durationSec: Number(outProbe.durationSec.toFixed(3)),
          startTime: outProbe.startTime,
          codec: outProbe.codec,
          sampleRate: outProbe.sampleRate,
          channels: outProbe.channels,
          tagKeys: outProbe.tagKeys,
        },
      };
    }
  }

  throw userError('Audio is too large for a sound sticker. Try a shorter clip.');
}

/**
 * Build a WhatsApp Sound Sticker pair (512x512 WebP with EXIF + Ogg/Opus audio).
 * Validates media headers, demuxers, pixel dimensions, and audio presence upfront,
 * then encodes visual and audio in parallel when they come from separate sources.
 * @returns {Promise<{ stickerBuffer: Buffer, audioBuffer: Buffer, audioSeconds: number, isAnimated: boolean }>}
 */
export async function createSoundSticker({
  visualBuffer = null,
  visualMime = '',
  visualExt = '',
  visualIsAnimated = null,
  visualPath = null,
  visualUrl = null,
  audioBuffer = null,
  audioMime = '',
  audioExt = '',
  audioPath = null,
  sameVideoSource = false,
  crop = false,
  maxDurationSec = SOUND_STICKER_DEFAULT_DURATION_SEC,
  packName = 'Citamo Bot',
  author = 'citamo-bot',
} = {}) {
  if (
    !Number.isInteger(maxDurationSec) ||
    maxDurationSec < 1 ||
    maxDurationSec > SOUND_STICKER_MAX_DURATION_SEC
  ) {
    throw userError('Sound sticker duration must be 1 to 10 seconds (for example `.cscs 10s`).');
  }

  const jobDir = path.join(TEMP_ROOT, `soundsticker_${crypto.randomUUID()}`);
  fs.mkdirSync(jobDir, { recursive: true });

  try {
    let resolvedVisualPath;
    let animated = visualIsAnimated === true;
    let resolvedVisualMime = (visualMime || '').split(';')[0].trim().toLowerCase();

    if (visualPath) {
      resolvedVisualPath = visualPath;
    } else if (visualBuffer) {
      const safeExt =
        visualExt ||
        ALLOWED_IMAGE_MIMES.get(resolvedVisualMime) ||
        (resolvedVisualMime.startsWith('video/') ? '.mp4' : '.bin');
      resolvedVisualPath = path.join(jobDir, `visual${safeExt}`);
      await fs.promises.writeFile(resolvedVisualPath, visualBuffer);
    } else if (visualUrl) {
      const fetched = await fetchImageFromUrl(visualUrl, jobDir, 0, { skipAnimatedProbe: true });
      resolvedVisualPath = fetched.inputPath;
      if (fetched.contentType) resolvedVisualMime = fetched.contentType;
      if (fetched.isAnimated) animated = true;
    } else {
      throw userError('Send an image, GIF, or video for the sticker.');
    }

    let resolvedAudioPath;
    if (sameVideoSource) {
      resolvedAudioPath = resolvedVisualPath;
    } else if (audioPath) {
      resolvedAudioPath = audioPath;
    } else if (audioBuffer) {
      const normAudioMime = (audioMime || '').split(';')[0].trim().toLowerCase();
      const safeAudioExt =
        audioExt ||
        ALLOWED_AUDIO_MIMES.get(normAudioMime) ||
        (normAudioMime.startsWith('video/') ? '.mp4' : '.bin');
      resolvedAudioPath = path.join(jobDir, `audio${safeAudioExt}`);
      await fs.promises.writeFile(resolvedAudioPath, audioBuffer);
    } else {
      throw userError('Send a voice note, audio file, or video with sound.');
    }

    // Reject dangerous playlist/concat headers on BOTH inputs before running ffprobe
    await assertSafeLocalMediaHeader(resolvedVisualPath);
    if (!sameVideoSource) {
      await assertSafeLocalMediaHeader(resolvedAudioPath);
    }

    const visualProbe = await probeStickerMedia(resolvedVisualPath, resolvedVisualMime, {
      skipHeaderCheck: true,
    });
    if (!animated) {
      animated = visualProbe.isAnimated;
    }

    const webpPath = path.join(jobDir, 'sticker.webp');
    const oggPath = path.join(jobDir, 'audio.ogg');

    const encodeVisual = async () => {
      await convertToStickerWebp(resolvedVisualPath, webpPath, { isAnimated: animated, crop, maxDurationSec });
      const rawWebp = await fs.promises.readFile(webpPath);
      const { buffer: finalWebpBuffer } = await applyStickerExifAndDuration(
        rawWebp,
        { packName, author },
      );
      const maxBytes = (animated ? 500 : 100) * 1024;
      if (finalWebpBuffer.length > maxBytes) {
        throw userError('Sticker is too large for WhatsApp (max 100 KB static, 500 KB animated). Try a shorter clip.');
      }
      return finalWebpBuffer;
    };

    const hasAudio = sameVideoSource
      ? visualProbe.hasAudio
      : (await probeAudioStream(resolvedAudioPath, { skipHeaderCheck: true })).hasAudio;
    if (!hasAudio) {
      const err = userError('This media has no audio track.');
      err.code = 'NO_AUDIO';
      throw err;
    }

    const [finalWebpBuffer, { seconds, debugMeta }] = await Promise.all([
      encodeVisual(),
      convertToSoundStickerAudio(resolvedAudioPath, oggPath, {
        maxDurationSec,
        skipProbe: true,
      }),
    ]);
    const finalAudioBuffer = await fs.promises.readFile(oggPath);

    return {
      stickerBuffer: finalWebpBuffer,
      audioBuffer: finalAudioBuffer,
      audioSeconds: seconds,
      isAnimated: animated,
      audioDebug: debugMeta,
    };
  } finally {
    await fs.promises.rm(jobDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}
