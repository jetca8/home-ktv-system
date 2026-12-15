import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rmdir, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { Pool } from "pg";
import type { ApiConfig } from "../../config.js";
import { AcrCloudClient } from "./acrcloud-client.js";
import { GeminiPoolClient } from "./gemini-pool-client.js";
import {
  buildStandardTargetPath,
  computeDecade,
  computePartialFileHash,
  computePinyinInfo,
  computeQualityScore,
  isFilenameInformative,
  latinToAscii,
  normalizeInitialLetter,
  normalizeText,
  VIDEO_EXTENSIONS
} from "./pinyin-and-naming.js";

const execFileAsync = promisify(execFile);

const TEXT_RECOGNITION_BATCH_SIZE = Math.max(
  1,
  Number.parseInt(process.env.INGEST_TEXT_BATCH_SIZE ?? "50", 10) || 50
);

const AUDIO_CLIP_DEFAULT_SEC = 20;
const ACRCLOUD_MAX_ATTEMPTS_PER_SONG = 2;

export type AudioRecognitionProvider = "gemini" | "acrcloud";

export interface PendingNewSongFile {
  relativePath: string;
  fileName: string;
  sizeBytes: number;
  mtimeIso: string;
}

export type IngestRecognitionMethod =
  | "hash_duplicate"
  | "filename_gemini"
  | "audio_gemini"
  | "audio_acrcloud"
  | "filename_fallback"
  | "unrecognized";

export type IngestItemOutcome =
  | "imported"
  | "upgraded"
  | "duplicate_skipped"
  | "needs_review"
  | "copying_skipped"
  | "failed";

export interface IngestItemResult {
  sourceRelativePath: string;
  outcome: IngestItemOutcome;
  method: IngestRecognitionMethod;
  title: string | null;
  artists: string[];
  targetRelativePath: string | null;
  detail: string;
}

export interface IngestJobSnapshot {
  id: string;
  dryRun: boolean;
  status: "running" | "completed" | "failed";
  startedAt: string;
  finishedAt: string | null;
  totalFiles: number;
  processedFiles: number;
  currentFile: string | null;
  counts: {
    imported: number;
    upgraded: number;
    duplicateSkipped: number;
    needsReview: number;
    copyingSkipped: number;
    failed: number;
  };
  items: IngestItemResult[];
  logs: string[];
  errorMessage: string | null;
}

export interface IngestStatusResponse {
  configured: boolean;
  newSongsDir: string;
  mediaRoot: string;
  needsReviewDir: string;
  duplicateLowDir: string;
  geminiConfigured: boolean;
  geminiModels: string[];
  acrcloudConfigured: boolean;
  acrcloudUsed: number;
  acrcloudLimit: number;
  audioRecognitionOrder: AudioRecognitionProvider[];
  activeJob: IngestJobSnapshot | null;
  lastJob: IngestJobSnapshot | null;
}

interface ProbeSummary {
  durationSec: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  bitrateBps: number | null;
  videoBitrateKbps: number;
  maxAudioBitrateKbps: number;
  audioTracksCount: number;
  vocalTrackIdx: number;
  accompanimentTrackIdx: number | null;
  containerTitle: string;
  containerArtist: string;
  audioStreams: Array<{
    index: number;
    codec: string | null;
    channels: number;
    language: string | null;
  }>;
}

interface AudioClipPlan {
  audioTrackIdx: number;
  startSec: number;
  durationSec: number;
  label: string;
  cacheKey: string;
}

interface AiSongIdentification {
  batch_idx?: number;
  confident?: boolean;
  title?: string;
  artists?: string[];
  release_year?: number | string | null;
  release_date?: string | null;
  album?: string | null;
  language?: string | null;
  genre?: string | null;
  version_type?: string | null;
  title_pinyin_initials?: string | null;
  artist_pinyin_initials?: string[] | null;
  reason?: string | null;
}

interface AiSongBatchResponse {
  items?: AiSongIdentification[];
}

interface IdentifiedSongMeta {
  title: string;
  artists: string[];
  releaseYear: number | null;
  releaseDate: string | null;
  album: string | null;
  language: string;
  genre: string | null;
  versionType: string;
  titlePinyinInitials: string;
  artistPinyinInitials: string[];
  method: IngestRecognitionMethod;
}

interface ExistingSongCandidate {
  id: string;
  title: string;
  display_artists: string | null;
  artist_names: string[] | null;
  file_path: string;
  relative_path: string;
  quality_score: number;
  audio_tracks_count: number;
  request_count: number;
}

interface PreparedFileEntry {
  batchIdx: number;
  file: PendingNewSongFile;
  absPath: string;
  fileHash: string;
  probe: ProbeSummary;
  qualityScore: number;
  informativeName: boolean;
}

const FILENAME_GEMINI_SYSTEM_PROMPT = `你是专业的华语与全球 KTV/MV 曲库元数据整理专家。
根据输入的视频文件名（以及库中已有的标准歌手参考列表），精准解析歌曲信息并返回严格 JSON：
1. 若文件名明显乱码、无歌名或根本无法可靠辨认出真实歌名和歌手，必须将 "confident" 设为 false，绝不瞎猜！
2. 歌手规范化铁律：
   - 若歌手已在参考列表中出现（哪怕繁简/大小写不同），优先复用参考列表里的精确标准名！
   - 华语/日韩歌手保留标准简体中文名或官方艺名（严禁把中文名改成拼音，保留“乾”和“(G)I-DLE”）。
   - 欧美外籍歌手用纯 ASCII 标准英文原名（去重音符，如 Beyonce, Celine Dion, Ed Sheeran）。
   - 多人合唱拆成独立数组 ["主唱", "合唱者"]。
3. 歌名去掉 [KTV_SD]、(1080p)、高清、原版、伴奏、MV、MTV 等画质/格式噪音，保留纯歌名。
4. release_year 为歌曲原始发行 4 位年份（1920~2026），不确定时填 null，不要编造。
5. language 为 国语 / 粤语 / 闽南语 / 英语 / 日语 / 韩语 / 其他 之一。
6. version_type 为 Official / KTV / Live / 4K_Remaster 之一（若文件名含 Live/演唱会 填 Live，含 KTV 填 KTV，否则 Official）。
7. title_pinyin_initials 填歌名每个字/英文单词的首字母小写简拼（如“千里之外”->"qlzw"，“Where Did U Go”->"wdug"）。
8. artist_pinyin_initials 填与 artists 一一对应的首字母小写简拼数组（如 ["dzq"]）。
返回严格 JSON 对象：
{"confident":true,"title":"Where Did U Go","artists":["邓紫棋"],"release_year":2008,"release_date":"2008-10-16","album":"G.E.M.","language":"粤语","genre":"流行","version_type":"Official","title_pinyin_initials":"wdug","artist_pinyin_initials":["dzq"]}`;

const FILENAME_BATCH_GEMINI_SYSTEM_PROMPT = `你是专业的华语与全球 KTV/MV 曲库元数据整理专家。
用户会一次性提交一批（最多 50 首）带序号 ID (batch_idx) 的视频文件名及内嵌标签、视频参数，以及曲库中已有的标准歌手参考列表。
请逐一精准解析每首歌并返回严格 JSON 对象 {"items": [...]}，必须覆盖输入的每一个 batch_idx：
1. 若文件名和内嵌标签明显乱码、无歌名或无法可靠辨认出真实歌名和歌手，必须将该条 "confident" 设为 false，绝不瞎猜！
2. 歌手规范化铁律：
   - 若歌手已在参考列表中出现（哪怕繁简/大小写不同），优先复用参考列表里的精确标准名！
   - 华语/日韩歌手保留标准简体中文名或官方艺名（严禁把中文名改成拼音，保留“乾”和“(G)I-DLE”）。
   - 欧美外籍歌手用纯 ASCII 标准英文原名（去重音符，如 Beyonce, Celine Dion, Ed Sheeran）。
   - 多人合唱拆成独立数组 ["主唱", "合唱者"]。
3. 歌名去掉 [KTV_SD]、(1080p)、高清、原版、伴奏、MV、MTV 等画质/格式噪音，保留纯歌名。
4. release_year 为歌曲原始发行 4 位年份（1920~2026），不确定时填 null，不要编造。
5. language 为 国语 / 粤语 / 闽南语 / 英语 / 日语 / 韩语 / 其他 之一。
6. version_type 为 Official / KTV / Live / 4K_Remaster 之一（2 条及以上音轨填 KTV，Live/演唱会填 Live，否则 Official）。
7. title_pinyin_initials 填歌名每个字/英文单词的首字母小写简拼（如“千里之外”->"qlzw"，“Where Did U Go”->"wdug"）。
8. artist_pinyin_initials 填与 artists 一一对应的首字母小写简拼数组（如 ["dzq"]）。
返回严格 JSON 对象（不要包含多余解释文本）：
{"items":[{"batch_idx":1,"confident":true,"title":"Where Did U Go","artists":["邓紫棋"],"release_year":2008,"release_date":"2008-10-16","album":"G.E.M.","language":"粤语","genre":"流行","version_type":"Official","title_pinyin_initials":"wdug","artist_pinyin_initials":["dzq"]}]}`;

