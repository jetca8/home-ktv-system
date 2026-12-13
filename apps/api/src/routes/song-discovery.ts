import type { FastifyInstance } from "fastify";
import type {
  QueueEntry,
  SongDiscoveryArtist,
  SongDiscoveryArtistsResponse,
  SongDiscoveryGenre,
  SongDiscoveryResponse,
  SongDiscoverySongsResponse,
  SongDiscoverySong,
  SongId,
  SongSearchIndexedResult
} from "@home-ktv/domain";
import { songCoverKey } from "../modules/covers/types.js";
import type { SongCoverRepository } from "../modules/covers/song-cover-repository.js";
import type { KtvIndexReadRepository, KtvSongSortMode } from "../modules/ktv-index/ktv-index-read-repository.js";
import type { QueueEntryRepository } from "../modules/playback/repositories/queue-entry-repository.js";
import type { RoomRepository } from "../modules/rooms/repositories/room-repository.js";

export interface SongDiscoveryRouteDependencies {
  rooms: RoomRepository;
  queueEntries: QueueEntryRepository;
  ktvIndex?: Pick<
    KtvIndexReadRepository,
    | "searchIndexedSongs"
    | "listDiscoveryArtists"
    | "listArtists"
    | "listHotSongs"
    | "listDiscoveryGenres"
    | "listIndexedSongsByArtist"
    | "listIndexedSongsByGenre"
  >;
  songCovers?: Pick<SongCoverRepository, "findBySongKeys">;
}

interface SongDiscoveryQuery {
  seed?: string;
  limit?: string | number;
}

interface SongDiscoverySongsQuery {
  limit?: string | number;
  offset?: string | number;
  sort?: string;
}

interface SongArtistsDirectoryQuery {
  initial?: string;
  q?: string;
  limit?: string | number;
  offset?: string | number;
}

