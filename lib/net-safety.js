// lib/net-safety.js — URL/SSRF/IP validation, NSFW/domain filters, header checks, & bounded downloads
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const envPath = path.join(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  try {
    process.loadEnvFile?.(envPath);
  } catch (err) {
    console.warn("[downloader] Failed to load .env:", err.message);
  }
}

export const MAX_CAROUSEL_SLIDES = 10;
export const MAX_SLIDE_BYTES = 10 * 1024 * 1024; // 10 MB per slide image
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB max carousel audio
export const MAX_HTML_BYTES = 512 * 1024; // 512 KB cap for HTML metadata scraping
export const CAROUSEL_FETCH_TIMEOUT_MS = 15_000;
export const CAROUSEL_MAX_REDIRECTS = 5;
export const CAROUSEL_CONCURRENCY = 3;

export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const NSFW_TLD_REGEX = /\.(xxx|porn|sex|adult|cam)$/i;
const NSFW_PATH_REGEX = /(?:\/nsfw\/|\br\/nsfw\b|\b(?:hentai|rule34|xvideos|pornhub)\b)/i;
const NSFW_TITLE_REGEX = /\b(nsfw|18\+|porn|hentai|xxx|sex tape|onlyfans|nude|nudes)\b/i;
export const NSFW_BLOCK_MSG = "Blocked: NSFW or age-restricted content is not allowed.";
export const AUTH_REQUIRED_MSG =
  "This post is private, unavailable, or requires login.";

const BLOCKED_NSFW_HOSTS = new Set([
  "pornhub",
  "xvideos",
  "xnxx",
  "xhamster",
  "redtube",
  "youporn",
  "spankbang",
  "eporner",
  "hqporner",
  "beeg",
  "motherless",
  "rule34",
  "nhentai",
  "hanime",
  "hentaihaven",
  "e-hentai",
  "exhentai",
  "gelbooru",
  "danbooru",
  "sankakucomplex",
  "chaturbate",
  "stripchat",
  "livejasmin",
  "bongacams",
  "camsoda",
  "onlyfans",
  "fansly",
  "manyvids",
  "brazzers",
  "bangbros",
  "realitykings",
  "javhd",
  "missav",
  "jable",
  "supjav",
  "tokyomotion",
  "erome",
  "coomer",
  "kemono",
]);

const BLOCKED_GRABBER_DOMAINS = [
  "iplogger.org",
  "iplogger.com",
  "2no.co",
  "yip.su",
  "grabify.link",
  "blasze.tk",
  "ps3cfw.com",
  "bmwforum.co",
  "leancoding.co",
  "spottyfly.com",
  "stopify.co",
  "webhook.site",
  "requestbin.com",
  "pipedream.net",
  "canarytokens.com",
  "canarytokens.org",
  "interact.sh",
  "oastify.com",
  "burpcollaborator.net",
  "ngrok.io",
  "ngrok-free.app",
  "trycloudflare.com",
  "localtunnel.me",
  "serveo.net",
];

export const ALLOWED_MEDIA_DOMAINS = [
  "youtube.com",
  "youtu.be",
  "music.youtube.com",
  "tiktok.com",
  "vm.tiktok.com",
  "vt.tiktok.com",
  "tiktokcdn.com",
  "tiktokcdn-us.com",
  "tiktokcdn-eu.com",
  "tiktokcdn-in.com",
  "tiktokv.com",
  "tikwm.com",
  "ttwstatic.com",
  "musical.ly",
  "ibytedtos.com",
  "byteoversea.com",
  "muscdn.com",
  "instagram.com",
  "ddinstagram.com",
  "cdninstagram.com",
  "scontent.cdninstagram.com",
  "facebook.com",
  "fb.watch",
  "fb.com",
  "fbcdn.net",
  "twitter.com",
  "x.com",
  "twimg.com",
  "fxtwitter.com",
  "vxtwitter.com",
  "reddit.com",
  "redd.it",
  "v.redd.it",
  "i.redd.it",
  "soundcloud.com",
  "on.soundcloud.com",
  "pinterest.com",
  "pinterest.co.uk",
  "pinterest.ca",
  "pinterest.de",
  "pinterest.fr",
  "pinterest.jp",
  "pinterest.es",
  "pinterest.it",
  "pinterest.com.au",
  "pinterest.com.mx",
  "pinterest.co.kr",
  "pinterest.ph",
  "pin.it",
  "pinimg.com",
  "vimeo.com",
  "dailymotion.com",
  "twitch.tv",
  "clips.twitch.tv",
  "bilibili.com",
  "bilibili.tv",
  "threads.net",
  "streamable.com",
  "imgur.com",
  "i.imgur.com",
  "giphy.com",
  "media.giphy.com",
  "tenor.com",
  "media.tenor.com",
  "wikimedia.org",
  "discordapp.com",
  "discordapp.net",
];