const AUDIO_GEMINI_SYSTEM_PROMPT = `你是极其严谨的听歌识曲与全球音乐资料库专家。请先仔细聆听附带的音频片段，严格遵守以下铁律：
1. 先判断片段中是否有清晰的人声演唱与可辨认歌词：
   - 如果这段音频是纯伴奏、KTV 无人声轨道、纯前奏/间奏、环境噪音，或人声模糊让你无法 100% 确定真实歌名与演唱歌手，必须把 "confident" 设为 false（把 title 设为空字符串），绝对禁止凭感觉猜一首热门歌！
   - 系统会在你返回 confident=false 时自动切换另一条音轨或换时间段重试，并可调用声纹库兜底，因此宁可诚实返回 false 也绝不瞎猜！
2. 只有在你清晰听出具体歌词并 100% 确定真实歌名与歌手时，才将 "confident" 设为 true，并在 "reason" 字段中写出你听到的 1~2 句关键歌词作为依据。
3. 华语歌手用标准简体中文名，欧美歌手用纯 ASCII 标准英文原名，多人合唱拆成数组。
4. 顺带给出 release_year（4位原发行年份，不确定填 null）、album、language（国语/粤语/闽南语/英语/日语/韩语/其他）、genre、version_type（Official/Live）、title_pinyin_initials（小写首字母简拼）、artist_pinyin_initials（数组）。
返回严格 JSON 对象：
{"confident":true,"title":"歌名","artists":["歌手"],"release_year":2019,"release_date":null,"album":null,"language":"国语","genre":"流行","version_type":"Official","title_pinyin_initials":"gm","artist_pinyin_initials":["gs"],"reason":"听到清晰歌词：..."}`;

export class NewSongsIngestService {
  private readonly gemini: GeminiPoolClient;
  private readonly acrcloud: AcrCloudClient;
  private readonly audioRecognitionOrder: AudioRecognitionProvider[];
  private activeJob: IngestJobSnapshot | null = null;
  private lastJob: IngestJobSnapshot | null = null;

  constructor(
    private readonly deps: {
      pool: Pool;
      config: ApiConfig;
    }
  ) {
    this.gemini = new GeminiPoolClient({
      apiKey: deps.config.geminiApiKey ?? "",
      models: deps.config.geminiModels
    });
    const stateFile = resolve(
      deps.config.mediaRoot || process.cwd(),
      "..",
      ".ktv_acrcloud_usage.json"
    );
    this.acrcloud = new AcrCloudClient({
      host: deps.config.acrcloudHost ?? "",
      accessKey: deps.config.acrcloudAccessKey ?? "",
      secretKey: deps.config.acrcloudSecretKey ?? "",
      requestLimit: deps.config.acrcloudRequestLimit ?? 1000,
      stateFilePath: stateFile
    });
    this.audioRecognitionOrder = parseAudioRecognitionOrder(
      deps.config.audioRecognitionOrder,
      process.env.AUDIO_RECOGNITION_ORDER
    );
  }

  getPaths() {
    const mediaRoot = this.deps.config.mediaRoot.trim() ? resolve(this.deps.config.mediaRoot.trim()) : "";
    const newSongsDir = (this.deps.config.newSongsDir ?? "").trim()
      ? resolve(this.deps.config.newSongsDir!.trim())
      : mediaRoot
        ? resolve(mediaRoot, "..", "new_songs")
        : "";
    const needsReviewDir = (this.deps.config.needsReviewDir ?? "").trim()
      ? resolve(this.deps.config.needsReviewDir!.trim())
      : mediaRoot
        ? resolve(mediaRoot, "..", "_待处理_歌名不确定")
        : "";
    const duplicateLowDir = (this.deps.config.duplicateLowDir ?? "").trim()
      ? resolve(this.deps.config.duplicateLowDir!.trim())
      : mediaRoot
        ? resolve(mediaRoot, "..", "_待处理_同名低画质或重复")
        : "";
    return { mediaRoot, newSongsDir, needsReviewDir, duplicateLowDir };
  }

  async getStatus(): Promise<IngestStatusResponse> {
    const paths = this.getPaths();
    const acrcloudUsed = await this.acrcloud.getUsedCount();
    return {
      configured: Boolean(paths.mediaRoot && paths.newSongsDir),
      newSongsDir: paths.newSongsDir,
      mediaRoot: paths.mediaRoot,
      needsReviewDir: paths.needsReviewDir,
      duplicateLowDir: paths.duplicateLowDir,
      geminiConfigured: this.gemini.isConfigured(),
      geminiModels: this.gemini.getModelList(),
      acrcloudConfigured: this.acrcloud.isConfigured(),
      acrcloudUsed,
      acrcloudLimit: this.acrcloud.getLimit(),
      audioRecognitionOrder: [...this.audioRecognitionOrder],
      activeJob: this.activeJob ? cloneJob(this.activeJob) : null,
      lastJob: this.lastJob ? cloneJob(this.lastJob) : null
    };
  }

  async previewPendingFiles(): Promise<{ newSongsDir: string; exists: boolean; files: PendingNewSongFile[] }> {
    const { newSongsDir } = this.getPaths();
    if (!newSongsDir || !(await pathExists(newSongsDir))) {
      return { newSongsDir, exists: false, files: [] };
    }
    const files = await walkVideoFiles(newSongsDir);
    return { newSongsDir, exists: true, files };
  }

  async startIngest(options: { dryRun?: boolean } = {}): Promise<{ started: boolean; job: IngestJobSnapshot }> {
    if (this.activeJob && this.activeJob.status === "running") {
      return { started: false, job: cloneJob(this.activeJob) };
    }

    const paths = this.getPaths();
    if (!paths.mediaRoot || !paths.newSongsDir) {
      throw new Error("MEDIA_ROOT and NEW_SONGS_DIR must be configured in .env");
    }

    const job: IngestJobSnapshot = {
      id: `ingest_${randomUUID().slice(0, 8)}`,
      dryRun: Boolean(options.dryRun),
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      totalFiles: 0,
      processedFiles: 0,
      currentFile: null,
      counts: {
        imported: 0,
        upgraded: 0,
        duplicateSkipped: 0,
        needsReview: 0,
        copyingSkipped: 0,
        failed: 0
      },
      items: [],
      logs: [],
      errorMessage: null
    };

    this.activeJob = job;
    this.appendLog(
      job,
      `开始扫描新歌目录: ${paths.newSongsDir} (${job.dryRun ? "预演 Dry-Run" : "正式入库"} | 文字识别每批 ${TEXT_RECOGNITION_BATCH_SIZE} 首，听曲识曲每次 1 首，识曲顺序: ${this.audioRecognitionOrder.join(" -> ")})`
    );

    void this.runJob(job).finally(() => {
      this.lastJob = cloneJob(job);
      this.activeJob = null;
    });

    return { started: true, job: cloneJob(job) };
  }

