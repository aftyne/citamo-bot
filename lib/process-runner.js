// lib/process-runner.js — temp dirs, cookie-per-job isolation, subprocess runner, & ffprobe codec inspection
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AUTH_REQUIRED_MSG,
  NSFW_BLOCK_MSG,
  assertSafeLocalMediaHeader,
  redactUrlCredentials,
  userError,
} from "./net-safety.js";

export const TEMP_ROOT = path.join(process.cwd(), "temp");
export const TIMEOUT_MS = 180_000; // 180s hard limit per external process
export const PROBE_INFO_TIMEOUT_MS = 12_000; // 12s fast metadata probe timeout

// Startup sweep: clear orphans from previous crashes without removing TEMP_ROOT itself
// (safe when TEMP_ROOT is a Docker tmpfs mount point).
fs.mkdirSync(TEMP_ROOT, { recursive: true });
for (const entry of fs.readdirSync(TEMP_ROOT)) {
  fs.rmSync(path.join(TEMP_ROOT, entry), { recursive: true, force: true });
}

export const FFMPEG_SAFE_INPUT_PROTOCOLS = ["-protocol_whitelist", "file,pipe"];
export const FFMPEG_THREAD_ARGS = ["-threads", "3"];
export const UNSAFE_FFMPEG_FORMATS = new Set([
  "hls",
  "applehttp",
  "concat",
  "sdp",
  "dash",
  "rtsp",
  "rtp",
  "tty",
  "bin",
]);

const COOKIES_BROWSER_REGEX = /^[a-z0-9_-]+(?::[a-z0-9_ .+-]+)?$/i;
let warnedMissingCookies = false;

export function getYtDlpCookieArgs(jobDir = null) {
  const cookiesFile = (process.env.YTDLP_COOKIES_FILE || "").trim();
  if (cookiesFile) {
    const resolvedPath = path.resolve(cookiesFile);
    try {
      if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
        if (jobDir) {
          const jobCookiesPath = path.join(jobDir, "cookies.txt");
          fs.copyFileSync(resolvedPath, jobCookiesPath);
          try {
            fs.chmodSync(jobCookiesPath, 0o600);
          } catch {}
          return ["--cookies", jobCookiesPath];
        }
        return ["--cookies", resolvedPath];
      }
    } catch {
      // fall through to warning
    }
    if (!warnedMissingCookies) {
      warnedMissingCookies = true;
      console.warn(
        `[downloader] YTDLP_COOKIES_FILE not found or not a file (${cookiesFile}); continuing without cookies.`,
      );
    }
    return [];
  }

  const browser = (process.env.YTDLP_COOKIES_FROM_BROWSER || "").trim();
  if (browser) {
    if (COOKIES_BROWSER_REGEX.test(browser) && !browser.startsWith("-")) {
      return ["--cookies-from-browser", browser];
    }
    if (!warnedMissingCookies) {
      warnedMissingCookies = true;
      console.warn(
        "[downloader] Ignoring invalid YTDLP_COOKIES_FROM_BROWSER value.",
      );
    }
  }
  return [];
}

export function classifyMatchFilterError(text = "") {
  const s = String(text || "");
  if (/does not pass filter\s*\(?[^)]*!is_live/i.test(s)) {
    return userError("Livestreams are not supported.", { isContentBlock: true });
  }
  if (/does not pass filter\s*\(?[^)]*duration/i.test(s)) {
    return userError("Media is too long to process.", { isContentBlock: true });
  }
  return userError(NSFW_BLOCK_MSG, { isContentBlock: true });
}

export function getYtDlpSecurityArgs(includeMatchFilter = true, extraMatchFilter = "", jobDir = null) {
  const args = ["--age-limit", "17", "--socket-timeout", "20"];
  if (includeMatchFilter) {
    const filter = extraMatchFilter
      ? `!is_live & age_limit <? 18 & ${extraMatchFilter}`
      : "!is_live & age_limit <? 18";
    args.push("--match-filter", filter);
  }
  if (process.env.YTDLP_PROXY) {
    args.push("--proxy", process.env.YTDLP_PROXY);
  }
  args.push(...getYtDlpCookieArgs(jobDir));
  return args;
}

const activeChildren = new Set();