export function userError(message, extra = {}) {
  const err = new Error(message);
  err.isUserSafe = true;
  return Object.assign(err, extra);
}

export function isFatalMediaError(err, { includeAuth = true, includeSecurity = true } = {}) {
  if (!err) return false;
  if (err.isContentBlock || err.isTimeout) return true;
  if (includeAuth && err.isAuthRequired) return true;
  const msg = String(err.message || "");
  if (/NSFW or age-restricted/i.test(msg)) return true;
  if (includeSecurity && /Blocked|Unsupported|Raw IP/i.test(msg)) return true;
  return false;
}

function safeDecodeUriComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

export function redactUrlCredentials(text) {
  return String(text || "").replace(/(https?|socks[45]h?):\/\/[^@\s/]+@/gi, "$1://[REDACTED]@");
}

export function assertSafeContentMetadata(title = "", ageLimit = 0) {
  if (
    (typeof ageLimit === "number" && ageLimit >= 18) ||
    NSFW_TITLE_REGEX.test(String(title || ""))
  ) {
    throw userError(NSFW_BLOCK_MSG, { isContentBlock: true });
  }
}

/**
 * Sanitize a media title for safe use as a filename (max 60 chars).
 */
export function sanitizeFileName(rawTitle) {
  const cleaned = String(rawTitle || "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim()
    .slice(0, 60);
  return cleaned || "audio";
}

/**
 * Reject playlist/text demuxer headers (HLS, ffconcat, PLS, XML/DASH/SMIL, SDP)
 * before passing an untrusted local file to ffprobe/ffmpeg.
 */
export async function assertSafeLocalMediaHeader(filePath) {
  const fd = await fs.promises.open(filePath, "r");
  let prefix = "";
  try {
    const buf = Buffer.alloc(1024);
    const { bytesRead } = await fd.read(buf, 0, 1024, 0);
    prefix = buf
      .subarray(0, bytesRead)
      .toString("latin1")
      .replace(/^\uFEFF|^\xEF\xBB\xBF/, "")
      .trimStart()
      .toLowerCase();
  } finally {
    await fd.close();
  }

  if (
    prefix.startsWith("#extm3u") ||
    prefix.startsWith("ffconcat") ||
    prefix.startsWith("[playlist]") ||
    prefix.startsWith("<?xml") ||
    prefix.startsWith("<smil") ||
    prefix.startsWith("<asx") ||
    prefix.startsWith("<mpd") ||
    /^v=0(?:\r?\n|$)/.test(prefix)
  ) {
    throw userError("Unsupported or unsafe media file.");
  }
}

function isPrivateOrReservedIpv4(ip, allowLoopback = false) {
  if (!net.isIPv4(ip)) return true;
  const [a, b, c] = ip.split(".").map(Number);
  if (a === 127) return !allowLoopback;
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function expandIpv6(rawIp) {
  let ip = rawIp.toLowerCase();
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4Part = ip.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split(".").map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblIdx = ip.indexOf("::");
  if (dblIdx !== -1) {
    if (ip.indexOf("::", dblIdx + 2) !== -1) return null;
    const left = dblIdx === 0 ? [] : ip.slice(0, dblIdx).split(":");
    const right = dblIdx + 2 === ip.length ? [] : ip.slice(dblIdx + 2).split(":");
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    const parts = [...left, ...Array(missing).fill("0"), ...right];
    if (parts.length !== 8) return null;
    const groups = parts.map((p) => (/^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : NaN));
    return groups.some(Number.isNaN) ? null : groups;
  }

  const parts = ip.split(":");
  if (parts.length !== 8) return null;
  const groups = parts.map((p) => (/^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : NaN));
  return groups.some(Number.isNaN) ? null : groups;
}

export function isPrivateOrReservedIp(rawIp, allowLoopback = false) {
  const ip = String(rawIp || "").split("%")[0].toLowerCase().trim();
  if (!ip) return true;

  if (net.isIPv4(ip)) {
    return isPrivateOrReservedIpv4(ip, allowLoopback);
  }

  const g = expandIpv6(ip);
  if (!g) return true; // fail closed on unparseable IP

  // :: unspecified
  if (g.every((v) => v === 0)) return true;

  // ::1 loopback
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
    return !allowLoopback;
  }

  // ::/96 deprecated IPv4-compatible
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true;
  }

  // ::ffff:0:0/96 IPv4-mapped
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const v4 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
    return isPrivateOrReservedIpv4(v4, allowLoopback);
  }

  // ::ffff:0:0:0/96 IPv4-translated
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return true;
  }

  // 64:ff9b::/96 (NAT64) and 64:ff9b:1::/48 (local-use NAT64)
  if (
    g[0] === 0x0064 &&
    g[1] === 0xff9b &&
    ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 0x0001)
  ) {
    return true;
  }

  // 100::/64 discard
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return true;
  }

  // 2001:db8::/32 documentation
  if (g[0] === 0x2001 && g[1] === 0x0db8) {
    return true;
  }

  // 2002::/16 6to4 (check embedded IPv4)
  if (g[0] === 0x2002) {
    const v4 = `${g[1] >> 8}.${g[1] & 255}.${g[2] >> 8}.${g[2] & 255}`;
    return isPrivateOrReservedIpv4(v4, allowLoopback);
  }

  // fc00::/7 ULA, fe80::/10 link-local, ff00::/8 multicast
  if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