export async function registerSongDiscoveryRoutes(
  server: FastifyInstance,
  dependencies: SongDiscoveryRouteDependencies
): Promise<void> {
  server.get<{ Params: { roomSlug: string }; Querystring: SongDiscoveryQuery }>(
    "/rooms/:roomSlug/songs/discovery",
    async (request, reply) => {
      const room = await dependencies.rooms.findBySlug(request.params.roomSlug);
      if (!room) {
        await reply.code(404).send({ code: "ROOM_NOT_FOUND" });
        return;
      }

      const seed = String(request.query.seed ?? Date.now());
      const limit = parseLimit(request.query.limit);
      const queue = await dependencies.queueEntries.listEffectiveQueue(room.id);
      const queuedAssetIds = queuedNasAssetIds(queue);
      const [songs, fullArtists, fullGenres] = await Promise.all([
        listNasDiscoverySongs({
          dependencies,
          queuedAssetIds
        }),
        listFullArtistModules(dependencies),
        listFullGenreModules(dependencies)
      ]);
      const songsWithCovers = await attachCoverImageUrls(songs, dependencies.songCovers);
      const weightedRecommendations = selectWeightedSongs(songsWithCovers, limit, seed);
      const artists = fullArtists ?? buildArtistModules(songsWithCovers);
      const genres = fullGenres ?? buildGenreModules(songsWithCovers);

      const response: SongDiscoveryResponse = {
        seed,
        recommended: surfaceCoveredSongs(weightedRecommendations, songsWithCovers, limit, seed),
        artists,
        genres
      };

      await reply.send(response);
    }
  );

  // Paginated A-Z and pinyin artist directory backed by ktv_artists
  server.get<{ Params: { roomSlug: string }; Querystring: SongArtistsDirectoryQuery }>(
    "/rooms/:roomSlug/songs/artists",
    async (request, reply) => {
      const room = await dependencies.rooms.findBySlug(request.params.roomSlug);
      if (!room) {
        await reply.code(404).send({ code: "ROOM_NOT_FOUND" });
        return;
      }

      if (!dependencies.ktvIndex?.listArtists) {
        const empty: SongDiscoveryArtistsResponse = { artists: [], nextOffset: null };
        await reply.send(empty);
        return;
      }

      const page = parseSongsPage(request.query);
      const rows = await dependencies.ktvIndex.listArtists({
        initial: request.query.initial,
        query: request.query.q,
        limit: page.limit,
        offset: page.offset
      });
      const artists: SongDiscoveryArtist[] = rows.map((artist) => ({
        artistId: artist.artistId,
        artistName: artist.artistName,
        ...(artist.pinyinInitial ? { pinyinInitial: artist.pinyinInitial } : {}),
        ...(artist.pinyinShort ? { pinyinShort: artist.pinyinShort } : {}),
        songCount: artist.songCount,
        songs: []
      }));

      const response: SongDiscoveryArtistsResponse = {
        artists,
        nextOffset: rows.length >= page.limit ? page.offset + artists.length : null
      };
      await reply.send(response);
    }
  );

  // Hot chart (Top 50 by default, ordered by request_count DESC)
  server.get<{ Params: { roomSlug: string }; Querystring: SongDiscoverySongsQuery }>(
    "/rooms/:roomSlug/songs/hot",
    async (request, reply) => {
      const room = await dependencies.rooms.findBySlug(request.params.roomSlug);
      if (!room) {
        await reply.code(404).send({ code: "ROOM_NOT_FOUND" });
        return;
      }

      if (!dependencies.ktvIndex?.listHotSongs) {
        await reply.send(emptySongsPage());
        return;
      }

      const limit = parseHotLimit(request.query.limit);
      const offset = parseOffset(request.query.offset);
      const queue = await dependencies.queueEntries.listEffectiveQueue(room.id);
      const records = await dependencies.ktvIndex.listHotSongs({
        limit,
        offset,
        queuedIndexedAssetIds: queuedNasAssetIds(queue),
        unreadableIndexedAssetIds: []
      });
      const songs = await songsFromIndexedRecords(records, dependencies);
      const response: SongDiscoverySongsResponse = {
        songs: await attachCoverImageUrls(songs, dependencies.songCovers),
        nextOffset: records.length >= limit ? offset + songs.length : null
      };
      await reply.send(response);
    }
  );

  server.get<{ Params: { roomSlug: string; artistId: string }; Querystring: SongDiscoverySongsQuery }>(
    "/rooms/:roomSlug/songs/discovery/artists/:artistId/songs",
    async (request, reply) => {
      const room = await dependencies.rooms.findBySlug(request.params.roomSlug);
      if (!room) {
        await reply.code(404).send({ code: "ROOM_NOT_FOUND" });
        return;
      }

      if (!dependencies.ktvIndex?.listIndexedSongsByArtist) {
        await reply.send(emptySongsPage());
        return;
      }

      const page = parseSongsPage(request.query);
      const sort = parseSortMode(request.query.sort);
      const queue = await dependencies.queueEntries.listEffectiveQueue(room.id);
      const records = await dependencies.ktvIndex.listIndexedSongsByArtist({
        artistId: request.params.artistId,
        sort,
        limit: page.limit,
        offset: page.offset,
        queuedIndexedAssetIds: queuedNasAssetIds(queue),
        unreadableIndexedAssetIds: []
      });
      const songs = await songsFromIndexedRecords(records, dependencies);
      const response: SongDiscoverySongsResponse = {
        songs: await attachCoverImageUrls(songs, dependencies.songCovers),
        nextOffset: records.length >= page.limit ? page.offset + songs.length : null
      };
      await reply.send(response);
    }
  );

  server.get<{ Params: { roomSlug: string }; Querystring: SongDiscoverySongsQuery & { genre?: string } }>(
    "/rooms/:roomSlug/songs/discovery/genres/songs",
    async (request, reply) => {
      const room = await dependencies.rooms.findBySlug(request.params.roomSlug);
      if (!room) {
        await reply.code(404).send({ code: "ROOM_NOT_FOUND" });
        return;
      }

      const genre = String(request.query.genre ?? "").trim();
      if (!genre || !dependencies.ktvIndex?.listIndexedSongsByGenre) {
        await reply.send(emptySongsPage());
        return;
      }

      const page = parseSongsPage(request.query);
      const queue = await dependencies.queueEntries.listEffectiveQueue(room.id);
      const records = await dependencies.ktvIndex.listIndexedSongsByGenre({
        genre,
        limit: page.limit,
        offset: page.offset,
        queuedIndexedAssetIds: queuedNasAssetIds(queue),
        unreadableIndexedAssetIds: []
      });
      const songs = await songsFromIndexedRecords(records, dependencies);
      const response: SongDiscoverySongsResponse = {
        songs: await attachCoverImageUrls(songs, dependencies.songCovers),
        nextOffset: records.length >= page.limit ? page.offset + songs.length : null
      };
      await reply.send(response);
    }
  );
}

