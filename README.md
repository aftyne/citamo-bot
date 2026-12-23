# Citamo Bot

Citamo Bot is a WhatsApp bot for downloading online videos and audio, creating static and sound stickers, resizing and compressing images or videos, and converting or merging PDFs. It runs on Node.js 24 using `@whiskeysockets/baileys`, `yt-dlp`, FFmpeg, `pdf-lib`, and Poppler.

Send `.chelp` in any chat to print the command list inside WhatsApp.

## Command Reference

| Command | Input | Description |
| --- | --- | --- |
| `.c <url>` | URL | Download an HD MP4 video or photo carousel |
| `.cs <url>` | URL | Download a Status-ready HD video (auto-splits over 60s) |
| `.cclip [range] [url]` (`.cc`) | Reply, caption, or URL | Trim a video to a time range |
| `.cmp3 [url]` | Reply, caption, or URL | Get only the audio of a video as MP3 |
| `.cdl <url>` | URL | Open MP4/MP3 menu, or pass `mp4` / `mp3` directly |
| `.csc [crop] [nobg] [url]` | Reply, caption, or URL | Convert an image, GIF, or clip to a 512x512 WebP sticker |
| `.cscs [crop] [1-10s] [url]` | Reply, caption, or URL | Create an animated WebP sticker with Opus audio |
| `.cst <text>` | Text or reply | Create a white-background black text sticker |
| `.cimg` / `.cvid` / `.cgif` | Reply to sticker | Convert a sticker back to PNG, MP4, or GIF |
| `.crs [5-99%] [img] [url]` | Reply, caption, or URL | Resize a static image by percentage |
| `.ccomp [size] [img\|vid]` | Reply or caption | Compress a local image or video to a target file size |
| `.cpdf [fit] [name]` | Reply, caption, or session | Merge local images and/or PDFs into one PDF file |
| `.cpng [pages] [img] [url]` | Reply, caption, or URL | Render PDF pages to PNG images |
| `.chelp` | Chat message | Display the WhatsApp help message |

## Video & Audio

### `.c <url>`

Downloads an H.264/AAC MP4 video or a photo carousel (up to 10 slides). Citamo Bot sends files larger than 50 MB as documents so WhatsApp does not re-compress them.

```text
.c https://www.youtube.com/watch?v=dQw4w9WgXcQ
```

### `.cs <url>`

Downloads and transcodes a video for WhatsApp Status HD. It preserves the native frame rate and splits videos longer than 60 seconds into consecutive parts.

```text
.cs https://www.instagram.com/reel/...
```

### `.cmp3 [url]`

Sends only the audio as MP3, with no menu. It accepts a link, or a replied or captioned WhatsApp video (up to 50 MB and 60 minutes). GIFs, view-once quotes, and videos without sound are rejected.

```text
.cmp3 https://youtu.be/...
```

### `.cdl <url>`

Fetches media metadata and sends a 2-minute menu to pick MP4 or MP3 (`1` or `mp4`, `2` or `mp3`, reply `cancel` / `batal` to stop; MP3 files up to 200 MB, sent inline up to 50 MB or as a document over 50 MB). You can skip the menu by passing the format directly:

```text
.cdl https://youtu.be/...
.cdl mp4 https://youtu.be/...
.cdl mp3 https://soundcloud.com/...
```

### `.cclip [range] [url]` (`.cc`)

Cuts a video to a start-end range between `0.2s` and `120s`. It accepts a replied or captioned video (up to 50 MB) or a URL, and caps URL fallback source videos at 15 minutes. Omit the range to open a 2-minute prompt, then reply with a range or `cancel` / `batal` to stop.

```text
.cclip 0:10-0:30
.cc 15-45 https://x.com/...
```

### Supported Sites

YouTube (`youtube.com`, `youtu.be`, `music.youtube.com`), TikTok, Instagram, Facebook (`facebook.com`, `fb.watch`), X / Twitter, Reddit, Pinterest (`pinterest.*`, `pin.it`), SoundCloud, Vimeo, Dailymotion, Twitch, Bilibili, Threads, Streamable, Imgur, Giphy, and Tenor.

## Stickers

### `.csc [crop] [nobg] [url]`

Converts an image, GIF, short video, image document, or supported URL (up to 15 MB) into a 512x512 WebP sticker (under 100 KB for static, under 500 KB for animated).

- `crop`: Center-crops the media into a 1:1 square instead of padding with transparency.
- `nobg`: Removes plain solid backgrounds on static images.

```text
.csc
.csc crop nobg
.csc crop https://i.imgur.com/...
```

### `.cscs [crop] [1-10s] [url]`

