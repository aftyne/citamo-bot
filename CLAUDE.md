# AGENTS.md

Instructions for AI coding agents working in `citamo-bot`.

## Skills (Load Before Editing)

Read the relevant skill first when present/available:
- `.agents/skills/whatsapp-baileys-architect/SKILL.md`: Before modifying Baileys socket code, message listeners, media extraction, or command dispatch.
- `.agents/skills/ytdlp-whatsapp-media/SKILL.md`: Before modifying `yt-dlp`, `ffmpeg`, codec/Status transcoding, or sticker pipelines.
- `ponytail` (if available): On coding, bug-fix, refactoring, and review tasks to keep diffs minimal, verified, and concise.
- `security-audit` (if available): For focused security guidance when changing `lib/net-safety.js`, `lib/process-runner.js`, `Dockerfile`, `docker-compose.yml`, `.github/workflows/deploy.yml`, or untrusted-input/subprocess paths (run its full audit workflow only when explicitly requested).

## Commands & Verification Gate

- Local dev shell is Windows PowerShell 5.1: chain commands with `;` (never `&&` or `||`) and use PowerShell cmdlets instead of POSIX utilities.
- Syntax check edited JS files:
  `node --check index.js; node --check downloader.js; node --check sticker.js; node --check pdf.js`
- Fast offline suite (matches GitHub Actions CI gate; `test-pdf.js` Test 5 skips on Windows when `pdftoppm` is absent):
  `npm test`
- Live networked regression suite (run when changing `downloader.js`, `lib/`, or media/sticker pipelines):
  `npm run test:dl`
- Always confirm `temp/` is empty after running tests (`Get-ChildItem temp`).
- Add or update tests whenever changing a command, flag, parser, or security guard.

## Dev vs. Prod & Docker Constraints

- Production runs in hardened Linux Docker (`Dockerfile` + `docker-compose.yml`): `node:24-slim`, non-root user `1000:1000`, `read_only: true`, `cap_drop: ALL`, `no-new-privileges:true`, `pids_limit: 128`, `cpus: 3.0`, `mem_limit: 4g`, and RAM-backed `noexec` tmpfs (`/app/temp` 1536m, `/tmp` 128m).
- Write temporary job files ONLY inside `TEMP_ROOT` (`./temp` locally, `/app/temp` in Docker) using unique per-job directories and guaranteed `finally` cleanup. Never write to the read-only rootfs.
- `Dockerfile` copies only `index.js`, `downloader.js`, `sticker.js`, `pdf.js`, and `lib/`. Update `Dockerfile` if adding a new top-level runtime JS file or module directory.

## Security & Hard Invariants

- Never delete, overwrite, inspect, commit, or log contents of `auth_info_baileys/`, `data/`, `.env`, or `cookies.txt`.
- Never weaken SSRF/IPv4/IPv6 private-IP checks, domain allowlists, NSFW/IP-grabber blocks, `assertValidWhatsAppMediaTarget`, `FFMPEG_SAFE_INPUT_PROTOCOLS`, `assertSafeLocalMediaHeader`, or the `sentMessageIds` self-loop guard.
- Keep the `isMainModule` guard in `index.js` so test files can import helpers without starting a WhatsApp socket.
- Never leak raw `yt-dlp`/`ffmpeg` stderr, stack traces, local file paths, env var names, proxy credentials, or IPs to WhatsApp users; route user-facing failures through `userError(...)`.
- Preserve internal error-string contracts matched by code and tests:
  - `/NSFW or age-restricted/i`
  - `/Blocked|Unsupported|Raw IP/i`
  - `/supported image/i`
  - `/Pinterest Pin is an image and has no audio track/i`
  - Exact string: `'No audio track found in this link'`

## Coding & WhatsApp Copy Conventions

- Keep diffs minimal and focused (YAGNI); avoid unrelated refactors or bloat.
- Ask the user before adding npm dependencies or `Dockerfile`/`apt` packages.
- WhatsApp user-facing copy rules: short mobile-scannable lines, crisp actionable wording, zero em dashes (U+2014), and zero decorative text emojis (keep WhatsApp message reactions `⏳`, `✅`, `❌`, `🔊` untouched).

## Git & Deployment Rules

- Never run `git commit` or `git push` automatically; commit and push only when explicitly asked by the user.
- Pushing code changes to `main` runs `npm test` in `.github/workflows/deploy.yml` and deploys live to the VPS over forced-command SSH (`deploy`; weekly schedule runs `refresh` for `yt-dlp`). `**.md` changes alone do not trigger deploy.
- Keep `AGENTS.md` local-only (listed in `.gitignore`) and never store credentials, hostnames, SSH details, or WhatsApp JIDs here.
