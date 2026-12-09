import { buildMergedPdfInDir } from "./pdf-build-core.js";

function sendResultAndExit(msg) {
  if (typeof process.send === "function") {
    process.send(msg, () => process.exit(0));
  } else {
    process.exit(msg.ok ? 0 : 1);
  }
}

process.once("message", async (payload) => {
  try {
    const result = await buildMergedPdfInDir(payload || {});
    sendResultAndExit({ ok: true, result });
  } catch (err) {
    sendResultAndExit({
      ok: false,
      error: {
        message: String(err?.message || "PDF build failed"),
        isUserSafe: Boolean(err?.isUserSafe),
        code: err?.code || null,
      },
    });
  }
});