// shortcut: pre-flight DNS lookup does not pin the IP inside yt-dlp; upgrade to an egress proxy if DNS rebinding is in threat model
export async function assertSafePublicUrl(
  rawUrl,
  { allowLoopbackForTests = false, allowAnyPublicDomain = false } = {},
) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw userError("Invalid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw userError("URL must start with http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw userError("Blocked: URLs with embedded credentials are not allowed.");
  }

  const allowLoopback = allowLoopbackForTests || process.env.ALLOW_LOOPBACK_TESTS === "1";
  const rawHost = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!rawHost) {
    throw userError("Invalid URL.");
  }
  const host = rawHost.replace(/^www\./, "");

  if (!allowLoopback && (host === "localhost" || host.endsWith(".localhost"))) {
    throw userError("Blocked private or local URL.");
  }

  if (net.isIP(rawHost)) {
    if (isPrivateOrReservedIp(rawHost, allowLoopback)) {
      throw userError("Blocked private or local URL.");
    }
    if (!allowLoopback) {
      throw userError("Raw IP URLs are blocked. Use a domain link instead.");
    }
    return parsed;
  }

  // Layer 1: Zero-latency NSFW TLD, domain label, and URL path check (before DNS lookup)
  const labels = host.split(".");
  const rawPathAndQuery = `${parsed.pathname}${parsed.search}`;
  const decodedPathAndQuery = safeDecodeUriComponent(rawPathAndQuery);
  if (
    NSFW_TLD_REGEX.test(host) ||
    labels.some((label) => BLOCKED_NSFW_HOSTS.has(label)) ||
    NSFW_PATH_REGEX.test(rawPathAndQuery) ||
    NSFW_PATH_REGEX.test(decodedPathAndQuery)
  ) {
    throw userError(NSFW_BLOCK_MSG, { isContentBlock: true });
  }

  // Layer 2: Block known IP-grabber, webhook, and canary domains (before DNS lookup)
  if (BLOCKED_GRABBER_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) {
    throw userError("Blocked IP grabber or tracking domain.");
  }

  // Layer 3: Strict verified media domain allowlist (prevents DNS-level IP leaks to unknown servers)
  const isLoopbackHost = allowLoopback && (host === "localhost" || host.endsWith(".localhost"));
  if (
    !allowAnyPublicDomain &&
    !isLoopbackHost &&
    process.env.ALLOW_ALL_DOMAINS !== "1" &&
    !ALLOWED_MEDIA_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))
  ) {
    throw userError(
      "Unsupported domain. Send a link from YouTube, TikTok, Instagram, Facebook, X, Reddit, Pinterest, or SoundCloud.",
    );
  }

  const records = await dns.promises.lookup(rawHost, { all: true, verbatim: true });

  if (!records.length || records.some((r) => isPrivateOrReservedIp(r.address, allowLoopback))) {
    throw userError("Blocked private or local URL.");
  }

  return parsed;
}

