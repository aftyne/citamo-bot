import path from "node:path";
import {
  BROWSER_USER_AGENT,
  CAROUSEL_CONCURRENCY,
  CAROUSEL_FETCH_TIMEOUT_MS,
  MAX_AUDIO_BYTES,
  MAX_CAROUSEL_SLIDES,
  MAX_HTML_BYTES,
  assertSafeContentMetadata,
  assertSafePublicUrl,
  downloadSafeBinary,
  fetchWithSafeRedirects,
  isFatalMediaError,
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
    const fetchOut = await fetchWithSafeRedirects(url, {
      initialParsed: currentParsed,
      timeoutMs: 10_000,
      headers: { "Accept-Language": "en-US,en;q=0.9" },
      allowLoopbackForTests,
      onHop: ({ currentUrl: hopUrl }) => {
        currentUrl = hopUrl;
        const hopPhotoId = matchTikTokPhotoId(hopUrl);
        if (hopPhotoId) {
          return {
            earlyReturn: {
              canonicalUrl: hopUrl,
              isPhotoMode: true,
              photoId: hopPhotoId,
              geoBlocked: false,
            },
          };
        }
      },
      onRedirectTarget: ({ nextUrl }) => {
        if (isTikTokGeoBlockRedirect(nextUrl)) {
          return {
            earlyReturn: {
              canonicalUrl: url,
              isPhotoMode: false,
              photoId: null,
              geoBlocked: true,
            },
          };
        }
      },
    });
    fetchOut.res?.body?.cancel?.().catch(() => {});
    if (Object.hasOwn(fetchOut, "earlyReturn")) {
      return fetchOut.earlyReturn;
    }
    currentUrl = fetchOut.currentUrl;
  } catch (err) {
    if (err?.isUserSafe || isFatalMediaError(err)) {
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
  const authorNickname = String(data.author?.nickname || "").trim();
  const authorHandle = String(data.author?.unique_id || "").trim();
  const author = (
    authorNickname &&
    authorHandle &&
    authorNickname.toLowerCase() !== authorHandle.toLowerCase()
      ? `${authorNickname} (@${authorHandle})`
      : authorNickname || (authorHandle ? `@${authorHandle}` : "")
  ).slice(0, 120);
  if (author) assertSafeContentMetadata(author, 0);

  const musicTitle = String(data.music_info?.title || "").trim().slice(0, 120);
  if (musicTitle) assertSafeContentMetadata(musicTitle, 0);

  const coverUrl =
    [data.origin_cover, data.cover].map(normalizeTikWmUrl).find(Boolean) || null;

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
        author,
        coverUrl,
        musicTitle,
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
      author,
      coverUrl,
      musicTitle,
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
    fetchMetaFn = fetchTikWmMedia,
  } = {},
) {
  const meta = await fetchMetaFn(url, { preferHd });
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

  if (meta.kind === "carousel") {
    return resolveCarousel
      ? resolveCarousel(url, jobDir, null, {
          slideUrls: meta.slideUrls,
          audioUrl: meta.audioUrl,
          title: meta.title,
          canonicalUrl: url,
        })
      : { kind: "carousel", title: meta.title };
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
      if (isFatalMediaError(fbErr, { includeAuth: rethrowAuth })) {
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

export async function extractTikTokPhotoCarousel(url, { preResolved = null } = {}) {
  const { canonicalUrl, geoBlocked } = preResolved || (await resolveTikTokUrl(url));

  if (!geoBlocked) {
    try {
      const fetchOut = await fetchWithSafeRedirects(canonicalUrl, {
        timeoutMs: CAROUSEL_FETCH_TIMEOUT_MS,
        headers: { "Accept-Language": "en-US,en;q=0.9" },
        onRedirectTarget: ({ nextUrl }) => {
          if (isTikTokGeoBlockRedirect(nextUrl)) {
            return { earlyReturn: null };
          }
        },
      });
      const res = fetchOut.res;

      if (res?.ok) {
        const html = await readBoundedHtml(res, 2 * 1024 * 1024);
        const scriptBody = extractScriptByIdLinear(html, "__UNIVERSAL_DATA_FOR_REHYDRATION__");
        if (scriptBody) {
          const data = JSON.parse(scriptBody);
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
      } else {
        res?.body?.cancel?.().catch(() => {});
      }
    } catch (err) {
      if (isFatalMediaError(err)) {
        throw err;
      }
    }
  }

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
    if (isFatalMediaError(err)) {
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
    // Return partial HTML collected up to error or cancel.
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

function isTagBoundaryChar(ch) {
  return !ch || /\s|>|\//.test(ch);
}

function readTagAttr(tag, attrName) {
  const slice = tag.length > 8192 ? tag.slice(0, 8192) : tag;
  const m = slice.match(new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : "";
}

export function extractScriptByIdLinear(html, targetId) {
  const raw = String(html || "");
  if (!raw || !targetId) return "";
  const lower = raw.toLowerCase();
  const wantId = String(targetId).trim().toLowerCase();
  let pos = 0;

  while (pos < raw.length) {
    const start = lower.indexOf("<script", pos);
    if (start === -1) return "";
    const afterName = start + 7;
    if (!isTagBoundaryChar(lower[afterName])) {
      pos = afterName;
      continue;
    }
    const openEnd = lower.indexOf(">", afterName);
    if (openEnd === -1) return "";

    const tag = raw.slice(start, openEnd + 1);
    const idAttr = readTagAttr(tag, "id").trim().toLowerCase();
    if (idAttr !== wantId) {
      pos = openEnd + 1;
      continue;
    }

    let closeSearch = openEnd + 1;
    while (closeSearch < raw.length) {
      const closeStart = lower.indexOf("</script", closeSearch);
      if (closeStart === -1) return "";
      const afterCloseName = closeStart + 8;
      if (!isTagBoundaryChar(lower[afterCloseName])) {
        closeSearch = afterCloseName;
        continue;
      }
      return raw.slice(openEnd + 1, closeStart);
    }
    return "";
  }
  return "";
}

function extractTitleLinear(html) {
  const raw = String(html || "");
  const lower = raw.toLowerCase();
  let searchFrom = 0;
  let openEnd = -1;
  while (searchFrom < raw.length) {
    const start = lower.indexOf("<title", searchFrom);
    if (start === -1) return "";
    const afterName = start + 6;
    if (!isTagBoundaryChar(lower[afterName])) {
      searchFrom = afterName;
      continue;
    }
    openEnd = lower.indexOf(">", afterName);
    if (openEnd === -1) return "";
    break;
  }
  if (openEnd === -1) return "";

  let closeSearch = openEnd + 1;
  while (closeSearch < raw.length) {
    const closeStart = lower.indexOf("</title", closeSearch);
    if (closeStart === -1) return "";
    const afterCloseName = closeStart + 7;
    if (!isTagBoundaryChar(lower[afterCloseName])) {
      closeSearch = afterCloseName;
      continue;
    }
    return decodeHtmlAttr(raw.slice(openEnd + 1, closeStart));
  }
  return "";
}

export function extractPinterestHtmlMeta(html) {
  const raw = String(html || "");
  const lower = raw.toLowerCase();
  let ogTitle = "";
  let ogVideo = "";
  const ogImages = [];
  let pos = 0;

  while (pos < raw.length) {
    const start = lower.indexOf("<meta", pos);
    if (start === -1) break;
    const afterName = start + 5;
    if (!isTagBoundaryChar(lower[afterName])) {
      pos = afterName;
      continue;
    }
    const end = lower.indexOf(">", afterName);
    if (end === -1) break;

    const tag = raw.slice(start, end + 1);
    const prop = readTagAttr(tag, "property").trim().toLowerCase();
    if (prop) {
      const content = decodeHtmlAttr(readTagAttr(tag, "content"));
      if (content) {
        if (prop === "og:title" && !ogTitle) {
          ogTitle = content;
        } else if (
          !ogVideo &&
          (prop === "og:video" || prop === "og:video:url" || prop === "og:video:secure_url")
        ) {
          ogVideo = content;
        } else if (prop === "og:image") {
          ogImages.push(content);
        }
      }
    }
    pos = end + 1;
  }

  return {
    ogTitle: ogTitle || extractTitleLinear(raw),
    ogVideo,
    ogImages,
  };
}

async function upgradePinimgUrl(rawUrl) {
  const parsedRaw = await assertSafePublicUrl(rawUrl);
  const upgraded = rawUrl.replace(
    /(\/\/i\.pinimg\.com\/)(?:236x|474x|564x|736x|600x315|136x136|60x60)\//i,
    "$1originals/",
  );
  if (upgraded === rawUrl) return rawUrl;
  try {
    const parsedUpgraded = new URL(upgraded);
    if (parsedUpgraded.hostname.toLowerCase() !== parsedRaw.hostname.toLowerCase()) {
      await assertSafePublicUrl(upgraded);
    }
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
    // Fall back to thumbnail URL if /originals/ fails or times out.
  }
  return rawUrl;
}

async function upgradePinimgUrlsBounded(urls, concurrency = CAROUSEL_CONCURRENCY) {
  if (!urls.length) return [];
  const results = new Array(urls.length);
  let cursor = 0;
  let fatalErr = null;

  const worker = async () => {
    while (cursor < urls.length && !fatalErr) {
      const idx = cursor++;
      try {
        results[idx] = { ok: true, value: await upgradePinimgUrl(urls[idx]) };
      } catch (err) {
        if (isFatalMediaError(err, { includeAuth: false })) {
          fatalErr = err;
          return;
        }
        results[idx] = { ok: false };
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, urls.length) }, () => worker()),
  );
  if (fatalErr) throw fatalErr;
  return results.filter((r) => r?.ok).map((r) => r.value);
}

export async function resolvePinterestMedia(url) {
  const initialParsed = await assertSafePublicUrl(url);
  const initialHost = initialParsed.hostname.toLowerCase();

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

  let currentUrl = url;
  let finalResponse = null;

  const bareHost = initialHost.replace(/^www\./, "").replace(/\.+$/, "");
  const isDirectPinUrl =
    PINTEREST_HOST_REGEX.test(bareHost) &&
    bareHost !== "pin.it" &&
    /\/pin\/(?:[^/]*--)?(\d+)/i.test(initialParsed.pathname);

  try {
    if (!isDirectPinUrl) {
      try {
        const fetchOut = await fetchWithSafeRedirects(url, {
          initialParsed,
          timeoutMs: 10_000,
          headers: { "Accept-Language": "en-US,en;q=0.9" },
          onHop: ({ currentUrl: hopUrl }) => {
            currentUrl = hopUrl;
          },
        });
        finalResponse = fetchOut.res;
        currentUrl = fetchOut.currentUrl;
      } catch (err) {
        if (err?.isUserSafe || isFatalMediaError(err)) {
          throw err;
        }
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
      if (err?.isUserSafe || isFatalMediaError(err)) {
        throw err;
      }
    }

    const isPinterest = isPinterestUrl(url) || isPinterestUrl(canonicalUrl);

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

        const validImages = await upgradePinimgUrlsBounded(
          [...new Set(candidateUrls)].slice(0, MAX_CAROUSEL_SLIDES),
        );

        if (validImages.length > 0) {
          return {
            kind: validImages.length > 1 ? "carousel" : "image",
            images: validImages,
            title: rawTitle || "Pinterest Image",
            duration: null,
            canonicalUrl,
          };
        }
      } catch (err) {
        if (isFatalMediaError(err, { includeAuth: false })) {
          throw err;
        }
      }
    }

    try {
      let html = "";
      if (finalResponse?.ok && finalResponse.url === canonicalUrl) {
        const resToRead = finalResponse;
        finalResponse = null;
        html = await readBoundedHtml(resToRead, MAX_HTML_BYTES);
      } else {
        finalResponse?.body?.cancel?.().catch(() => {});
        finalResponse = null;
        const htmlFetch = await fetchWithSafeRedirects(canonicalUrl, {
          timeoutMs: 10_000,
          headers: { "Accept-Language": "en-US,en;q=0.9" },
        });
        if (htmlFetch.res?.ok) {
          html = await readBoundedHtml(htmlFetch.res, MAX_HTML_BYTES);
        } else {
          htmlFetch.res?.body?.cancel?.().catch(() => {});
        }
      }

      if (html) {
        const pinHtmlMeta = extractPinterestHtmlMeta(html);
        const rawTitle = pinHtmlMeta.ogTitle || "Pinterest Image";
        assertSafeContentMetadata(rawTitle, 0);

        const ogVideoUrl =
          pinHtmlMeta.ogVideo ||
          html.match(/https?:\/\/v\d*\.pinimg\.com\/videos\/[^\s"'<>\\]+\.mp4/i)?.[0] ||
          "";
        if (ogVideoUrl) {
          try {
            const videoCandidate = new URL(decodeHtmlAttr(ogVideoUrl), canonicalUrl).toString();
            await assertSafePublicUrl(videoCandidate);
            return {
              kind: "video",
              images: [],
              title: rawTitle || "Pinterest Video",
              duration: null,
              canonicalUrl,
            };
          } catch (err) {
            if (isFatalMediaError(err, { includeAuth: false })) {
              throw err;
            }
          }
        }

        const rawCandidates = [...pinHtmlMeta.ogImages];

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

        const dedupedUrls = [];
        const seenKeys = new Set();
        for (const candidate of rawCandidates) {
          if (dedupedUrls.length >= MAX_CAROUSEL_SLIDES) break;
          try {
            const absUrl = new URL(candidate, canonicalUrl).toString();
            const dedupeKey = absUrl.replace(
              /(\/\/i\.pinimg\.com\/)(?:originals|736x|564x|474x|236x)\//i,
              "$1*/",
            );
            if (seenKeys.has(dedupeKey)) continue;
            seenKeys.add(dedupeKey);
            dedupedUrls.push(absUrl);
          } catch {}
        }
        const resolvedUrls = await upgradePinimgUrlsBounded(dedupedUrls);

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
      if (isFatalMediaError(err, { includeAuth: false })) {
        throw err;
      }
    }

    return null;
  } finally {
    finalResponse?.body?.cancel?.().catch(() => {});
  }
}

export async function extractCarouselMetadata(url) {
  const resolved = await resolveTikTokUrl(url);

  // Never call yt-dlp on a TikTok /photo/ URL (yt-dlp throws Unsupported URL).
  if (resolved.isPhotoMode || /tiktok\.com/i.test(resolved.canonicalUrl)) {
    const ttMeta = await extractTikTokPhotoCarousel(resolved.canonicalUrl, { preResolved: resolved });
    if (ttMeta?.slideUrls?.length) {
      return ttMeta;
    }
    if (resolved.isPhotoMode) {
      return null;
    }
  }

  const isPin = isPinterestUrl(url) || isPinterestUrl(resolved.canonicalUrl);
  if (isPin) {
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
    if (isFatalMediaError(err)) {
      throw err;
    }
  }

  if (!isPin) {
    const htmlMeta = await resolvePinterestMedia(resolved.canonicalUrl);
    if (htmlMeta?.images?.length) {
      return {
        slideUrls: htmlMeta.images,
        audioUrl: null,
        title: htmlMeta.title,
        canonicalUrl: htmlMeta.canonicalUrl,
      };
    }
  }

  return null;
}