async function attachCoverImageUrls(
  songs: readonly SongDiscoverySong[],
  songCovers: Pick<SongCoverRepository, "findBySongKeys"> | undefined
): Promise<SongDiscoverySong[]> {
  if (!songCovers || songs.length === 0) {
    return [...songs];
  }

  const keys = songs.map((song) => ({
    source: song.source,
    sourceSongId: discoverySourceSongId(song)
  }));
  const covers = await songCovers.findBySongKeys(keys);

  return songs.map((song) => {
    const cover = covers.get(
      songCoverKey({
        source: song.source,
        sourceSongId: discoverySourceSongId(song)
      })
    );
    return cover?.imageUrl
      ? {
          ...song,
          coverImageUrl: cover.imageUrl,
          ...(cover.thumbnailImageUrl ? { coverThumbnailUrl: cover.thumbnailImageUrl } : {})
        }
      : song;
  });
}

function parseLimit(rawLimit: string | number | undefined): number {
  const parsedLimit =
    typeof rawLimit === "number" ? Math.trunc(rawLimit) : Number.parseInt(String(rawLimit ?? ""), 10);
  return Math.min(30, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 30));
}

function parseHotLimit(rawLimit: string | number | undefined): number {
  const parsedLimit =
    typeof rawLimit === "number" ? Math.trunc(rawLimit) : Number.parseInt(String(rawLimit ?? ""), 10);
  return Math.min(100, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 50));
}

function parseSortMode(raw: string | undefined): KtvSongSortMode {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "hot" || val === "year") return val;
  return "default";
}

function parseSongsPage(query: SongDiscoverySongsQuery): { limit: number; offset: number } {
  return {
    limit: parseSongsLimit(query.limit),
    offset: parseOffset(query.offset)
  };
}

function parseSongsLimit(rawLimit: string | number | undefined): number {
  const parsedLimit =
    typeof rawLimit === "number" ? Math.trunc(rawLimit) : Number.parseInt(String(rawLimit ?? ""), 10);
  return Math.min(100, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 60));
}

function parseOffset(rawOffset: string | number | undefined): number {
  const parsedOffset =
    typeof rawOffset === "number" ? Math.trunc(rawOffset) : Number.parseInt(String(rawOffset ?? ""), 10);
  return Math.max(0, Number.isFinite(parsedOffset) ? parsedOffset : 0);
}

function queuedNasAssetIds(queue: readonly QueueEntry[]): string[] {
  return queue
    .filter((entry) => (entry.source?.sourceType ?? "nas") === "nas")
    .map((entry) => entry.source?.assetId ?? entry.assetId);
}

function emptySongsPage(): SongDiscoverySongsResponse {
  return { songs: [], nextOffset: null };
}

async function listNasDiscoverySongs(input: {
  dependencies: SongDiscoveryRouteDependencies;
  queuedAssetIds: readonly string[];
}): Promise<SongDiscoverySong[]> {
  if (!input.dependencies.ktvIndex) {
    return [];
  }

  const records = await input.dependencies.ktvIndex.searchIndexedSongs({
    query: "",
    limit: 500,
    shuffle: true,
    versionsPerSong: 1,
    queuedIndexedAssetIds: input.queuedAssetIds,
    unreadableIndexedAssetIds: []
  });

  const songIds = records.map((record) => record.indexedSongId as SongId);
  const requestCounts = (await input.dependencies.queueEntries.listGlobalSongRequestCounts?.(songIds)) ?? new Map<SongId, number>();
  return records.map((record) => nasDiscoverySong(record, requestCounts.get(record.indexedSongId as SongId) ?? 0));
}

