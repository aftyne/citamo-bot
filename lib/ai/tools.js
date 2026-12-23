import {
  assertSafePublicUrl,
  MAX_IMAGE_TARGET_BYTES,
  MAX_VIDEO_TARGET_BYTES,
  MIN_IMAGE_TARGET_BYTES,
  MIN_VIDEO_TARGET_BYTES,
  parseClipArgs,
  redactUrlCredentials,
  selectCompressPresets,
} from "../../downloader.js";
import {
  SOUND_STICKER_DEFAULT_DURATION_SEC,
  SOUND_STICKER_MAX_DURATION_SEC,
} from "../../sticker.js";
import { sanitizeTextStickerInput } from "../text-sticker.js";
import { parseTimestamp } from "../clip.js";

const MB = 1024 * 1024;
const MAX_URL_LEN = 2048;

export const AI_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "download_media",
      description:
        "Download a video, photo carousel, or MP3 audio from a supported social media URL.",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "The http/https media URL provided by the user.",
          },
          audio_only: {
            type: "boolean",
            description: "Set true if the user explicitly asked for MP3 / audio only.",
          },
        },
        required: ["url"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "clip_video",
      description: "Download and trim a video URL between start and end timestamps.",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "The http/https video URL provided by the user.",
          },
          start: {
            type: "string",
            description: "Start timestamp, e.g. '0:10' or '10s'.",
          },
          end: {
            type: "string",
            description: "End timestamp, e.g. '0:30' or '30s'.",
          },
        },
        required: ["url", "start", "end"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "make_sticker",
      description:
        "Create a silent WhatsApp WebP sticker (static or animated) from an attached/quoted image, GIF, or short video, OR directly from an image, Pinterest, TikTok, Instagram, YouTube, or video URL.",
      parameters: {
        type: "object",
        properties: {
          source: {
            type: "string",
            enum: ["attached", "quoted"],
            description: "Use when converting an attached or quoted image, GIF, or short video.",
          },
          url: {
            type: "string",
            description: "Use when creating a silent sticker directly from an image, Pinterest, TikTok, or video URL.",
          },
          crop: {
            type: "boolean",
            description: "Set true to square-crop instead of padding.",
          },
          nobg: {
            type: "boolean",
            description: "Set true to remove a plain solid background (static images only).",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "make_sound_sticker",
      description:
        "Create a WhatsApp sound sticker (sticker with playable audio, supported by Citamo Bot) from a video/TikTok/social media URL, an attached/quoted video with audio, or a visual + audio pair.",
      parameters: {
        type: "object",
        properties: {
          source: {
            type: "string",
            enum: ["attached", "quoted"],
            description: "Attached or quoted visual/video source.",
          },
          url: {
            type: "string",
            description: "Video, TikTok, or social media URL (or audio/visual URL when paired with attached/quoted media).",
          },
          audio_source: {
            type: "string",
            enum: ["attached", "quoted"],
            description: "Optional separate attached or quoted audio/voice-note/video source to pair with a visual.",
          },
          crop: {
            type: "boolean",
            description: "Set true to square-crop instead of padding.",
          },
          duration_sec: {
            type: "integer",
            description: "Optional audio clip duration in seconds (1 to 10, default 6).",
          },
          start_time: {
            type: "string",
            description: "Optional start timestamp (e.g. '0:15', '1:05', or '15s', default '0:00').",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "make_text_sticker",
      description:
        "Create a white-background black justified text sticker (brat style, same as .cst) from a short text string (max 120 chars, no emojis).",
      parameters: {
        type: "object",
        properties: {
          text: {
            type: "string",
            description: "The text to render on the sticker (max 120 chars).",
          },
        },
        required: ["text"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "resize_image",
      description: "Resize an attached or quoted static image by percentage (5-99%) or preset.",
      parameters: {
        type: "object",
        properties: {
          source: {
            type: "string",
            enum: ["attached", "quoted"],
            description: "Whether the image is attached to the message or quoted/replied to.",
          },
          percent: {
            type: "integer",
            description: "Target resize percentage between 5 and 99.",
          },
          preset: {
            type: "string",
            enum: ["75", "50", "25"],
            description: "Optional quick percentage preset ('75', '50', or '25').",
          },
        },
        required: ["source"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "compress_media",
      description: "Compress an attached or quoted local image or video to stay under a target size in MB.",
      parameters: {
        type: "object",
        properties: {
          source: {
            type: "string",
            enum: ["attached", "quoted"],
            description: "Whether the media is attached to the message or quoted/replied to.",
          },
          target_mb: {
            type: "number",
            description: "Optional target size in megabytes (e.g. 0.5 for 500 KB, 10 for 10 MB).",
          },
        },
        required: ["source"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_command_guide",
      description:
        "Look up Citamo Bot commands and usage instructions. Use topic='all' when the user asks to list all commands or features (sends the full formatted command list directly), or pass a command/feature name (e.g. 'csc', 'cscs', 'cpdf', 'cpng', 'cclip', 'crs', 'ccomp', 'cdl', 'cmp3', 'sticker', 'pdf') when the user asks how to use one.",
      parameters: {
        type: "object",
        properties: {
          topic: {
            type: "string",
            description: "Use 'all' for the full command list, or a specific command/feature name.",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_image",
      description:
        "Inspect or read an attached or quoted photo, screenshot, image document, or sticker. Only call this when the user asks about what is in the image/sticker (not when they want to make a sticker, resize, or compress it).",
      parameters: {
        type: "object",
        properties: {
          source: {
            type: "string",
            enum: ["attached", "quoted"],
            description: "Whether the image or sticker is attached to the message or quoted/replied to.",
          },
        },
        required: ["source"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_audio",
      description:
        "Listen to a quoted (replied-to) WhatsApp voice note or audio clip. Strict reply-only: only works when the user replied directly to the voice note/audio while calling you, and asks what it says, to summarize, translate, or respond to it (not when they want to make a sound sticker).",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_url",
      description:
        "Read and analyze a webpage, article, direct image/Pinterest link, or social video link metadata (YouTube, TikTok, Instagram, X, Reddit, etc.). Only call this when the user asks what a link is about or wants a summary/explanation (not when they want to download or clip it).",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "The http/https URL provided by the user to inspect.",
          },
        },
        required: ["url"],
        additionalProperties: false,
      },
    },
  },
];

function isPlainObject(val) {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function validateUrlField(rawUrl) {
  if (typeof rawUrl !== "string") {
    return { ok: false, error: "URL must be a string." };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LEN || !/^https?:\/\/\S+$/i.test(trimmed)) {
    return { ok: false, error: "Invalid or missing http/https URL." };
  }
  return { ok: true, value: trimmed };
}

function validateSourceField(rawSource) {
  if (rawSource !== "attached" && rawSource !== "quoted") {
    return { ok: false, error: "source must be 'attached' or 'quoted'." };
  }
  return { ok: true, value: rawSource };
}

export function validateToolCall(name, rawArgs, mediaContext = {}) {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, error: "Tool arguments must be a JSON object." };
  }

  if (name === "download_media") {
    const urlRes = validateUrlField(rawArgs.url);
    if (!urlRes.ok) return urlRes;
    if (rawArgs.audio_only !== undefined && typeof rawArgs.audio_only !== "boolean") {
      return { ok: false, error: "audio_only must be a boolean." };
    }
    return {
      ok: true,
      name,
      args: { url: urlRes.value, audioOnly: Boolean(rawArgs.audio_only) },
    };
  }

  if (name === "clip_video") {
    const urlRes = validateUrlField(rawArgs.url);
    if (!urlRes.ok) return urlRes;
    if (typeof rawArgs.start !== "string" || typeof rawArgs.end !== "string") {
      return { ok: false, error: "start and end timestamps must be strings." };
    }
    const start = rawArgs.start.trim();
    const end = rawArgs.end.trim();
    if (!start || !end || start.length > 32 || end.length > 32) {
      return { ok: false, error: "Invalid start or end timestamp." };
    }
    let parsedRange;
    try {
      parsedRange = parseClipArgs([start, end], { allowUrl: false });
    } catch (err) {
      return { ok: false, error: err?.message || "Invalid clip time range." };
    }
    if (!parsedRange.hasRange) {
      return { ok: false, error: "Both start and end timestamps are required." };
    }
    return {
      ok: true,
      name,
      args: { url: urlRes.value, start, end, parsedRange },
    };
  }

  if (name === "make_sticker") {
    if (rawArgs.crop !== undefined && typeof rawArgs.crop !== "boolean") {
      return { ok: false, error: "crop must be a boolean." };
    }
    if (rawArgs.nobg !== undefined && typeof rawArgs.nobg !== "boolean") {
      return { ok: false, error: "nobg must be a boolean." };
    }
    const hasSource = rawArgs.source !== undefined;
    const hasUrl = rawArgs.url !== undefined;
    if (!hasSource && !hasUrl) {
      return { ok: false, error: "Provide either 'source' or 'url'." };
    }
    if (hasSource && hasUrl) {
      return { ok: false, error: "Provide either 'source' or 'url', not both." };
    }

    if (hasUrl) {
      const urlRes = validateUrlField(rawArgs.url);
      if (!urlRes.ok) return urlRes;
      return {
        ok: true,
        name,
        args: {
          source: null,
          url: urlRes.value,
          crop: Boolean(rawArgs.crop),
          removeBg: Boolean(rawArgs.nobg),
          targetMsg: null,
          mediaInfo: null,
        },
      };
    }

    const srcRes = validateSourceField(rawArgs.source);
    if (!srcRes.ok) return srcRes;
    const slot = mediaContext[srcRes.value];
    if (!slot?.sticker || !slot?.targetMsg) {
      return {
        ok: false,
        error: `No supported ${srcRes.value} image, GIF, or short video found for sticker.`,
      };
    }
    return {
      ok: true,
      name,
      args: {
        source: srcRes.value,
        url: null,
        crop: Boolean(rawArgs.crop),
        removeBg: Boolean(rawArgs.nobg),
        targetMsg: slot.targetMsg,
        mediaInfo: slot.sticker,
      },
    };
  }

  if (name === "make_sound_sticker") {
    if (rawArgs.crop !== undefined && typeof rawArgs.crop !== "boolean") {
      return { ok: false, error: "crop must be a boolean." };
    }
    let durationSec = SOUND_STICKER_DEFAULT_DURATION_SEC;
    if (rawArgs.duration_sec !== undefined) {
      if (
        !Number.isInteger(rawArgs.duration_sec) ||
        rawArgs.duration_sec < 1 ||
        rawArgs.duration_sec > SOUND_STICKER_MAX_DURATION_SEC
      ) {
        return {
          ok: false,
          error: `duration_sec must be an integer between 1 and ${SOUND_STICKER_MAX_DURATION_SEC}.`,
        };
      }
      durationSec = rawArgs.duration_sec;
    }

    const hasSource = rawArgs.source !== undefined;
    const hasAudioSource = rawArgs.audio_source !== undefined;
    const hasUrl = rawArgs.url !== undefined;
    if (!hasSource && !hasAudioSource && !hasUrl) {
      return { ok: false, error: "Provide 'url', 'source', or 'audio_source'." };
    }
    if (hasSource && hasAudioSource && hasUrl) {
      return { ok: false, error: "Provide at most two of 'source', 'audio_source', and 'url'." };
    }

    let source = null;
    if (hasSource) {
      const srcRes = validateSourceField(rawArgs.source);
      if (!srcRes.ok) return srcRes;
      source = srcRes.value;
    }

    let audioSource = null;
    if (hasAudioSource) {
      const audioRes = validateSourceField(rawArgs.audio_source);
      if (!audioRes.ok) return { ok: false, error: "audio_source must be 'attached' or 'quoted'." };
      audioSource = audioRes.value;
    }

    let url = null;
    if (hasUrl) {
      const urlRes = validateUrlField(rawArgs.url);
      if (!urlRes.ok) return urlRes;
      url = urlRes.value;
    }

    const crop = Boolean(rawArgs.crop);

    let startSec = 0;
    if (rawArgs.start_time !== undefined && rawArgs.start_time !== "") {
      if (typeof rawArgs.start_time !== "string") {
        return { ok: false, error: "start_time must be a timestamp string like '0:15' or '15s'." };
      }
      const parsedStart = parseTimestamp(rawArgs.start_time);
      if (parsedStart === null) {
        return { ok: false, error: "Invalid start_time. Use formats like '0:15', '1:05', or '15s'." };
      }
      startSec = parsedStart;
    }

    if (source && audioSource) {
      const visualSlot = mediaContext[source];
      if (!visualSlot?.sticker || !visualSlot?.targetMsg) {
        return {
          ok: false,
          error: `No supported ${source} image, GIF, or video found for sound sticker.`,
        };
      }
      if (source === audioSource) {
        if (visualSlot.audio?.kind !== "video") {
          return {
            ok: false,
            error: "Need a video with audio, or provide a separate audio or URL to pair with this image.",
          };
        }
        return {
          ok: true,
          name,
          args: {
            visualTargetMsg: visualSlot.targetMsg,
            visualInfo: visualSlot.sticker,
            audioTargetMsg: null,
            audioInfo: null,
            sameVideoSource: true,
            url: null,
            crop,
            durationSec,
            startSec,
          },
        };
      }
      const audioSlot = mediaContext[audioSource];
      if (!audioSlot?.audio || !audioSlot?.targetMsg) {
        return {
          ok: false,
          error: `No ${audioSource} audio or video found for sound sticker.`,
        };
      }
      return {
        ok: true,
        name,
        args: {
          visualTargetMsg: visualSlot.targetMsg,
          visualInfo: visualSlot.sticker,
          audioTargetMsg: audioSlot.targetMsg,
          audioInfo: audioSlot.audio,
          sameVideoSource: false,
          url: null,
          crop,
          durationSec,
          startSec,
        },
      };
    }

    if (source && url) {
      const visualSlot = mediaContext[source];
      if (!visualSlot?.sticker || !visualSlot?.targetMsg) {
        return {
          ok: false,
          error: `No supported ${source} image, GIF, or video found for sound sticker.`,
        };
      }
      return {
        ok: true,
        name,
        args: {
          visualTargetMsg: visualSlot.targetMsg,
          visualInfo: visualSlot.sticker,
          audioTargetMsg: null,
          audioInfo: null,
          sameVideoSource: false,
          url,
          crop,
          durationSec,
          startSec,
        },
      };
    }

    if (audioSource && url) {
      const audioSlot = mediaContext[audioSource];
      if (!audioSlot?.audio || !audioSlot?.targetMsg) {
        return {
          ok: false,
          error: `No ${audioSource} audio or video found for sound sticker.`,
        };
      }
      return {
        ok: true,
        name,
        args: {
          visualTargetMsg: null,
          visualInfo: null,
          audioTargetMsg: audioSlot.targetMsg,
          audioInfo: audioSlot.audio,
          sameVideoSource: false,
          url,
          crop,
          durationSec,
          startSec,
        },
      };
    }

    if (source) {
      const visualSlot = mediaContext[source];
      if (!visualSlot?.sticker || !visualSlot?.targetMsg) {
        return {
          ok: false,
          error: `No supported ${source} image, GIF, or video found for sound sticker.`,
        };
      }
      if (visualSlot.audio?.kind !== "video") {
        return {
          ok: false,
          error: "Need a video with audio, or provide a separate audio or URL to pair with this image.",
        };
      }
      return {
        ok: true,
        name,
        args: {
          visualTargetMsg: visualSlot.targetMsg,
          visualInfo: visualSlot.sticker,
          audioTargetMsg: null,
          audioInfo: null,
          sameVideoSource: true,
          url: null,
          crop,
          durationSec,
          startSec,
        },
      };
    }

    if (audioSource) {
      return {
        ok: false,
        error: "Need a visual (image, GIF, video, or URL) to pair with this audio.",
      };
    }

    return {
      ok: true,
      name,
      args: {
        visualTargetMsg: null,
        visualInfo: null,
        audioTargetMsg: null,
        audioInfo: null,
        sameVideoSource: false,
        url,
        crop,
        durationSec,
        startSec,
      },
    };
  }

  if (name === "make_text_sticker") {
    if (typeof rawArgs.text !== "string") {
      return { ok: false, error: "text must be a string." };
    }
    try {
      const cleaned = sanitizeTextStickerInput(rawArgs.text);
      return {
        ok: true,
        name,
        args: { text: cleaned },
      };
    } catch (err) {
      return { ok: false, error: err?.message || "Invalid text for sticker." };
    }
  }

  if (name === "resize_image") {
    const srcRes = validateSourceField(rawArgs.source);
    if (!srcRes.ok) return srcRes;

    let percent = null;
    if (rawArgs.percent !== undefined) {
      if (!Number.isInteger(rawArgs.percent) || rawArgs.percent < 5 || rawArgs.percent > 99) {
        return { ok: false, error: "percent must be an integer between 5 and 99." };
      }
      percent = rawArgs.percent;
    } else if (rawArgs.preset !== undefined) {
      if (rawArgs.preset !== "75" && rawArgs.preset !== "50" && rawArgs.preset !== "25") {
        return { ok: false, error: "preset must be '75', '50', or '25'." };
      }
      percent = Number(rawArgs.preset);
    } else {
      return { ok: false, error: "Provide percent (5-99) or preset ('75', '50', '25')." };
    }

    const slot = mediaContext[srcRes.value];
    if (!slot?.resize || !slot?.targetMsg) {
      return { ok: false, error: `No ${srcRes.value} image found to resize.` };
    }
    if (slot.resize.kind === "gif") {
      return { ok: false, error: "Animated GIFs cannot be resized; send a static image." };
    }
    return {
      ok: true,
      name,
      args: {
        source: srcRes.value,
        percent,
        targetMsg: slot.targetMsg,
        mediaInfo: slot.resize,
      },
    };
  }

  if (name === "compress_media") {
    const srcRes = validateSourceField(rawArgs.source);
    if (!srcRes.ok) return srcRes;

    const slot = mediaContext[srcRes.value];
    if (!slot?.compress || !slot?.targetMsg) {
      return { ok: false, error: `No ${srcRes.value} image or video found to compress.` };
    }
    if (slot.compress.kind === "gif") {
      return { ok: false, error: "Animated GIFs are not supported for compression." };
    }

    const isVideo = slot.compress.kind === "video";
    const minBytes = isVideo ? MIN_VIDEO_TARGET_BYTES : MIN_IMAGE_TARGET_BYTES;
    const maxBytes = isVideo ? MAX_VIDEO_TARGET_BYTES : MAX_IMAGE_TARGET_BYTES;

    let targetBytes;
    if (rawArgs.target_mb !== undefined) {
      if (typeof rawArgs.target_mb !== "number" || !Number.isFinite(rawArgs.target_mb) || rawArgs.target_mb <= 0) {
        return { ok: false, error: "target_mb must be a positive number." };
      }
      targetBytes = Math.round(rawArgs.target_mb * MB);
      if (targetBytes < minBytes || targetBytes > maxBytes) {
        return {
          ok: false,
          error: isVideo
            ? "Video target size must be between 0.5 MB and 48 MB."
            : "Image target size must be between 0.02 MB (20 KB) and 15 MB.",
        };
      }
    } else if (slot.compress.fileLength > 0) {
      const presets = selectCompressPresets(slot.compress.kind, slot.compress.fileLength);
      if (presets.length > 0) {
        targetBytes = presets[Math.floor(presets.length / 2)];
      } else if (isVideo) {
        targetBytes = slot.compress.fileLength <= 10 * MB ? 5 * MB : 10 * MB;
      } else {
        targetBytes = slot.compress.fileLength <= 512 * 1024 ? 200 * 1024 : 500 * 1024;
      }
    } else if (isVideo) {
      targetBytes = 10 * MB;
    } else {
      targetBytes = 500 * 1024;
    }

    return {
      ok: true,
      name,
      args: {
        source: srcRes.value,
        targetBytes,
        targetMsg: slot.targetMsg,
        mediaInfo: slot.compress,
      },
    };
  }

  if (name === "get_command_guide") {
    let topic = "all";
    if (rawArgs.topic !== undefined) {
      if (typeof rawArgs.topic !== "string") {
        return { ok: false, error: "topic must be a string." };
      }
      const trimmed = rawArgs.topic.trim();
      if (trimmed.length > 80) {
        return { ok: false, error: "topic is too long (max 80 chars)." };
      }
      if (trimmed) topic = trimmed;
    }
    return {
      ok: true,
      name,
      args: { topic },
    };
  }

  if (name === "inspect_image") {
    const srcRes = validateSourceField(rawArgs.source);
    if (!srcRes.ok) return srcRes;

    const slot = mediaContext[srcRes.value];
    if (!slot?.inspect || !slot?.targetMsg) {
      return { ok: false, error: `No ${srcRes.value} image or sticker found to inspect.` };
    }
    return {
      ok: true,
      name,
      args: {
        source: srcRes.value,
        targetMsg: slot.targetMsg,
        mediaInfo: slot.inspect,
      },
    };
  }

  if (name === "inspect_audio") {
    const slot = mediaContext.quoted;
    if (!slot?.inspectAudio || !slot?.targetMsg) {
      if (slot?.audio?.kind === "audio") {
        return {
          ok: false,
          error:
            "To listen to a voice note, the user must reply directly to a regular (non-view-once) voice note or audio while calling you by name or @mention.",
        };
      }
      return { ok: false, error: "No quoted voice note or audio found to listen to." };
    }
    return {
      ok: true,
      name,
      args: {
        targetMsg: slot.targetMsg,
        mediaInfo: slot.inspectAudio,
      },
    };
  }

  if (name === "inspect_url") {
    const urlRes = validateUrlField(rawArgs.url);
    if (!urlRes.ok) return urlRes;
    return {
      ok: true,
      name,
      args: { url: urlRes.value },
    };
  }

  return { ok: false, error: `Unknown tool: ${String(name || "")}` };
}

export async function executeToolCall(
  toolCall,
  {
    msg,
    senderJid,
    mediaContext,
    commandRunners,
    checkJobRateLimit,
    assertSafeUrl = assertSafePublicUrl,
  },
) {
  const fnName = toolCall?.function?.name;
  const rawArgPayload = toolCall?.function?.arguments;

  let parsedArgs;
  if (typeof rawArgPayload === "string") {
    try {
      parsedArgs = JSON.parse(rawArgPayload);
    } catch {
      return { ok: false, error: "Invalid JSON tool arguments." };
    }
  } else {
    parsedArgs = rawArgPayload;
  }

  const validation = validateToolCall(fnName, parsedArgs, mediaContext);
  if (!validation.ok) {
    return { ok: false, error: validation.error };
  }

  if (validation.name !== "get_command_guide") {
    const { limited } = checkJobRateLimit(senderJid);
    if (limited) {
      return {
        ok: false,
        error: "Rate limited. Tell the user to wait a few seconds before another media request.",
      };
    }
  }

  try {
    if (validation.args.url) {
      await assertSafeUrl(
        validation.args.url,
        validation.name === "inspect_url" ? { allowAnyPublicDomain: true } : undefined,
      );
    }

    if (validation.name === "get_command_guide") {
      return await commandRunners.guide(msg, validation.args);
    }

    if (validation.name === "download_media") {
      return await commandRunners.download(msg, validation.args);
    }
    if (validation.name === "clip_video") {
      return await commandRunners.clip(msg, validation.args);
    }
    if (validation.name === "make_sticker") {
      return await commandRunners.sticker(msg, validation.args);
    }
    if (validation.name === "make_sound_sticker") {
      return await commandRunners.soundSticker(msg, validation.args);
    }
    if (validation.name === "make_text_sticker") {
      return await commandRunners.textSticker(msg, validation.args);
    }
    if (validation.name === "resize_image") {
      return await commandRunners.resize(msg, validation.args);
    }
    if (validation.name === "compress_media") {
      return await commandRunners.compress(msg, validation.args);
    }
    if (validation.name === "inspect_image") {
      return await commandRunners.inspectImage(msg, validation.args);
    }
    if (validation.name === "inspect_audio") {
      return await commandRunners.inspectAudio(msg, validation.args);
    }
    if (validation.name === "inspect_url") {
      return await commandRunners.inspectUrl(msg, validation.args);
    }
    return { ok: false, error: `Unsupported tool: ${validation.name}` };
  } catch (err) {
    if (err?.isUserSafe && err.message) {
      return { ok: false, error: String(err.message).slice(0, 200) };
    }
    console.error("[ai/tools] Tool execution error:", redactUrlCredentials(err?.message || err));
    return { ok: false, error: "Media command failed." };
  }
}