  private async runJob(job: IngestJobSnapshot): Promise<void> {
    const { mediaRoot, newSongsDir, needsReviewDir, duplicateLowDir } = this.getPaths();
    const dirs = { mediaRoot, needsReviewDir, duplicateLowDir };
    try {
      await mkdir(newSongsDir, { recursive: true });
      await mkdir(mediaRoot, { recursive: true });

      const pending = await walkVideoFiles(newSongsDir);
      job.totalFiles = pending.length;
      this.appendLog(job, `发现 ${pending.length} 个待处理视频文件`);

      const seenHashesAcrossRun = new Map<string, string>();
      const totalBatches = Math.ceil(pending.length / TEXT_RECOGNITION_BATCH_SIZE);

      for (let batchNo = 0; batchNo < totalBatches; batchNo += 1) {
        const start = batchNo * TEXT_RECOGNITION_BATCH_SIZE;
        const batchFiles = pending.slice(start, start + TEXT_RECOGNITION_BATCH_SIZE);
        const batchLabel = `批次 ${batchNo + 1}/${totalBatches} (${start + 1}~${start + batchFiles.length}/${pending.length})`;

        this.appendLog(job, `========== ${batchLabel}: 本地稳定性检查、Hash 查重与 ffprobe 探测 ==========`);
        job.currentFile = `${batchLabel}: 检查文件稳定性与 Hash...`;

        // 1. Batch stability check (single 1.2s sleep for the whole batch of up to 50 files)
        const absPaths = batchFiles.map((f) => join(newSongsDir, f.relativePath));
        const stableFlags = await checkFilesStableBatch(absPaths);

        const preparedEntries: PreparedFileEntry[] = [];
        for (let i = 0; i < batchFiles.length; i += 1) {
          const file = batchFiles[i]!;
          const absPath = absPaths[i]!;
          job.currentFile = `${batchLabel}: 探测 ${file.relativePath}`;

          if (!stableFlags[i]) {
            this.appendLog(job, `  -> [写入中跳过] ${file.relativePath}`);
            this.recordOutcome(job, {
              sourceRelativePath: file.relativePath,
              outcome: "copying_skipped",
              method: "unrecognized",
              title: null,
              artists: [],
              targetRelativePath: null,
              detail: "文件大小仍在变化（疑似正在拷贝），已跳过"
            });
            continue;
          }

          try {
            const fileHash = await computePartialFileHash(absPath);

            // Check duplicate hash against already-seen files in this run and PostgreSQL
            const dupInRun = seenHashesAcrossRun.get(fileHash);
            if (dupInRun) {
              await this.moveDuplicateFileIfApply(job, absPath, file.fileName, dirs.duplicateLowDir);
              const detail = `Hash 与同批文件完全一致: ${dupInRun}`;
              this.appendLog(job, `  -> [重复跳过] ${file.relativePath}: ${detail}`);
              this.recordOutcome(job, {
                sourceRelativePath: file.relativePath,
                outcome: "duplicate_skipped",
                method: "hash_duplicate",
                title: null,
                artists: [],
                targetRelativePath: null,
                detail
              });
              continue;
            }

            const hashHit = await this.deps.pool.query<{ id: string; title: string; relative_path: string }>(
              `SELECT id, title, relative_path
               FROM ktv_songs
               WHERE file_hash = $1 AND missing_at IS NULL
               LIMIT 1`,
              [fileHash]
            );
            if (hashHit.rows[0]) {
              await this.moveDuplicateFileIfApply(job, absPath, file.fileName, dirs.duplicateLowDir);
              const detail = `Hash 完全一致，已存在曲库: ${hashHit.rows[0].relative_path}`;
              this.appendLog(job, `  -> [重复跳过] ${file.relativePath}: ${detail}`);
              this.recordOutcome(job, {
                sourceRelativePath: file.relativePath,
                outcome: "duplicate_skipped",
                method: "hash_duplicate",
                title: hashHit.rows[0].title,
                artists: [],
                targetRelativePath: null,
                detail
              });
              continue;
            }

            seenHashesAcrossRun.set(fileHash, file.relativePath);

            const probe = await probeMediaFile(absPath);
            const qualityScore = computeQualityScore({
              width: probe.width,
              height: probe.height,
              videoCodec: probe.videoCodec,
              audioTracksCount: probe.audioTracksCount,
              videoBitrateKbps: probe.videoBitrateKbps,
              maxAudioBitrateKbps: probe.maxAudioBitrateKbps
            });

            const informativeName =
              isFilenameInformative(file.fileName) ||
              Boolean(probe.containerTitle.trim() && probe.containerArtist.trim());

            preparedEntries.push({
              batchIdx: preparedEntries.length + 1,
              file,
              absPath,
              fileHash,
              probe,
              qualityScore,
              informativeName
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.appendLog(job, `  -> [探测失败] ${file.relativePath}: ${msg}`);
            this.recordOutcome(job, {
              sourceRelativePath: file.relativePath,
              outcome: "failed",
              method: "unrecognized",
              title: null,
              artists: [],
              targetRelativePath: null,
              detail: msg
            });
          }
        }

        if (preparedEntries.length === 0) {
          continue;
        }

        // 2. Batch AI Text Recognition (up to 50 songs per Gemini request)
        const identifiedByBatchIdx = new Map<number, IdentifiedSongMeta>();
        const textEligible = preparedEntries.filter((e) => e.informativeName);

        if (textEligible.length > 0 && this.gemini.isConfigured()) {
          job.currentFile = `${batchLabel}: AI 文字批量识别 (${textEligible.length} 首)...`;
          this.appendLog(job, `[AI 文字批量识别] 提交 ${textEligible.length} 首歌曲至 Gemini...`);
          const batchResult = await this.identifyBatchByFilenameWithFallback(job, textEligible);
          for (const [idx, meta] of batchResult.entries()) {
            identifiedByBatchIdx.set(idx, meta);
          }
          this.appendLog(
            job,
            `[AI 文字批量识别完成] 命中 ${batchResult.size}/${textEligible.length} 首，未确定项将逐首转入听歌识曲`
          );
        } else if (textEligible.length > 0 && !this.gemini.isConfigured() && !this.acrcloud.isConfigured()) {
          for (const entry of textEligible) {
            const parsed = parseSimpleStandardFilename(entry.file.fileName, entry.probe.audioTracksCount);
            if (parsed) {
              identifiedByBatchIdx.set(entry.batchIdx, parsed);
            }
          }
        }

        // 3. Audio Recognition Fallback (strictly 1 song per request, provider order from .env)
        const needAudioEntries = preparedEntries.filter((e) => !identifiedByBatchIdx.has(e.batchIdx));
        if (needAudioEntries.length > 0 && this.hasAnyAudioProviderConfigured()) {
          this.appendLog(
            job,
            `[听歌识曲兜底] 本批共 ${needAudioEntries.length} 首需听曲识别（顺序: ${this.audioRecognitionOrder.join(" -> ")}，44.1kHz/128k 副歌段 + 双轨兜底），严格按每次 1 首依次处理...`
          );
          for (let aIdx = 0; aIdx < needAudioEntries.length; aIdx += 1) {
            const entry = needAudioEntries[aIdx]!;
            job.currentFile = `听歌识曲 (${aIdx + 1}/${needAudioEntries.length}): ${entry.file.relativePath}`;
            try {
              const audioMeta = await this.identifySingleByAudio(job, entry);
              if (audioMeta) {
                identifiedByBatchIdx.set(entry.batchIdx, audioMeta);
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              this.appendLog(job, `  -> [听歌识曲异常] ${entry.file.relativePath}: ${msg}`);
            }
          }
        }

        // 4. Finalize each song sequentially (wash-upgrade duplicate check, atomic move, PG write)
        for (const entry of preparedEntries) {
          job.currentFile = `${batchLabel}: 归档入库 ${entry.file.relativePath}`;
          const identified = identifiedByBatchIdx.get(entry.batchIdx) ?? null;
          try {
            const itemResult = await this.finalizePreparedEntry(job, entry, identified, dirs);
            this.recordOutcome(job, itemResult);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.appendLog(job, `[入库失败] ${entry.file.relativePath}: ${msg}`);
            this.recordOutcome(job, {
              sourceRelativePath: entry.file.relativePath,
              outcome: "failed",
              method: identified?.method ?? "unrecognized",
              title: identified?.title ?? null,
              artists: identified?.artists ?? [],
              targetRelativePath: null,
              detail: msg
            });
          }
        }
      }

      if (!job.dryRun && pending.length > 0) {
        await pruneEmptySubdirs(newSongsDir, newSongsDir);
      }

      job.currentFile = null;
      job.status = "completed";
      job.finishedAt = new Date().toISOString();
      this.appendLog(
        job,
        `整理完成: 新入库 ${job.counts.imported} | 画质洗版 ${job.counts.upgraded} | 重复跳过 ${job.counts.duplicateSkipped} | 待复核 ${job.counts.needsReview} | 失败 ${job.counts.failed}`
      );
    } catch (err) {
      job.currentFile = null;
      job.status = "failed";
      job.finishedAt = new Date().toISOString();
      job.errorMessage = err instanceof Error ? err.message : String(err);
      this.appendLog(job, `[任务中止] ${job.errorMessage}`);
    }
  }

  private hasAnyAudioProviderConfigured(): boolean {
    return this.audioRecognitionOrder.some((provider) =>
      provider === "gemini" ? this.gemini.isConfigured() : this.acrcloud.isConfigured()
    );
  }

  private recordOutcome(job: IngestJobSnapshot, result: IngestItemResult): void {
    job.items.push(result);
    incrementOutcomeCount(job, result.outcome);
    job.processedFiles += 1;
  }

  private async moveDuplicateFileIfApply(
    job: IngestJobSnapshot,
    absPath: string,
    fileName: string,
    duplicateLowDir: string
  ): Promise<void> {
    if (job.dryRun) return;
    const finalDup = await allocateUniquePath(join(duplicateLowDir, fileName));
    await mkdir(dirname(finalDup), { recursive: true });
    await moveFileSafe(absPath, finalDup);
  }

  private async identifyBatchByFilenameWithFallback(
    job: IngestJobSnapshot,
    entries: PreparedFileEntry[]
  ): Promise<Map<number, IdentifiedSongMeta>> {
    const out = new Map<number, IdentifiedSongMeta>();
    if (entries.length === 0) {
      return out;
    }

    const candidateArtists = await this.findCandidateArtistNamesForBatch(entries);
    const lines = entries.map((e) => {
      const tagHint = e.probe.containerTitle || e.probe.containerArtist
        ? ` | 内嵌标签:${e.probe.containerArtist}-${e.probe.containerTitle}`
        : "";
      return `ID:${e.batchIdx} | 文件名:${e.file.fileName}${tagHint} | 分辨率:${e.probe.width ?? "?"}x${e.probe.height ?? "?"} | 音轨数:${e.probe.audioTracksCount} | 时长:${e.probe.durationSec ?? "?"}s`;
    });

    const promptParts = [];
    if (candidateArtists.length > 0) {
      promptParts.push(`曲库中已有标准歌手参考（请优先精确复用）: ${candidateArtists.join(" / ")}`);
    }
    promptParts.push("请解析以下 MV 列表并返回严格 JSON {\"items\": [...]}：");
    promptParts.push(lines.join("\n"));

    try {
      const { data, model } = await this.gemini.callTextJson<AiSongBatchResponse | AiSongIdentification[]>(
        FILENAME_BATCH_GEMINI_SYSTEM_PROMPT,
        promptParts.join("\n")
      );
      const rawItems = extractBatchItems(data);
      const entryByIdx = new Map(entries.map((e) => [e.batchIdx, e]));

      for (const raw of rawItems) {
        const idx = typeof raw.batch_idx === "number"
          ? raw.batch_idx
          : Number.parseInt(String(raw.batch_idx ?? ""), 10);
        if (!Number.isInteger(idx)) continue;
        const entry = entryByIdx.get(idx);
        if (!entry) continue;
        const normalized = normalizeAiIdentification(raw, "filename_gemini", entry.probe.audioTracksCount);
        if (normalized) {
          out.set(idx, normalized);
        }
      }

      this.appendLog(
        job,
        `  -> Gemini 批量文本响应 (${model}): 提交 ${entries.length} 首，识别 ${out.size} 首`
      );
      return out;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (entries.length <= 1) {
        this.appendLog(job, `  -> Gemini 单首文本识别失败 (${entries[0]!.file.fileName}): ${msg}`);
        return out;
      }
      const mid = Math.ceil(entries.length / 2);
      this.appendLog(
        job,
        `  -> Gemini 批量 (${entries.length} 首) 异常 (${msg})，自动二分拆包为 ${mid} + ${entries.length - mid} 首重试...`
      );
      const left = await this.identifyBatchByFilenameWithFallback(job, entries.slice(0, mid));
      const right = await this.identifyBatchByFilenameWithFallback(job, entries.slice(mid));
      for (const [k, v] of left.entries()) out.set(k, v);
      for (const [k, v] of right.entries()) out.set(k, v);
      return out;
    }
  }

  private async identifySingleByAudio(
    job: IngestJobSnapshot,
    entry: PreparedFileEntry
  ): Promise<IdentifiedSongMeta | null> {
    const { absPath, file, probe } = entry;
    const plans = buildAudioClipPlans(probe);
    if (plans.length === 0) {
      return null;
    }

    this.appendLog(
      job,
      `  [听歌识曲 1首] ${file.relativePath} (音轨=${probe.audioTracksCount}, 时长=${probe.durationSec ?? "?"}s, 顺序=${this.audioRecognitionOrder.join(" -> ")})`
    );

    // Cache extracted high-quality 44.1kHz/128k MP3 buffers so fallback providers reuse clips without re-running ffmpeg
    const clipCache = new Map<string, Buffer | null>();
    const loadClip = async (plan: AudioClipPlan): Promise<Buffer | null> => {
      if (clipCache.has(plan.cacheKey)) {
        return clipCache.get(plan.cacheKey) ?? null;
      }
      try {
        const buf = await extractAudioClipBuffer(absPath, {
          audioTrackIdx: plan.audioTrackIdx,
          startSec: plan.startSec,
          durationSec: plan.durationSec
        });
        clipCache.set(plan.cacheKey, buf);
        return buf;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendLog(job, `    -> ffmpeg 截取失败 (${plan.label}): ${msg}`);
        clipCache.set(plan.cacheKey, null);
        return null;
      }
    };

    for (const provider of this.audioRecognitionOrder) {
      if (provider === "gemini") {
        if (!this.gemini.isConfigured()) continue;
        const matched = await this.tryGeminiAudioWithPlans(job, entry, plans, loadClip);
        if (matched) return matched;
      } else if (provider === "acrcloud") {
        if (!this.acrcloud.isConfigured()) continue;
        // Cap ACRCloud attempts per song (dual-track: both tracks @ chorus; single-track: chorus + 62% retry)
        const acrPlans = plans.slice(0, ACRCLOUD_MAX_ATTEMPTS_PER_SONG);
        const matched = await this.tryAcrCloudAudioWithPlans(job, entry, acrPlans, loadClip);
        if (matched) return matched;
      }
    }

    return null;
  }

  private async tryGeminiAudioWithPlans(
    job: IngestJobSnapshot,
    entry: PreparedFileEntry,
    plans: readonly AudioClipPlan[],
    loadClip: (plan: AudioClipPlan) => Promise<Buffer | null>
  ): Promise<IdentifiedSongMeta | null> {
    const { file, probe } = entry;
    for (const plan of plans) {
      const clipBuffer = await loadClip(plan);
      if (!clipBuffer) continue;

      try {
        const prompt = `原文件名参考: ${file.fileName}\n截取片段: ${plan.label} (${plan.durationSec}秒, 44.1kHz)\n请严格根据清晰人声歌词识别歌名、歌手、发行年份与语种；若无清晰人声或不确定请返回 confident=false。`;
        const { data, model } = await this.gemini.callAudioJson<AiSongIdentification>(
          AUDIO_GEMINI_SYSTEM_PROMPT,
          prompt,
          clipBuffer.toString("base64"),
          "audio/mp3"
        );
        const normalized = normalizeAiIdentification(data, "audio_gemini", probe.audioTracksCount);
        if (normalized) {
          const reasonNote = data?.reason ? ` | 依据: ${String(data.reason).slice(0, 60)}` : "";
          this.appendLog(
            job,
            `    -> Gemini 音频识曲命中 [${plan.label}] (${model}): ${normalized.title} - ${normalized.artists.join(", ")}${reasonNote}`
          );
          return normalized;
        }
        this.appendLog(job, `    -> Gemini 音频未确定 [${plan.label}]，尝试下一片段/轨道...`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendLog(job, `    -> Gemini 音频异常 [${plan.label}] (${msg})`);
      }
    }
    return null;
  }

  private async tryAcrCloudAudioWithPlans(
    job: IngestJobSnapshot,
    entry: PreparedFileEntry,
    plans: readonly AudioClipPlan[],
    loadClip: (plan: AudioClipPlan) => Promise<Buffer | null>
  ): Promise<IdentifiedSongMeta | null> {
    const { file, probe } = entry;
    for (const plan of plans) {
      const clipBuffer = await loadClip(plan);
      if (!clipBuffer) continue;

      try {
        const acr = await this.acrcloud.recognizeAudioBuffer(clipBuffer, "clip.mp3");
        if (acr.matched && acr.title && acr.artists.length > 0) {
          this.appendLog(
            job,
            `    -> ACRCloud 声纹命中 [${plan.label}]: ${acr.title} - ${acr.artists.join(", ")} (score=${acr.score ?? "?"})`
          );
          if (this.gemini.isConfigured()) {
            try {
              const hint = `ACRCloud 声纹识曲结果: 歌名="${acr.title}", 歌手=${JSON.stringify(acr.artists)}, 专辑="${acr.album ?? ""}", 发行日="${acr.releaseDate ?? ""}", 原文件名="${file.fileName}"`;
              const { data } = await this.gemini.callTextJson<AiSongIdentification>(
                FILENAME_GEMINI_SYSTEM_PROMPT,
                `请规范化以下识曲结果（必须设 confident=true 并保留真实歌名与歌手）：\n${hint}`
              );
              const refined = normalizeAiIdentification(
                { ...data, confident: true },
                "audio_acrcloud",
                probe.audioTracksCount
              );
              if (refined) {
                if (!refined.releaseYear && acr.releaseYear) refined.releaseYear = acr.releaseYear;
                if (!refined.releaseDate && acr.releaseDate) refined.releaseDate = acr.releaseDate;
                if (!refined.album && acr.album) refined.album = acr.album;
                return refined;
              }
            } catch {
              // Fall back directly to raw ACRCloud fields
            }
          }
          const cleanTitle = acr.title;
          const cleanArtists = acr.artists.map((a) => latinToAscii(a)).filter(Boolean);
          return {
            title: cleanTitle,
            artists: cleanArtists,
            releaseYear: acr.releaseYear,
            releaseDate: acr.releaseDate,
            album: acr.album,
            language: inferLanguageFromText(`${cleanTitle} ${cleanArtists.join(" ")}`),
            genre: null,
            versionType: probe.audioTracksCount >= 2 ? "KTV" : "Official",
            titlePinyinInitials: computePinyinInfo(cleanTitle, false).shortPinyin,
            artistPinyinInitials: cleanArtists.map((a) => computePinyinInfo(a, true).shortPinyin),
            method: "audio_acrcloud"
          };
        }
        this.appendLog(job, `    -> ACRCloud 未命中 [${plan.label}] (${acr.rawStatus})`);
        if (acr.rawStatus.includes("limit reached")) {
          break;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendLog(job, `    -> ACRCloud 异常 [${plan.label}]: ${msg}`);
      }
    }
    return null;
  }

  private async finalizePreparedEntry(
    job: IngestJobSnapshot,
    entry: PreparedFileEntry,
    identified: IdentifiedSongMeta | null,
    dirs: { mediaRoot: string; needsReviewDir: string; duplicateLowDir: string }
  ): Promise<IngestItemResult> {
    const { absPath, file, fileHash, probe, qualityScore } = entry;

    if (!identified) {
      if (!job.dryRun) {
        const reviewDst = await allocateUniquePath(join(dirs.needsReviewDir, file.fileName));
        await mkdir(dirname(reviewDst), { recursive: true });
        await moveFileSafe(absPath, reviewDst);
      }
      this.appendLog(job, `  -> [待人工复核] ${file.relativePath}: 无法确认歌名/歌手`);
      return {
        sourceRelativePath: file.relativePath,
        outcome: "needs_review",
        method: "unrecognized",
        title: null,
        artists: [],
        targetRelativePath: null,
        detail: "文件名与听歌识曲均未可靠识别，已转入待人工复核目录"
      };
    }

    // 1. Canonicalize artists against PostgreSQL ktv_artists
    const canonicalArtists = await this.canonicalizeArtists(identified.artists);
    const primaryArtistInfo = canonicalArtists[0]!;
    const finalArtists = canonicalArtists.map((a) => a.name);
    const displayArtists = finalArtists.join(" / ");
    const isChorus = finalArtists.length <= 1 ? 0 : finalArtists.length === 2 ? 1 : 2;

    // 2. Build standard path: Where Did U Go - 邓紫棋 (2019) [KTV_SD].mkv
    const targetPlan = buildStandardTargetPath({
      mediaRoot: dirs.mediaRoot,
      title: identified.title,
      artists: finalArtists,
      primaryArtistInitial: primaryArtistInfo.pinyinInitial,
      releaseYear: identified.releaseYear,
      versionType: identified.versionType,
      width: probe.width,
      height: probe.height,
      audioTracksCount: probe.audioTracksCount,
      originalExt: extname(file.fileName)
    });

    // 3. Wash-upgrade duplicate decision tree (ported from 03_execute_merge.py / rename.py)
    const existingDuplicates = await this.findDuplicateSongs(identified.title, finalArtists);
    const newIsKtv = probe.audioTracksCount >= 2;
    const existingKtv = existingDuplicates.find((r) => r.audio_tracks_count >= 2) ?? null;
    const existingNonKtv = existingDuplicates.find((r) => r.audio_tracks_count < 2) ?? null;

    const rowsToDowngrade: ExistingSongCandidate[] = [];
    let shouldSkipAsLowDup: string | null = null;

    if (newIsKtv) {
      if (existingKtv) {
        if (qualityScore <= existingKtv.quality_score) {
          shouldSkipAsLowDup = `新 KTV 评分(${qualityScore}) <= 已有 KTV(${existingKtv.quality_score})`;
        } else {
          rowsToDowngrade.push(existingKtv);
          if (existingNonKtv && qualityScore >= existingNonKtv.quality_score) {
            rowsToDowngrade.push(existingNonKtv);
          }
        }
      } else if (existingNonKtv && qualityScore >= existingNonKtv.quality_score) {
        rowsToDowngrade.push(existingNonKtv);
      }
    } else {
      const maxExistingScore = existingDuplicates.reduce((max, r) => Math.max(max, r.quality_score), -1);
      if (existingDuplicates.length > 0 && qualityScore <= maxExistingScore) {
        shouldSkipAsLowDup = `新单轨 MV 评分(${qualityScore}) <= 已有最高分(${maxExistingScore})`;
      } else if (existingNonKtv) {
        rowsToDowngrade.push(existingNonKtv);
      }
    }

    if (shouldSkipAsLowDup) {
      if (!job.dryRun) {
        const stem = basename(file.fileName, extname(file.fileName));
        const dupName = `${stem}_[重复低分_Score_${Math.round(qualityScore)}]${extname(file.fileName)}`;
        const finalDup = await allocateUniquePath(join(dirs.duplicateLowDir, dupName));
        await mkdir(dirname(finalDup), { recursive: true });
        await moveFileSafe(absPath, finalDup);
      }
      this.appendLog(job, `  -> [重复跳过] ${identified.title} - ${displayArtists}: ${shouldSkipAsLowDup}`);
      return {
        sourceRelativePath: file.relativePath,
        outcome: "duplicate_skipped",
        method: identified.method,
        title: identified.title,
        artists: finalArtists,
        targetRelativePath: null,
        detail: shouldSkipAsLowDup
      };
    }

    // 4. Move downgraded old versions & preserve request_count
    let inheritedRequestCount = 0;
    for (const oldRow of rowsToDowngrade) {
      inheritedRequestCount = Math.max(inheritedRequestCount, oldRow.request_count || 0);
      if (!job.dryRun) {
        if (await pathExists(oldRow.file_path)) {
          const oldExt = extname(oldRow.file_path);
          const oldStem = basename(oldRow.file_path, oldExt);
          const oldDupDst = await allocateUniquePath(
            join(dirs.duplicateLowDir, `${oldStem}_[旧版淘汰_Score_${Math.round(oldRow.quality_score)}]${oldExt}`)
          );
          await mkdir(dirname(oldDupDst), { recursive: true });
          await moveFileSafe(oldRow.file_path, oldDupDst);
        }
        await this.deps.pool.query(
          `UPDATE ktv_songs SET missing_at = now(), updated_at = now() WHERE id = $1`,
          [oldRow.id]
        );
      }
    }

    // 5. Move incoming file to library & write PostgreSQL
    const desiredFullPath = join(dirs.mediaRoot, targetPlan.firstDir, targetPlan.artistDir, targetPlan.fileName);
    let finalFullPath = desiredFullPath;
    let finalRelPath = targetPlan.relativePosixPath;

    if (!job.dryRun) {
      finalFullPath = await allocateUniquePath(desiredFullPath);
      await mkdir(dirname(finalFullPath), { recursive: true });
      await moveFileSafe(absPath, finalFullPath);
      finalRelPath = relative(dirs.mediaRoot, finalFullPath).split("\\").join("/");
      const finalStat = await stat(finalFullPath);

      await this.insertSongIntoPostgres({
        title: identified.title,
        titleInitials: identified.titlePinyinInitials,
        artists: canonicalArtists,
        displayArtists,
        isChorus,
        album: identified.album,
        releaseYear: identified.releaseYear,
        releaseDate: identified.releaseDate,
        language: identified.language,
        genre: identified.genre,
        versionType: targetPlan.versionType,
        resolutionLabel: targetPlan.resolutionLabel,
        probe,
        qualityScore,
        fileHash,
        filePath: finalFullPath,
        relativePath: finalRelPath,
        fileName: basename(finalFullPath),
        extension: extname(finalFullPath).toLowerCase(),
        sizeBytes: finalStat.size,
        mtimeMs: Math.trunc(finalStat.mtimeMs),
        sourceRoot: dirs.mediaRoot,
        requestCount: inheritedRequestCount,
        runId: job.id
      });
    }

    const outcome: IngestItemOutcome = rowsToDowngrade.length > 0 ? "upgraded" : "imported";
    const actionLabel = outcome === "upgraded" ? "画质洗版入库" : "新歌入库";
    const detail = `${job.dryRun ? "[预演] " : ""}${finalRelPath} (Score:${qualityScore}, 音轨:${probe.audioTracksCount})`;
    this.appendLog(job, `  -> [${actionLabel} / ${identified.method}] ${detail}`);

    return {
      sourceRelativePath: file.relativePath,
      outcome,
      method: identified.method,
      title: identified.title,
      artists: finalArtists,
      targetRelativePath: finalRelPath,
      detail
    };
  }

  private async findCandidateArtistNamesForBatch(entries: PreparedFileEntry[]): Promise<string[]> {
    const tokenSet = new Set<string>();
    for (const entry of entries) {
      const text = `${entry.file.fileName.replace(/\.[^.]+$/u, "")} ${entry.probe.containerArtist}`;
      const matches = text.match(/[\u4e00-\u9fff]{2,8}|[a-zA-Z]{3,20}/gu) ?? [];
      for (const m of matches) {
        const norm = normalizeText(m);
        if (norm.length >= 2) {
          tokenSet.add(norm);
        }
      }
    }

    const tokens = Array.from(tokenSet).slice(0, 120);
    if (tokens.length === 0) {
      return [];
    }

    const patterns = tokens.map((t) => `%${t}%`);
    const res = await this.deps.pool.query<{ name: string }>(
      `SELECT name
       FROM ktv_artists
       WHERE normalized_name LIKE ANY($1::text[])
       ORDER BY song_count DESC
       LIMIT 150`,
      [patterns]
    );
    return res.rows.map((r) => r.name);
  }

  private async canonicalizeArtists(
    rawArtists: string[]
  ): Promise<Array<{ name: string; pinyinInitial: string; pinyinShort: string }>> {
    const result: Array<{ name: string; pinyinInitial: string; pinyinShort: string }> = [];
    const seen = new Set<string>();

    for (const raw of rawArtists) {
      const cleaned = latinToAscii(raw).trim();
      if (!cleaned) continue;
      const norm = normalizeText(cleaned);
      if (seen.has(norm)) continue;
      seen.add(norm);

      const existing = await this.deps.pool.query<{
        name: string;
        pinyin_initial: string;
        pinyin_short: string;
      }>(
        `SELECT name, pinyin_initial, pinyin_short
         FROM ktv_artists
         WHERE normalized_name = $1
         ORDER BY song_count DESC
         LIMIT 1`,
        [norm]
      );

      if (existing.rows[0]) {
        const row = existing.rows[0];
        const fallbackPy = computePinyinInfo(row.name, true);
        result.push({
          name: row.name,
          pinyinInitial: normalizeInitialLetter(row.pinyin_initial || fallbackPy.firstInitial),
          pinyinShort: (row.pinyin_short || fallbackPy.shortPinyin).toLowerCase()
        });
      } else {
        const py = computePinyinInfo(cleaned, true);
        result.push({
          name: cleaned,
          pinyinInitial: py.firstInitial,
          pinyinShort: py.shortPinyin
        });
      }
    }

    if (result.length === 0) {
      result.push({ name: "未知歌手", pinyinInitial: "#", pinyinShort: "wzgs" });
    }
    return result;
  }

  private async findDuplicateSongs(title: string, artistNames: string[]): Promise<ExistingSongCandidate[]> {
    const normTitle = normalizeText(title);
    const targetSet = new Set(artistNames.map((a) => normalizeText(a)).filter(Boolean));
    const res = await this.deps.pool.query<ExistingSongCandidate>(
      `SELECT id, title, display_artists, artist_names, file_path, relative_path,
              quality_score, audio_tracks_count, request_count
       FROM ktv_songs
       WHERE normalized_title = $1 AND missing_at IS NULL`,
      [normTitle]
    );

    return res.rows.filter((row) => {
      const rowArtists = Array.isArray(row.artist_names) && row.artist_names.length > 0
        ? row.artist_names
        : String(row.display_artists ?? "").split(/\s*[/,]\s*/u);
      const candSet = new Set(rowArtists.map((a) => normalizeText(a)).filter(Boolean));
      if (candSet.size !== targetSet.size) return false;
      for (const a of targetSet) {
        if (!candSet.has(a)) return false;
      }
      return true;
    });
  }

  private async insertSongIntoPostgres(input: {
    title: string;
    titleInitials: string;
    artists: Array<{ name: string; pinyinInitial: string; pinyinShort: string }>;
    displayArtists: string;
    isChorus: number;
    album: string | null;
    releaseYear: number | null;
    releaseDate: string | null;
    language: string;
    genre: string | null;
    versionType: string;
    resolutionLabel: string;
    probe: ProbeSummary;
    qualityScore: number;
    fileHash: string;
    filePath: string;
    relativePath: string;
    fileName: string;
    extension: string;
    sizeBytes: number;
    mtimeMs: number;
    sourceRoot: string;
    requestCount: number;
    runId: string;
  }): Promise<void> {
    const artistNames = input.artists.map((a) => a.name);
    const artistInitials = Array.from(new Set(input.artists.map((a) => a.pinyinShort).filter(Boolean)));
    const primaryArtist = artistNames[0] ?? "未知歌手";
    const styleTags = input.genre
      ? input.genre.split(/\s*[,/]\s*/u).map((s) => s.trim()).filter(Boolean)
      : [];

    const vocalIdx = input.probe.vocalTrackIdx;
    const accIdx = input.probe.accompanimentTrackIdx;
    const audioTracks = [];
    const totalTracks = Math.max(1, input.probe.audioTracksCount);
    for (let i = 0; i < totalTracks; i += 1) {
      const streamInfo = input.probe.audioStreams[i];
      const oneBased = i + 1;
      const label = i === vocalIdx ? "Original" : accIdx !== null && i === accIdx ? "Instrumental" : `Audio ${oneBased}`;
      audioTracks.push({
        index: oneBased,
        id: `stream-${oneBased}`,
        label,
        language: streamInfo?.language ?? null,
        codec: streamInfo?.codec ?? null,
        channels: streamInfo?.channels ?? 2
      });
    }

    const technicalMetadata = {
      mediaInfoSummary: {
        container: input.extension.replace(/^\./u, "") || null,
        durationMs: input.probe.durationSec ? Math.round(input.probe.durationSec * 1000) : null,
        videoCodec: input.probe.videoCodec,
        resolution: input.probe.width && input.probe.height
          ? { width: input.probe.width, height: input.probe.height }
          : null,
        fileSizeBytes: input.sizeBytes,
        audioTracks
      },
      mediaInfoProvenance: {
        source: "ffprobe",
        sourceVersion: "new_songs_ts_ingest",
        probedAt: new Date().toISOString(),
        importedFrom: input.filePath
      }
    };

    const songId = `ingest:${randomUUID()}`;
    const decade = computeDecade(input.releaseYear);
    const titleInitials = (input.titleInitials || computePinyinInfo(input.title, false).shortPinyin).toLowerCase();

    const client = await this.deps.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO ktv_songs (
          id, title, normalized_title, title_pinyin, title_initials,
          primary_artist_name, normalized_primary_artist_name, artist_names, style_tags,
          file_path, relative_path, file_name, extension, size_bytes, mtime_ms,
          parse_strategy, parse_confidence, technical_status, technical_metadata,
          source_root, ssh_host, first_seen_run_id, last_seen_run_id, missing_at,
          request_count, display_artists, artist_initials,
          language, release_year, decade, genre, is_chorus, version_type,
          duration_sec, video_width, video_height, video_codec, resolution_label,
          audio_tracks_count, vocal_track_idx, accompaniment_track_idx, quality_score,
          album, release_date, file_hash, rating, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9,
          $10, $11, $12, $13, $14, $15,
          'hybrid', 1.0, 'probed', $16::jsonb,
          $17, 'ts_new_songs_ingest', $18, $18, NULL,
          $19, $20, $21,
          $22, $23, $24, $25, $26, $27,
          $28, $29, $30, $31, $32,
          $33, $34, $35, $36,
          $37, $38, $39, 0, now(), now()
        )
        ON CONFLICT (file_path) DO UPDATE SET
          title = EXCLUDED.title,
          normalized_title = EXCLUDED.normalized_title,
          title_pinyin = EXCLUDED.title_pinyin,
          title_initials = EXCLUDED.title_initials,
          primary_artist_name = EXCLUDED.primary_artist_name,
          normalized_primary_artist_name = EXCLUDED.normalized_primary_artist_name,
          artist_names = EXCLUDED.artist_names,
          style_tags = EXCLUDED.style_tags,
          relative_path = EXCLUDED.relative_path,
          file_name = EXCLUDED.file_name,
          extension = EXCLUDED.extension,
          size_bytes = EXCLUDED.size_bytes,
          mtime_ms = EXCLUDED.mtime_ms,
          technical_status = 'probed',
          technical_metadata = EXCLUDED.technical_metadata,
          last_seen_run_id = EXCLUDED.last_seen_run_id,
          missing_at = NULL,
          request_count = GREATEST(ktv_songs.request_count, EXCLUDED.request_count),
          display_artists = EXCLUDED.display_artists,
          artist_initials = EXCLUDED.artist_initials,
          language = EXCLUDED.language,
          release_year = EXCLUDED.release_year,
          decade = EXCLUDED.decade,
          genre = EXCLUDED.genre,
          is_chorus = EXCLUDED.is_chorus,
          version_type = EXCLUDED.version_type,
          duration_sec = EXCLUDED.duration_sec,
          video_width = EXCLUDED.video_width,
          video_height = EXCLUDED.video_height,
          video_codec = EXCLUDED.video_codec,
          resolution_label = EXCLUDED.resolution_label,
          audio_tracks_count = EXCLUDED.audio_tracks_count,
          vocal_track_idx = EXCLUDED.vocal_track_idx,
          accompaniment_track_idx = EXCLUDED.accompaniment_track_idx,
          quality_score = EXCLUDED.quality_score,
          album = COALESCE(EXCLUDED.album, ktv_songs.album),
          release_date = COALESCE(EXCLUDED.release_date, ktv_songs.release_date),
          file_hash = COALESCE(EXCLUDED.file_hash, ktv_songs.file_hash),
          updated_at = now()`,
        [
          songId, input.title, normalizeText(input.title), titleInitials, titleInitials,
          primaryArtist, normalizeText(primaryArtist), artistNames, styleTags,
          input.filePath, input.relativePath, input.fileName, input.extension, input.sizeBytes, input.mtimeMs,
          JSON.stringify(technicalMetadata),
          input.sourceRoot, input.runId,
          input.requestCount, input.displayArtists, artistInitials,
          input.language, input.releaseYear, decade, input.genre, input.isChorus, input.versionType,
          input.probe.durationSec, input.probe.width, input.probe.height, input.probe.videoCodec, input.resolutionLabel,
          totalTracks, vocalIdx, accIdx, input.qualityScore,
          input.album, input.releaseDate, input.fileHash
        ]
      );

      for (const art of input.artists) {
        const normArt = normalizeText(art.name);
        const existingArt = await client.query<{ id: number }>(
          `SELECT id FROM ktv_artists WHERE normalized_name = $1 LIMIT 1`,
          [normArt]
        );
        if (existingArt.rows[0]) {
          await client.query(
            `UPDATE ktv_artists
             SET song_count = song_count + 1,
                 pinyin_initial = COALESCE(NULLIF(pinyin_initial, ''), $2),
                 pinyin_short = COALESCE(NULLIF(pinyin_short, ''), $3),
                 updated_at = now()
             WHERE id = $1`,
            [existingArt.rows[0].id, art.pinyinInitial, art.pinyinShort]
          );
        } else {
          await client.query(
            `INSERT INTO ktv_artists (name, normalized_name, pinyin_initial, pinyin_short, song_count, updated_at)
             VALUES ($1, $2, $3, $4, 1, now())`,
            [art.name, normArt, art.pinyinInitial, art.pinyinShort]
          );
        }
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  private appendLog(job: IngestJobSnapshot, message: string): void {
    const ts = new Date().toTimeString().slice(0, 8);
    job.logs.push(`[${ts}] ${message}`);
    if (job.logs.length > 200) {
      job.logs.splice(0, job.logs.length - 200);
    }
  }
}

function parseAudioRecognitionOrder(
  fromConfig: readonly string[] | undefined,
  fromEnv: string | undefined
): AudioRecognitionProvider[] {
  const rawList =
    fromConfig && fromConfig.length > 0
      ? fromConfig
      : (fromEnv ?? "")
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);

  const normalized: AudioRecognitionProvider[] = [];
  for (const item of rawList) {
    const lower = item.toLowerCase();
    if ((lower === "gemini" || lower === "acrcloud") && !normalized.includes(lower)) {
      normalized.push(lower);
    }
  }

  return normalized.length > 0 ? normalized : ["gemini", "acrcloud"];
}

function buildAudioClipPlans(probe: ProbeSummary): AudioClipPlan[] {
  const trackCount = Math.max(1, probe.audioTracksCount);
  const primaryTrack = Math.min(trackCount - 1, Math.max(0, probe.vocalTrackIdx));
  const altTrack = trackCount >= 2
    ? (probe.accompanimentTrackIdx !== null &&
        probe.accompanimentTrackIdx >= 0 &&
        probe.accompanimentTrackIdx < trackCount &&
        probe.accompanimentTrackIdx !== primaryTrack
        ? probe.accompanimentTrackIdx
        : primaryTrack === 0 ? 1 : 0)
    : null;

  const totalDur = probe.durationSec && probe.durationSec > 0 ? probe.durationSec : null;

  // Primary start: chorus window (~40%, capped at 85s for typical 3-5 min MVs)
  let chorusStart = 0;
  if (totalDur !== null) {
    if (totalDur >= 100) {
      chorusStart = Math.min(85, Math.floor(totalDur * 0.4));
    } else if (totalDur >= 45) {
      chorusStart = Math.floor(totalDur * 0.35);
    } else if (totalDur >= 25) {
      chorusStart = 5;
    }
  }

  // Secondary retry start: second chorus / ~62% window
  let retryStart: number | null = null;
  if (totalDur !== null && totalDur >= 90) {
    const candidate = Math.min(Math.max(0, totalDur - AUDIO_CLIP_DEFAULT_SEC - 2), Math.floor(totalDur * 0.62));
    if (candidate - chorusStart >= 18) {
      retryStart = candidate;
    }
  }

  const clipDurFor = (startSec: number): number => {
    if (totalDur === null) return AUDIO_CLIP_DEFAULT_SEC;
    const remaining = totalDur - startSec;
    if (remaining <= 5) return Math.max(5, Math.min(AUDIO_CLIP_DEFAULT_SEC, totalDur));
    return Math.min(AUDIO_CLIP_DEFAULT_SEC, remaining);
  };

  const plans: AudioClipPlan[] = [];
  const pushPlan = (audioTrackIdx: number, startSec: number, tag: string) => {
    const durationSec = clipDurFor(startSec);
    const cacheKey = `${audioTrackIdx}:${startSec}:${durationSec}`;
    if (plans.some((p) => p.cacheKey === cacheKey)) return;
    plans.push({
      audioTrackIdx,
      startSec,
      durationSec,
      label: `轨${audioTrackIdx + 1}-${tag}@${startSec}s`,
      cacheKey
    });
  };

  // 1. Primary track @ chorus window
  pushPlan(primaryTrack, chorusStart, "副歌段");
  // 2. Dual-track fallback @ chorus window (catches KTV files where Track 1 is instrumental and Track 2 is vocal)
  if (altTrack !== null) {
    pushPlan(altTrack, chorusStart, "双轨兜底");
  }
  // 3. Secondary time window retry (~62%)
  if (retryStart !== null) {
    pushPlan(primaryTrack, retryStart, "后段重试");
    if (altTrack !== null) {
      pushPlan(altTrack, retryStart, "后段双轨");
    }
  }

  return plans;
}

function extractBatchItems(data: AiSongBatchResponse | AiSongIdentification[] | null | undefined): AiSongIdentification[] {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.items)) return data.items;
  const record = data as Record<string, unknown>;
  for (const key of ["results", "songs", "data"]) {
    if (Array.isArray(record[key])) {
      return record[key] as AiSongIdentification[];
    }
  }
  return [];
}

async function walkVideoFiles(rootDir: string): Promise<PendingNewSongFile[]> {
  const results: PendingNewSongFile[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "Thumbs.db") {
        continue;
      }
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (!VIDEO_EXTENSIONS.has(ext)) continue;
        const st = await stat(fullPath);
        results.push({
          relativePath: relative(rootDir, fullPath).split("\\").join("/"),
          fileName: entry.name,
          sizeBytes: st.size,
          mtimeIso: st.mtime.toISOString()
        });
      }
    }
  }
  await walk(rootDir);
  return results;
}

async function checkFilesStableBatch(filePaths: string[]): Promise<boolean[]> {
  if (filePaths.length === 0) return [];
  const before = await Promise.all(
    filePaths.map(async (p) => {
      try {
        const st = await stat(p);
        return st.size > 0 ? { size: st.size, mtimeMs: st.mtimeMs } : null;
      } catch {
        return null;
      }
    })
  );
  await sleep(1_200);
  const after = await Promise.all(
    filePaths.map(async (p) => {
      try {
        const st = await stat(p);
        return st.size > 0 ? { size: st.size, mtimeMs: st.mtimeMs } : null;
      } catch {
        return null;
      }
    })
  );
  return before.map((b, i) => {
    const a = after[i];
    return Boolean(b && a && b.size === a.size && b.mtimeMs === a.mtimeMs);
  });
}

async function probeMediaFile(filePath: string): Promise<ProbeSummary> {
  const { stdout } = await execFileAsync(
    "ffprobe",
    ["-v", "error", "-show_format", "-show_streams", "-of", "json", filePath],
    { maxBuffer: 10 * 1024 * 1024 }
  );
  const parsed = JSON.parse(stdout) as {
    format?: {
      duration?: string;
      bit_rate?: string;
      tags?: Record<string, string>;
    };
    streams?: Array<{
      index?: number;
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      channels?: number;
      bit_rate?: string | number;
      disposition?: { attached_pic?: number };
      tags?: { language?: string; title?: string };
    }>;
  };

  const streams = parsed.streams ?? [];
  const fmtTags = parsed.format?.tags ?? {};
  const tagsLower: Record<string, string> = {};
  for (const [k, v] of Object.entries(fmtTags)) {
    tagsLower[k.toLowerCase()] = String(v ?? "");
  }

  const videoStream = streams.find(
    (s) => s.codec_type === "video" && (s.disposition?.attached_pic ?? 0) === 0
  );
  const rawAudioStreams = streams.filter((s) => s.codec_type === "audio");

  let vocalTrackIdx = 0;
  let accompanimentTrackIdx: number | null = rawAudioStreams.length >= 2 ? 1 : null;
  let maxAudioBitrateKbps = 0;

  const audioStreams = rawAudioStreams.map((s, idx) => {
    const aBr = Number.parseInt(String(s.bit_rate ?? "0"), 10);
    const aKbps = Number.isFinite(aBr) && aBr > 0 ? Math.floor(aBr / 1000) : 0;
    if (aKbps > maxAudioBitrateKbps) {
      maxAudioBitrateKbps = aKbps;
    }
    const aTitle = String(s.tags?.title ?? "").toLowerCase();
    if (/(?:伴奏|inst|karaoke|accompaniment|伴唱)/u.test(aTitle)) {
      accompanimentTrackIdx = idx;
    } else if (/(?:原唱|vocal|导唱)/u.test(aTitle)) {
      vocalTrackIdx = idx;
    }
    return {
      index: typeof s.index === "number" ? s.index : idx,
      codec: s.codec_name ?? null,
      channels: typeof s.channels === "number" && s.channels > 0 ? s.channels : 2,
      language: s.tags?.language ?? null
    };
  });

  const durationNum = Number.parseFloat(parsed.format?.duration ?? "");
  const formatBitrateNum = Number.parseInt(String(parsed.format?.bit_rate ?? "0"), 10);
  const videoBitrateRaw = Number.parseInt(String(videoStream?.bit_rate ?? parsed.format?.bit_rate ?? "0"), 10);
  const videoBitrateKbps = Number.isFinite(videoBitrateRaw) && videoBitrateRaw > 0
    ? Math.floor(videoBitrateRaw / 1000)
    : 0;

  return {
    durationSec: Number.isFinite(durationNum) && durationNum > 0 ? Math.floor(durationNum) : null,
    width: typeof videoStream?.width === "number" ? videoStream.width : null,
    height: typeof videoStream?.height === "number" ? videoStream.height : null,
    videoCodec: videoStream?.codec_name ?? null,
    bitrateBps: Number.isFinite(formatBitrateNum) && formatBitrateNum > 0 ? formatBitrateNum : null,
    videoBitrateKbps,
    maxAudioBitrateKbps,
    audioTracksCount: Math.max(1, audioStreams.length),
    vocalTrackIdx,
    accompanimentTrackIdx,
    containerTitle: (tagsLower.title ?? "").trim(),
    containerArtist: (tagsLower.artist ?? "").trim(),
    audioStreams
  };
}

async function extractAudioClipBuffer(
  filePath: string,
  options: { audioTrackIdx: number; startSec: number; durationSec: number }
): Promise<Buffer> {
  const outPath = join(tmpdir(), `ktv_clip_${randomUUID()}.mp3`);
  const mapSpec = `0:a:${Math.max(0, Math.trunc(options.audioTrackIdx))}`;

  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel", "error",
        "-y",
        "-ss", String(Math.max(0, Math.trunc(options.startSec))),
        "-t", String(Math.max(5, Math.trunc(options.durationSec))),
        "-i", filePath,
        "-vn",
        "-map", mapSpec,
        "-acodec", "libmp3lame",
        "-ac", "1",
        "-ar", "44100",
        "-b:a", "128k",
        outPath
      ],
      { maxBuffer: 10 * 1024 * 1024 }
    );
    const buf = await readFile(outPath);
    if (buf.length <= 1024) {
      throw new Error(`Extracted audio clip too small (${buf.length} bytes)`);
    }
    return buf;
  } finally {
    await unlink(outPath).catch(() => {});
  }
}

function normalizeAiIdentification(
  raw: AiSongIdentification | null | undefined,
  method: IngestRecognitionMethod,
  audioTracksCount: number
): IdentifiedSongMeta | null {
  if (!raw || raw.confident !== true) {
    return null;
  }
  const title = String(raw.title ?? "").trim();
  const artists = Array.isArray(raw.artists)
    ? raw.artists.map((a) => latinToAscii(String(a ?? "")).trim()).filter(Boolean)
    : [];
  if (!title || artists.length === 0) {
    return null;
  }

  let releaseYear: number | null = null;
  if (raw.release_year !== null && raw.release_year !== undefined) {
    const m = String(raw.release_year).match(/(19\d{2}|20[0-2]\d)/u);
    if (m) {
      const yr = Number.parseInt(m[1]!, 10);
      if (yr >= 1920 && yr <= 2030) {
        releaseYear = yr;
      }
    }
  }

  const releaseDate = typeof raw.release_date === "string" && raw.release_date.trim()
    ? raw.release_date.trim()
    : null;
  const album = typeof raw.album === "string" && raw.album.trim() && !/^(?:null|none|unknown|未知)$/iu.test(raw.album.trim())
    ? raw.album.trim()
    : null;
  const language = typeof raw.language === "string" && raw.language.trim()
    ? raw.language.trim()
    : inferLanguageFromText(`${title} ${artists.join(" ")}`);
  const genre = typeof raw.genre === "string" && raw.genre.trim() && !/^(?:null|none|unknown|未知)$/iu.test(raw.genre.trim())
    ? raw.genre.trim()
    : null;
  const rawVer = typeof raw.version_type === "string" ? raw.version_type.trim() : "";
  const versionType = audioTracksCount >= 2
    ? "KTV"
    : (["Official", "KTV", "Live", "4K_Remaster"].includes(rawVer) ? rawVer : "Official");

  const titlePy = typeof raw.title_pinyin_initials === "string" && /^[a-z0-9]+$/iu.test(raw.title_pinyin_initials.trim())
    ? raw.title_pinyin_initials.trim().toLowerCase()
    : computePinyinInfo(title, false).shortPinyin;

  const artistPys = Array.isArray(raw.artist_pinyin_initials) && raw.artist_pinyin_initials.length === artists.length
    ? raw.artist_pinyin_initials.map((p, idx) =>
        typeof p === "string" && /^[a-z0-9]+$/iu.test(p.trim())
          ? p.trim().toLowerCase()
          : computePinyinInfo(artists[idx]!, true).shortPinyin
      )
    : artists.map((a) => computePinyinInfo(a, true).shortPinyin);

  return {
    title,
    artists,
    releaseYear,
    releaseDate,
    album,
    language,
    genre,
    versionType,
    titlePinyinInitials: titlePy,
    artistPinyinInitials: artistPys,
    method
  };
}

function parseSimpleStandardFilename(fileName: string, audioTracksCount: number): IdentifiedSongMeta | null {
  const stem = basename(fileName, extname(fileName));
  const yearMatch = stem.match(/\((19\d{2}|20[0-2]\d)\)/u);
  const releaseYear = yearMatch ? Number.parseInt(yearMatch[1]!, 10) : null;
  const cleaned = stem
    .replace(/\s*\[[^\]]*\]\s*$/u, "")
    .replace(/\s*\((19\d{2}|20[0-2]\d)\)\s*$/u, "")
    .trim();
  const sepIdx = cleaned.indexOf(" - ");
  if (sepIdx <= 0) {
    return null;
  }
  const title = cleaned.slice(0, sepIdx).trim();
  const artists = cleaned
    .slice(sepIdx + 3)
    .split(/\s*[,/]\s*/u)
    .map((a) => latinToAscii(a).trim())
    .filter(Boolean);
  if (!title || artists.length === 0) {
    return null;
  }
  return {
    title,
    artists,
    releaseYear,
    releaseDate: null,
    album: null,
    language: inferLanguageFromText(`${title} ${artists.join(" ")}`),
    genre: null,
    versionType: audioTracksCount >= 2 ? "KTV" : "Official",
    titlePinyinInitials: computePinyinInfo(title, false).shortPinyin,
    artistPinyinInitials: artists.map((a) => computePinyinInfo(a, true).shortPinyin),
    method: "filename_fallback"
  };
}

function inferLanguageFromText(text: string): string {
  if (/[\u3040-\u30ff]/u.test(text)) return "日语";
  if (/[\uac00-\ud7af]/u.test(text)) return "韩语";
  if (/[\u4e00-\u9fff]/u.test(text)) return "国语";
  if (/[a-zA-Z]/u.test(text)) return "英语";
  return "Unknown";
}

async function allocateUniquePath(desiredPath: string): Promise<string> {
  if (!(await pathExists(desiredPath))) {
    return desiredPath;
  }
  const dir = dirname(desiredPath);
  const ext = extname(desiredPath);
  const stem = basename(desiredPath, ext);
  for (let i = 1; i < 1000; i += 1) {
    const candidate = join(dir, `${stem}_${i}${ext}`);
    if (!(await pathExists(candidate))) {
      return candidate;
    }
  }
  return join(dir, `${stem}_${Date.now()}${ext}`);
}

async function moveFileSafe(srcPath: string, dstPath: string): Promise<void> {
  try {
    await rename(srcPath, dstPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EXDEV") {
      await copyFile(srcPath, dstPath);
      await unlink(srcPath);
      return;
    }
    throw err;
  }
}

async function pruneEmptySubdirs(dir: string, rootDir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await pruneEmptySubdirs(join(dir, entry.name), rootDir);
    }
  }
  if (resolve(dir) !== resolve(rootDir)) {
    const remaining = await readdir(dir);
    if (remaining.length === 0) {
      await rmdir(dir).catch(() => {});
    }
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function incrementOutcomeCount(job: IngestJobSnapshot, outcome: IngestItemOutcome): void {
  if (outcome === "imported") job.counts.imported += 1;
  else if (outcome === "upgraded") job.counts.upgraded += 1;
  else if (outcome === "duplicate_skipped") job.counts.duplicateSkipped += 1;
  else if (outcome === "needs_review") job.counts.needsReview += 1;
  else if (outcome === "copying_skipped") job.counts.copyingSkipped += 1;
  else job.counts.failed += 1;
}

function cloneJob(job: IngestJobSnapshot): IngestJobSnapshot {
  return {
    ...job,
    counts: { ...job.counts },
    items: job.items.map((item) => ({ ...item, artists: [...item.artists] })),
    logs: [...job.logs]
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}
