import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { extname } from "node:path";

export const VIDEO_EXTENSIONS = new Set([
  ".mp4", ".mkv", ".avi", ".ts", ".mov", ".flv", ".vob", ".mpg", ".webm", ".wmv", ".rmvb"
]);

export const MAX_PATH_CHARS = 240;

const WIN_RESERVED = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4",
  "LPT1", "LPT2", "LPT3"
]);

// Polyphone surname overrides ported from 03_execute_merge.py
export const POLYPHONE_SURNAME_INITIALS: Record<string, string> = {
  "曾": "z",
  "翟": "z",
  "查": "z",
  "单": "s",
  "解": "x",
  "仇": "q",
  "区": "o",
  "朴": "p",
  "乐": "y",
  "任": "r",
  "华": "h",
  "纪": "j",
  "折": "s",
  "种": "c",
  "盖": "g",
  "缪": "m",
  "覃": "q",
  "阚": "k",
  "尉": "y",
  "冼": "x",
  "召": "s"
};

// Standard Mandarin Pinyin boundary characters for zero-dependency zh-CN initial lookup
const PINYIN_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ["a", "阿"],
  ["b", "芭"],
  ["c", "擦"],
  ["d", "搭"],
  ["e", "蛾"],
  ["f", "发"],
  ["g", "噶"],
  ["h", "哈"],
  ["j", "击"],
  ["k", "喀"],
  ["l", "垃"],
  ["m", "妈"],
  ["n", "拿"],
  ["o", "哦"],
  ["p", "啪"],
  ["q", "期"],
  ["r", "然"],
  ["s", "撒"],
  ["t", "塌"],
  ["w", "挖"],
  ["x", "昔"],
  ["y", "压"],
  ["z", "匝"]
];

const zhCollator = new Intl.Collator("zh-CN");

export function normalizeText(value: string | null | undefined): string {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ");
}

export function latinToAscii(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 128) {
      out += ch;
    } else if (/\p{Script=Latin}/u.test(ch)) {
      out += ch.normalize("NFD").replace(/[\u0300-\u036f]/gu, "");
    } else {
      out += ch;
    }
  }
  return out.replace(/\s+/gu, " ").trim();
}

