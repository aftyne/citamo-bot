import path from "node:path";
import { userError, withJobDir } from "../../downloader.js";
import {
  buildMergedPdf,
  buildPdfSummaryCaption,
  convertPdfToPngs,
  MAX_CPDF_FILES,
  MAX_CPDF_INPUT_TOTAL_BYTES,
  MAX_PDF_BYTES,
  parsePdfArgs,
  parsePdfBuildArgs,
  parsePdfSessionReply,
} from "../../pdf.js";

const MAX_PENDING_PDF_SESSIONS = 50;
const PDF_SESSION_TTL_MS = 180_000;
const PDF_USAGE =
  "Usage: Reply to or caption a PDF with `.cpng`, or send `.cpng <url>`. Optional: page range (`1-5`) or `img`.";

export function createPdfHandlers(ctx) {
  const {
    createBoundedTtlMap,
    checkJobRateLimit,
    withJobSlot,
    withPdfBuildSlot,
    sendSafe,
    replyError,
    formatUserError,
    downloadMediaToFileCapped,
    getQuotedContext,
    extractPdfDocumentNode,
    extractPdfBuildInputNode,
  } = ctx;

  const pendingPdfSessions = createBoundedTtlMap({
    maxSize: MAX_PENDING_PDF_SESSIONS,
    ttlMs: PDF_SESSION_TTL_MS,
  });

  async function handlePdfToPngCommand(msg, content, rawArgs) {
    const jid = msg.key.remoteJid;
    const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

    let parsed;
    try {
      parsed = parsePdfArgs(rawArgs);
    } catch (err) {
      await replyError(msg, err, {
        logLabel: "Command .cpng args failed",
        prefix: "PDF conversion failed",
        fallback: "PDF conversion failed. Try again.",
      });
      return;
    }

    let targetMsg = null;
    let docInfo = extractPdfDocumentNode(content);
    if (docInfo) {
      targetMsg = { key: msg.key, message: content };
    }

    if (!targetMsg) {
      const quoted = getQuotedContext(msg, content);
      if (quoted) {
        const quotedDoc = extractPdfDocumentNode(quoted.quotedMessage);
        if (quotedDoc) {
          docInfo = quotedDoc;
          targetMsg = quoted.quotedTargetMsg;
        }
      }
    }

    if (!targetMsg && !parsed.url) {
      await sendSafe(jid, { text: PDF_USAGE }, { quoted: msg }).catch(() => {});
      return;
    }

    if (docInfo && !docInfo.isPdf && !parsed.url) {
      await react("❌").catch(() => {});
      await sendSafe(
        jid,
        {
          text: formatUserError(
            userError("Only PDF files are supported."),
            "PDF conversion failed",
            "PDF conversion failed. Try again.",
          ),
        },
        { quoted: msg },
      ).catch(() => {});
      return;
    }

    const useDocumentMsg = docInfo?.isPdf ? targetMsg : null;

    await react("⏳").catch(() => {});
    let result;
    let earlyCleanup = null;
    try {
      if (useDocumentMsg && docInfo.fileLength > MAX_PDF_BYTES) {
        throw userError("PDF is over the 20 MB limit.");
      }

      await withJobSlot(async () => {
        if (useDocumentMsg) {
          await withJobDir("pdf", async (jobDir, cleanup) => {
            earlyCleanup = cleanup;
            const inputPath = path.join(jobDir, "input.pdf");
            await downloadMediaToFileCapped(
              useDocumentMsg,
              inputPath,
              MAX_PDF_BYTES,
              "PDF is over the 20 MB limit.",
            );
            result = await convertPdfToPngs({
              filePath: inputPath,
              fileName: docInfo.fileName,
              pageRange: parsed.pageRange,
              existingJobDir: jobDir,
              existingCleanup: cleanup,
            });
            earlyCleanup = null;
          });
        } else {
          result = await convertPdfToPngs({
            url: parsed.url,
            pageRange: parsed.pageRange,
          });
        }

        console.log(
          `[.cpng] Sending ${result.pages.length} PNG page(s) (${parsed.asImage ? "image" : "document"}) to ${jid}`,
        );

        for (let i = 0; i < result.pages.length; i++) {
          const page = result.pages[i];
          let caption = `Page ${page.pageNumber}/${result.totalPages}`;
          if (i === 0 && result.truncated) {
            const nextEnd = Math.min(result.totalPages, result.endPage + 10);
            caption = `Page ${page.pageNumber}/${result.totalPages} (first ${result.pages.length} of ${result.totalPages}; send \`.cpng ${result.endPage + 1}-${nextEnd}\` for more)`;
          }

          const payload = parsed.asImage
            ? { image: { url: page.filePath }, caption }
            : {
                document: { url: page.filePath },
                mimetype: "image/png",
                fileName: page.fileName,
                caption,
              };

          await sendSafe(jid, payload, { quoted: msg });
          if (i < result.pages.length - 1) {
            await new Promise((r) => setTimeout(r, 350));
          }
        }
      });

      await react("✅").catch(() => {});
    } catch (err) {
      await replyError(msg, err, {
        logLabel: "Command .cpng failed",
        prefix: "PDF conversion failed",
        fallback: "PDF conversion failed. Try again.",
      });
    } finally {
      if (result?.cleanup) {
        await result.cleanup();
      } else if (earlyCleanup) {
        await earlyCleanup().catch(() => {});
      }
    }
  }

  function appendItemToPdfSession(session, item) {
    if (item.kind === "gif") {
      return {
        ok: false,
        error: "Animated GIFs are not supported. Send static JPG, PNG, WebP, or PDF files.",
      };
    }
    if (session.items.length >= MAX_CPDF_FILES) {
      return {
        ok: false,
        error: `Maximum ${MAX_CPDF_FILES} files per PDF. Reply \`done\` to build or \`cancel\`.`,
      };
    }
    if (item.fileLength > MAX_PDF_BYTES) {
      return { ok: false, error: "File is over the 20 MB limit." };
    }
    if (
      item.fileLength > 0 &&
      session.totalDeclaredBytes + item.fileLength > MAX_CPDF_INPUT_TOTAL_BYTES
    ) {
      return {
        ok: false,
        error: "Total file size exceeds the 50 MB limit. Reply `done` to build or `undo`.",
      };
    }

    session.items.push(item);
    session.totalDeclaredBytes += Math.max(0, item.fileLength || 0);
    return { ok: true, count: session.items.length };
  }

  function formatPdfSessionStatus(session) {
    if (session.items.length === 0) {
      return "No files added yet. Send images or PDFs, or reply `cancel`.";
    }
    let images = 0;
    let pdfs = 0;
    for (const item of session.items) {
      if (item.kind === "pdf") pdfs += 1;
      else images += 1;
    }
    const parts = [];
    if (images > 0) parts.push(`${images} image${images === 1 ? "" : "s"}`);
    if (pdfs > 0) parts.push(`${pdfs} PDF${pdfs === 1 ? "" : "s"}`);
    const total = session.items.length;
    return (
      `Queued ${total} file${total === 1 ? "" : "s"} (${parts.join(", ")}, ${session.layout} layout).\n` +
      `Send more images or PDFs, or reply \`done\` to build, \`undo\`, or \`cancel\`.`
    );
  }

  async function handlePdfSessionUndo(msg, menuKey, session) {
    const jid = msg.key.remoteJid;
    if (session.items.length === 0) {
      pendingPdfSessions.set(menuKey, session);
      await sendSafe(jid, { text: "No files to remove. Send images or PDFs, or reply `cancel`." }, { quoted: msg });
      return;
    }
    const removed = session.items.pop();
    session.totalDeclaredBytes = Math.max(0, session.totalDeclaredBytes - Math.max(0, removed?.fileLength || 0));
    pendingPdfSessions.set(menuKey, session);
    const remaining = session.items.length;
    await sendSafe(
      jid,
      {
        text: `Removed last file (${remaining} remaining). Reply \`done\` to build or \`cancel\`.`,
      },
      { quoted: msg },
    );
  }

  async function triggerPdfBuild(msg, menuKey, senderJid, session, { layout = null, customName = "" } = {}) {
    const jid = msg.key.remoteJid;
    if (session.items.length === 0) {
      pendingPdfSessions.set(menuKey, session);
      await sendSafe(jid, { text: "No files added yet. Send images or PDFs, or reply `cancel`." }, { quoted: msg });
      return;
    }
    if (session.items.length === 1 && session.items[0]?.kind === "pdf") {
      pendingPdfSessions.set(menuKey, session);
      await sendSafe(
        jid,
        { text: "Add at least 1 more PDF or image to merge, or reply `cancel`." },
        { quoted: msg },
      );
      return;
    }

    const { limited, shouldWarn } = checkJobRateLimit(senderJid);
    if (limited) {
      pendingPdfSessions.set(menuKey, session);
      if (shouldWarn) {
        await sendSafe(
          jid,
          { text: "Wait a few seconds before sending another request." },
          { quoted: msg },
        );
      }
      return;
    }

    pendingPdfSessions.delete(menuKey);
    return executePdfBuildJob(msg, session, {
      layout: layout || session.layout,
      customName: customName || session.customName,
    });
  }

  async function handlePdfBuildCommand(msg, content, menuKey, senderJid, rawArgs = []) {
    const jid = msg.key.remoteJid;
    const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

    let parsed;
    try {
      parsed = parsePdfBuildArgs(rawArgs);
    } catch (err) {
      await replyError(msg, err, {
        logLabel: "Command .cpdf args failed",
        prefix: "PDF failed",
        fallback: "Send images or PDF files after `.cpdf`.",
      });
      return;
    }

    const existing = pendingPdfSessions.get(menuKey);
    if (parsed.action === "cancel") {
      if (!existing) {
        await sendSafe(jid, { text: "No active PDF session. Send `.cpdf` to start." }, { quoted: msg }).catch(() => {});
        return;
      }
      pendingPdfSessions.delete(menuKey);
      await sendSafe(jid, { text: "PDF session cancelled." }, { quoted: msg }).catch(() => {});
      return;
    }

    if (parsed.action === "undo") {
      if (!existing) {
        await sendSafe(jid, { text: "No active PDF session. Send `.cpdf` to start." }, { quoted: msg }).catch(() => {});
        return;
      }
      return handlePdfSessionUndo(msg, menuKey, existing);
    }

    if (parsed.action === "status") {
      if (!existing) {
        await sendSafe(jid, { text: "No active PDF session. Send `.cpdf` to start." }, { quoted: msg }).catch(() => {});
        return;
      }
      pendingPdfSessions.set(menuKey, existing);
      await sendSafe(jid, { text: formatPdfSessionStatus(existing) }, { quoted: msg }).catch(() => {});
      return;
    }

    let targetMsg = null;
    let mediaInfo = extractPdfBuildInputNode(content);
    if (mediaInfo) {
      targetMsg = { key: msg.key, message: content };
    }
    if (!targetMsg) {
      const quoted = getQuotedContext(msg, content);
      if (quoted?.isViewOnce) {
        await replyError(msg, userError("View-once media cannot be extracted."), {
          logLabel: "Command .cpdf blocked view-once quote",
          prefix: "PDF failed",
          fallback: "View-once media cannot be extracted.",
        });
        return;
      }
      if (quoted) {
        const quotedInfo = extractPdfBuildInputNode(quoted.quotedMessage);
        if (quotedInfo) {
          mediaInfo = quotedInfo;
          targetMsg = quoted.quotedTargetMsg;
        }
      }
    }

    if (parsed.action === "done") {
      if (!existing) {
        await sendSafe(jid, { text: "No active PDF session. Send `.cpdf` to start." }, { quoted: msg }).catch(() => {});
        return;
      }
      if (targetMsg) {
        const added = appendItemToPdfSession(existing, { ...mediaInfo, targetMsg });
        if (!added.ok) {
          await react("❌").catch(() => {});
          await sendSafe(jid, { text: `PDF failed: ${added.error}` }, { quoted: msg }).catch(() => {});
          return;
        }
        pendingPdfSessions.set(menuKey, existing);
      }
      return triggerPdfBuild(msg, menuKey, senderJid, existing, {
        layout: parsed.layout,
        customName: parsed.customName,
      });
    }

    if (mediaInfo?.kind === "gif") {
      await react("❌").catch(() => {});
      await sendSafe(
        jid,
        { text: "PDF failed: Animated GIFs are not supported. Send static JPG, PNG, WebP, or PDF files." },
        { quoted: msg },
      ).catch(() => {});
      return;
    }

    if (existing) {
      if (parsed.layout) existing.layout = parsed.layout;
      if (parsed.customName) existing.customName = parsed.customName;

      if (targetMsg) {
        const added = appendItemToPdfSession(existing, { ...mediaInfo, targetMsg });
        if (!added.ok) {
          await react("❌").catch(() => {});
          await sendSafe(jid, { text: `PDF failed: ${added.error}` }, { quoted: msg }).catch(() => {});
          return;
        }
        pendingPdfSessions.set(menuKey, existing);
        await react("✅").catch(() => {});
        return;
      }

      pendingPdfSessions.set(menuKey, existing);
      await sendSafe(jid, { text: formatPdfSessionStatus(existing) }, { quoted: msg }).catch(() => {});
      return;
    }

    const session = {
      items: [],
      totalDeclaredBytes: 0,
      layout: parsed.layout || "a4",
      customName: parsed.customName || "",
    };

    if (targetMsg) {
      const added = appendItemToPdfSession(session, { ...mediaInfo, targetMsg });
      if (!added.ok) {
        await react("❌").catch(() => {});
        await sendSafe(jid, { text: `PDF failed: ${added.error}` }, { quoted: msg }).catch(() => {});
        return;
      }
    }

    // Register synchronously before awaiting sendSafe so multi-select gallery sends auto-collect photos 2..N.
    pendingPdfSessions.set(menuKey, session);
    const initialCount = session.items.length;

    const promptText =
      initialCount > 0
        ? "PDF session started (1 file). Send more images or PDFs, or reply `done` to build.\n_Reply `undo` or `cancel` anytime. Expires in 3 minutes._"
        : "PDF session started. Send images or PDFs in order.\nReply `done [fit] [name]` to build, `undo`, or `cancel`.\n_Expires in 3 minutes after last file._";

    try {
      await sendSafe(jid, { text: promptText }, { quoted: msg });
    } catch (err) {
      if (pendingPdfSessions.get(menuKey) === session && session.items.length <= initialCount) {
        pendingPdfSessions.delete(menuKey);
      }
      throw err;
    }
  }

  async function executePdfBuildJob(msg, session, { layout, customName }) {
    const jid = msg.key.remoteJid;
    const react = (emoji) => sendSafe(jid, { react: { text: emoji, key: msg.key } });

    await react("⏳").catch(() => {});
    let result;
    let earlyCleanup = null;
    try {
      await withPdfBuildSlot(() =>
        withJobSlot(async () => {
          await withJobDir("cpdf", async (jobDir, cleanup) => {
            earlyCleanup = cleanup;
            let totalBytesDownloaded = 0;
            const downloadedItems = [];

            for (let i = 0; i < session.items.length; i++) {
              const item = session.items[i];
              const remaining = Math.min(MAX_PDF_BYTES, MAX_CPDF_INPUT_TOTAL_BYTES - totalBytesDownloaded);
              if (remaining <= 0) {
                throw userError("Total file size exceeds the 50 MB limit.");
              }

              const sizeMsg =
                remaining < MAX_PDF_BYTES
                  ? "Total file size exceeds the 50 MB limit."
                  : "File is over the 20 MB limit.";
              const itemPath = path.join(jobDir, `item_${i}.bin`);
              const bytes = await downloadMediaToFileCapped(item.targetMsg, itemPath, remaining, sizeMsg);
              totalBytesDownloaded += bytes;
              downloadedItems.push({
                kind: item.kind,
                filePath: itemPath,
                fileName: item.fileName || "",
              });
            }

            result = await buildMergedPdf({
              items: downloadedItems,
              layout,
              customName,
              existingJobDir: jobDir,
              existingCleanup: cleanup,
            });
            earlyCleanup = null;
          });

          const caption = buildPdfSummaryCaption(result);
          console.log(
            `[.cpdf] Sending ${result.fileName} (${result.pageCount}p, ${(result.bytes / 1024).toFixed(1)} KB) to ${jid}`,
          );
          await sendSafe(
            jid,
            {
              document: { url: result.filePath },
              mimetype: "application/pdf",
              fileName: result.fileName,
              caption,
            },
            { quoted: msg },
          );
        }),
      );

      await react("✅").catch(() => {});
    } catch (err) {
      await replyError(msg, err, {
        logLabel: "Command .cpdf failed",
        prefix: "PDF failed",
        fallback: "PDF build failed. Check your files and try again.",
      });
    } finally {
      if (result?.cleanup) {
        await result.cleanup();
      } else if (earlyCleanup) {
        await earlyCleanup().catch(() => {});
      }
    }
  }

  function handlePending({ msg, content, remoteJid, senderJid, menuKey, trimmed, choice }) {
    if (!pendingPdfSessions.has(menuKey)) return false;

    if (choice === "cancel" || choice === "batal") {
      pendingPdfSessions.delete(menuKey);
      sendSafe(remoteJid, { text: "PDF session cancelled." }, { quoted: msg }).catch(() => {});
      return true;
    }
    if (!trimmed.startsWith(".")) {
      const session = pendingPdfSessions.get(menuKey);
      const incoming = extractPdfBuildInputNode(content);
      if (incoming) {
        const added = appendItemToPdfSession(session, {
          ...incoming,
          targetMsg: { key: msg.key, message: content },
        });
        if (!added.ok) {
          sendSafe(remoteJid, { react: { text: "❌", key: msg.key } }).catch(() => {});
          sendSafe(remoteJid, { text: `PDF failed: ${added.error}` }, { quoted: msg }).catch(() => {});
          return true;
        }
        pendingPdfSessions.set(menuKey, session);
        const captionReply = trimmed ? parsePdfSessionReply(trimmed) : { kind: "ignore" };
        if (captionReply.kind === "done") {
          triggerPdfBuild(msg, menuKey, senderJid, session, captionReply).catch((e) =>
            console.error(".cpdf caption done error:", e),
          );
          return true;
        }
        sendSafe(remoteJid, { react: { text: "✅", key: msg.key } }).catch(() => {});
        return true;
      }

      if (trimmed) {
        const reply = parsePdfSessionReply(trimmed);
        if (reply.kind === "undo") {
          handlePdfSessionUndo(msg, menuKey, session).catch((e) =>
            console.error(".cpdf undo error:", e),
          );
          return true;
        }
        if (reply.kind === "status") {
          pendingPdfSessions.set(menuKey, session);
          sendSafe(remoteJid, { text: formatPdfSessionStatus(session) }, { quoted: msg }).catch(() => {});
          return true;
        }
        if (reply.kind === "done") {
          triggerPdfBuild(msg, menuKey, senderJid, session, reply).catch((e) =>
            console.error(".cpdf done error:", e),
          );
          return true;
        }
      }
    }
    return false;
  }

  function handlePdfToPng(msg, content, args) {
    handlePdfToPngCommand(msg, content, args).catch((e) =>
      console.error(".cpng handler error:", e),
    );
  }

  function handlePdfBuild(msg, content, menuKey, senderJid, args) {
    handlePdfBuildCommand(msg, content, menuKey, senderJid, args).catch((e) =>
      console.error(".cpdf handler error:", e),
    );
  }

  return {
    handlePending,
    clearPending: (menuKey) => pendingPdfSessions.delete(menuKey),
    handlePdfToPng,
    handlePdfBuild,
  };
}
