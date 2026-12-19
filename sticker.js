import fs from 'node:fs';
import path from 'node:path';
import webp from 'node-webpmux';
import {
  assertSafeLocalMediaHeader,
  downloadClipForSoundSticker,
  downloadSafeToFile,
  FFMPEG_SAFE_INPUT_PROTOCOLS,
  FFMPEG_THREAD_ARGS,
  formatClipTimestamp,
  isPinterestUrl,
  resolvePinterestMedia,
  run,
  UNSAFE_FFMPEG_FORMATS,
  userError,
  withJobDir,
} from './downloader.js';
import { parseTimestamp } from './lib/clip.js';

const MAX_FETCH_BYTES = 15 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const STATIC_MAX_BYTES = 98 * 1024;
const ANIMATED_MAX_BYTES = 495_000; // < 500 KB (decimal & binary) with EXIF headroom
const ANIMATED_TARGET_MIN_BYTES = 465_000; // Stop binary search early once within ~94% of budget
const ANIMATED_SEARCH_BUDGET_MS = 28_000;
export const MAX_STICKER_CONVERT_BYTES = 2 * 1024 * 1024;
export const MAX_SOUND_STICKER_AUDIO_BYTES = 15 * 1024 * 1024;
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

const WA_MEDIA_TARGET_FIELDS = [
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'stickerMessage',
  'documentMessage',
];

function validateWhatsAppMediaNode(media) {
  if (!media.url && !media.directPath) {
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
}

export function assertValidWhatsAppMediaTarget(targetMsg) {
  const msg = targetMsg?.message || targetMsg;
  const mediaNodes = WA_MEDIA_TARGET_FIELDS.map((field) => msg?.[field]).filter(Boolean);

  if (mediaNodes.length === 0) {
    throw userError('Invalid or untrusted WhatsApp media link.');
  }

  for (const media of mediaNodes) {
    validateWhatsAppMediaNode(media);
  }

  return mediaNodes[0];
}

// Patch proto.Message.encode so tagged stickers wrap nested audio in field 134.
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

const SAFE_CLIP_EXTS = new Set(['.mp4', '.webm', '.mov', '.mkv', '.jpg', '.jpeg', '.png', '.webp', '.gif']);

export function isVideoPlatformUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (/\.(jpe?g|png|webp|gif)$/i.test(parsed.pathname)) {
    return false;
  }
  const bareHost = parsed.hostname.replace(/^www\./i, '').replace(/\.+$/, '').toLowerCase();
  return VIDEO_PLATFORM_HOSTS.some((h) => bareHost === h || bareHost.endsWith(`.${h}`));
}

async function moveOrCopyFile(srcPath, destPath) {
  try {
    await fs.promises.rename(srcPath, destPath);
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    await fs.promises.copyFile(srcPath, destPath);
  }
}

async function downloadVideoClipToJobDir(
  url,
  jobDir,
  maxDurationSec = 8,
  downloadClipFn = downloadClipForSoundSticker,
) {
  const vidMedia = await downloadClipFn(url, { maxDurationSec, audioOnly: false });
  try {
    const srcPath = vidMedia?.filePath || vidMedia?.slides?.[0];
    if (!srcPath) {
      throw userError('Could not extract media from that link.');
    }
    const rawExt = path.extname(srcPath).toLowerCase();
    const safeExt = SAFE_CLIP_EXTS.has(rawExt) ? rawExt : (vidMedia.filePath ? '.mp4' : '.jpg');
    const inputPath = path.join(jobDir, `source${safeExt}`);
    await moveOrCopyFile(srcPath, inputPath);
    return { inputPath, contentType: vidMedia.filePath ? 'video/mp4' : '' };
  } finally {
    await vidMedia?.cleanup?.();
  }
}

const FIT_FILTER =
  'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000';