async function songsFromIndexedRecords(
  records: readonly SongSearchIndexedResult[],
  dependencies: SongDiscoveryRouteDependencies
): Promise<SongDiscoverySong[]> {
  const songIds = records.map((record) => record.indexedSongId as SongId);
  const requestCounts = (await dependencies.queueEntries.listGlobalSongRequestCounts?.(songIds)) ?? new Map<SongId, number>();
  return records.map((record) => nasDiscoverySong(record, requestCounts.get(record.indexedSongId as SongId) ?? 0));
}

async function listFullArtistModules(
  dependencies: SongDiscoveryRouteDependencies
): Promise<SongDiscoveryArtist[] | null> {
  const artists = await dependencies.ktvIndex?.listDiscoveryArtists?.();
  if (!artists) {
    return null;
  }

  return [...artists]
    .sort(
      (left, right) =>
        right.songCount - left.songCount || right.playCount - left.playCount || left.artistName.localeCompare(right.artistName)
    )
    .map((artist) => ({
      artistId: artist.artistId,
      artistName: artist.artistName,
      songCount: artist.songCount,
      songs: []
    }));
}

async function listFullGenreModules(
  dependencies: SongDiscoveryRouteDependencies
): Promise<SongDiscoveryGenre[] | null> {
  const genres = await dependencies.ktvIndex?.listDiscoveryGenres?.();
  if (!genres) {
    return null;
  }

  return [...genres]
    .sort(
      (left, right) =>
        right.songCount - left.songCount || right.playCount - left.playCount || left.genre.localeCompare(right.genre)
    )
    .map((genre) => ({
      genre: genre.genre,
      songCount: genre.songCount,
      songs: []
    }));
}

function nasDiscoverySong(record: SongSearchIndexedResult, playCount: number): SongDiscoverySong {
  const genre = nasGenre(record);
  const effectivePlayCount = Math.max(playCount, record.playCount ?? 0);
  return {
    source: "nas",
    songId: record.indexedSongId,
    title: record.title,
    artistId: nasArtistId(record.artistName),
    artistName: record.artistName,
    ...(record.displayArtists ? { displayArtists: record.displayArtists } : {}),
    ...(record.artistNames ? { artistNames: record.artistNames } : {}),
    language: "mandarin",
    ...(record.language ? { languageLabel: record.language } : {}),
    ...(record.decade ? { decade: record.decade } : {}),
    ...(record.releaseYear !== undefined ? { releaseYear: record.releaseYear } : {}),
    ...(record.isChorus !== undefined ? { isChorus: record.isChorus } : {}),
    genre,
    matchReason: record.matchReason === "style" ? "default" : record.matchReason,
    queueState: record.versions.some((version) => version.queueState === "queued") ? "queued" : "not_queued",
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
    })),
    playCount: effectivePlayCount,
    recommendationWeight: nasRecommendationWeight(effectivePlayCount)
  };
}

function nasRecommendationWeight(playCount: number): number {
  return 1 + playCount * 4;
}

function discoverySourceSongId(song: SongDiscoverySong): string {
  return song.songId;
}

function nasArtistId(artistName: string): string {
  const normalized = artistName
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return `nas-artist-${normalized || "unknown"}`;
}

function nasGenre(record: SongSearchIndexedResult): string[] {
  const tags = record.styleTags?.filter((tag) => tag.trim().length > 0) ?? [];
  return tags.length > 0 ? tags : [record.category || "未打标签"];
}

function selectWeightedSongs(songs: readonly SongDiscoverySong[], limit: number, seed: string): SongDiscoverySong[] {
  const remaining = [...songs];
  const selected: SongDiscoverySong[] = [];
  const random = seededRandom(seed);

  while (remaining.length > 0 && selected.length < limit) {
    const totalWeight = remaining.reduce((total, song) => total + song.recommendationWeight, 0);
    let cursor = random() * totalWeight;
    let selectedIndex = 0;
    for (let index = 0; index < remaining.length; index += 1) {
      cursor -= remaining[index]!.recommendationWeight;
      if (cursor <= 0) {
        selectedIndex = index;
        break;
      }
    }
    selected.push(remaining.splice(selectedIndex, 1)[0]!);
  }

  return selected;
}

