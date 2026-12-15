import { createHmac } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MIN_INTERVAL_MS = 1_150; // Strict QPS <= 1 safety margin
const REQUEST_TIMEOUT_MS = 20_000;

export interface AcrCloudConfig {
  host: string;
  accessKey: string;
  secretKey: string;
  requestLimit: number;
  stateFilePath: string;
}

export interface AcrCloudRecognitionResult {
  matched: boolean;
  title: string | null;
  artists: string[];
  album: string | null;
  releaseDate: string | null;
  releaseYear: number | null;
  score: number | null;
  rawStatus: string;
}

interface AcrCloudStateFile {
  count: number;
  updatedAt: string;
}

interface AcrCloudApiResponse {
  status?: {
    code?: number;
    msg?: string;
  };
  metadata?: {
    music?: Array<{
      title?: string;
      artists?: Array<{ name?: string }>;
      album?: { name?: string };
      release_date?: string;
      score?: number;
    }>;
  };
}

export class AcrCloudClient {
  private lastRequestAt = 0;
  private usedCount: number | null = null;

  constructor(private readonly config: AcrCloudConfig) {}

  isConfigured(): boolean {
    return Boolean(
      this.config.host.trim() &&
      this.config.accessKey.trim() &&
      this.config.secretKey.trim()
    );
  }

  getLimit(): number {
    return Math.max(1, this.config.requestLimit);
  }

  async getUsedCount(): Promise<number> {
    if (this.usedCount !== null) {
      return this.usedCount;
    }
    try {
      const raw = await readFile(this.config.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<AcrCloudStateFile>;
      this.usedCount = typeof parsed.count === "number" && Number.isFinite(parsed.count)
        ? Math.max(0, Math.trunc(parsed.count))
        : 0;
    } catch {
      this.usedCount = 0;
    }
    return this.usedCount;
  }

  async recognizeAudioBuffer(audioBuffer: Buffer, fileName = "clip.mp3"): Promise<AcrCloudRecognitionResult> {
    if (!this.isConfigured()) {
      return {
        matched: false,
        title: null,
        artists: [],
        album: null,
        releaseDate: null,
        releaseYear: null,
        score: null,
        rawStatus: "ACRCloud not configured"
      };
    }

    const used = await this.getUsedCount();
    if (used >= this.getLimit()) {
      return {
        matched: false,
        title: null,
        artists: [],
        album: null,
        releaseDate: null,
        releaseYear: null,
        score: null,
        rawStatus: `ACRCloud request limit reached (${used}/${this.getLimit()})`
      };
    }

    // Strict 1 QPS rate limit
    const now = Date.now();
    const elapsed = now - this.lastRequestAt;
    if (this.lastRequestAt > 0 && elapsed < MIN_INTERVAL_MS) {
      await sleep(MIN_INTERVAL_MS - elapsed);
    }
    this.lastRequestAt = Date.now();

    const httpMethod = "POST";
    const httpUri = "/v1/identify";
    const dataType = "audio";
    const signatureVersion = "1";
    const timestamp = String(Math.floor(Date.now() / 1000));
    const stringToSign = [
      httpMethod,
      httpUri,
      this.config.accessKey.trim(),
      dataType,
      signatureVersion,
      timestamp
    ].join("\n");

    const signature = createHmac("sha1", this.config.secretKey.trim())
      .update(stringToSign)
      .digest("base64");

    const form = new FormData();
    form.append("sample", new Blob([new Uint8Array(audioBuffer)], { type: "audio/mpeg" }), fileName);
    form.append("sample_bytes", String(audioBuffer.length));
    form.append("access_key", this.config.accessKey.trim());
    form.append("data_type", dataType);
    form.append("signature_version", signatureVersion);
    form.append("signature", signature);
    form.append("timestamp", timestamp);

    const hostClean = this.config.host.trim().replace(/^https?:\/\//iu, "").replace(/\/+$/u, "");
    const url = `https://${hostClean}${httpUri}`;

    await this.incrementUsedCount();

    const response = await fetch(url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`ACRCloud HTTP ${response.status}: ${text.slice(0, 200)}`);
    }

    const parsed = JSON.parse(text) as AcrCloudApiResponse;
    const statusCode = parsed.status?.code ?? -1;
    const statusMsg = parsed.status?.msg ?? "unknown";
    const track = parsed.metadata?.music?.[0];

    if (statusCode !== 0 || !track || !track.title) {
      return {
        matched: false,
        title: null,
        artists: [],
        album: null,
        releaseDate: null,
        releaseYear: null,
        score: null,
        rawStatus: `${statusCode}:${statusMsg}`
      };
    }

    const artists = (track.artists ?? [])
      .map((a) => (a.name ?? "").trim())
      .filter(Boolean);
    const releaseDate = (track.release_date ?? "").trim() || null;
    const yearMatch = releaseDate?.match(/(19\d{2}|20[0-2]\d)/u);
    const releaseYear = yearMatch ? Number.parseInt(yearMatch[1]!, 10) : null;

    return {
      matched: true,
      title: track.title.trim(),
      artists,
      album: (track.album?.name ?? "").trim() || null,
      releaseDate,
      releaseYear,
      score: typeof track.score === "number" ? track.score : null,
      rawStatus: `0:${statusMsg}`
    };
  }

  private async incrementUsedCount(): Promise<void> {
    const current = await this.getUsedCount();
    this.usedCount = current + 1;
    try {
      await mkdir(dirname(this.config.stateFilePath), { recursive: true });
      const payload: AcrCloudStateFile = {
        count: this.usedCount,
        updatedAt: new Date().toISOString()
      };
      await writeFile(this.config.stateFilePath, JSON.stringify(payload, null, 2), "utf8");
    } catch {
      // Ignore state persistence failure
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
