import { escapeRegex } from "./config.js";

const CASUAL_WORD_MAP = {
  iya: ["iyaa", "iyahh"],
  ga: ["nda", "ndaa", "egx", "egk"],
  tidur: ["bobo", "bobok"],
  kenapa: ["knp", "knpp"],
  knp: ["knpp"],
  jadi: ["jd"],
  apa: ["apaa"],
  udah: ["udaa", "udahh"],
  sudah: ["udah", "udaa", "uda"],
  nih: ["nihh", "nii"],
  deh: ["dehh", "dech"],
  sih: ["sihh", "si", "sii", "sich"],
  dong: ["dongg"],
  oke: ["okee", "okai"],
  bentar: ["bentarr", "bntar", "bntr"],
  halo: ["haloo", "aloo", "alo"],
  malas: ["males", "mls", "mlss"],
  gatau: ["gtw", "gatawu", "gtaw"],
  mau: ["mawu", "mo", "mauu"],
  kok: ["kokk", "ko"],
  "tidak apa-apa": ["gapapa", "ndapapaa", "ndapapa"],
  gapapa: ["gpp"],
  sekarang: ["skrg", "skr"],
  rumah: ["ruma", "rumaa"]
};

const PROTECTED_RE = /(```[\s\S]*?```|`[^`]+`|https?:\/\/\S+|\B@\S+)/gi;

const WORD_PATTERN = Object.keys(CASUAL_WORD_MAP)
  .sort((a, b) => b.length - a.length)
  .map(escapeRegex)
  .join("|");
const WORD_RE = new RegExp(`(?<![\\w-])(${WORD_PATTERN})(?![\\w-])`, "gi");

const REDUPLICATION_SKIP = new Set([
  "bye",
  "so",
  "fifty",
  "win",
  "no",
  "yo",
  "ha",
  "blah",
  "boo",
  "hoo",
  "uh",
  "oh",
  "ah",
]);

const REDUPLICATION_RE =
  /(?<![\w-])(meng|meny|ber|ter|per|mem|men|nge|se|me|di|ke|pe)?([a-z]{2,})-\2(kannya|kanlah|innya|annya|nya|kan|lah|kah|pun|in|an|ku|mu|i)?(?![\w-])/gi;

function shortenReduplications(segment) {
  return segment.replace(REDUPLICATION_RE, (full, prefix = "", root, suffix = "") => {
    if (REDUPLICATION_SKIP.has(root.toLowerCase())) return full;
    return `${prefix}${root}2${suffix}`;
  });
}

const FRIENDLY_OPENING_RE =
  /^(?:halo+|alo+|hai+|hi+|hey+|pagi|siang|sore|malam|ok(?:e+|ay|ai)?|siap+|sip+|iya+|iyah+|sama(?:[- ]sama|2)|makasih+|makasi+|thanks?|mantap+|selamat|welcome)\b/i;

const IRRITATION_CUE_RE =
  /\b(?:capek?|kes[ae]l|seb[ae]l|mal[ae]s|mls+|berisik|di[ae]m|stop|jangan|terserah|bodo|ampun|astaga|haduh|aduh|sumpah|bos[ae]n|spam|ribet|ganggu|cukup|udah ?lah|malesin|nyebelin)\b/i;

function stripLastPlainSuffix(segments, regex) {
  const lastIdx = segments.length - 1;
  if (lastIdx % 2 !== 0 || !segments[lastIdx]) return;
  const stripped = segments[lastIdx].replace(regex, "");
  if (stripped === segments[lastIdx]) return;
  const candidate = segments.slice(0, lastIdx).join("") + stripped;
  if (candidate.trim().length > 0) {
    segments[lastIdx] = stripped;
  }
}

function randInt(maxExclusive, rng) {
  if (maxExclusive <= 1) return 0;
  const raw = Math.floor(rng() * maxExclusive);
  return Math.max(0, Math.min(maxExclusive - 1, raw));
}

function applyCasing(original, variant) {
  if (original === original.toUpperCase() && original !== original.toLowerCase()) {
    return variant.toUpperCase();
  }
  if (
    original[0] === original[0].toUpperCase() &&
    original[0] !== original[0].toLowerCase() &&
    original.slice(1) === original.slice(1).toLowerCase()
  ) {
    return variant[0].toUpperCase() + variant.slice(1);
  }
  return variant;
}

export const MOOD_EMOJIS = {
  neutral: [],
  happy: ["😋", "🥰"],
  laughing: ["😭", "🤣"],
  sleepy: ["😴", "😪"],
  sad: ["😭", "🥲"],
  caring: ["🫂", "🥺"],
  annoyed: ["🙄", "😒"],
  shy: ["😭", "🙈"],
  confused: ["🤨", "😭"],
};

const MOOD_TAG_RE = /\[\s*mood\s*[:=]([^\]\n]{0,40})\]\s*/gi;
const ENDS_WITH_EMOJI_RE = /[\p{Extended_Pictographic}\p{Emoji_Modifier}]\uFE0F?$/u;
const ENDS_WITH_LINK_OR_CODE_RE = /(?:`|https?:\/\/\S+)$/i;