export function sanitizeFilenamePart(name: string): string {
  const cleaned = String(name ?? "")
    .replace(/[\\/:*?"<>|\x00-\x1f]/gu, "_")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^[ .]+|[ .]+$/gu, "");

  if (!cleaned || WIN_RESERVED.has(cleaned.toUpperCase())) {
    return `_${cleaned || "untitled"}_`;
  }
  return cleaned;
}

export function normalizeInitialLetter(letter: string | null | undefined): string {
  const ch = (letter ?? "").trim().slice(0, 1).toUpperCase();
  return ch >= "A" && ch <= "Z" ? ch : "#";
}

export function getHanziPinyinInitial(ch: string): string {
  if (!/[\u4e00-\u9fff]/u.test(ch)) {
    return "";
  }
  for (let i = PINYIN_BOUNDARIES.length - 1; i >= 0; i -= 1) {
    const entry = PINYIN_BOUNDARIES[i];
    if (!entry) continue;
    if (zhCollator.compare(ch, entry[1]) >= 0) {
      return entry[0];
    }
  }
  return "";
}

export function computePinyinInfo(text: string, isArtistName = false): { firstInitial: string; shortPinyin: string } {
  const clean = latinToAscii(text).trim();
  if (!clean || clean === "未知歌手") {
    return { firstInitial: "#", shortPinyin: clean === "未知歌手" ? "wzgs" : "" };
  }

  const chunks = clean.match(/[\u4e00-\u9fff]+|[a-zA-Z0-9]+/gu) ?? [];
  if (chunks.length === 0) {
    return { firstInitial: "#", shortPinyin: "" };
  }

  const initials: string[] = [];
  for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx += 1) {
    const chunk = chunks[chunkIdx] ?? "";
    if (/^[\u4e00-\u9fff]+$/u.test(chunk)) {
      const chars = Array.from(chunk);
      for (let i = 0; i < chars.length; i += 1) {
        const ch = chars[i] ?? "";
        if (
          isArtistName &&
          chunkIdx === 0 &&
          chunks.length === 1 &&
          i === 0 &&
          chars.length >= 2 &&
          chars.length <= 4 &&
          POLYPHONE_SURNAME_INITIALS[ch]
        ) {
          initials.push(POLYPHONE_SURNAME_INITIALS[ch]!);
        } else {
          const py = getHanziPinyinInitial(ch);
          if (py) initials.push(py);
        }
      }
    } else if (chunk.length > 0) {
      initials.push(chunk[0]!.toLowerCase());
    }
  }

  const shortPinyin = initials.join("");
  const firstInitial = shortPinyin ? normalizeInitialLetter(shortPinyin[0]) : "#";
  return { firstInitial, shortPinyin };
}

export function computeResolutionLabel(width: number | null | undefined, height: number | null | undefined): string {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (h >= 2160 || w >= 3840) return "4K";
  if (h >= 1080 || w >= 1920) return "1080p";
  if (h >= 720 || w >= 1280) return "720p";
  return "SD";
}

export function computeDecade(releaseYear: number | null | undefined): string {
  if (typeof releaseYear === "number" && Number.isInteger(releaseYear) && releaseYear > 1900 && releaseYear <= 2099) {
    return `${Math.floor(releaseYear / 10) * 10}s`;
  }
  return "Unknown";
}

export function computeQualityScore(input: {
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioTracksCount: number;
  videoBitrateKbps?: number | null;
  maxAudioBitrateKbps?: number | null;
  bitrateBps?: number | null;
}): number {
  const width = Number(input.width) || 0;
  const height = Number(input.height) || 0;
  const vCodec = (input.videoCodec ?? "unknown").trim().toLowerCase();
  const vBitrate = input.videoBitrateKbps != null
    ? Math.max(0, Math.floor(input.videoBitrateKbps))
    : input.bitrateBps != null && input.bitrateBps > 0
      ? Math.floor(input.bitrateBps / 1000)
      : 0;
  const maxABitrate = input.maxAudioBitrateKbps != null
    ? Math.max(0, Math.floor(input.maxAudioBitrateKbps))
    : 0;

  let score = 0;
  if (height >= 2160 || width >= 3840) score += 4000;
  else if (height >= 1080 || width >= 1920) score += 3000;
  else if (height >= 720 || width >= 1280) score += 2000;
  else if (height > 0) score += 1000;

  if (input.audioTracksCount >= 2) score += 500;
  if (vCodec === "hevc" || vCodec === "av1") score += 200;
  else if (vCodec === "h264") score += 100;

  score += Math.min(vBitrate / 100, 200) + maxABitrate / 10;
  return Math.round(score * 100) / 100;
}

export interface StandardTargetPathResult {
  firstDir: string;
  artistDir: string;
  fileName: string;
  relativePosixPath: string;
  versionType: string;
  resolutionLabel: string;
}

export function buildStandardTargetPath(input: {
  mediaRoot: string;
  title: string;
  artists: string[];
  primaryArtistInitial?: string | undefined;
  releaseYear: number | null;
  versionType: string;
  width: number | null;
  height: number | null;
  audioTracksCount: number;
  originalExt: string;
}): StandardTargetPathResult {
  const safeArtists = input.artists.map((a) => a.trim()).filter(Boolean);
  const effectiveArtists = safeArtists.length > 0 ? safeArtists : ["未知歌手"];
  const mainArtist = effectiveArtists[0]!;

  const computedInit = computePinyinInfo(mainArtist, true).firstInitial;
  const firstDir = input.primaryArtistInitial
    ? normalizeInitialLetter(input.primaryArtistInitial)
    : computedInit;
  const artistDir = sanitizeFilenamePart(mainArtist);

  const isKtv = input.audioTracksCount >= 2;
  const ver = isKtv
    ? "KTV"
    : (input.versionType && input.versionType !== "KTV" ? input.versionType : "Official");
  const resolutionLabel = computeResolutionLabel(input.width, input.height);
  const bracketTag = `[${sanitizeFilenamePart(ver)}_${resolutionLabel}]`;
  const validYear =
    input.releaseYear && input.releaseYear > 1900 && input.releaseYear <= 2030
      ? input.releaseYear
      : null;
  const yearStr = validYear ? ` (${validYear})` : "";

  const ext = (input.originalExt || extname(input.title) || ".mkv").toLowerCase();
  const normalizedExt = ext.startsWith(".") ? ext : `.${ext}`;

  const titleClean = sanitizeFilenamePart(input.title);
  const filenameArtists = effectiveArtists.map(sanitizeFilenamePart).join(", ");

  const baseStem = `${titleClean} - ${filenameArtists}`;
  const tailTag = `${yearStr} ${bracketTag}`;

  const parentPrefixLen = input.mediaRoot.replace(/[\\/]+$/u, "").length + 1 + firstDir.length + 1 + artistDir.length + 1;
  const budget = MAX_PATH_CHARS - parentPrefixLen - tailTag.length - normalizedExt.length - 4;

  let fileName: string;
  if (budget < 1) {
    const maxFileLen = Math.max(16, MAX_PATH_CHARS - parentPrefixLen - 4);
    const keepLen = Math.max(4, maxFileLen - normalizedExt.length);
    fileName = `${`${baseStem}${tailTag}`.slice(0, keepLen).replace(/[ .]+$/u, "")}${normalizedExt}`;
  } else {
    const trimmedStem = baseStem.slice(0, budget).replace(/[ .]+$/u, "") || "mv";
    fileName = `${trimmedStem}${tailTag}${normalizedExt}`;
  }

  return {
    firstDir,
    artistDir,
    fileName,
    relativePosixPath: `${firstDir}/${artistDir}/${fileName}`,
    versionType: ver,
    resolutionLabel
  };
}

export async function computePartialFileHash(filePath: string): Promise<string> {
  const fileStat = await stat(filePath);
  const size = fileStat.size;
  const chunkSize = 65_536; // 64 KB head + 64 KB tail (matches rename.py fast_file_hash)
  const hash = createHash("md5");
  hash.update(String(size), "utf8");

  const fh = await open(filePath, "r");
  try {
    const headLen = Math.min(chunkSize, size);
    if (headLen > 0) {
      const headBuf = Buffer.alloc(headLen);
      const { bytesRead } = await fh.read(headBuf, 0, headLen, 0);
      hash.update(headBuf.subarray(0, bytesRead));
    }
    if (size > chunkSize * 2) {
      const tailOffset = size - chunkSize;
      const tailBuf = Buffer.alloc(chunkSize);
      const { bytesRead } = await fh.read(tailBuf, 0, chunkSize, tailOffset);
      hash.update(tailBuf.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }

  return hash.digest("hex");
}

export function isFilenameInformative(fileName: string): boolean {
  const stem = fileName.replace(/\.[^.]+$/u, "").trim();
  if (stem.length < 2) return false;
  // Pure digits, UUIDs, camera/DVD rip filenames like VTS_01_1, VID_20250101, track01, 0001
  if (/^(?:\d+|vts[_\-\s]*\d+[_\-\s]*\d*|vid[_\-\s]*\d+|img[_\-\s]*\d+|mov[_\-\s]*\d+|track[_\-\s]*\d+|video[_\-\s]*\d+|clip[_\-\s]*\d+|mv[_\-\s]*\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{16,})$/iu.test(stem)) {
    return false;
  }
  // Must contain at least 2 CJK chars or at least 3 ASCII letters
  const cjkCount = (stem.match(/[\u4e00-\u9fff]/gu) ?? []).length;
  const latinCount = (stem.match(/[a-zA-Z]/gu) ?? []).length;
  return cjkCount >= 2 || latinCount >= 3;
}
