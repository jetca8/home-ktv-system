import type { AdminDashboardResponse, AdminDashboardTrendRange, KtvIndexDiagnosticsResponse } from "@home-ktv/domain";
import type { RoomStatusResponse, RoomStatusRefreshResponse } from "../rooms/types.js";

const adminDeviceIdStorageKey = "home_ktv_admin_device_id";
const adminTokenStorageKey = "home_ktv_admin_session_token";

export interface AdminAuthStatusResponse {
  authRequired: boolean;
  authenticated: boolean;
}

export interface AdminLoginResponse {
  ok: true;
  authRequired: boolean;
  token: string | null;
}

export interface AdminOpsSongItem {
  id: string;
  title: string;
  displayArtists: string;
  artistNames: string[];
  relativePath: string;
  resolutionLabel: string;
  versionType: string;
  releaseYear: number | null;
  language: string;
  audioTracksCount: number;
  vocalTrackIdx: number;
  accompanimentTrackIdx: number | null;
  qualityScore: number;
  isCurrentlyPlaying: boolean;
}

export interface AdminOpsSearchResponse {
  currentPlaying: AdminOpsSongItem | null;
  songs: AdminOpsSongItem[];
}

export interface DeleteSongResponse {
  ok: true;
  songId: string;
  title: string;
  movedFrom: string | null;
  movedTo: string | null;
  skippedActivePlayback: boolean;
  removedQueueCount: number;
  removedArtistDir: string | null;
  removedArtists: string[];
}

export interface SwapTrackDbResponse {
  ok: true;
  songId: string;
  title: string;
  vocalTrackIdx: number;
  accompanimentTrackIdx: number;
  reloadedActivePlayback: boolean;
}

export interface PendingNewSongFile {
  relativePath: string;
  fileName: string;
  sizeBytes: number;
  mtimeIso: string;
}

export interface IngestPendingPreviewResponse {
  newSongsDir: string;
  exists: boolean;
  files: PendingNewSongFile[];
}

export interface IngestItemResult {
  sourceRelativePath: string;
  outcome: string;
  method: string;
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
  audioRecognitionOrder?: string[];
  activeJob: IngestJobSnapshot | null;
  lastJob: IngestJobSnapshot | null;
}

export function getSavedAdminToken(): string | null {
  try {
    return localStorage.getItem(adminTokenStorageKey);
  } catch {
    return null;
  }
}

export function saveAdminToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(adminTokenStorageKey, token);
    } else {
      localStorage.removeItem(adminTokenStorageKey);
    }
  } catch {
    // Ignore storage failures
  }
}

export async function fetchAdmin<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(adminUrl(path), {
    ...init,
    credentials: "include",
    headers: buildHeaders(init)
  });

  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

export async function fetchKtvIndexDiagnostics(
  input: {
    query?: string;
    sampleSize?: number;
    sampleTimeoutMs?: number;
  } = {}
): Promise<KtvIndexDiagnosticsResponse> {
  const params = new URLSearchParams();
  const query = input.query?.trim();
  if (query) {
    params.set("q", query);
  }
  if (input.sampleSize !== undefined) {
    params.set("sampleSize", String(input.sampleSize));
  }
  if (input.sampleTimeoutMs !== undefined) {
    params.set("sampleTimeoutMs", String(input.sampleTimeoutMs));
  }
  const queryString = params.toString();
  return fetchAdmin<KtvIndexDiagnosticsResponse>(`/admin/ktv-index/diagnostics${queryString ? `?${queryString}` : ""}`);
}

export async function fetchAdminDashboard(
  input: { trendRange?: AdminDashboardTrendRange } = {}
): Promise<AdminDashboardResponse> {
  const params = new URLSearchParams();
  if (input.trendRange) {
    params.set("trendRange", input.trendRange);
  }
  const queryString = params.toString();
  return fetchAdmin<AdminDashboardResponse>(`/admin/ktv-index/dashboard${queryString ? `?${queryString}` : ""}`);
}

export async function fetchRoomStatus(roomSlug: string): Promise<RoomStatusResponse> {
  return fetchAdmin<RoomStatusResponse>(`/admin/rooms/${roomSlug}`);
}

export async function refreshRoomStatus(roomSlug: string): Promise<RoomStatusResponse> {
  return fetchRoomStatus(roomSlug);
}

