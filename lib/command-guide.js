export const HELP_TEXT = `*Citamo Bot*
Reply to media, add as caption, or paste a link.

*Video & Audio*
\`.c link\` : Download HD video or slides
\`.cs link\` : HD video for WhatsApp Status (auto-splits >60s)
\`.cmp3 link\` : Audio only as MP3 (or reply to a video)
\`.cdl link\` : Choose MP4 or MP3 from a menu
\`.cclip\` / \`.cc\` : Cut a video (e.g. \`.cc 0:10-0:30 link\`)

*Stickers*
\`.csc\` : Image, GIF, or video link to sticker (optional: \`crop\`, \`nobg\`)
\`.cscs\` : Sticker with sound, 1-10s (optional: \`crop\`, \`8s\`)
\`.cst text\` : Text sticker, brat style (or reply to a text)
\`.cimg\` : Reply to sticker -> PNG
\`.cvid\` / \`.cgif\` : Reply to animated sticker -> MP4 or GIF

*Images & PDF*
\`.crs\` : Resize image (e.g. \`.crs 50%\`)
\`.ccomp\` : Compress image/video (e.g. \`.ccomp 2mb\`)
\`.cpdf\` : Merge images/PDFs into one PDF (optional: \`fit\`, name)
\`.cpng\` : PDF to PNG (e.g. \`.cpng 1-3\`)

Tip: Add \`img\` or \`vid\` to \`.crs\`, \`.ccomp\`, or \`.cpng\` to get a normal photo/video instead of a file.
More info: \`.chelp csc\`, \`.chelp cpdf\`, or \`.chelp sticker\`
Sites: YouTube, TikTok, Instagram, Facebook, X, Reddit, Pinterest, SoundCloud.`;