/** Removes every hidden [mood: x] tag. Mood is null when no known mood was tagged. */
export function extractMood(text = "") {
  let mood = null;
  const cleaned = String(text ?? "").replace(MOOD_TAG_RE, (_tag, raw) => {
    const name = raw.trim().toLowerCase();
    if (!mood && Object.hasOwn(MOOD_EMOJIS, name)) mood = name;
    return "";
  });
  return { mood, text: cleaned };
}

/** Randomly appends an emoji matching the mood, or returns the bubble unchanged. */
export function addMoodEmoji(
  text,
  mood,
  { chance = 0.3, doubleChance = 0.2, maxLength = 160, rng = Math.random } = {},
) {
  const pool = Object.hasOwn(MOOD_EMOJIS, mood ?? "") ? MOOD_EMOJIS[mood] : [];
  if (typeof text !== "string" || pool.length === 0) return text;
  const trimmed = text.trimEnd();
  if (
    !trimmed ||
    trimmed.length > maxLength ||
    ENDS_WITH_EMOJI_RE.test(trimmed) ||
    ENDS_WITH_LINK_OR_CODE_RE.test(trimmed)
  ) {
    return text;
  }
  if (rng() >= chance) return text;
  const emoji = pool[randInt(pool.length, rng)];
  return `${trimmed}${emoji.repeat(rng() < doubleChance ? 2 : 1)}`;
}

const SELF_NAME_PROTECTED_RE =
  /(```[\s\S]*?```|`[^`]+`|https?:\/\/\S+|\B@\S+|"[^"\r\n]*"|“[^”\r\n]*”)/gi;
const SELF_PRONOUN_RE = /(?<![\w-])(?:aku|ku)(?![\w-])/gi;

/** Rewrites standalone Indonesian "aku"/"ku" to lowercase bot name outside protected spans. */
export function enforceSelfName(text, botName = "pian") {
  if (typeof text !== "string" || !text) return text;
  const selfRef = String(botName || "pian").trim().toLowerCase() || "pian";
  const segments = text.split(SELF_NAME_PROTECTED_RE);
  for (let i = 0; i < segments.length; i += 2) {
    if (segments[i]) {
      segments[i] = segments[i].replace(SELF_PRONOUN_RE, () => selfRef);
    }
  }
  return segments.join("");
}

/**
 * Randomly stylizes a short casual Indonesian WhatsApp bubble without touching
 * URLs, code blocks, inline code, or @mentions.
 */
export function stylizeCasualIndo(
  text,
  {
    bubbleChance = 0.45,
    maxEdits = 2,
    maxLength = 160,
    stripTrailingPeriod = true,
    stripFriendlyExclamation = true,
    shortenReduplication = true,
    rng = Math.random,
  } = {},
) {
  if (typeof text !== "string" || !text) return text;
  if (text.includes("```")) return text;

  const segments = text.split(PROTECTED_RE);

  // 1. Optional random casual word variants (short bubbles only)
  if (text.length <= maxLength && maxEdits > 0 && bubbleChance > 0 && rng() <= bubbleChance) {
    const candidates = [];

    for (let segIdx = 0; segIdx < segments.length; segIdx += 2) {
      const seg = segments[segIdx];
      if (!seg) continue;
      for (const match of seg.matchAll(WORD_RE)) {
        candidates.push({
          segIdx,
          index: match.index,
          length: match[0].length,
          word: match[0],
          key: match[0].toLowerCase(),
        });
      }
    }

    if (candidates.length > 0) {
      for (let i = candidates.length - 1; i > 0; i--) {
        const j = randInt(i + 1, rng);
        [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
      }

      const limit = Math.min(candidates.length, maxEdits);
      const editCount = 1 + randInt(limit, rng);
      const selected = candidates.slice(0, editCount);

      const editsBySeg = new Map();
      for (const item of selected) {
        const variants = CASUAL_WORD_MAP[item.key];
        const variant = variants[randInt(variants.length, rng)];
        const replacement = applyCasing(item.word, variant);
        if (!editsBySeg.has(item.segIdx)) {
          editsBySeg.set(item.segIdx, []);
        }
        editsBySeg.get(item.segIdx).push({ ...item, replacement });
      }

      for (const [segIdx, edits] of editsBySeg) {
        edits.sort((a, b) => b.index - a.index);
        let seg = segments[segIdx];
        for (const edit of edits) {
          seg = seg.slice(0, edit.index) + edit.replacement + seg.slice(edit.index + edit.length);
        }
        segments[segIdx] = seg;
      }
    }
  }

  // 2. Shorten Indonesian reduplications (exact and affixed) on plain segments only
  if (shortenReduplication) {
    for (let segIdx = 0; segIdx < segments.length; segIdx += 2) {
      if (segments[segIdx]) {
        segments[segIdx] = shortenReduplications(segments[segIdx]);
      }
    }
  }

  // 3. Remove a single trailing period at the end of the bubble (only in plain text)
  if (stripTrailingPeriod) {
    stripLastPlainSuffix(segments, /(?<!\.)\.\s*$/);
  }

  // 4. Strip a single trailing ! on clearly friendly/greeting bubbles without irritation cues
  if (stripFriendlyExclamation) {
    const currentText = segments.join("").trim();
    if (FRIENDLY_OPENING_RE.test(currentText) && !IRRITATION_CUE_RE.test(currentText)) {
      stripLastPlainSuffix(segments, /(?<![!?])!\s*$/);
    }
  }

  return segments.join("");
}
