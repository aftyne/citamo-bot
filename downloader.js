// downloader.js — thin facade re-exporting the public yt-dlp / ffmpeg / SSRF pipeline API
export {
  ALLOWED_MEDIA_DOMAINS,
  assertSafeContentMetadata,
  assertSafeLocalMediaHeader,
  assertSafePublicUrl,
  downloadSafeToFile,
  isPrivateOrReservedIp,
  redactUrlCredentials,
  sanitizeFileName,
  userError,
} from "./lib/net-safety.js";

export {
  FFMPEG_SAFE_INPUT_PROTOCOLS,
  FFMPEG_THREAD_ARGS,
  TEMP_ROOT,
  UNSAFE_FFMPEG_FORMATS,
  getYtDlpCookieArgs,
  killActiveChildren,
  probeCodecs,
  run,
} from "./lib/process-runner.js";

export {
  extractTikTokPhotoCarousel,
  isPinterestUrl,
  isTikTokGeoBlockRedirect,
  resolvePinterestMedia,
  resolveTikTokUrl,
} from "./lib/scrapers.js";

export {
  buildCarouselStatusVideo,
  downloadAndOptimizeForStatus,
  downloadAudioMp3,
  downloadClipForSoundSticker,
  downloadVideo,
  ensureMp3Audio,
  ensureWhatsAppCodecs,
  optimizeAndSplitForStatus,
  probeMediaInfo,
} from "./lib/media-pipeline.js";