function surfaceCoveredSongs(
  selected: readonly SongDiscoverySong[],
  candidates: readonly SongDiscoverySong[],
  limit: number,
  seed: string
): SongDiscoverySong[] {
  const targetCoverCount = Math.min(6, limit, candidates.filter(hasCoverImage).length);
  const currentCoverCount = selected.filter(hasCoverImage).length;
  if (currentCoverCount >= targetCoverCount) {
    return [...selected];
  }

  const selectedIds = new Set(selected.map((song) => song.songId));
  const additionalCoveredSongs = selectWeightedSongs(
    candidates.filter((song) => hasCoverImage(song) && !selectedIds.has(song.songId)),
    targetCoverCount - currentCoverCount,
    `${seed}:covers`
  );
  if (additionalCoveredSongs.length === 0) {
    return [...selected];
  }

  const selectedWithReplacementSlots = [...selected];
  const promotedSongs: SongDiscoverySong[] = [];
  for (const coveredSong of additionalCoveredSongs) {
    const replacementIndex = lastUncoveredSongIndex(selectedWithReplacementSlots);
    if (replacementIndex < 0) {
      break;
    }
    selectedWithReplacementSlots.splice(replacementIndex, 1);
    promotedSongs.push(coveredSong);
  }

  if (promotedSongs.length === 0) {
    return [...selected];
  }

  return [...promotedSongs, ...selectedWithReplacementSlots].slice(0, limit);
}

function hasCoverImage(song: SongDiscoverySong): boolean {
  return typeof song.coverImageUrl === "string" && song.coverImageUrl.length > 0;
}

function lastUncoveredSongIndex(songs: readonly SongDiscoverySong[]): number {
  for (let index = songs.length - 1; index >= 0; index -= 1) {
    if (!hasCoverImage(songs[index]!)) {
      return index;
    }
  }
  return -1;
}

function buildArtistModules(songs: readonly SongDiscoverySong[]): SongDiscoveryArtist[] {
  const byArtist = new Map<string, { artistId: string; artistName: string; songs: SongDiscoverySong[]; playCount: number }>();
  for (const song of songs) {
    const artistId = songArtistId(song);
    const record = byArtist.get(artistId) ?? {
      artistId,
      artistName: song.artistName,
      songs: [],
      playCount: 0
    };
    record.songs.push(song);
    record.playCount += song.playCount;
    byArtist.set(artistId, record);
  }

  return [...byArtist.values()]
    .sort(
      (left, right) =>
        right.songs.length - left.songs.length || right.playCount - left.playCount || left.artistName.localeCompare(right.artistName)
    )
    .map((artist) => ({
      artistId: artist.artistId,
      artistName: artist.artistName,
      songCount: artist.songs.length,
      songs: artist.songs.sort(compareDiscoverySongs)
    }));
}

function buildGenreModules(songs: readonly SongDiscoverySong[]): SongDiscoveryGenre[] {
  const byGenre = new Map<string, { genre: string; songs: SongDiscoverySong[]; playCount: number }>();
  for (const song of songs) {
    for (const genre of song.genre.length > 0 ? song.genre : ["其他"]) {
      const record = byGenre.get(genre) ?? { genre, songs: [], playCount: 0 };
      record.songs.push(song);
      record.playCount += song.playCount;
      byGenre.set(genre, record);
    }
  }

  return [...byGenre.values()]
    .sort(
      (left, right) =>
        right.songs.length - left.songs.length || right.playCount - left.playCount || left.genre.localeCompare(right.genre)
    )
    .map((genre) => ({
      genre: genre.genre,
      songCount: genre.songs.length,
      songs: genre.songs.sort(compareDiscoverySongs)
    }));
}

function compareDiscoverySongs(left: SongDiscoverySong, right: SongDiscoverySong): number {
  return right.playCount - left.playCount || right.recommendationWeight - left.recommendationWeight || left.title.localeCompare(right.title);
}

function songArtistId(song: SongDiscoverySong): string {
  return song.artistId;
}

function seededRandom(seed: string): () => number {
  let state = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    state ^= seed.charCodeAt(index);
    state = Math.imul(state, 16777619);
  }
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}
