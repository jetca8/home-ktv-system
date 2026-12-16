import type { FastifyInstance } from "fastify";
import type { SongSearchIndexedResult, SongSearchNasResult, SongSearchResponse } from "@home-ktv/domain";
import type { KtvIndexReadRepository, KtvSongSortMode } from "../modules/ktv-index/ktv-index-read-repository.js";
import type { QueueEntryRepository } from "../modules/playback/repositories/queue-entry-repository.js";
import type { RoomRepository } from "../modules/rooms/repositories/room-repository.js";

export interface SongSearchRouteDependencies {
  rooms: RoomRepository;
  queueEntries: QueueEntryRepository;
  ktvIndex?: Pick<KtvIndexReadRepository, "searchIndexedSongs">;
}

interface SongSearchQuery {
  q?: string;
  limit?: string | number;
  offset?: string | number;
  lang?: string;
  language?: string;
  decade?: string;
  chorus?: string | boolean;
  ktvOnly?: string | boolean;
  sort?: string;
}

export async function registerSongSearchRoutes(
  server: FastifyInstance,
  dependencies: SongSearchRouteDependencies
): Promise<void> {
  server.get<{ Params: { roomSlug: string }; Querystring: SongSearchQuery }>(
    "/rooms/:roomSlug/songs/search",
    async (request, reply) => {
      const room = await dependencies.rooms.findBySlug(request.params.roomSlug);
      if (!room) {
        await reply.code(404).send({ code: "ROOM_NOT_FOUND" });
        return;
      }

      const query = String(request.query.q ?? "");
      const limit = parseBoundedInt(request.query.limit, 50, 1, 50);
      const offset = parseBoundedInt(request.query.offset, 0, 0, 10000);
      const language = String(request.query.lang ?? request.query.language ?? "").trim() || undefined;
      const decade = String(request.query.decade ?? "").trim() || undefined;
      const chorusOnly = parseBoolFlag(request.query.chorus);
      const ktvOnly = parseBoolFlag(request.query.ktvOnly);
      const sort = parseSortMode(request.query.sort);

      const queue = await dependencies.queueEntries.listEffectiveQueue(room.id);
      const queuedNasAssetIds = queue
        .filter((entry) => (entry.source?.sourceType ?? "nas") === "nas")
        .map((entry) => entry.source?.assetId ?? entry.assetId);

      const indexedResults =
        (await dependencies.ktvIndex?.searchIndexedSongs({
          query,
          limit,
          offset,
          language,
          decade,
          chorusOnly,
          ktvOnly,
          sort,
          versionsPerSong: 4,
          queuedIndexedAssetIds: queuedNasAssetIds,
          unreadableIndexedAssetIds: []
        })) ?? [];

      const response: SongSearchResponse = {
        query,
        nas: {
          status: indexedResults.length > 0 ? "available" : "unavailable",
          message: indexedResults.length > 0 ? "找到 NAS 曲库结果" : "未找到 NAS 曲库结果",
          results: indexedResults.map(toNasSearchResult)
        },
        online: {
          status: "disabled",
          message: "暂不启用线上补歌",
          requestSupplement: {
            visible: false,
            label: "请求补歌"
          },
          candidates: []
        }
      };

      await reply.send(response);
    }
  );
}

function parseBoundedInt(raw: string | number | undefined, fallback: number, min: number, max: number): number {
  const parsed = typeof raw === "number" ? Math.trunc(raw) : Number.parseInt(String(raw ?? ""), 10);
  const value = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(max, Math.max(min, value));
}

function parseBoolFlag(raw: string | boolean | undefined): boolean {
  if (typeof raw === "boolean") return raw;
  const val = String(raw ?? "").trim().toLowerCase();
  return val === "1" || val === "true" || val === "yes";
}

function parseSortMode(raw: string | undefined): KtvSongSortMode {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "hot" || val === "year") return val;
  return "default";
}

function toNasSearchResult(record: SongSearchIndexedResult): SongSearchNasResult {
  return {
    songId: record.indexedSongId,
    title: record.title,
    artistName: record.artistName,
    ...(record.displayArtists ? { displayArtists: record.displayArtists } : {}),
    ...(record.artistNames ? { artistNames: record.artistNames } : {}),
    ...(record.language ? { language: record.language } : {}),
    ...(record.decade ? { decade: record.decade } : {}),
    ...(record.releaseYear !== undefined ? { releaseYear: record.releaseYear } : {}),
    ...(record.isChorus !== undefined ? { isChorus: record.isChorus } : {}),
    ...(record.playCount !== undefined ? { playCount: record.playCount } : {}),
    ...(record.styleTags ? { styleTags: record.styleTags } : {}),
    category: record.category,
    sourceLabel: "NAS曲库",
    matchReason: record.matchReason,
    versions: record.versions.map((version) => ({
      assetId: version.indexedAssetId,
      displayName: version.displayName,
      sourceLabel: "NAS曲库",
      extension: version.extension,
      sizeBytes: version.sizeBytes,
      audioTrackCount: version.audioTrackCount,
      ...(version.resolutionLabel ? { resolutionLabel: version.resolutionLabel } : {}),
      ...(version.versionType ? { versionType: version.versionType } : {}),
      ...(version.isKtv !== undefined ? { isKtv: version.isKtv } : {}),
      ...(version.videoCodec !== undefined ? { videoCodec: version.videoCodec } : {}),
      ...(version.styleTags ? { styleTags: version.styleTags } : {}),
      category: version.category,
      queueState: version.queueState,
      canQueue: version.canQueue,
      disabledLabel: version.disabledLabel
    }))
  };
}