Creates an animated sticker embedded with Opus audio. The default clip length is 6 seconds, and you can request `1-10s` (values longer than the source clip are clamped to the clip's actual length). You can run it directly on a video or URL, or use the two-step prompt to pair any image or sticker with a voice note or audio file (15 MB audio cap, 2-minute prompt window, reply `cancel` or `batal` to stop).

```text
.cscs 8s
.cscs crop 10s https://...
```

### `.cst <text>`

Creates a white-background black text sticker (brat style) that preserves casing and manual line breaks. Provide text directly after `.cst` or reply to a text message (max 120 characters; emojis are not supported).

```text
.cst serah gua lah
```

### `.cimg`, `.cvid`, `.cgif`

Reply to an existing sticker (up to 2 MB) to export it as a PNG image (`.cimg`), MP4 video (`.cvid`), or GIF (`.cgif`).

## Images & PDF

### `.crs [5-99%] [img] [url]`

Resizes a static image (up to 20 MB) by percentage via reply, caption, or URL. Omit the percentage to open a 2-minute menu (`75%`, `50%`, `25%`, or custom) with estimated output dimensions and file size. The bot delivers resized images as documents unless you pass `img` for inline photo output.

```text
.crs 50%
.crs 75% img
```

### `.ccomp [size] [img|vid]`

Compresses a local image or video (reply or caption only, no URLs) to stay at or under a target size. Omit the size to pick from presets or enter a custom target. It sends compressed files as documents by default so WhatsApp keeps the exact byte size, or add `img` / `vid` to send inline.

- Images: input up to 20 MB, target `20 KB` to `15 MB`.
- Videos: input up to 50 MB and 10 minutes, target `500 KB` to `48 MB`.

```text
.ccomp 500kb
.ccomp 200kb img
.ccomp 10mb vid
```

### `.cpdf [fit] [name]`

Starts a 3-minute sliding session to combine local images (JPG, PNG, WebP) and/or PDF files into one PDF document. Send `.cpdf` alone, as a caption on the first file, or as a reply. Sending a multi-select photo batch from your gallery collects every photo in the batch automatically.

Use `done [fit] [name]` (or `.cpdf done`) to build, `undo` to drop the last file, `status` to inspect the queue, or `cancel` / `batal` to abort. Pages default to A4 with automatic orientation, or add `fit` to preserve each file's aspect ratio. Sessions accept up to 20 files (20 MB per file), 50 MB total input and output size, and 100 total pages.

```text
.cpdf
done fit notes.pdf
```

### `.cpng [pages] [img] [url]`

Renders PDF pages (up to 20 MB via reply, caption, or URL) to 200 DPI PNG images. Specify a single page or contiguous range such as `2` or `1-5` (up to 10 pages per run). Output arrives as document files by default, or pass `img` to receive inline images.

```text
.cpng 1-5
.cpng 2 img
```

## Limits & Safety

Citamo Bot runs up to 2 media jobs at once (queue cap 10) and 1 `.cpdf` build at a time (queue cap 5, running inside an isolated worker with a 60-second timeout). Users have a 5-second cooldown on heavy commands, and each chat has a 10-second cooldown on `.chelp`.

To protect the host, the downloader blocks private and local IP ranges (SSRF), known IP grabbers, and NSFW hosts, and validates local or downloaded file headers before passing files to FFmpeg or `pdf-lib`. Each job writes scratch files only inside `./temp` (`/app/temp` in Docker) and deletes them when finished.

## Self-Hosting Setup

### Docker Compose (recommended)

1. Optional: copy `.env.example` to `.env` and add cookies or proxy settings if you run on a datacenter IP:
   ```bash
   cp .env.example .env
   chmod 600 .env
   ```
2. Create the bind-mount directories owned by UID/GID `1000` (matching the container's `node` user):
   ```bash
   mkdir -p data/auth_info_baileys data/secrets data/ai
   sudo chown -R 1000:1000 data
   ```
3. Build and start the container, then watch the logs to scan the WhatsApp QR code:
   ```bash
   docker compose up -d --build
   docker compose logs -f citamo-bot
   ```

The default `docker-compose.yml` runs with a read-only root filesystem, `cap_drop: ALL`, RAM-backed `tmpfs` mounts (`/app/temp` at 1536 MiB, `/tmp` at 128 MiB), resource limits (`3.0` CPUs, `4g` RAM), and zero exposed inbound ports.

### Local (Node.js 24)

Prerequisites:
- Node.js 24+
- `ffmpeg` and `ffprobe` on `PATH`
- `yt-dlp` on `PATH`
- Poppler (`pdfinfo` and `pdftoppm` on `PATH`, required for `.cpng`)

Install dependencies, start the bot, and scan the QR code printed in your terminal:

```bash
npm install
npm start          # development watch mode
npm run start:prod # production entrypoint
```

### Environment Variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `YTDLP_COOKIES_FILE` | Path to a Netscape `cookies.txt` file (in Docker, place it at `./data/secrets/cookies.txt` and set `/run/secrets/cookies.txt`) | Unset |
| `YTDLP_PROXY` | HTTP or SOCKS5 proxy URL passed to `yt-dlp` | Unset |
| `YTDLP_COOKIES_FROM_BROWSER` | Browser name for local `yt-dlp --cookies-from-browser` cookie extraction | Unset |
| `BAILEYS_LOG_LEVEL` | Pino log level for Baileys | `warn` |
| `ALLOW_ALL_DOMAINS` | Set to `1` to bypass the domain allowlist (SSRF/private-IP, IP-grabber, and NSFW blocks stay active) | Unset |

### Tests

- `npm test`: Runs the 9 offline test suites (`test/test-security.js`, `test/test-pdf.js`, `test/test-sound-sticker.js`, `test/test-index.js`, `test/test-sticker.js`, `test/test-clip.js`, `test/test-resize.js`, `test/test-compress.js`, `test/test-ai.js`). This matches the GitHub Actions CI gate, except `test-pdf.js` skips PNG rendering if `pdftoppm` is not installed locally.
- `npm run test:dl`: Runs the live networked media download suite (`test/test-downloader.js`).

## Disclaimer

Citamo Bot connects to WhatsApp through `@whiskeysockets/baileys`, an unofficial WhatsApp Web library, and is not affiliated with WhatsApp or Meta. Use it responsibly and at your own risk.
