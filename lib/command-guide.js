export const HELP_TEXT = `*Citamo Bot commands*

*Video & audio*
\`.c <url>\`: HD video or photo carousel
\`.cs <url>\`: Status HD video (auto-splits over 60s)
\`.cclip [range] [url]\` (\`.cc\`): Clip a video (reply, caption, or URL)
\`.cdl <url>\`: Pick MP4 or MP3
\`.cdl mp4 <url>\` / \`.cdl mp3 <url>\`: Direct download

*Stickers* _(reply, caption, or URL)_
\`.csc [crop] [nobg] [url]\`: Static or animated sticker
\`.cscs [crop] [1-10s] [url]\`: Sticker with sound (default 6s)
\`.cst <text>\`: Justified text sticker _(or reply to text)_
\`.cimg\`: Sticker to PNG _(reply)_
\`.cvid\` / \`.cgif\`: Animated sticker to MP4 or GIF _(reply)_

*Images & PDF* _(reply, caption, or URL)_
\`.crs [5-99%] [img] [url]\`: Resize image by percentage
\`.ccomp [size] [img|vid]\`: Compress image or video to target size
\`.cpdf [fit] [name]\`: Combine images and/or PDFs into one PDF
\`.cpng [pages] [img] [url]\`: PDF to PNG

Sites: YouTube, TikTok, Instagram, Facebook, X, Reddit, Pinterest, SoundCloud.`;

export const COMMAND_GUIDES = [
  {
    id: "c",
    syntax: ".c <url>",
    aliases: ["c"],
    keywords: ["c", "download", "dl", "video", "carousel", "tiktok", "instagram", "youtube", "pinterest"],
    summary: "Download an HD video or photo carousel from a link (<= 50 MB sent as inline video, > 50 MB as document).",
    example: ".c https://vt.tiktok.com/...",
  },
  {
    id: "cs",
    syntax: ".cs <url>",
    aliases: ["cs"],
    keywords: ["cs", "status", "story", "whatsapp status"],
    summary: "Optimize a video for WhatsApp Status HD (preserves native FPS, auto-splits into 58s parts if > 60s; carousels become a 1080x1920 slideshow).",
    example: ".cs https://youtu.be/...",
  },
  {
    id: "cdl",
    syntax: ".cdl <url> | .cdl mp4 <url> | .cdl mp3 <url>",
    aliases: ["cdl"],
    keywords: ["cdl", "mp3", "mp4", "audio", "music", "lagu"],
    summary: "Interactive MP4/MP3 menu (reply 1 or 2), or direct MP4 video / MP3 audio download.",
    example: ".cdl mp3 https://youtu.be/...",
  },
  {
    id: "cclip",
    syntax: ".cclip [range] [url] (alias: .cc)",
    aliases: ["cclip", "cc"],
    keywords: ["cclip", "cc", "clip", "trim", "cut", "potong", "video"],
    summary: "Trim a video (reply, caption, or URL) to a time range (max 2 min clip, <= 100 MB local video). Omit range for an interactive prompt.",
    example: ".cclip 0:10-0:30 https://youtu.be/... or reply .cc 10s 30s",
  },
  {
    id: "csc",
    syntax: ".csc [crop] [nobg] [url]",
    aliases: ["csc"],
    keywords: ["csc", "sticker", "stiker"],
    summary: "Create a 512x512 WebP sticker (static or animated) from reply, caption, or URL (direct image/GIF, Pinterest, TikTok, Instagram, YouTube; <= 15 MB). Optional: crop (square fill), nobg (remove plain solid background on static images).",
    example: ".csc crop nobg or .csc https://vt.tiktok.com/...",
  },
  {
    id: "cscs",
    syntax: ".cscs [crop] [1-10s] [url]",
    aliases: ["cscs"],
    keywords: ["cscs", "sound sticker", "stiker suara", "stiker bersuara", "audio sticker", "sticker", "stiker", "audio"],
    summary: "Create a WhatsApp sound sticker with playable audio (1-10s, default 6s; <= 15 MB per file). Works with video reply/caption, video/TikTok URL, or visual + audio pair (reply image to audio, or send one and follow the 2-step prompt). Optional: crop, 1-10s.",
    example: ".cscs 8s https://vt.tiktok.com/...",
  },
  {
    id: "cst",
    syntax: ".cst <text>",
    aliases: ["cst"],
    keywords: ["cst", "text sticker", "stiker teks", "stiker tulisan", "brat", "sticker", "stiker"],
    summary: "Create a white-background black justified text sticker (brat style; max 120 chars, no emojis). Send text after .cst or reply to a text message. Preserves exact casing and manual line breaks.",
    example: ".cst serah gua lah",
  },
  {
    id: "cimg",
    syntax: ".cimg | .cvid | .cgif",
    aliases: ["cimg", "cvid", "cgif"],
    keywords: ["cimg", "cvid", "cgif", "sticker to", "stiker ke", "convert sticker", "sticker", "stiker"],
    summary: "Reply to a sticker (<= 2 MB) to convert it to PNG (.cimg), MP4 video (.cvid, animated stickers only), or GIF (.cgif, animated stickers only).",
    example: "Reply to a sticker with .cimg or .cvid",
  },
  {
    id: "crs",
    syntax: ".crs [5-99%] [img] [url]",
    aliases: ["crs"],
    keywords: ["crs", "resize", "ukuran", "image", "gambar"],
    summary: "Resize a static image (reply, caption, or URL; <= 20 MB; no GIFs) by 5-99%, or omit percentage for preset menu (75%, 50%, 25%, custom with size estimate). Add img to send inline instead of document.",
    example: ".crs 50% or .crs 50% img",
  },
  {
    id: "ccomp",
    syntax: ".ccomp [size] [img|vid]",
    aliases: ["ccomp"],
    keywords: ["ccomp", "compress", "kompres", "target size", "image", "gambar", "video"],
    summary: "Compress a local image (<= 20 MB, target 20 KB-15 MB) or video (<= 100 MB, <= 10 min, target 0.5-48 MB) to stay under a target size. Omit size for presets. Add img or vid to send inline instead of document.",
    example: ".ccomp 500kb or .ccomp 10mb vid",
  },
  {
    id: "cpdf",
    syntax: ".cpdf [fit] [name]",
    aliases: ["cpdf"],
    keywords: ["cpdf", "pdf", "pdf merge", "gabung pdf", "image to pdf", "gambar ke pdf", "merge", "image", "gambar"],
    summary: "Combine up to 20 images and/or PDFs into one PDF (20 MB/file, 50 MB total/output, 100 pages max, 3-min session). Send .cpdf [fit] [name] (or reply/caption first file), send more files, then reply done (also supports undo, list, cancel). fit scales images onto A4 pages.",
    example: ".cpdf fit tugas_kuliah",
  },
  {
    id: "cpng",
    syntax: ".cpng [pages] [img] [url]",
    aliases: ["cpng"],
    keywords: ["cpng", "pdf", "pdf to png", "pdf ke gambar", "pdf to image"],
    summary: "Convert PDF pages to PNG (reply, caption, or URL; <= 20 MB, max 10 pages per run). Optional page range (1-3, 1,3,5) and img for inline images instead of documents.",
    example: ".cpng 1-3 or .cpng 1,3 img",
  },
  {
    id: "chelp",
    syntax: ".chelp",
    aliases: ["chelp"],
    keywords: ["chelp", "help", "menu", "bantuan"],
    summary: "Show the full Citamo Bot command list (10s chat cooldown).",
    example: ".chelp",
  },
  {
    id: "pian_forget",
    syntax: "/pian forget (alias: /pian reset)",
    aliases: ["pian forget", "pian reset", "forget", "reset"],
    keywords: ["forget", "reset", "memory", "ingatan", "lupa", "pian forget", "pian reset"],
    summary: "Clear Pian's chat memory for the current chat (anyone in DMs; group admins in groups).",
    example: "/pian forget",
  },
];