export const COMMAND_GUIDES = [
  {
    id: "c",
    title: ".c <link>",
    syntax: ".c <url>",
    aliases: ["c"],
    keywords: ["c", "download", "dl", "video", "carousel", "tiktok", "instagram", "youtube", "pinterest"],
    summary: "Download an HD video or photo carousel from a link.",
    options: [
      "Paste any supported video or post link after .c.",
    ],
    limits: "Videos <= 50 MB send inline; larger files send as a document.",
    examples: [
      ".c https://vt.tiktok.com/...",
      ".c https://youtu.be/...",
    ],
    example: ".c https://vt.tiktok.com/...",
  },
  {
    id: "cs",
    title: ".cs <link>",
    syntax: ".cs <url>",
    aliases: ["cs"],
    keywords: ["cs", "status", "story", "whatsapp status", "video"],
    summary: "Optimize a video for WhatsApp Status HD with native FPS preserved.",
    options: [
      "Auto-splits videos longer than 60s into 58s parts.",
      "Photo carousels are turned into a 1080x1920 slideshow.",
    ],
    limits: "Best for WhatsApp Status uploads; keeps original frame rate.",
    examples: [
      ".cs https://youtu.be/...",
      ".cs https://vt.tiktok.com/...",
    ],
    example: ".cs https://youtu.be/...",
  },
  {
    id: "cdl",
    title: ".cdl [mp4|mp3] <link>",
    syntax: ".cdl <url> | .cdl mp4 <url> | .cdl mp3 <url>",
    aliases: ["cdl"],
    keywords: ["cdl", "mp3", "mp4", "audio", "music", "lagu"],
    summary: "Download a link as MP4 video or MP3 audio.",
    options: [
      "Omit mp4/mp3 to open an interactive menu (reply 1 for MP4 or 2 for MP3).",
      "Add mp4 or mp3 before the link to skip the menu.",
    ],
    limits: "Videos <= 50 MB send inline; larger files send as a document.",
    examples: [
      ".cdl https://youtu.be/...",
      ".cdl mp3 https://youtu.be/...",
      ".cdl mp4 https://vt.tiktok.com/...",
    ],
    example: ".cdl mp3 https://youtu.be/...",
  },
  {
    id: "cmp3",
    title: ".cmp3 [link]",
    syntax: ".cmp3 [url]",
    aliases: ["cmp3"],
    keywords: ["cmp3", "mp3", "audio", "music", "lagu", "extract audio", "ambil audio"],
    summary: "Get only the audio of a video as MP3 (reply, caption, or link).",
    options: [
      "Paste a video or music link after .cmp3.",
      "Or reply to a WhatsApp video, or caption one, with .cmp3.",
    ],
    limits: "WhatsApp videos <= 50 MB; max 60 minutes. MP3s over 50 MB send as a document.",
    examples: [
      ".cmp3 https://youtu.be/...",
      "Reply to a video with .cmp3",
    ],
    example: ".cmp3 https://youtu.be/...",
  },
  {
    id: "cclip",
    title: ".cclip [range] [link] (alias: .cc)",
    syntax: ".cclip [range] [url] (alias: .cc)",
    aliases: ["cclip", "cc"],
    keywords: ["cclip", "cc", "clip", "trim", "cut", "potong", "video"],
    summary: "Trim a video (reply, caption, or link) to a specific time range.",
    options: [
      "Omit the range to open an interactive prompt.",
      "Pass a range like 0:10-0:30 or 10s 30s.",
    ],
    limits: "Max 2 minute clip; local video input <= 50 MB.",
    examples: [
      ".cclip 0:10-0:30 https://youtu.be/...",
      "Reply to a video with .cc 10s 30s",
      "Reply to a video with .cc",
    ],
    example: ".cclip 0:10-0:30 https://youtu.be/... or reply .cc 10s 30s",
  },
  {
    id: "csc",
    title: ".csc [crop] [nobg] [link]",
    syntax: ".csc [crop] [nobg] [url]",
    aliases: ["csc"],
    keywords: ["csc", "sticker", "stiker"],
    summary: "Create a 512x512 WebP sticker (static or animated) from reply, caption, or link.",
    options: [
      "crop: fill the 512x512 square instead of keeping aspect ratio.",
      "nobg: remove a plain solid background on static images.",
      "Works with direct image/GIF, Pinterest, TikTok, Instagram, and YouTube links.",
    ],
    limits: "Input media <= 15 MB.",
    examples: [
      "Reply to an image with .csc",
      "Reply to an image with .csc crop nobg",
      ".csc https://vt.tiktok.com/...",
    ],
    example: ".csc crop nobg or .csc https://vt.tiktok.com/...",
  },
  {
    id: "cscs",
    title: ".cscs [crop] [start] [1-10s] [link]",
    syntax: ".cscs [crop] [start] [1-10s] [url]",
    aliases: ["cscs"],
    keywords: ["cscs", "sound sticker", "stiker suara", "stiker bersuara", "audio sticker", "sticker", "stiker", "audio"],
    summary: "Create a WhatsApp sound sticker with playable audio.",
    options: [
      "1-10s: set sticker duration (default 6s).",
      "start: optional start time or range like 0:15, 1:05, or 0:15-0:23.",
      "crop: fill the 512x512 square.",
      "Works with video reply/caption, video/TikTok link, or image + audio (reply to either or follow the 2-step prompt).",
    ],
    limits: "Duration 1-10s; <= 15 MB per file.",
    examples: [
      "Reply to a video with .cscs",
      ".cscs 0:15 8s https://vt.tiktok.com/...",
      "Reply to an audio with .cscs while quoting an image",
    ],
    example: ".cscs 0:15 8s https://vt.tiktok.com/...",
  },
  {
    id: "cst",
    title: ".cst <text>",
    syntax: ".cst <text>",
    aliases: ["cst"],
    keywords: ["cst", "text sticker", "stiker teks", "stiker tulisan", "brat", "sticker", "stiker"],
    summary: "Create a white-background black text sticker (brat style). Preserves exact casing and manual line breaks.",
    options: [
      "Type your text directly after .cst, or reply to a text message with .cst.",
    ],
    limits: "Max 120 characters; emojis are not supported.",
    examples: [
      ".cst serah gua lah",
      "Reply to a text message with .cst",
    ],
    example: ".cst serah gua lah",
  },
  {
    id: "cimg",
    title: ".cimg | .cvid | .cgif",
    syntax: ".cimg | .cvid | .cgif",
    aliases: ["cimg", "cvid", "cgif"],
    keywords: ["cimg", "cvid", "cgif", "sticker to", "stiker ke", "convert sticker", "sticker", "stiker"],
    summary: "Convert a sticker back to PNG (.cimg), MP4 video (.cvid), or GIF (.cgif).",
    options: [
      ".cimg: convert any sticker to a PNG image.",
      ".cvid: convert an animated sticker to MP4 video.",
      ".cgif: convert an animated sticker to GIF.",
    ],
    limits: "Reply to a sticker <= 2 MB (.cvid and .cgif require animated stickers).",
    examples: [
      "Reply to a sticker with .cimg",
      "Reply to an animated sticker with .cvid",
      "Reply to an animated sticker with .cgif",
    ],
    example: "Reply to a sticker with .cimg or .cvid",
  },
  {
    id: "crs",
    title: ".crs [5-99%] [img] [link]",
    syntax: ".crs [5-99%] [img] [url]",
    aliases: ["crs"],
    keywords: ["crs", "resize", "ukuran", "image", "gambar"],
    summary: "Resize a static image (reply, caption, or link) by percentage.",
    options: [
      "5-99%: target scale percentage (omit to pick from 75%, 50%, 25%, or custom with size estimate).",
      "img: send as a normal photo instead of a document.",
    ],
    limits: "Static images <= 20 MB (no GIFs).",
    examples: [
      "Reply to an image with .crs",
      "Reply to an image with .crs 50%",
      "Reply to an image with .crs 50% img",
    ],
    example: ".crs 50% or .crs 50% img",
  },
  {
    id: "ccomp",
    title: ".ccomp [size] [img|vid]",
    syntax: ".ccomp [size] [img|vid]",
    aliases: ["ccomp"],
    keywords: ["ccomp", "compress", "kompres", "target size", "image", "gambar", "video"],
    summary: "Compress a local image or video to stay under a target file size.",
    options: [
      "size: e.g. 500kb or 10mb (omit to pick from preset target sizes).",
      "img or vid: send as a normal photo/video instead of a document.",
    ],
    limits: "Images <= 20 MB (target 20 KB-15 MB); videos <= 50 MB and <= 10 min (target 0.5-48 MB).",
    examples: [
      "Reply to an image with .ccomp 500kb",
      "Reply to a video with .ccomp 10mb vid",
      "Reply to media with .ccomp",
    ],
    example: ".ccomp 500kb or .ccomp 10mb vid",
  },
  {
    id: "cpdf",
    title: ".cpdf [fit] [name]",
    syntax: ".cpdf [fit] [name]",
    aliases: ["cpdf"],
    keywords: ["cpdf", "pdf", "pdf merge", "gabung pdf", "image to pdf", "gambar ke pdf", "merge", "image", "gambar"],
    summary: "Combine multiple images and/or PDFs into one PDF.",
    options: [
      "Send .cpdf [fit] [name] (or reply/caption the first file), send more files, then reply done.",
      "Session replies: done, undo, status, cancel.",
      "fit: size each page to the image's original aspect ratio (default is A4).",
    ],
    limits: "Up to 20 files, 20 MB/file, 50 MB total/output, 100 pages max, 3-minute session.",
    examples: [
      ".cpdf fit tugas_kuliah",
      "Reply to an image with .cpdf my_notes",
    ],
    example: ".cpdf fit tugas_kuliah",
  },
  {
    id: "cpng",
    title: ".cpng [pages] [img] [link]",
    syntax: ".cpng [pages] [img] [url]",
    aliases: ["cpng"],
    keywords: ["cpng", "pdf", "pdf to png", "pdf ke gambar", "pdf to image"],
    summary: "Convert PDF pages to PNG images (reply, caption, or link).",
    options: [
      "pages: single page or range like 2 or 1-3 (omit to start from page 1).",
      "img: send as normal photos instead of document files.",
    ],
    limits: "PDF <= 20 MB; max 10 pages per run.",
    examples: [
      "Reply to a PDF with .cpng 1-3",
      "Reply to a PDF with .cpng 2 img",
    ],
    example: ".cpng 1-3 or .cpng 2 img",
  },
  {
    id: "chelp",
    title: ".chelp [command|category]",
    syntax: ".chelp [command|category]",
    aliases: ["chelp"],
    keywords: ["chelp", "help", "menu", "bantuan"],
    summary: "Show the command list, or detailed options and examples for a specific command or category.",
    options: [
      "Run .chelp alone for the full command list.",
      "Add a command or category (e.g. .chelp csc or .chelp sticker) for details.",
    ],
    limits: "10s chat cooldown for .chelp; 3s user cooldown for .chelp <command>.",
    examples: [
      ".chelp",
      ".chelp csc",
      ".chelp pdf",
    ],
    example: ".chelp",
  },
  {
    id: "pian_forget",
    title: "/pian forget (alias: /pian reset)",
    syntax: "/pian forget (alias: /pian reset)",
    aliases: ["pian forget", "pian reset", "forget", "reset"],
    keywords: ["forget", "reset", "memory", "ingatan", "lupa", "pian forget", "pian reset"],
    summary: "Clear Pian's chat memory for the current chat.",
    options: [
      "Allowed for anyone in DMs; restricted to group admins in groups.",
    ],
    limits: "Clears recent chat history for this chat only.",
    examples: [
      "/pian forget",
      "/pian reset",
    ],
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

function formatDetailedCard(entry) {
  const sections = [`*${entry.title}*\n${entry.summary}`];
  if (entry.options?.length) {
    sections.push(`*Options*\n${entry.options.map((o) => `- ${o}`).join("\n")}`);
  }
  if (entry.limits) {
    sections.push(`*Limits*\n${entry.limits}`);
  }
  const examples = entry.examples?.length ? entry.examples : entry.example ? [entry.example] : [];
  if (examples.length) {
    sections.push(`*Examples*\n${examples.map((ex) => `- ${ex}`).join("\n")}`);
  }
  return sections.join("\n\n");
}

function formatCategoryCards(entries) {
  const blocks = entries.map((e) => {
    const firstEx = e.examples?.[0] || e.example || "";
    return `*${e.title}*\n${e.summary}${firstEx ? `\nExample: ${firstEx}` : ""}`;
  });
  return `${blocks.join("\n\n")}\n\nFor full options and limits, send e.g. \`.chelp ${entries[0].id}\`.`;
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
      text: formatDetailedCard(exact),
    };
  }

  const tokens = clean.split(" ").filter(Boolean);
  const keywordMatches = COMMAND_GUIDES.filter((entry) =>
    entry.keywords.some((kw) => {
      if (kw === clean) return true;
      if (kw.length <= 2) return tokens.includes(kw);
      if (clean.length < 3) return false;
      return clean.includes(kw) || kw.includes(clean);
    }),
  );
  if (keywordMatches.length > 0) {
    const isSingle = keywordMatches.length === 1;
    return {
      kind: isSingle ? "single" : "category",
      entries: keywordMatches,
      text: isSingle ? formatDetailedCard(keywordMatches[0]) : formatCategoryCards(keywordMatches),
    };
  }

  return {
    kind: "not_found",
    entries: [],
    text: "Command not found. Try `.chelp` for the full list, or e.g. `.chelp csc`, `.chelp cclip`, `.chelp cpdf`, `.chelp sticker`.",
  };
}
