const DEFAULT_GEMINI_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.0-flash"
];

const REQUEST_TIMEOUT_MS = 90_000;

export interface GeminiPoolConfig {
  apiKey: string;
  models?: readonly string[] | undefined;
}

export interface GeminiJsonCallResult<T> {
  data: T;
  model: string;
}

interface GeminiApiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
      }>;
    };
  }>;
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

export class GeminiPoolClient {
  private readonly apiKey: string;
  private readonly models: string[];
  private modelIndex = 0;
  private quotaDate = todayStr();
  private readonly exhaustedToday = new Set<string>();
  private readonly invalidForSession = new Set<string>();

  constructor(config: GeminiPoolConfig) {
    this.apiKey = config.apiKey.trim();
    const configured = (config.models ?? []).map((m) => m.trim()).filter(Boolean);
    this.models = configured.length > 0 ? configured : [...DEFAULT_GEMINI_MODELS];
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  getModelList(): string[] {
    return [...this.models];
  }

  async callTextJson<T>(systemInstruction: string, promptText: string): Promise<GeminiJsonCallResult<T>> {
    return this.callPartsJson<T>(systemInstruction, [{ text: promptText }]);
  }

  async callAudioJson<T>(
    systemInstruction: string,
    promptText: string,
    audioBase64: string,
    mimeType = "audio/mp3"
  ): Promise<GeminiJsonCallResult<T>> {
    return this.callPartsJson<T>(systemInstruction, [
      { text: promptText },
      {
        inlineData: {
          mimeType,
          data: audioBase64
        }
      }
    ]);
  }

  private async callPartsJson<T>(
    systemInstruction: string,
    parts: Array<Record<string, unknown>>
  ): Promise<GeminiJsonCallResult<T>> {
    if (!this.isConfigured()) {
      throw new Error("GEMINI_API_KEY is not configured");
    }

    this.refreshDayIfNeeded();
    const maxRounds = 2;
    let lastError: Error = new Error("No available Gemini models");

    for (let round = 0; round < maxRounds; round += 1) {
      const triedInRound = new Set<string>();

      while (true) {
        const model = this.pickNextModel(triedInRound);
        if (!model) {
          break;
        }
        triedInRound.add(model);

        try {
          const data = await this.invokeModel<T>(model, systemInstruction, parts);
          return { data, model };
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          lastError = error;
          const status = extractHttpStatus(error.message);
          const upper = error.message.toUpperCase();

          if (status === 429 || upper.includes("RESOURCE_EXHAUSTED") || upper.includes("QUOTA")) {
            this.exhaustedToday.add(model);
            this.advanceIndex();
            continue;
          }
          if (status === 404 || upper.includes("NOT_FOUND")) {
            this.invalidForSession.add(model);
            this.advanceIndex();
            continue;
          }
          if (status === 500 || status === 502 || status === 503 || status === 504 || upper.includes("TIMEOUT") || upper.includes("ABORT")) {
            this.advanceIndex();
            await sleep(500);
            continue;
          }
          this.advanceIndex();
        }
      }

      if (this.getAvailableModels().length === 0) {
        break;
      }
      await sleep(2_500 * (round + 1));
    }

    throw lastError;
  }

  private async invokeModel<T>(
    model: string,
    systemInstruction: string,
    parts: Array<Record<string, unknown>>
  ): Promise<T> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemInstruction }]
        },
        contents: [
          {
            role: "user",
            parts
          }
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json"
        }
      })
    });

    const rawText = await response.text();
    if (!response.ok) {
      throw new Error(`Gemini HTTP ${response.status} on ${model}: ${rawText.slice(0, 300)}`);
    }

    const parsed = JSON.parse(rawText) as GeminiApiResponse;
    const text = parsed.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? "")
      .join("")
      .trim();

    if (!text) {
      throw new Error(`Empty response from Gemini model ${model}`);
    }

    const cleaned = stripMarkdownJsonFence(text);
    return JSON.parse(cleaned) as T;
  }

  private refreshDayIfNeeded(): void {
    const today = todayStr();
    if (this.quotaDate !== today) {
      this.quotaDate = today;
      this.exhaustedToday.clear();
    }
  }

  private getAvailableModels(): string[] {
    this.refreshDayIfNeeded();
    return this.models.filter((m) => !this.exhaustedToday.has(m) && !this.invalidForSession.has(m));
  }

  private pickNextModel(excluded: Set<string>): string | null {
    const available = this.getAvailableModels();
    if (available.length === 0) {
      return null;
    }
    const n = this.models.length;
    for (let offset = 0; offset < n; offset += 1) {
      const idx = (this.modelIndex + offset) % n;
      const cand = this.models[idx];
      if (cand && available.includes(cand) && !excluded.has(cand)) {
        this.modelIndex = idx;
        return cand;
      }
    }
    return null;
  }

  private advanceIndex(): void {
    this.modelIndex = (this.modelIndex + 1) % this.models.length;
  }
}

function stripMarkdownJsonFence(raw: string): string {
  let text = raw.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "");
  }
  return text.trim();
}

function extractHttpStatus(message: string): number | null {
  const m = message.match(/\b(400|401|403|404|408|429|500|502|503|504)\b/u);
  return m ? Number.parseInt(m[1]!, 10) : null;
}

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