const ALL_TOPICS = new Set([
  "all",
  "list",
  "commands",
  "command",
  "help",
  "menu",
  "semua",
  "fitur",
  "features",
  "tools",
]);

function formatGuideEntries(entries) {
  return entries
    .map((e) => `${e.syntax}\n${e.summary}\nExample: ${e.example}`)
    .join("\n\n");
}

export function lookupCommandGuide(rawTopic = "all") {
  const normalized = String(rawTopic ?? "all").trim().toLowerCase().slice(0, 80);
  const clean = normalized.replace(/^[./]+/, "").replace(/\s+/g, " ");

  if (!clean || ALL_TOPICS.has(clean)) {
    return { kind: "all", helpText: HELP_TEXT };
  }

  const exact = COMMAND_GUIDES.find((entry) => entry.aliases.includes(clean));
  if (exact) {
    return {
      kind: "single",
      entries: [exact],
      text: formatGuideEntries([exact]),
    };
  }

  const keywordMatches = COMMAND_GUIDES.filter((entry) =>
    entry.keywords.some((kw) => kw === clean || clean.includes(kw) || kw.includes(clean)),
  );
  if (keywordMatches.length > 0) {
    return {
      kind: keywordMatches.length === 1 ? "single" : "category",
      entries: keywordMatches,
      text: formatGuideEntries(keywordMatches),
    };
  }

  return {
    kind: "not_found",
    entries: [],
    text: "No matching command found. Available commands: .c, .cs, .cdl, .cclip (.cc), .csc, .cscs, .cst, .cimg, .cvid, .cgif, .crs, .ccomp, .cpdf, .cpng, .chelp, /pian forget.",
  };
}