function killChildTree(child) {
  if (!child) return;
  if (process.platform === "win32" && child.pid) {
    execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
  } else if (child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  } else {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

/**
 * Terminate all active subprocess trees (called during graceful shutdown).
 */
export function killActiveChildren() {
  for (const child of activeChildren) {
    killChildTree(child);
  }
  activeChildren.clear();
}

/**
 * Run a binary with array args (no shell), enforcing a single unified timeout
 * that kills the entire process tree and sanitizes user-facing errors.
 */
export function run(cmd, args, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let timedOut = false;

    const child = execFile(
      cmd,
      args,
      {
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        detached: process.platform !== "win32",
      },
      (err, stdout, stderr) => {
        activeChildren.delete(child);
        clearTimeout(timer);
        if (timedOut) {
          console.error(`[downloader] ${cmd} timed out after ${timeoutMs / 1000}s`);
          return reject(userError(`Timed out after ${timeoutMs / 1000}s. Try a shorter clip.`, { isTimeout: true }));
        }
        if (err) {
          if (!(cmd === "yt-dlp" && /No video formats found/i.test(stderr || ""))) {
            console.error(`[downloader] ${cmd} error:`, redactUrlCredentials(stderr || err.message));
          }
          if (
            /Sign in to confirm your age|age-restricted|inappropriate for some users/i.test(
              `${stderr}\n${stdout}`,
            )
          ) {
            return reject(userError(NSFW_BLOCK_MSG, { isContentBlock: true }));
          }
          if (/does not pass filter/i.test(`${stderr}\n${stdout}`)) {
            return reject(classifyMatchFilterError(`${stderr}\n${stdout}`));
          }
          if (
            /Instagram sent an empty media response|login required|rate-limit reached|not available.*logged-in|requested content is not available/i.test(
              stderr || "",
            )
          ) {
            return reject(userError(AUTH_REQUIRED_MSG, { isAuthRequired: true }));
          }
          const procErr = new Error(`${cmd} process failed`);
          procErr.rawStderr = stderr || err.message || "";
          return reject(procErr);
        }
        resolve(stdout);
      },
    );

    activeChildren.add(child);

    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
    }, timeoutMs);
  });
}

/**
 * Returns { video, audio, rFrameRate, duration } using ffprobe.
 */
export async function probeCodecs(filePath) {
  await assertSafeLocalMediaHeader(filePath);
  const out = await run(
    "ffprobe",
    [
      ...FFMPEG_SAFE_INPUT_PROTOCOLS,
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name,r_frame_rate,width,height:format=format_name,duration",
      "-of",
      "json",
      filePath,
    ],
    20_000,
  );
  const parsed = JSON.parse(out);
  const formatTokens = String(parsed.format?.format_name || "")
    .toLowerCase()
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (formatTokens.some((t) => UNSAFE_FFMPEG_FORMATS.has(t))) {
    throw userError("Unsupported or unsafe media file.");
  }

  const streams = parsed.streams || [];
  const videoStreams = streams.filter((s) => s.codec_type === "video");
  for (const vs of videoStreams) {
    const width = Number(vs?.width || 0);
    const height = Number(vs?.height || 0);
    if (width > 8192 || height > 8192 || width * height > 33_554_432) {
      throw userError("Image is too large (max 8192px or 32 MP).");
    }
  }
  const videoStream = videoStreams[0];

  const audioStream = streams.find((s) => s.codec_type === "audio");
  const duration = Number(parsed.format?.duration ?? 0);
  return {
    video: videoStream?.codec_name ?? null,
    audio: audioStream?.codec_name ?? null,
    rFrameRate: videoStream?.r_frame_rate ?? null,
    duration: Number.isFinite(duration) ? duration : 0,
  };
}

export async function withJobDir(prefix, fn) {
  const dirName = prefix ? `${prefix}_${crypto.randomUUID()}` : crypto.randomUUID();
  const jobDir = path.join(TEMP_ROOT, dirName);
  fs.mkdirSync(jobDir, { recursive: true });
  const cleanup = () =>
    fs.promises.rm(jobDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  try {
    return await fn(jobDir, cleanup);
  } catch (err) {
    await cleanup().catch(() => {});
    throw err;
  }
}

export async function runYtDlpEphemeral(buildArgs, timeoutMs) {
  if (!(process.env.YTDLP_COOKIES_FILE || "").trim()) {
    return run("yt-dlp", buildArgs(null), timeoutMs);
  }
  return withJobDir("ytdlp", async (dir, cleanup) => {
    try {
      return await run("yt-dlp", buildArgs(dir), timeoutMs);
    } finally {
      await cleanup().catch(() => {});
    }
  });
}