const CROP_FILTER =
  'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba';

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
    let fd = null;
    try {
      fd = await fs.promises.open(filePath, 'r');
      const buf = Buffer.alloc(512);
      const { bytesRead } = await fd.read(buf, 0, 512, 0);
      const headerSlice = buf.subarray(0, bytesRead);
      const hasVp8xAnimBit =
        headerSlice.length >= 21 &&
        headerSlice.subarray(0, 4).toString('ascii') === 'RIFF' &&
        headerSlice.subarray(8, 12).toString('ascii') === 'WEBP' &&
        headerSlice.subarray(12, 16).toString('ascii') === 'VP8X' &&
        (headerSlice[20] & 0x02) !== 0;
      if (
        hasVp8xAnimBit ||
        headerSlice.includes(Buffer.from('ANIM')) ||
        headerSlice.includes(Buffer.from('ANMF'))
      ) {
        hintAnimated = true;
      }
    } catch {} finally {
      await fd?.close().catch(() => {});
    }
  }

  let parsed;
  try {
    const out = await run(
      'ffprobe',
      [
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        '-v', 'error',
        '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,width,height,nb_frames,pix_fmt',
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
  const videoStreams = streams.filter((s) => s.codec_type === 'video');
  if (videoStreams.length === 0) {
    throw userError('Unsupported or unreadable media file.');
  }
  for (const vs of videoStreams) {
    const w = Number(vs?.width || 0);
    const h = Number(vs?.height || 0);
    if (w <= 0 || h <= 0) {
      throw userError('Unsupported or unreadable media file.');
    }
    if (
      w > MAX_STICKER_INPUT_EDGE ||
      h > MAX_STICKER_INPUT_EDGE ||
      w * h > MAX_STICKER_INPUT_PIXELS
    ) {
      throw userError('Image is too large (max 8192px or 32 MP).');
    }
  }
  const videoStream = videoStreams[0];
  const width = Number(videoStream.width);
  const height = Number(videoStream.height);

  const pixFmt = String(videoStream?.pix_fmt || '').toLowerCase();
  const hasAlpha = /(?:rgba|bgra|argb|abgr|yuva|pal8|ya8|ya16|gbrap)/i.test(pixFmt);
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
    hasAlpha,
    hasAudio: Boolean(audioStream),
    audioDurationSec: Number.isFinite(dur) && dur > 0 ? dur : 0,
    isAnimated,
  };
}

export async function fetchImageFromUrl(
  url,
  jobDir,
  depth = 0,
  {
    allowLoopbackForTests = false,
    allowVideoClip = false,
    downloadClipFn = downloadClipForSoundSticker,
    resolvePinterestFn = resolvePinterestMedia,
  } = {},
) {
  let currentUrl = url;

  if (isPinterestUrl(currentUrl) && !/\.(jpe?g|png|webp|gif)(\?|$)/i.test(currentUrl)) {
    const pinMeta = await resolvePinterestFn(currentUrl);
    if (pinMeta?.kind === 'video') {
      return downloadVideoClipToJobDir(
        pinMeta.canonicalUrl || currentUrl,
        jobDir,
        8,
        downloadClipFn,
      );
    }
    if (pinMeta?.images?.length > 0) {
      currentUrl = pinMeta.images[0];
    }
  }

  if (allowVideoClip && !allowLoopbackForTests && !isPinterestUrl(currentUrl) && isVideoPlatformUrl(currentUrl)) {
    return downloadVideoClipToJobDir(currentUrl, jobDir, 8, downloadClipFn);
  }

  let contentType = '';
  let extFromMime = null;
  let urlExt = '';

  const dl = await downloadSafeToFile(currentUrl, {
    maxBytes: MAX_FETCH_BYTES,
    timeoutMs: FETCH_TIMEOUT_MS,
    maxRedirects: MAX_REDIRECTS,
    allowLoopbackForTests,
    headers: {
      Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    },
    redirectErrorMsg: 'Too many or invalid redirects.',
    sizeErrorMsg: 'Image is over the 15 MB limit.',
    onResponse: async ({ res, parsed, currentUrl: finalUrl }) => {
      if (!res.ok) {
        res.body?.cancel?.().catch(() => {});
        throw new Error(`Failed to fetch image URL (HTTP ${res.status})`);
      }

      contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      urlExt = path.extname(parsed.pathname).toLowerCase();
      extFromMime = ALLOWED_IMAGE_MIMES.get(contentType);
      const hasValidExt = ALLOWED_IMAGE_EXTS.has(urlExt);

      if (!extFromMime && !hasValidExt) {
        res.body?.cancel?.().catch(() => {});
        if (contentType === 'text/html') {
          const bareHost = parsed.hostname.replace(/^www\./i, '').replace(/\.+$/, '').toLowerCase();
          if (VIDEO_PLATFORM_HOSTS.some((h) => bareHost === h || bareHost.endsWith(`.${h}`))) {
            if (allowVideoClip) {
              return {
                earlyReturn: await downloadVideoClipToJobDir(finalUrl, jobDir, 8, downloadClipFn),
              };
            }
            throw userError(
              'That link is a video page, not an image. Use `.cscs <url>` for a sound sticker, or send the media directly.',
            );
          }
          const pageMeta = await resolvePinterestFn(finalUrl);
          if (pageMeta?.kind === 'video') {
            return {
              earlyReturn: await downloadVideoClipToJobDir(
                pageMeta.canonicalUrl || finalUrl,
                jobDir,
                8,
                downloadClipFn,
              ),
            };
          }
          if (depth < 1 && pageMeta?.images?.length > 0 && pageMeta.images[0] !== finalUrl) {
            return {
              earlyReturn: await fetchImageFromUrl(pageMeta.images[0], jobDir, depth + 1, {
                allowLoopbackForTests,
              }),
            };
          }
        }
        throw userError('Link is not a supported image (JPEG, PNG, WebP, or GIF).');
      }

      if (!res.body) {
        throw userError('Image link returned an empty file.');
      }
    },
    resolveDestPath: () => {
      const finalExt = extFromMime || (urlExt === '.jpeg' ? '.jpg' : urlExt) || '.img';
      return path.join(jobDir, `source${finalExt}`);
    },
  });

  if (dl.earlyReturn) {
    return dl.earlyReturn;
  }

  return { inputPath: dl.destPath, contentType };
}

function buildAnimatedFilter(innerSize, crop, fps, denoise = false) {
  const dn = denoise ? ',hqdn3d=1.5:1.5:3:3' : '';
  if (innerSize === 512) {
    return crop
      ? `fps=${fps},scale=512:512:force_original_aspect_ratio=increase,crop=512:512${dn},format=rgba`
      : `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease${dn},format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
  }
  return crop
    ? `fps=${fps},scale=${innerSize}:${innerSize}:force_original_aspect_ratio=increase,crop=${innerSize}:${innerSize}${dn},scale=512:512:flags=bilinear,format=rgba`
    : `fps=${fps},scale=${innerSize}:${innerSize}:force_original_aspect_ratio=decrease${dn},scale=512:512:force_original_aspect_ratio=decrease:flags=bilinear,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
}

export async function convertToStickerWebp(
  inputPath,
  outputPath,
  { isAnimated = false, crop = false, maxDurationSec = 6, startSec = 0, rawRgbaSize = null, denoise = false } = {},
) {
  const baseFilter = crop ? CROP_FILTER : FIT_FILTER;

  if (!isAnimated) {
    const inputArgs = rawRgbaSize
      ? ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${rawRgbaSize.width}x${rawRgbaSize.height}`, '-i', inputPath]
      : ['-i', inputPath];
    const qualities = [80, 55, 35, 15];
    for (const q of qualities) {
      await run(
        'ffmpeg',
        [
          '-y',
          ...FFMPEG_THREAD_ARGS,
          ...FFMPEG_SAFE_INPUT_PROTOCOLS,
          ...inputArgs,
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

  const tiers =
    maxDurationSec <= 6
      ? [
          { innerSize: 512, fps: 15, compressionLevel: 4, minQ: 22, maxQ: 75 },
          { innerSize: 384, fps: 15, compressionLevel: 4, minQ: 22, maxQ: 75 },
          { innerSize: 384, fps: 12, compressionLevel: 5, minQ: 20, maxQ: 75 },
          { innerSize: 320, fps: 10, compressionLevel: 5, minQ: 18, maxQ: 75 },
          { innerSize: 256, fps: 8, compressionLevel: 6, minQ: 12, maxQ: 75 },
          { innerSize: 192, fps: 5, compressionLevel: 6, minQ: 4, maxQ: 60 },
        ]
      : [
          { innerSize: 512, fps: 12, compressionLevel: 4, minQ: 22, maxQ: 75 },
          { innerSize: 384, fps: 12, compressionLevel: 4, minQ: 22, maxQ: 75 },
          { innerSize: 384, fps: 10, compressionLevel: 5, minQ: 20, maxQ: 75 },
          { innerSize: 320, fps: 10, compressionLevel: 5, minQ: 20, maxQ: 75 },
          { innerSize: 320, fps: 8, compressionLevel: 5, minQ: 18, maxQ: 75 },
          { innerSize: 256, fps: 8, compressionLevel: 6, minQ: 16, maxQ: 75 },
          { innerSize: 256, fps: 6, compressionLevel: 6, minQ: 12, maxQ: 75 },
          { innerSize: 192, fps: 5, compressionLevel: 6, minQ: 6, maxQ: 65 },
          { innerSize: 192, fps: 4, compressionLevel: 6, minQ: 2, maxQ: 55 },
        ];

  const encodePass = async (duration, tier, quality) => {
    await run(
      'ffmpeg',
      [
        '-y',
        ...FFMPEG_THREAD_ARGS,
        ...(startSec > 0 ? ['-ss', String(startSec)] : []),
        ...FFMPEG_SAFE_INPUT_PROTOCOLS,
        '-i', inputPath,
        '-t', String(duration),
        '-vf', buildAnimatedFilter(tier.innerSize, crop, tier.fps, denoise),
        '-loop', '0',
        '-c:v', 'libwebp',
        '-lossless', '0',
        '-compression_level', String(tier.compressionLevel),
        '-q:v', String(quality),
        '-preset', 'default',
        '-map_metadata', '-1',
        '-an',
        outputPath,
      ],
      STICKER_FFMPEG_TIMEOUT_MS,
    );
    const { size } = await fs.promises.stat(outputPath);
    return size;
  };

  const firstSize = await encodePass(maxDurationSec, tiers[0], tiers[0].maxQ);
  if (firstSize <= ANIMATED_MAX_BYTES) {
    return outputPath;
  }

  let selectedTier = null;
  let bestBuf = null;
  let bestSize = 0;
  let low = 0;
  let high = 0;
  let lastWrittenIsBest = false;

  const startIdx = firstSize > 1_800_000 ? 1 : 0;
  for (let i = startIdx; i < tiers.length; i++) {
    const tier = tiers[i];
    const size = await encodePass(maxDurationSec, tier, tier.minQ);
    if (size <= ANIMATED_MAX_BYTES) {
      selectedTier = tier;
      bestBuf = await fs.promises.readFile(outputPath);
      bestSize = size;
      low = tier.minQ + 1;
      high = i === 0 ? tier.maxQ - 1 : tier.maxQ;
      lastWrittenIsBest = true;
      break;
    }
    if (size > 950_000 && i + 2 < tiers.length && tiers[i + 1].innerSize === tier.innerSize) {
      i += 1;
    }
  }

  if (selectedTier) {
    const deadline = Date.now() + ANIMATED_SEARCH_BUDGET_MS;
    let steps = 0;
    while (low <= high && bestSize < ANIMATED_TARGET_MIN_BYTES && steps < 4 && Date.now() < deadline) {
      const mid = Math.floor((low + high) / 2);
      const size = await encodePass(maxDurationSec, selectedTier, mid);
      steps += 1;
      if (size <= ANIMATED_MAX_BYTES) {
        bestBuf = await fs.promises.readFile(outputPath);
        bestSize = size;
        lastWrittenIsBest = true;
        low = mid + 1;
      } else {
        lastWrittenIsBest = false;
        high = mid - 1;
      }
    }
    if (!lastWrittenIsBest && bestBuf) {
      await fs.promises.writeFile(outputPath, bestBuf);
    }
    return outputPath;
  }

  const fallbackTier = tiers[tiers.length - 1];
  const maxFloor = Math.floor(maxDurationSec - 0.01);
  const minFallbackDur = Math.min(Math.floor(maxDurationSec), 5) || 1;
  for (let dur = maxFloor; dur >= minFallbackDur; dur--) {
    const size = await encodePass(dur, fallbackTier, fallbackTier.minQ);
    if (size <= ANIMATED_MAX_BYTES) {
      return outputPath;
    }
  }
  return outputPath;
}

export async function addStickerExif(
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
  img.exif = exifBuffer;
  return img.save(null);
}

export function parseStickerArgs(tokens = []) {
  let crop = false;
  let removeBg = false;
  let url = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === 'crop') {
      crop = true;
    } else if (lower === 'nobg') {
      removeBg = true;
    } else if (!url && /^https?:\/\//i.test(token)) {
      url = token;
    }
  }

  return { crop, removeBg, url };
}

export function removeSolidBackgroundRgba(rgba, width, height) {
  const pixelCount = width * height;
  if (!rgba || rgba.length < pixelCount * 4 || width < 1 || height < 1) {
    throw userError('Unsupported or unreadable media file.');
  }

  // Keep existing transparency intact (e.g. PNG sent as a document).
  let semiTransparentCount = 0;
  for (let i = 3; i < pixelCount * 4; i += 4) {
    if (rgba[i] < 250) semiTransparentCount += 1;
  }
  if (semiTransparentCount / pixelCount >= 0.01) {
    return { skippedAlreadyTransparent: true, removedRatio: 0 };
  }

  const borderIndices = [];
  for (let x = 0; x < width; x++) {
    borderIndices.push(x);
    if (height > 1) borderIndices.push((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    borderIndices.push(y * width);
    if (width > 1) borderIndices.push(y * width + (width - 1));
  }

  // Quantize border pixels to 4-bit RGB buckets to find the dominant background color.
  const buckets = new Map();
  let topBucket = null;
  for (let i = 0; i < borderIndices.length; i++) {
    const p = borderIndices[i] * 4;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    let entry = buckets.get(key);
    if (!entry) {
      entry = { count: 0, sumR: 0, sumG: 0, sumB: 0 };
      buckets.set(key, entry);
    }
    entry.count += 1;
    entry.sumR += r;
    entry.sumG += g;
    entry.sumB += b;
    if (!topBucket || entry.count > topBucket.count) {
      topBucket = entry;
    }
  }

  const modeR = topBucket.sumR / topBucket.count;
  const modeG = topBucket.sumG / topBucket.count;
  const modeB = topBucket.sumB / topBucket.count;

  const REFINE_TOL_SQ = 36 * 36;
  let refCount = 0;
  let refSumR = 0;
  let refSumG = 0;
  let refSumB = 0;
  for (let i = 0; i < borderIndices.length; i++) {
    const p = borderIndices[i] * 4;
    const dr = rgba[p] - modeR;
    const dg = rgba[p + 1] - modeG;
    const db = rgba[p + 2] - modeB;
    if (dr * dr + dg * dg + db * db <= REFINE_TOL_SQ) {
      refCount += 1;
      refSumR += rgba[p];
      refSumG += rgba[p + 1];
      refSumB += rgba[p + 2];
    }
  }

  const bgR = refCount > 0 ? refSumR / refCount : modeR;
  const bgG = refCount > 0 ? refSumG / refCount : modeG;
  const bgB = refCount > 0 ? refSumB / refCount : modeB;

  const HARD_TOL = 42;
  const HARD_TOL_SQ = HARD_TOL * HARD_TOL;
  const SOFT_TOL = 72;
  const SOFT_TOL_SQ = SOFT_TOL * SOFT_TOL;

  let borderMatches = 0;
  for (let i = 0; i < borderIndices.length; i++) {
    const p = borderIndices[i] * 4;
    const dr = rgba[p] - bgR;
    const dg = rgba[p + 1] - bgG;
    const db = rgba[p + 2] - bgB;
    if (dr * dr + dg * dg + db * db <= HARD_TOL_SQ) {
      borderMatches += 1;
    }
  }
  const borderMatchRatio = borderMatches / borderIndices.length;

  const corners = [
    0,
    width - 1,
    (height - 1) * width,
    (height - 1) * width + (width - 1),
  ];
  let cornerMatches = 0;
  for (const idx of corners) {
    const p = idx * 4;
    const dr = rgba[p] - bgR;
    const dg = rgba[p + 1] - bgG;
    const db = rgba[p + 2] - bgB;
    if (dr * dr + dg * dg + db * db <= HARD_TOL_SQ) {
      cornerMatches += 1;
    }
  }

  if (borderMatchRatio < 0.60 || cornerMatches < 2) {
    throw userError(
      'Could not detect a solid background. Use a plain background or send a transparent PNG as a document.',
    );
  }

  const visited = new Uint8Array(pixelCount);
  const queue = new Int32Array(pixelCount);
  let head = 0;
  let tail = 0;

  const tryEnqueue = (idx) => {
    if (visited[idx]) return;
    const p = idx * 4;
    const dr = rgba[p] - bgR;
    const dg = rgba[p + 1] - bgG;
    const db = rgba[p + 2] - bgB;
    if (dr * dr + dg * dg + db * db <= HARD_TOL_SQ) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let i = 0; i < borderIndices.length; i++) {
    tryEnqueue(borderIndices[i]);
  }

  let removedCount = 0;
  while (head < tail) {
    const idx = queue[head++];
    rgba[idx * 4 + 3] = 0;
    removedCount += 1;

    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) tryEnqueue(idx - 1);
    if (x + 1 < width) tryEnqueue(idx + 1);
    if (y > 0) tryEnqueue(idx - width);
    if (y + 1 < height) tryEnqueue(idx + width);
  }

  const removedRatio = removedCount / pixelCount;
  if (removedRatio > 0.995) {
    throw userError('Image is a single solid color, so removing the background left nothing.');
  }
  if (removedRatio < 0.01) {
    throw userError(
      'Could not detect a solid background. Use a plain background or send a transparent PNG as a document.',
    );
  }

  // 1px soft edge feathering on pixels bordering removed background.
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOffset + x;
      if (visited[idx] || rgba[idx * 4 + 3] === 0) continue;
      const touchesRemoved =
        (x > 0 && visited[idx - 1]) ||
        (x + 1 < width && visited[idx + 1]) ||
        (y > 0 && visited[idx - width]) ||
        (y + 1 < height && visited[idx + width]);
      if (!touchesRemoved) continue;

      const p = idx * 4;
      const dr = rgba[p] - bgR;
      const dg = rgba[p + 1] - bgG;
      const db = rgba[p + 2] - bgB;
      const distSq = dr * dr + dg * dg + db * db;
      if (distSq < SOFT_TOL_SQ) {
        const dist = Math.sqrt(distSq);
        const factor = Math.max(0, Math.min(1, (dist - HARD_TOL) / (SOFT_TOL - HARD_TOL)));
        rgba[p + 3] = Math.round(rgba[p + 3] * factor);
      }
    }
  }

  return {
    skippedAlreadyTransparent: false,
    removedRatio,
    bgColor: [Math.round(bgR), Math.round(bgG), Math.round(bgB)],
  };
}

export async function createSticker({
  buffer = null,
  mime = '',
  ext = '',
  isAnimated = null,
  url = null,
  crop = false,
  removeBg = false,
  packName = 'Citamo Bot',
  author = 'citamo-bot',
} = {}) {
  return withJobDir('sticker', async (jobDir, cleanup) => {
    try {
      let inputPath;
      let animated = isAnimated === true;
      let probe;

      if (buffer) {
        const normMime = (mime || '').split(';')[0].trim().toLowerCase();
        const safeExt = ext || ALLOWED_IMAGE_MIMES.get(normMime) || (normMime.startsWith('video/') ? '.mp4' : '.bin');
        inputPath = path.join(jobDir, `input${safeExt}`);
        await fs.promises.writeFile(inputPath, buffer);
        probe = await probeStickerMedia(inputPath, normMime);
        if (!animated) animated = probe.isAnimated;
      } else if (url) {
        const fetched = await fetchImageFromUrl(url, jobDir, 0, { allowVideoClip: true });
        inputPath = fetched.inputPath;
        probe = await probeStickerMedia(inputPath, fetched.contentType);
        animated = probe.isAnimated;
      } else {
        throw userError('Send an image, GIF, or image link.');
      }

      const outputPath = path.join(jobDir, 'sticker.webp');
      if (removeBg) {
        if (animated) {
          throw userError('`nobg` only works on static images.');
        }

        let targetW;
        let targetH;
        let decodeFilter;
        if (crop) {
          targetW = 512;
          targetH = 512;
          decodeFilter = CROP_FILTER;
        } else {
          const scale = Math.min(512 / probe.width, 512 / probe.height);
          targetW = Math.max(1, Math.min(512, Math.round(probe.width * scale)));
          targetH = Math.max(1, Math.min(512, Math.round(probe.height * scale)));
          decodeFilter = `scale=${targetW}:${targetH},format=rgba`;
        }

        const rawInPath = path.join(jobDir, 'nobg_in.rgba');
        await run(
          'ffmpeg',
          [
            '-y',
            ...FFMPEG_THREAD_ARGS,
            ...FFMPEG_SAFE_INPUT_PROTOCOLS,
            '-i', inputPath,
            '-vf', decodeFilter,
            '-vframes', '1',
            '-f', 'rawvideo',
            '-pix_fmt', 'rgba',
            rawInPath,
          ],
          STICKER_FFMPEG_TIMEOUT_MS,
        );

        const rgba = await fs.promises.readFile(rawInPath);
        if (rgba.length !== targetW * targetH * 4) {
          throw userError('Unsupported or unreadable media file.');
        }

        const bgRes = removeSolidBackgroundRgba(rgba, targetW, targetH);
        if (!bgRes.skippedAlreadyTransparent) {
          const rawOutPath = path.join(jobDir, 'nobg_out.rgba');
          await fs.promises.writeFile(rawOutPath, rgba);
          await convertToStickerWebp(rawOutPath, outputPath, {
            isAnimated: false,
            crop,
            rawRgbaSize: { width: targetW, height: targetH },
          });
        } else {
          await convertToStickerWebp(inputPath, outputPath, { isAnimated: false, crop });
        }
      } else {
        await convertToStickerWebp(inputPath, outputPath, {
          isAnimated: animated,
          crop,
          denoise: animated && !probe.hasAlpha,
        });
      }

      const rawWebp = await fs.promises.readFile(outputPath);
      const finalBuffer = await addStickerExif(rawWebp, { packName, author });
      const maxBytes = (animated ? 500 : 100) * 1024;
      if (finalBuffer.length > maxBytes) {
        throw userError('Sticker is too large for WhatsApp (max 100 KB static, 500 KB animated). Try a shorter clip.');
      }
      return finalBuffer;
    } finally {
      await cleanup().catch(() => {});
    }
  });
}

function assertSafeWebpDimensions(img, frames = [], maxEdge = 2048) {
  const candidates = [
    img?.width,
    img?.height,
    img?.data?.vp8?.width,
    img?.data?.vp8?.height,
    img?.data?.vp8l?.width,
    img?.data?.vp8l?.height,
  ];
  for (const frame of frames) {
    if (!frame) continue;
    candidates.push(
      frame.width,
      frame.height,
      frame.vp8?.width,
      frame.vp8?.height,
      frame.vp8l?.width,
      frame.vp8l?.height,
    );
  }
  if (candidates.some((dim) => Number(dim || 0) > maxEdge)) {
    throw userError(`Sticker is too large (max ${maxEdge}x${maxEdge}).`);
  }
}

// Unpack ANIM/ANMF chunks via node-webpmux because ffmpeg demuxers fail on animated WebP.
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

  return withJobDir('st2media', async (jobDir, cleanup) => {
    const safeCleanup = () => cleanup().catch(() => {});

    const img = new webp.Image();
    try {
      await img.load(stickerBuffer);
    } catch (err) {
      if (err?.isUserSafe) throw err;
      throw userError('Could not read that sticker.');
    }

    const initialFrames = img.hasAnim && img.anim?.frames?.length ? [img.anim.frames[0]] : [];
    assertSafeWebpDimensions(img, initialFrames);

    if (targetFormat === 'img') {
      const singleFrameWebp = path.join(jobDir, 'frame_000.webp');
      if (img.hasAnim && img.anim?.frames?.length > 0) {
        try {
          await img._demuxFrame(singleFrameWebp, img.anim.frames[0]);
        } catch (err) {
          if (err?.isUserSafe) throw err;
          throw userError('Could not read that sticker.');
        }
      } else {
        await fs.promises.writeFile(singleFrameWebp, stickerBuffer);
      }

      const outputPng = path.join(jobDir, 'output.png');
      await run(
        'ffmpeg',
        [
          '-y',
          ...FFMPEG_THREAD_ARGS,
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
        cleanup: safeCleanup,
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
      assertSafeWebpDimensions(img, [frame]);
      const delayMs = Math.min(1000, Math.max(20, Number(frame.delay) || 66));
      const delaySec = Number((delayMs / 1000).toFixed(3));
      const baseName = `frame_${String(i).padStart(3, '0')}`;
      const webpFile = `${baseName}.webp`;
      try {
        await img._demuxFrame(path.join(jobDir, webpFile), frame);
      } catch (err) {
        if (err?.isUserSafe) throw err;
        throw userError('Could not read frames from that animated sticker.');
      }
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
      ...FFMPEG_THREAD_ARGS,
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
      // Decode single-frame WebPs to PNG when mixed VP8/VP8L chunks fail in concat demuxer.
      let frameCursor = 0;
      let aborted = false;
      const frameWorker = async () => {
        while (frameCursor < extracted.length && !aborted) {
          const item = extracted[frameCursor++];
          try {
            await run(
              'ffmpeg',
              [
                '-y',
                ...FFMPEG_THREAD_ARGS,
                ...FFMPEG_SAFE_INPUT_PROTOCOLS,
                '-i', path.join(jobDir, item.webpFile),
                '-frames:v', '1',
                path.join(jobDir, `${item.baseName}.png`),
              ],
              STICKER_FFMPEG_TIMEOUT_MS,
            );
          } catch (err) {
            aborted = true;
            throw err;
          }
        }
      };
      const frameResults = await Promise.allSettled(
        Array.from({ length: Math.min(2, extracted.length) }, () => frameWorker()),
      );
      const firstFrameErr = frameResults.find((r) => r.status === 'rejected');
      if (firstFrameErr) throw firstFrameErr.reason;
      await fs.promises.writeFile(framesTxtPath, buildConcatManifest('png'));
      await run('ffmpeg', encodeArgs, STICKER_FFMPEG_TIMEOUT_MS);
    }

    return {
      filePath: outputMp4,
      mimetype: 'video/mp4',
      isGifPlayback: targetFormat === 'gif',
      cleanup: safeCleanup,
    };
  });
}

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
        '-show_entries', 'format=format_name,duration:stream=codec_type',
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
    return {
      hasAudio,
      durationSec: Number.isFinite(dur) && dur > 0 ? dur : 0,
    };
  } catch (err) {
    if (err?.isUserSafe) throw err;
    return {
      hasAudio: false,
      durationSec: 0,
    };
  }
}

export function parseSoundStickerArgs(tokens = []) {
  let crop = false;
  let url = null;
  let durationSec = SOUND_STICKER_DEFAULT_DURATION_SEC;
  let startSec = 0;

  const INVALID_START_MSG = 'Invalid start time. Examples: `0:15`, `1:05`, or `0:15-0:23`.';
  const INVALID_DUR_MSG = 'Sound sticker duration must be 1 to 10 seconds (for example `.cscs 10s`).';
  const parseDurationToken = (tok) => {
    if (!/^\d+s?$/i.test(tok)) {
      throw userError(INVALID_DUR_MSG);
    }
    const n = Number.parseInt(tok, 10);
    if (n < 1) {
      throw userError(INVALID_DUR_MSG);
    }
    return Math.min(n, SOUND_STICKER_MAX_DURATION_SEC);
  };

  for (const raw of tokens) {
    const token = String(raw ?? '').trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (lower === 'crop') {
      crop = true;
    } else if (!url && /^https?:\/\//i.test(token)) {
      url = token;
    } else if (token.startsWith('+')) {
      durationSec = parseDurationToken(token.slice(1));
    } else if (token.includes('-') && !token.startsWith('-')) {
      const parts = token.split('-');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw userError(INVALID_START_MSG);
      }
      const leftSec = parseTimestamp(parts[0]);
      const rightSec = parseTimestamp(parts[1]);
      if (leftSec === null || rightSec === null) {
        throw userError(INVALID_START_MSG);
      }
      if (rightSec <= leftSec) {
        throw userError('End time must be after start time.');
      }
      const rawDur = rightSec - leftSec;
      if (rawDur < 1) {
        throw userError(INVALID_DUR_MSG);
      }
      startSec = leftSec;
      durationSec = Math.min(Math.round(rawDur), SOUND_STICKER_MAX_DURATION_SEC);
    } else if (token.includes('+') && !token.startsWith('+')) {
      const parts = token.split('+');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw userError(INVALID_START_MSG);
      }
      const leftSec = parseTimestamp(parts[0]);
      if (leftSec === null) {
        throw userError(INVALID_START_MSG);
      }
      startSec = leftSec;
      durationSec = parseDurationToken(parts[1]);
    } else if (token.includes(':')) {
      const parsed = parseTimestamp(token);
      if (parsed === null) {
        throw userError(INVALID_START_MSG);
      }
      startSec = parsed;
    } else if (/^-?\d+(?:\.\d+)?s?$/i.test(token)) {
      durationSec = parseDurationToken(token);
    }
  }

  return { crop, url, durationSec, startSec };
}

export async function convertToSoundStickerAudio(
  inputPath,
  outputPath,
  { maxDurationSec = SOUND_STICKER_DEFAULT_DURATION_SEC, startSec = 0, skipProbe = false } = {},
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
        ...FFMPEG_THREAD_ARGS,
        ...(startSec > 0 ? ['-ss', String(startSec)] : []),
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
      };
    }
  }

  throw userError('Audio is too large for a sound sticker. Try a shorter clip.');
}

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
  startSec = 0,
  visualStartSec = null,
  audioStartSec = null,
  packName = 'Citamo Bot',
  author = 'citamo-bot',
} = {}) {
  if (!Number.isInteger(maxDurationSec) || maxDurationSec < 1) {
    throw userError('Sound sticker duration must be 1 to 10 seconds (for example `.cscs 10s`).');
  }
  const requestedDurationSec = Math.min(maxDurationSec, SOUND_STICKER_MAX_DURATION_SEC);
  const normalizeStart = (val) => {
    const n = Number(val ?? 0);
    if (!Number.isFinite(n) || n < 0 || n > 86400) {
      throw userError('Invalid start time. Examples: `0:15`, `1:05`, or `0:15-0:23`.');
    }
    return Math.round(n * 1000) / 1000;
  };
  const baseStartSec = normalizeStart(startSec);
  const effectiveAudioStartSec = audioStartSec !== null ? normalizeStart(audioStartSec) : baseStartSec;

  return withJobDir('soundsticker', async (jobDir, cleanup) => {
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
        const fetched = await fetchImageFromUrl(visualUrl, jobDir, 0);
        resolvedVisualPath = fetched.inputPath;
        if (fetched.contentType) resolvedVisualMime = fetched.contentType;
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

      const audioProbe = sameVideoSource
        ? null
        : await probeAudioStream(resolvedAudioPath, { skipHeaderCheck: true });
      const hasAudio = sameVideoSource ? visualProbe.hasAudio : audioProbe.hasAudio;
      if (!hasAudio) {
        const err = userError('This media has no audio track.');
        err.code = 'NO_AUDIO';
        throw err;
      }

      const effectiveVisualStartSec = animated
        ? (visualStartSec !== null ? normalizeStart(visualStartSec) : (sameVideoSource ? baseStartSec : 0))
        : 0;

      const clampRemaining = (sourceDur, seekSec, label) => {
        if (!(sourceDur > 0)) return requestedDurationSec;
        const remaining = sourceDur - seekSec;
        if (remaining < 0.2) {
          throw userError(
            `Start time (${formatClipTimestamp(seekSec)}) is past the ${label} length (${formatClipTimestamp(sourceDur)}).`,
          );
        }
        return Number(Math.min(requestedDurationSec, remaining).toFixed(3));
      };
      const visualDurationSec = animated
        ? clampRemaining(visualProbe.audioDurationSec, effectiveVisualStartSec, 'video')
        : requestedDurationSec;
      const audioDurationSec = clampRemaining(
        sameVideoSource ? visualProbe.audioDurationSec : audioProbe.durationSec,
        effectiveAudioStartSec,
        sameVideoSource ? 'video' : 'audio',
      );

      const encodeVisual = async () => {
        await convertToStickerWebp(resolvedVisualPath, webpPath, {
          isAnimated: animated,
          crop,
          maxDurationSec: visualDurationSec,
          startSec: effectiveVisualStartSec,
          denoise: animated && !visualProbe.hasAlpha,
        });
        const rawWebp = await fs.promises.readFile(webpPath);
        const finalWebpBuffer = await addStickerExif(rawWebp, { packName, author });
        const maxBytes = (animated ? 500 : 100) * 1024;
        if (finalWebpBuffer.length > maxBytes) {
          throw userError('Sticker is too large for WhatsApp (max 100 KB static, 500 KB animated). Try a shorter clip.');
        }
        return finalWebpBuffer;
      };

      const [visualResult, audioResult] = await Promise.allSettled([
        encodeVisual(),
        convertToSoundStickerAudio(resolvedAudioPath, oggPath, {
          maxDurationSec: audioDurationSec,
          startSec: effectiveAudioStartSec,
          skipProbe: true,
        }),
      ]);
      if (visualResult.status === 'rejected') throw visualResult.reason;
      if (audioResult.status === 'rejected') throw audioResult.reason;
      const finalWebpBuffer = visualResult.value;
      const { seconds } = audioResult.value;
      const finalAudioBuffer = await fs.promises.readFile(oggPath);

      return {
        stickerBuffer: finalWebpBuffer,
        audioBuffer: finalAudioBuffer,
        audioSeconds: seconds,
        isAnimated: animated,
      };
    } finally {
      await cleanup().catch(() => {});
    }
  });
}