export async function fetchAdminAuthStatus(): Promise<AdminAuthStatusResponse> {
  const response = await fetch(adminUrl("/admin/auth/status"), {
    credentials: "include",
    headers: buildHeaders({})
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  return (await response.json()) as AdminAuthStatusResponse;
}

export async function loginAdmin(password: string): Promise<AdminLoginResponse> {
  const response = await fetch(adminUrl("/admin/auth/login"), {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password })
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  const result = (await response.json()) as AdminLoginResponse;
  if (result.token) {
    saveAdminToken(result.token);
  }
  return result;
}

export async function logoutAdmin(): Promise<void> {
  saveAdminToken(null);
  await fetch(adminUrl("/admin/auth/logout"), {
    method: "POST",
    credentials: "include"
  }).catch(() => {});
}

export async function searchAdminOpsSongs(query: string, limit = 30): Promise<AdminOpsSearchResponse> {
  const params = new URLSearchParams();
  if (query.trim()) params.set("q", query.trim());
  params.set("limit", String(limit));
  return fetchAdmin<AdminOpsSearchResponse>(`/admin/songs/ops-search?${params.toString()}`);
}

export async function deleteAdminSong(songId: string): Promise<DeleteSongResponse> {
  return fetchAdmin<DeleteSongResponse>(`/admin/songs/${encodeURIComponent(songId)}`, {
    method: "DELETE"
  });
}

export async function swapSongTrackInDb(songId: string): Promise<SwapTrackDbResponse> {
  return fetchAdmin<SwapTrackDbResponse>(`/admin/songs/${encodeURIComponent(songId)}/swap-track-db`, {
    method: "POST"
  });
}

export async function fetchIngestStatus(): Promise<IngestStatusResponse> {
  return fetchAdmin<IngestStatusResponse>("/admin/ingest/new-songs/status");
}

export async function fetchIngestPreview(): Promise<IngestPendingPreviewResponse> {
  return fetchAdmin<IngestPendingPreviewResponse>("/admin/ingest/new-songs/preview");
}

export async function startNewSongsIngest(dryRun = false): Promise<{ started: boolean; job: IngestJobSnapshot }> {
  return fetchAdmin<{ started: boolean; job: IngestJobSnapshot }>("/admin/ingest/new-songs/start", {
    method: "POST",
    body: JSON.stringify({ dryRun })
  });
}

export async function refreshPairingToken(roomSlug: string): Promise<RoomStatusRefreshResponse> {
  return fetchAdmin<RoomStatusRefreshResponse>(`/admin/rooms/${roomSlug}/pairing-token/refresh`, {
    method: "POST"
  });
}

export function getOrCreateAdminDeviceId(): string {
  try {
    const existing = localStorage.getItem(adminDeviceIdStorageKey);
    if (existing) {
      return existing;
    }

    const deviceId = createId("admin-");
    localStorage.setItem(adminDeviceIdStorageKey, deviceId);
    return deviceId;
  } catch {
    return createId("admin-");
  }
}

export function roomRealtimeUrl(input: { roomSlug: string; deviceId: string }): string {
  const path = `/rooms/${encodeURIComponent(input.roomSlug)}/realtime?deviceId=${encodeURIComponent(
    input.deviceId
  )}&client=admin`;
  const httpUrl = new URL(path, apiBaseUrl() || window.location.origin);
  httpUrl.protocol = httpUrl.protocol === "https:" ? "wss:" : "ws:";
  return httpUrl.toString();
}

function adminUrl(path: string): string {
  if (/^https?:\/\//u.test(path)) {
    return path;
  }

  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${apiBaseUrl()}${normalizedPath}`;
}

function apiBaseUrl(): string {
  return import.meta.env.VITE_API_BASE_URL?.replace(/\/$/u, "") ?? "";
}

function buildHeaders(init: RequestInit): HeadersInit {
  const headers = new Headers(init.headers);

  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const savedToken = getSavedAdminToken();
  if (savedToken && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${savedToken}`);
  }

  return headers;
}

async function readErrorMessage(response: Response): Promise<string> {
  const fallback = `Admin request failed with ${response.status}`;
  const text = await response.text();

  if (!text) {
    return fallback;
  }

  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
    return stringValue(parsed.message) ?? stringValue(parsed.error) ?? text;
  } catch {
    return text;
  }
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function createId(prefix: string): string {
  const randomPart =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `${prefix}${randomPart}`;
}