export async function fetchWithSafeRedirects(
  url,
  {
    initialParsed = null,
    timeoutMs = CAROUSEL_FETCH_TIMEOUT_MS,
    maxRedirects = CAROUSEL_MAX_REDIRECTS,
    headers = {},
    allowAnyPublicDomain = false,
    allowLoopbackForTests = false,
    redirectErrorMsg = "Too many or invalid redirects.",
    onHop = null,
    onRedirectTarget = null,
  } = {},
) {
  let currentUrl = url;
  let parsed = initialParsed;
  let res = null;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (hop > 0 || !parsed) {
      parsed = await assertSafePublicUrl(currentUrl, {
        allowAnyPublicDomain,
        allowLoopbackForTests,
      });
    }

    if (onHop) {
      const hopRes = await onHop({ currentUrl, parsed, hop });
      if (hopRes && Object.hasOwn(hopRes, "earlyReturn")) {
        return { earlyReturn: hopRes.earlyReturn, parsed, currentUrl, res: null };
      }
    }

    res = await fetch(currentUrl, {
      redirect: "manual",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        ...headers,
      },
    });

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get("location");
      res.body?.cancel?.().catch(() => {});
      if (!location || hop === maxRedirects) {
        throw userError(redirectErrorMsg);
      }
      const nextUrl = new URL(location, parsed).toString();
      if (onRedirectTarget) {
        const targetRes = await onRedirectTarget({ nextUrl, parsed, hop });
        if (targetRes && Object.hasOwn(targetRes, "earlyReturn")) {
          return { earlyReturn: targetRes.earlyReturn, parsed, currentUrl: nextUrl, res: null };
        }
      }
      currentUrl = nextUrl;
      continue;
    }
    break;
  }

  return { res, parsed, currentUrl };
}

/**
 * Safely fetch a remote file over HTTP(S) with per-hop SSRF/redirect checks,
 * optional response validation/early-exit hook, and bounded streaming via pipeline().
 */
export async function downloadSafeToFile(
  url,
  {
    destPath,
    resolveDestPath,
    maxBytes,
    timeoutMs = CAROUSEL_FETCH_TIMEOUT_MS,
    maxRedirects = CAROUSEL_MAX_REDIRECTS,
    headers = {},
    allowAnyPublicDomain = false,
    allowLoopbackForTests = false,
    redirectErrorMsg = "Too many or invalid redirects.",
    sizeErrorMsg = "File is over the size limit.",
    onResponse,
  },
) {
  const { res, parsed, currentUrl } = await fetchWithSafeRedirects(url, {
    timeoutMs,
    maxRedirects,
    headers,
    allowAnyPublicDomain,
    allowLoopbackForTests,
    redirectErrorMsg,
  });

  if (onResponse) {
    const hookRes = await onResponse({ res, parsed, currentUrl });
    if (hookRes && Object.hasOwn(hookRes, "earlyReturn")) {
      return { earlyReturn: hookRes.earlyReturn, parsed, res, currentUrl };
    }
  } else if (!res.ok) {
    res.body?.cancel?.().catch(() => {});
    throw new Error(`Failed to fetch URL (HTTP ${res?.status ?? "unknown"})`);
  }

  const contentLength = Number(res.headers.get("content-length") || 0);
  if (contentLength > maxBytes) {
    res.body?.cancel?.().catch(() => {});
    throw userError(sizeErrorMsg);
  }

  if (!res.body) {
    throw new Error("Empty response body");
  }

  const finalDestPath = resolveDestPath ? resolveDestPath({ res, parsed, currentUrl }) : destPath;
  let totalBytes = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, cb) {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        cb(userError(sizeErrorMsg));
        return;
      }
      cb(null, chunk);
    },
  });

  try {
    await pipeline(Readable.fromWeb(res.body), limiter, fs.createWriteStream(finalDestPath));
  } catch (err) {
    await fs.promises.unlink(finalDestPath).catch(() => {});
    throw err;
  }

  return { destPath: finalDestPath, parsed, res, currentUrl, bytes: totalBytes };
}

/**
 * Safely download a remote binary asset (image slide or audio track) with
 * manual redirect validation via assertSafePublicUrl and streaming size cap.
 */
export async function downloadSafeBinary(
  url,
  destPath,
  maxBytes,
  timeoutMs = CAROUSEL_FETCH_TIMEOUT_MS,
) {
  await downloadSafeToFile(url, {
    destPath,
    maxBytes,
    timeoutMs,
    maxRedirects: CAROUSEL_MAX_REDIRECTS,
    redirectErrorMsg: "Too many or invalid redirects while fetching slides.",
    sizeErrorMsg: "A slide or audio track in this post is over the size limit.",
    onResponse: ({ res }) => {
      if (!res.ok || !res.body) {
        res?.body?.cancel?.().catch(() => {});
        throw new Error(`Failed to fetch carousel asset (HTTP ${res?.status ?? "unknown"})`);
      }
    },
  });

  return destPath;
}
