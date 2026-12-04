// lib/scrapers.js — TikTok, TikWM, Pinterest, & carousel metadata resolvers
import path from "node:path";
import {
  BROWSER_USER_AGENT,
  CAROUSEL_FETCH_TIMEOUT_MS,
  CAROUSEL_MAX_REDIRECTS,
  MAX_AUDIO_BYTES,
  MAX_CAROUSEL_SLIDES,
  MAX_HTML_BYTES,
  assertSafeContentMetadata,
  assertSafePublicUrl,
  downloadSafeBinary,
  userError,
} from "./net-safety.js";
import { getYtDlpSecurityArgs, runYtDlpEphemeral } from "./process-runner.js";

function matchTikTokPhotoId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const m = u.pathname.match(/\/photo\/(\d+)/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

const SHORTENER_HOSTS = new Set([
  "tiktok.com",
  "vm.tiktok.com",
  "vt.tiktok.com",
  "pin.it",
  "fb.watch",
  "redd.it",
  "on.soundcloud.com",
  "youtu.be",
]);

export function isTikTokUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "").replace(/\.+$/, "").toLowerCase();
    return (
      host === "tiktok.com" ||
      host.endsWith(".tiktok.com") ||
      host === "musical.ly" ||
      host.endsWith(".musical.ly")
    );
  } catch {
    return false;
  }
}

export function isTikTokGeoBlockRedirect(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "").replace(/\.+$/, "").toLowerCase();
    if (host !== "tiktok.com" && !host.endsWith(".tiktok.com")) {
      return false;
    }
    const p = u.pathname.toLowerCase().replace(/\/+$/, "") || "/";
    return (
      p === "/" ||
      p === "/about" ||
      /^\/[a-z]{2}(?:-[a-z]{2})?\/about$/.test(p) ||
      p === "/login" ||
      p === "/explore" ||
      p === "/notfound"
    );
  } catch {
    return false;
  }
}

/**
 * Safely resolve TikTok and other shortlinks (vt.tiktok.com, vm.tiktok.com, pin.it, fb.watch, etc.) with
 * manual redirect hops validated by assertSafePublicUrl, and detect /photo/<id> mode.
 * @returns {Promise<{ canonicalUrl: string, isPhotoMode: boolean, photoId: string | null, geoBlocked: boolean }>}
 */
export async function resolveTikTokUrl(url, { allowLoopbackForTests = false } = {}) {
  let currentParsed = await assertSafePublicUrl(url, { allowLoopbackForTests });
  const rawHost = currentParsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const host = rawHost.replace(/^www\./, "");
  const isShortener =
    SHORTENER_HOSTS.has(host) ||
    host.endsWith(".tiktok.com") ||
    (allowLoopbackForTests && (host === "localhost" || host === "127.0.0.1"));

  const initialPhotoId = matchTikTokPhotoId(url);
  if (initialPhotoId) {
    return { canonicalUrl: url, isPhotoMode: true, photoId: initialPhotoId, geoBlocked: false };
  }
  if (!isShortener) {
    return { canonicalUrl: url, isPhotoMode: false, photoId: null, geoBlocked: false };
  }

  let currentUrl = url;
  try {
    for (let hop = 0; hop <= CAROUSEL_MAX_REDIRECTS; hop++) {
      if (hop > 0) {
        currentParsed = await assertSafePublicUrl(currentUrl, { allowLoopbackForTests });
      }
      const hopPhotoId = matchTikTokPhotoId(currentUrl);
      if (hopPhotoId) {
        return { canonicalUrl: currentUrl, isPhotoMode: true, photoId: hopPhotoId, geoBlocked: false };
      }

      const res = await fetch(currentUrl, {
        redirect: "manual",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          "Accept-Language": "en-US,en;q=0.9",
        },
      });

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get("location");
        res.body?.cancel?.().catch(() => {});
        if (!location || hop === CAROUSEL_MAX_REDIRECTS) {
          throw userError("Too many or invalid redirects.");
        }
        const nextUrl = new URL(location, currentParsed).toString();
        if (isTikTokGeoBlockRedirect(nextUrl)) {
          return { canonicalUrl: url, isPhotoMode: false, photoId: null, geoBlocked: true };
        }
        currentUrl = nextUrl;
        continue;
      }

      res.body?.cancel?.().catch(() => {});
      break;
    }
  } catch (err) {
    if (err?.isUserSafe || err?.isContentBlock || /Blocked|Unsupported|Raw IP/i.test(err?.message)) {
      throw err;
    }
  }

  if (isTikTokGeoBlockRedirect(currentUrl)) {
    return { canonicalUrl: url, isPhotoMode: false, photoId: null, geoBlocked: true };
  }

  const finalPhotoId = matchTikTokPhotoId(currentUrl);
  return {
    canonicalUrl: currentUrl,
    isPhotoMode: Boolean(finalPhotoId),
    photoId: finalPhotoId,
    geoBlocked: false,
  };
}

function normalizeTikWmUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed, "https://www.tikwm.com");
    return /^https?:$/i.test(u.protocol) ? u.toString() : null;
  } catch {
    return null;
  }
}

export async function fetchTikWmMedia(url, { preferHd = true } = {}) {
  const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(url)}${preferHd ? "&hd=1" : ""}`;
  await assertSafePublicUrl(apiUrl);
  const res = await fetch(apiUrl, {
    redirect: "manual",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(12_000),
    headers: {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    res.body?.cancel?.().catch(() => {});
    return null;
  }

  const bodyText = await readBoundedHtml(res, MAX_HTML_BYTES);
  let json;
  try {
    json = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!json || (json.code !== undefined && json.code !== 0) || !json.data) {
    return null;
  }
  const data = json.data;

  const rawTitle = String(data.title || "").trim();
  assertSafeContentMetadata(rawTitle, 0);
  const duration =
    typeof data.duration === "number" && Number.isFinite(data.duration) ? data.duration : null;

  if (Array.isArray(data.images) && data.images.length > 0) {
    const slideUrls = data.images.map(normalizeTikWmUrl).filter(Boolean);
    const audioUrls = [...new Set([data.music, data.music_info?.play, data.play].map(normalizeTikWmUrl).filter(Boolean))];
    const audioUrl = audioUrls[0] || null;
    if (slideUrls.length > 0) {
      return {
        kind: "carousel",
        slideUrls,
        audioUrls,
        audioUrl,
        title: rawTitle || "TikTok Photo Carousel",
        duration,
      };
    }
  }

  const videoCandidates = preferHd
    ? [data.hdplay, data.play, data.wmplay]
    : [data.play, data.hdplay, data.wmplay];
  const videoUrls = [...new Set(videoCandidates.map(normalizeTikWmUrl).filter(Boolean))];
  const audioUrls = [...new Set([data.music, data.music_info?.play].map(normalizeTikWmUrl).filter(Boolean))];
  const videoUrl = videoUrls[0] || null;
  const audioUrl = audioUrls[0] || null;

  if (videoUrl || audioUrl) {
    return {
      kind: "video",
      videoUrls,
      audioUrls,
      videoUrl,
      audioUrl,
      title: rawTitle || "TikTok Video",
      duration,
    };
  }
  return null;
}

export async function downloadTikTokViaTikWm(
  url,
  jobDir,
  {
    preferHd = true,
    audioOnly = false,
    maxVideoBytes = 150 * 1024 * 1024,
    timeoutMs = 90_000,
    resolveCarousel = null,
  } = {},
) {
  const meta = await fetchTikWmMedia(url, { preferHd });
  if (!meta) return null;

  const isCriticalError = (err) =>
    err?.isContentBlock || /NSFW or age-restricted/i.test(err?.message);

  if (audioOnly) {
    const audioCandidates = meta.audioUrls || (meta.audioUrl ? [meta.audioUrl] : []);
    for (const candidateUrl of audioCandidates) {
      try {
        const audioDest = path.join(jobDir, "tikwm_audio.bin");
        await downloadSafeBinary(candidateUrl, audioDest, MAX_AUDIO_BYTES, Math.min(timeoutMs, 60_000));
        return { kind: "audio", filePath: audioDest, title: meta.title };
      } catch (err) {
        if (isCriticalError(err)) throw err;
      }
    }
    const videoCandidates = meta.videoUrls || (meta.videoUrl ? [meta.videoUrl] : []);
    for (const candidateUrl of videoCandidates) {
      try {
        const videoDest = path.join(jobDir, "tikwm_video.mp4");
        await downloadSafeBinary(candidateUrl, videoDest, maxVideoBytes, timeoutMs);
        return { kind: "audio", filePath: videoDest, title: meta.title };
      } catch (err) {
        if (isCriticalError(err)) throw err;
      }
    }
    return null;
  }

  if (meta.kind === "carousel" && resolveCarousel) {
    return resolveCarousel(url, jobDir, null, {
      slideUrls: meta.slideUrls,
      audioUrl: meta.audioUrl,
      title: meta.title,
      canonicalUrl: url,
    });
  }

  const videoCandidates = meta.videoUrls || (meta.videoUrl ? [meta.videoUrl] : []);
  for (const candidateUrl of videoCandidates) {
    try {
      const videoDest = path.join(jobDir, "tikwm_video.mp4");
      await downloadSafeBinary(candidateUrl, videoDest, maxVideoBytes, timeoutMs);
      return { kind: "video", filePath: videoDest, title: meta.title };
    } catch (err) {
      if (isCriticalError(err)) throw err;
    }
  }

  return null;
}

/**
 * Shared coordinator for the TikWM geo-block pre-empt + post-yt-dlp fallback ladder.
 */
export function createTikTokFallbackController(url, resolved, runTikWm) {
  const isTikTok = isTikTokUrl(url) || isTikTokUrl(resolved.canonicalUrl);
  const shouldPreemptYtDlp = Boolean(
    resolved.geoBlocked && !process.env.YTDLP_PROXY && isTikTokUrl(url),
  );
  let attempted = false;

  async function attempt({ rethrowAuth = false } = {}) {
    attempted = true;
    try {
      return await runTikWm();
    } catch (fbErr) {
      if (
        fbErr?.isContentBlock ||
        (rethrowAuth && fbErr?.isAuthRequired) ||
        /NSFW or age-restricted/i.test(fbErr?.message)
      ) {
        throw fbErr;
      }
      return null;
    }
  }

  return {
    get attempted() {
      return attempted;
    },
    get shouldSkipCarouselAfterAttempt() {
      return attempted && isTikTokUrl(url);
    },
    async tryPreempt() {
      if (!shouldPreemptYtDlp) return null;
      return attempt({ rethrowAuth: true });
    },
    async tryFallback() {
      if (attempted || !isTikTok) return null;
      return attempt({ rethrowAuth: false });
    },
  };
}

/**
 * Two-tier TikTok Photo Mode (/photo/<id>) extractor that never invokes yt-dlp on /photo/ URLs:
 *   Tier 1: Direct HTML __UNIVERSAL_DATA_FOR_REHYDRATION__ scrape
 *   Tier 2: Automatic JSON API fallback via tikwm.com
 * @returns {Promise<{ slideUrls: string[], audioUrl: string | null, title: string, canonicalUrl: string } | null>}
 */
export async function extractTikTokPhotoCarousel(url) {
  const { canonicalUrl, geoBlocked } = await resolveTikTokUrl(url);

  // Tier 1: Direct HTML Hydration Scrape (__UNIVERSAL_DATA_FOR_REHYDRATION__)
  if (!geoBlocked) {
    try {
      let currentUrl = canonicalUrl;
      let parsed;
      let res;
      for (let hop = 0; hop <= CAROUSEL_MAX_REDIRECTS; hop++) {
        parsed = await assertSafePublicUrl(currentUrl);
        res = await fetch(currentUrl, {
          redirect: "manual",
          referrerPolicy: "no-referrer",
          signal: AbortSignal.timeout(CAROUSEL_FETCH_TIMEOUT_MS),
          headers: {
            "User-Agent": BROWSER_USER_AGENT,
            "Accept-Language": "en-US,en;q=0.9",
          },
        });
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const location = res.headers.get("location");
          res.body?.cancel?.().catch(() => {});
          if (!location || hop === CAROUSEL_MAX_REDIRECTS) break;
          const nextUrl = new URL(location, parsed).toString();
          if (isTikTokGeoBlockRedirect(nextUrl)) {
            res = null;
            break;
          }
          currentUrl = nextUrl;
          continue;
        }
        break;
      }

      if (res?.ok) {
        const html = await readBoundedHtml(res, 2 * 1024 * 1024);
        const match = html.match(
          /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i,
        );
        if (match?.[1]) {
          const data = JSON.parse(match[1]);
          const detail =
            data?.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct ||
            data?.__DEFAULT_SCOPE__?.["webapp.reflow.video.detail"]?.itemInfo?.itemStruct;
          if (detail) {
            if (detail.isContentClassified) {
              assertSafeContentMetadata("", 18);
            }
            const rawTitle = String(
              detail.desc || detail.imagePost?.title || "TikTok Photo Carousel",
            ).trim();
            assertSafeContentMetadata(rawTitle, 0);

            const images = detail.imagePost?.images;
            if (Array.isArray(images) && images.length > 0) {
              const slideUrls = images
                .map((img) => img?.imageURL?.urlList?.find((u) => /^https?:\/\//i.test(u)))
                .filter(Boolean);
              const audioUrl =
                detail.music?.playUrl && /^https?:\/\//i.test(detail.music.playUrl)
                  ? detail.music.playUrl
                  : null;
              if (slideUrls.length > 0) {
                return {
                  slideUrls,
                  audioUrl,
                  title: rawTitle || "TikTok Photo Carousel",
                  canonicalUrl,
                };
              }
            }
          }
        }
      }
      if (res && !res.ok) {
        res.body?.cancel?.().catch(() => {});
      }
    } catch (err) {
      if (err?.isContentBlock || err?.isAuthRequired || /NSFW or age-restricted/i.test(err?.message)) {
        throw err;
      }
    }
  }

  // Tier 2: Automatic JSON API Fallback (tikwm.com)
  try {
    const meta = await fetchTikWmMedia(canonicalUrl, { preferHd: false });
    if (meta?.kind === "carousel" && meta.slideUrls.length > 0) {
      return {
        slideUrls: meta.slideUrls,
        audioUrl: meta.audioUrl,
        title: meta.title,
        canonicalUrl,
      };
    }
  } catch (err) {
    if (err?.isContentBlock || err?.isAuthRequired || /NSFW or age-restricted/i.test(err?.message)) {
      throw err;
    }
  }

  return null;
}

const PINTEREST_HOST_REGEX =
  /^(?:[a-z0-9-]+\.)?(?:pinterest\.(?:com|co\.uk|ca|de|fr|jp|es|it|com\.au|com\.mx|co\.kr|ph)|pin\.it|pinimg\.com)$/i;

export function isPinterestUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return PINTEREST_HOST_REGEX.test(u.hostname.replace(/\.+$/, "").toLowerCase());
  } catch {
    return false;
  }
}

async function readBoundedHtml(res, maxBytes = MAX_HTML_BYTES) {
  if (!res?.body) return "";
  const chunks = [];
  let totalBytes = 0;
  try {
    for await (const chunk of res.body) {
      const buf = Buffer.from(chunk);
      if (totalBytes + buf.byteLength > maxBytes) {
        chunks.push(buf.subarray(0, maxBytes - totalBytes));
        await res.body.cancel?.().catch(() => {});
        break;
      }
      chunks.push(buf);
      totalBytes += buf.byteLength;
    }
  } catch {
    // Return partial HTML collected up to error/cancel
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function decodeHtmlAttr(str) {
  return String(str || "")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .trim();
}

async function upgradePinimgUrl(rawUrl) {
  await assertSafePublicUrl(rawUrl);
  const upgraded = rawUrl.replace(
    /(\/\/i\.pinimg\.com\/)(?:236x|474x|564x|736x|600x315|136x136|60x60)\//i,
    "$1originals/",
  );
  if (upgraded === rawUrl) return rawUrl;
  try {
    await assertSafePublicUrl(upgraded);
    const res = await fetch(upgraded, {
      method: "HEAD",
      redirect: "manual",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(5_000),
      headers: { "User-Agent": BROWSER_USER_AGENT },
    });
    res.body?.cancel?.().catch(() => {});
    if (res.ok) return upgraded;
  } catch {
    // Fall back to original thumbnail URL if /originals/ returns 403/404 or times out
  }
  return rawUrl;
}

/**
 * Safely resolve Pinterest (pin.it, pinterest.com, pinimg.com) links or HTML Pin pages:
 *   Step A: Follow manual redirects with assertSafePublicUrl and canonicalize /pin/<id>/
 *   Step B: Tier 1 yt-dlp --ignore-no-formats-error --dump-single-json inspection
 *   Step C: Tier 2 bounded (512 KB) HTML og:image / i.pinimg.com/originals/ fallback
 * @returns {Promise<{ kind: 'video' | 'image' | 'carousel', images: string[], title: string, duration: number | null, canonicalUrl: string } | null>}
 */
export async function resolvePinterestMedia(url) {
  const initialParsed = await assertSafePublicUrl(url);
  const initialHost = initialParsed.hostname.toLowerCase();

  // Direct i.pinimg.com image/GIF asset URL
  if (
    (initialHost === "i.pinimg.com" || initialHost.endsWith(".pinimg.com")) &&
    /\.(jpe?g|png|webp|gif)(\?|$)/i.test(initialParsed.pathname)
  ) {
    const bestUrl = await upgradePinimgUrl(url);
    return {
      kind: "image",
      images: [bestUrl],
      title: "Pinterest Image",
      duration: null,
      canonicalUrl: bestUrl,
    };
  }

  // Step A: Follow manual redirects safely
  let currentUrl = url;
  let currentParsed = initialParsed;
  let finalResponse = null;

  try {
    for (let hop = 0; hop <= CAROUSEL_MAX_REDIRECTS; hop++) {
      const res = await fetch(currentUrl, {
        redirect: "manual",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          "Accept-Language": "en-US,en;q=0.9",
        },
      });

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get("location");
        res.body?.cancel?.().catch(() => {});
        if (!location || hop === CAROUSEL_MAX_REDIRECTS) {
          throw userError("Too many or invalid redirects.");
        }
        const nextUrl = new URL(location, currentParsed).toString();
        currentParsed = await assertSafePublicUrl(nextUrl);
        currentUrl = nextUrl;
        continue;
      }

      finalResponse = res;
      break;
    }
  } catch (err) {
    if (err?.isUserSafe || err?.isContentBlock || /Blocked|Unsupported|Raw IP/i.test(err?.message)) {
      throw err;
    }
  }

  let canonicalUrl = currentUrl;
  try {
    const parsedCanon = new URL(currentUrl);
    const pinMatch = parsedCanon.pathname.match(/\/pin\/(?:[^/]*--)?(\d+)/i);
    if (pinMatch && PINTEREST_HOST_REGEX.test(parsedCanon.hostname.replace(/\.+$/, "").toLowerCase())) {
      canonicalUrl = `https://www.pinterest.com/pin/${pinMatch[1]}/`;
      await assertSafePublicUrl(canonicalUrl);
    }
  } catch (err) {
    if (err?.isUserSafe || err?.isContentBlock || /Blocked|Unsupported|Raw IP/i.test(err?.message)) {
      throw err;
    }
  }

  const isPinterest = isPinterestUrl(url) || isPinterestUrl(canonicalUrl);

  // Step B: Tier 1 Extraction via yt-dlp --ignore-no-formats-error --dump-single-json
  if (isPinterest) {
    try {
      const out = await runYtDlpEphemeral(
        (dir) => [
          "--ignore-no-formats-error",
          "--dump-single-json",
          "--no-playlist",
          "--no-warnings",
          ...getYtDlpSecurityArgs(false, "", dir),
          "--",
          canonicalUrl,
        ],
        15_000,
      );
      const info = JSON.parse(out);
      const rawTitle = String(
        info?.title || info?.fulltitle || info?.description || "Pinterest Pin",
      ).trim();
      assertSafeContentMetadata(rawTitle, info?.age_limit);
      if (info?.description) {
        assertSafeContentMetadata(String(info.description), info?.age_limit);
      }

      const formats = Array.isArray(info?.formats) ? info.formats : [];
      const hasVideoStream = formats.some(
        (f) =>
          (f?.vcodec &&
            f.vcodec !== "none" &&
            !/^(jpg|jpeg|png|webp|gif)$/i.test(f.ext || "")) ||
          (typeof f?.url === "string" &&
            (/\.(mp4|m3u8)(\?|$)/i.test(f.url) || /\/\/v\d*\.pinimg\.com\//i.test(f.url)) &&
            f?.vcodec !== "none"),
      );

      const duration =
        typeof info?.duration === "number" && Number.isFinite(info.duration)
          ? info.duration
          : null;

      if (hasVideoStream) {
        finalResponse?.body?.cancel?.().catch(() => {});
        return {
          kind: "video",
          images: [],
          title: rawTitle || "Pinterest Video",
          duration,
          canonicalUrl,
        };
      }

      const candidateUrls = [];
      const pickBestThumb = (thumbs) => {
        if (!Array.isArray(thumbs) || thumbs.length === 0) return null;
        const orig = thumbs.find(
          (t) => typeof t?.url === "string" && /\/originals\//i.test(t.url),
        );
        if (orig?.url) return orig.url;
        const sorted = [...thumbs]
          .filter((t) => typeof t?.url === "string" && /^https?:\/\//i.test(t.url))
          .sort((a, b) => (Number(b.width) || 0) * (Number(b.height) || 0) - (Number(a.width) || 0) * (Number(a.height) || 0));
        return sorted[0]?.url || thumbs[thumbs.length - 1]?.url || null;
      };

      if (Array.isArray(info?.entries) && info.entries.length > 0) {
        for (const entry of info.entries) {
          if (!entry) continue;
          assertSafeContentMetadata(entry.title || "", entry.age_limit);
          const entryHasVideo =
            entry.vcodec &&
            entry.vcodec !== "none" &&
            !/^(jpg|jpeg|png|webp|gif)$/i.test(entry.ext || "");
          if (entryHasVideo) {
            finalResponse?.body?.cancel?.().catch(() => {});
            return {
              kind: "video",
              images: [],
              title: rawTitle || "Pinterest Video",
              duration,
              canonicalUrl,
            };
          }
          const bestEntryImg =
            pickBestThumb(entry.thumbnails) ||
            (typeof entry.thumbnail === "string" ? entry.thumbnail : null) ||
            (typeof entry.url === "string" && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(entry.url)
              ? entry.url
              : null);
          if (bestEntryImg) candidateUrls.push(bestEntryImg);
        }
      } else {
        const bestSingleImg =
          pickBestThumb(info?.thumbnails) ||
          (typeof info?.thumbnail === "string" ? info.thumbnail : null) ||
          (typeof info?.url === "string" && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(info.url)
            ? info.url
            : null);
        if (bestSingleImg) candidateUrls.push(bestSingleImg);
      }

      const validImages = [];
      for (const rawImgUrl of [...new Set(candidateUrls)].slice(0, MAX_CAROUSEL_SLIDES)) {
        try {
          const upgraded = await upgradePinimgUrl(rawImgUrl);
          validImages.push(upgraded);
        } catch (err) {
          if (err?.isContentBlock || /Blocked|Unsupported|Raw IP/i.test(err?.message)) {
            throw err;
          }
        }
      }

      if (validImages.length > 0) {
        finalResponse?.body?.cancel?.().catch(() => {});
        return {
          kind: validImages.length > 1 ? "carousel" : "image",
          images: validImages,
          title: rawTitle || "Pinterest Image",
          duration: null,
          canonicalUrl,
        };
      }
    } catch (err) {
      if (err?.isContentBlock || /NSFW or age-restricted|Blocked|Unsupported|Raw IP/i.test(err?.message)) {
        finalResponse?.body?.cancel?.().catch(() => {});
        throw err;
      }
    }
  }

  // Step C: Tier 2 Extraction — Bounded 512 KB HTML Scrape (og:image / __PWS_DATA__ / i.pinimg.com)
  try {
    let html = "";
    if (finalResponse?.ok && finalResponse.url === canonicalUrl) {
      html = await readBoundedHtml(finalResponse, MAX_HTML_BYTES);
    } else {
      finalResponse?.body?.cancel?.().catch(() => {});
      await assertSafePublicUrl(canonicalUrl);
      const htmlRes = await fetch(canonicalUrl, {
        redirect: "manual",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
      if (htmlRes.ok) {
        html = await readBoundedHtml(htmlRes, MAX_HTML_BYTES);
      } else {
        htmlRes.body?.cancel?.().catch(() => {});
      }
    }

    if (html) {
      const titleMatch =
        html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i) ||
        html.match(/<title[^>]*>([^<]+)<\/title>/i);
      const rawTitle = decodeHtmlAttr(titleMatch?.[1] || "Pinterest Image");
      assertSafeContentMetadata(rawTitle, 0);

      // Check for video Pin metadata first
      const ogVideoMatch =
        html.match(/<meta[^>]+property=["']og:video(?::url|:secure_url)?["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:video(?::url|:secure_url)?["']/i) ||
        html.match(/https?:\/\/v\d*\.pinimg\.com\/videos\/[^\s"'<>\\]+\.mp4/i);
      if (ogVideoMatch) {
        const videoCandidate = decodeHtmlAttr(ogVideoMatch[1] || ogVideoMatch[0]);
        await assertSafePublicUrl(videoCandidate);
        return {
          kind: "video",
          images: [],
          title: rawTitle || "Pinterest Video",
          duration: null,
          canonicalUrl,
        };
      }

      const rawCandidates = [];
      const ogImgRegex =
        /<meta[^>]+(?:property=["']og:image["'][^>]+content=["']([^"']+)["']|content=["']([^"']+)["'][^>]+property=["']og:image["'])/gi;
      let m;
      while ((m = ogImgRegex.exec(html)) !== null) {
        const u = decodeHtmlAttr(m[1] || m[2]);
        if (u) rawCandidates.push(u);
      }

      const pinOrigMatches =
        html.match(/https?:\/\/i\.pinimg\.com\/originals\/[a-zA-Z0-9/_.-]+\.(?:jpg|jpeg|png|webp|gif)/gi) || [];
      for (const u of pinOrigMatches) {
        rawCandidates.push(u);
      }

      if (rawCandidates.length === 0) {
        const pin736Matches =
          html.match(/https?:\/\/i\.pinimg\.com\/(?:736x|564x)\/[a-zA-Z0-9/_.-]+\.(?:jpg|jpeg|png|webp|gif)/gi) || [];
        for (const u of pin736Matches) {
          rawCandidates.push(u);
        }
      }

      const resolvedUrls = [];
      const seenKeys = new Set();
      for (const candidate of rawCandidates) {
        if (resolvedUrls.length >= MAX_CAROUSEL_SLIDES) break;
        const absUrl = new URL(candidate, canonicalUrl).toString();
        const dedupeKey = absUrl.replace(
          /(\/\/i\.pinimg\.com\/)(?:originals|736x|564x|474x|236x)\//i,
          "$1*/",
        );
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        const upgraded = await upgradePinimgUrl(absUrl);
        resolvedUrls.push(upgraded);
      }

      if (resolvedUrls.length > 0) {
        return {
          kind: resolvedUrls.length > 1 ? "carousel" : "image",
          images: resolvedUrls,
          title: rawTitle || "Pinterest Image",
          duration: null,
          canonicalUrl,
        };
      }
    }
  } catch (err) {
    if (err?.isContentBlock || /NSFW or age-restricted|Blocked|Unsupported|Raw IP/i.test(err?.message)) {
      throw err;
    }
  }

  return null;
}

/**
 * Inspect TikTok Photo Mode (two-tier HTML + tikwm.com API), Pinterest Pins, or yt-dlp JSON
 * for multi-entry carousels / image posts to extract slide image URLs and background audio URL.
 */
export async function extractCarouselMetadata(url) {
  const resolved = await resolveTikTokUrl(url);

  // Never call yt-dlp on a TikTok /photo/ URL (yt-dlp throws Unsupported URL)
  if (resolved.isPhotoMode || /tiktok\.com/i.test(resolved.canonicalUrl)) {
    const ttMeta = await extractTikTokPhotoCarousel(resolved.canonicalUrl);
    if (ttMeta?.slideUrls?.length) {
      return ttMeta;
    }
    if (resolved.isPhotoMode) {
      return null;
    }
  }

  // Pinterest image / GIF / carousel fallback
  if (isPinterestUrl(url) || isPinterestUrl(resolved.canonicalUrl)) {
    const pinMeta = await resolvePinterestMedia(resolved.canonicalUrl);
    if (pinMeta?.images?.length) {
      return {
        slideUrls: pinMeta.images,
        audioUrl: null,
        title: pinMeta.title,
        canonicalUrl: pinMeta.canonicalUrl,
      };
    }
  }

  // Try yt-dlp JSON inspection for non-TikTok-photo multi-entry carousels
  try {
    const out = await runYtDlpEphemeral(
      (dir) => [
        "--ignore-no-formats-error",
        "--dump-single-json",
        "--playlist-items",
        "1-15",
        "--no-warnings",
        ...getYtDlpSecurityArgs(false, "", dir),
        "--",
        resolved.canonicalUrl,
      ],
      20_000,
    );
    const info = JSON.parse(out);
    assertSafeContentMetadata(info?.title || info?.fulltitle || "", info?.age_limit);

    const slideUrls = [];
    let audioUrl = null;

    if (Array.isArray(info?.entries) && info.entries.length > 0) {
      for (const entry of info.entries) {
        if (!entry) continue;
        assertSafeContentMetadata(entry.title || "", entry.age_limit);
        const hasRealVideo =
          entry.vcodec &&
          entry.vcodec !== "none" &&
          !/^(jpg|jpeg|png|webp|gif)$/i.test(entry.ext || "");
        if (hasRealVideo) continue;

        const imgCandidate =
          (entry.url && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(entry.url) ? entry.url : null) ||
          entry.thumbnails?.slice(-1)[0]?.url ||
          entry.thumbnail ||
          null;
        if (imgCandidate && /^https?:\/\//i.test(imgCandidate)) {
          slideUrls.push(imgCandidate);
        }
        if (!audioUrl && entry.acodec && entry.acodec !== "none" && entry.url) {
          audioUrl = entry.url;
        }
      }
    } else if (info && (!info.vcodec || info.vcodec === "none")) {
      const formats = Array.isArray(info.formats) ? info.formats : [];
      for (const fmt of formats) {
        if (fmt?.url && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(fmt.url)) {
          slideUrls.push(fmt.url);
        } else if (!audioUrl && fmt?.acodec && fmt.acodec !== "none" && fmt?.url) {
          audioUrl = fmt.url;
        }
      }
      if (slideUrls.length === 0 && Array.isArray(info.thumbnails) && info.thumbnails.length > 0) {
        const bestThumb = info.thumbnails[info.thumbnails.length - 1]?.url;
        if (bestThumb && /^https?:\/\//i.test(bestThumb)) {
          slideUrls.push(bestThumb);
        }
      }
    }

    if (slideUrls.length > 0) {
      return { slideUrls, audioUrl, canonicalUrl: resolved.canonicalUrl };
    }
  } catch (err) {
    if (err?.isContentBlock || err?.isAuthRequired || /NSFW or age-restricted/i.test(err?.message)) {
      throw err;
    }
  }

  // Final HTML og:image fallback if yt-dlp produced no slides
  const htmlMeta = await resolvePinterestMedia(resolved.canonicalUrl);
  if (htmlMeta?.images?.length) {
    return {
      slideUrls: htmlMeta.images,
      audioUrl: null,
      title: htmlMeta.title,
      canonicalUrl: htmlMeta.canonicalUrl,
    };
  }

  return null;
}
