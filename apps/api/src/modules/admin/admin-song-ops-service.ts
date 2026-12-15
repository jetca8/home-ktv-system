import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, rename, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { Pool } from "pg";
import type { ApiConfig } from "../../config.js";
import type { RuntimeRepositories } from "../../runtime/pg-runtime-repositories.js";
import type { MediaPathResolver } from "../assets/media-path-resolver.js";
import type { MediaGateway } from "../media/media-gateway.js";
import { advanceToNext } from "../playback/session-command-service.js";
import type { RoomSnapshotBroadcaster } from "../realtime/room-snapshot-broadcaster.js";
import { buildRoomControlSnapshot } from "../rooms/build-control-snapshot.js";

const execFileAsync = promisify(execFile);
const WAIT_PLAYBACK_POLL_MS = 3_000;
const WAIT_PLAYBACK_MAX_MS = 15 * 60 * 1000;

export interface AdminSongOpsServiceDeps {
  pool: Pool;
  config: ApiConfig;
  repositories: RuntimeRepositories;
  mediaPathResolver: MediaPathResolver;
  mediaGateway?: Pick<MediaGateway, "createPlaybackUrl"> | undefined;
  broadcaster?: RoomSnapshotBroadcaster | undefined;
}

export interface SoftDeleteSongResult {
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

export interface SwapTrackDbResult {
  ok: true;
  songId: string;
  title: string;
  vocalTrackIdx: number;
  accompanimentTrackIdx: number;
  reloadedActivePlayback: boolean;
}

export interface TrackSwapJobRecord {
  id: string;
  songId: string;
  title?: string | undefined;
  status: "queued" | "waiting_playback" | "running" | "completed" | "failed";
  sourcePath: string;
  outputPath: string | null;
  remuxedToMkv: boolean;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

interface SongOpsRow {
  id: string;
  title: string;
  artist_names: string[] | null;
  primary_artist_name: string;
  file_path: string;
  relative_path: string;
  file_name: string;
  extension: string;
  source_root: string | null;
  technical_metadata: unknown;
  audio_tracks_count: number;
  vocal_track_idx: number;
  accompaniment_track_idx: number | null;
  missing_at: Date | string | null;
}

interface JobRow {
  id: string;
  song_id: string;
  title?: string | null;
  status: TrackSwapJobRecord["status"];
  source_path: string;
  output_path: string | null;
  remuxed_to_mkv: boolean;
  error_message: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  updated_at: Date;
}

export class AdminSongOpsError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export class AdminSongOpsService {
  private workerRunning = false;

  constructor(private readonly deps: AdminSongOpsServiceDeps) {}

  verifyPin(providedPin: string | undefined): { ok: boolean; pinRequired: boolean } {
    const expected = (this.deps.config.adminPin ?? "").trim();
    if (!expected) {
      return { ok: true, pinRequired: false };
    }
    return {
      ok: (providedPin ?? "").trim() === expected,
      pinRequired: true
    };
  }

  async softDeleteSong(songId: string): Promise<SoftDeleteSongResult> {
    const song = await this.loadActiveSong(songId);
    const room = await this.deps.repositories.rooms.findBySlug(this.deps.config.roomSlug);

    let skippedActivePlayback = false;
    let removedQueueCount = 0;

    if (room) {
      const session = await this.deps.repositories.playbackSessions.findByRoomId(room.id);
      if (session?.currentQueueEntryId) {
        const currentEntry = await this.deps.repositories.queueEntries.findById(session.currentQueueEntryId);
        if (currentEntry && (currentEntry.songId === song.id || currentEntry.assetId === song.id)) {
          const advanceResult = await advanceToNext({
            room,
            repositories: this.deps.repositories,
            ...(this.deps.mediaGateway ? { mediaGateway: this.deps.mediaGateway } : {}),
            config: this.deps.config,
            completionStatus: "skipped"
          });
          skippedActivePlayback = true;
          if (advanceResult.snapshot) {
            this.deps.broadcaster?.broadcastRoomSnapshot(room.slug, advanceResult.snapshot);
          }
        }
      }

      const activeQueueRes = await this.deps.pool.query(
        `UPDATE queue_entries
         SET status = 'removed',
             removed_at = now(),
             undo_expires_at = NULL
         WHERE room_id = $1
           AND song_id = $2
           AND status IN ('queued', 'preparing', 'loading')`,
        [room.id, song.id]
      );
      removedQueueCount = activeQueueRes.rowCount ?? 0;
    }

    let movedFrom: string | null = null;
    let movedTo: string | null = null;
    let removedArtistDir: string | null = null;
    const resolved = await this.deps.mediaPathResolver.resolveAssetFile(song.file_path);

    if (resolved.ok) {
      movedFrom = resolved.filePath;
      const recycleRoot = this.resolveRecycleBinRoot();
      const relSubpath = safeRelativeSubpath(song.relative_path, resolved.filePath, this.deps.config.mediaRoot);
      const targetPath = await allocateUniqueTargetPath(join(recycleRoot, relSubpath));
      await mkdir(dirname(targetPath), { recursive: true });
      await moveFileSafe(resolved.filePath, targetPath);
      movedTo = targetPath;

      // If this was the last song in the artist folder, remove the now-empty artist folder
      removedArtistDir = await removeArtistFolderIfEmpty(dirname(resolved.filePath), this.deps.config.mediaRoot);
    } else if (this.deps.config.mediaRoot.trim() && song.relative_path) {
      const fallbackSubpath = safeRelativeSubpath(song.relative_path, song.file_path, this.deps.config.mediaRoot);
      const fallbackDir = dirname(join(resolve(this.deps.config.mediaRoot), fallbackSubpath));
      removedArtistDir = await removeArtistFolderIfEmpty(fallbackDir, this.deps.config.mediaRoot);
    }

    const artistsToCheck = Array.from(
      new Set(
        (Array.isArray(song.artist_names) && song.artist_names.length > 0
          ? song.artist_names
          : [song.primary_artist_name]
        )
          .map((a) => String(a ?? "").trim())
          .filter(Boolean)
      )
    );

    const removedArtists: string[] = [];
    const client = await this.deps.pool.connect();
    try {
      await client.query("BEGIN");

      // Dynamically detach all FK references to queue_entries before deleting ktv_songs
      const qRows = await client.query<{ id: string }>(
        `SELECT id FROM queue_entries WHERE song_id = $1`,
        [song.id]
      );
      const qIds = qRows.rows.map((r) => r.id);
      if (qIds.length > 0) {
        const refFks = await client.query<{
          qualified_table: string;
          quoted_col: string;
          is_not_null: boolean;
        }>(
          `SELECT
             quote_ident(n.nspname) || '.' || quote_ident(cls.relname) AS qualified_table,
             quote_ident(a.attname) AS quoted_col,
             a.attnotnull AS is_not_null
           FROM pg_constraint c
           JOIN pg_class cls ON cls.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = cls.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
           WHERE c.confrelid = 'public.queue_entries'::regclass
             AND c.contype = 'f'
             AND array_length(c.conkey, 1) = 1`
        );
        for (const fk of refFks.rows) {
          if (fk.is_not_null) {
            await client.query(
              `DELETE FROM ${fk.qualified_table} WHERE ${fk.quoted_col} = ANY($1::text[])`,
              [qIds]
            );
          } else {
            await client.query(
              `UPDATE ${fk.qualified_table} SET ${fk.quoted_col} = NULL WHERE ${fk.quoted_col} = ANY($1::text[])`,
              [qIds]
            );
          }
        }
        await client.query(`DELETE FROM queue_entries WHERE song_id = $1`, [song.id]);
      }

      // Hard-delete song record from ktv_songs
      await client.query(`DELETE FROM ktv_songs WHERE id = $1`, [song.id]);

      // Recalculate each artist's remaining active songs; remove artist record if 0 remain
      for (const artistName of artistsToCheck) {
        const normArtist = normalizeArtistLookup(artistName);
        if (!normArtist) continue;
        const remainRes = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM ktv_songs
           WHERE missing_at IS NULL
             AND (
               normalized_primary_artist_name = $1
               OR EXISTS (
                 SELECT 1
                 FROM unnest(artist_names) AS a
                 WHERE LOWER(TRIM(a)) = $1
               )
             )`,
          [normArtist]
        );
        const remainingCount = remainRes.rows[0]?.cnt ?? 0;
        if (remainingCount === 0) {
          const delArtRes = await client.query<{ name: string }>(
            `DELETE FROM ktv_artists
             WHERE normalized_name = $1 OR LOWER(TRIM(name)) = $1
             RETURNING name`,
            [normArtist]
          );
          for (const row of delArtRes.rows) {
            if (!removedArtists.includes(row.name)) {
              removedArtists.push(row.name);
            }
          }
        } else {
          await client.query(
            `UPDATE ktv_artists
             SET song_count = $2,
                 updated_at = now()
             WHERE normalized_name = $1 OR LOWER(TRIM(name)) = $1`,
            [normArtist, remainingCount]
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

    if (room && (removedQueueCount > 0 || skippedActivePlayback)) {
      await this.broadcastLatestSnapshot(room.slug);
    }

    return {
      ok: true,
      songId: song.id,
      title: song.title,
      movedFrom,
      movedTo,
      skippedActivePlayback,
      removedQueueCount,
      removedArtistDir,
      removedArtists
    };
  }

  async searchSongsForOps(query: string, limit = 30): Promise<{
    currentPlaying: AdminOpsSongItem | null;
    songs: AdminOpsSongItem[];
  }> {
    const boundedLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
    let currentSongId: string | null = null;
    const room = await this.deps.repositories.rooms.findBySlug(this.deps.config.roomSlug);
    if (room) {
      const session = await this.deps.repositories.playbackSessions.findByRoomId(room.id);
      if (session?.currentQueueEntryId) {
        const entry = await this.deps.repositories.queueEntries.findById(session.currentQueueEntryId);
        if (entry) {
          currentSongId = entry.songId || entry.assetId;
        }
      }
    }

    type OpsSearchRow = {
      id: string;
      title: string;
      display_artists: string | null;
      primary_artist_name: string;
      artist_names: string[] | null;
      relative_path: string;
      resolution_label: string;
      version_type: string;
      release_year: number | null;
      language: string;
      audio_tracks_count: number;
      vocal_track_idx: number;
      accompaniment_track_idx: number | null;
      quality_score: number;
    };

    const mapRow = (r: OpsSearchRow): AdminOpsSongItem => ({
      id: r.id,
      title: r.title,
      displayArtists: r.display_artists || (Array.isArray(r.artist_names) && r.artist_names.length > 0 ? r.artist_names.join(" / ") : r.primary_artist_name),
      artistNames: Array.isArray(r.artist_names) && r.artist_names.length > 0 ? r.artist_names : [r.primary_artist_name],
      relativePath: r.relative_path,
      resolutionLabel: r.resolution_label || "SD",
      versionType: r.version_type || "Official",
      releaseYear: r.release_year,
      language: r.language || "Unknown",
      audioTracksCount: Number(r.audio_tracks_count) || 1,
      vocalTrackIdx: Number.isInteger(r.vocal_track_idx) ? r.vocal_track_idx : 0,
      accompanimentTrackIdx: Number.isInteger(r.accompaniment_track_idx) ? r.accompaniment_track_idx : null,
      qualityScore: Number(r.quality_score) || 0,
      isCurrentlyPlaying: currentSongId !== null && r.id === currentSongId
    });

    let currentPlaying: AdminOpsSongItem | null = null;
    if (currentSongId) {
      const curRes = await this.deps.pool.query<OpsSearchRow>(
        `SELECT id, title, display_artists, primary_artist_name, artist_names, relative_path,
                resolution_label, version_type, release_year, language,
                audio_tracks_count, vocal_track_idx, accompaniment_track_idx, quality_score
         FROM ktv_songs
         WHERE id = $1 AND missing_at IS NULL
         LIMIT 1`,
        [currentSongId]
      );
      if (curRes.rows[0]) {
        currentPlaying = mapRow(curRes.rows[0]);
      }
    }

    const trimmed = query.trim().toLowerCase();
    let listRes;
    if (trimmed) {
      const pattern = `%${trimmed}%`;
      listRes = await this.deps.pool.query<OpsSearchRow>(
        `SELECT id, title, display_artists, primary_artist_name, artist_names, relative_path,
                resolution_label, version_type, release_year, language,
                audio_tracks_count, vocal_track_idx, accompaniment_track_idx, quality_score
         FROM ktv_songs
         WHERE missing_at IS NULL
           AND (
             normalized_title LIKE $1
             OR normalized_primary_artist_name LIKE $1
             OR LOWER(COALESCE(display_artists, '')) LIKE $1
             OR LOWER(COALESCE(title_initials, '')) LIKE $1
             OR LOWER(COALESCE(file_name, '')) LIKE $1
             OR EXISTS (SELECT 1 FROM unnest(artist_initials) ai WHERE LOWER(ai) LIKE $1)
           )
         ORDER BY (CASE WHEN id = $2 THEN 0 ELSE 1 END), request_count DESC, updated_at DESC
         LIMIT $3`,
        [pattern, currentSongId ?? "", boundedLimit]
      );
    } else {
      listRes = await this.deps.pool.query<OpsSearchRow>(
        `SELECT id, title, display_artists, primary_artist_name, artist_names, relative_path,
                resolution_label, version_type, release_year, language,
                audio_tracks_count, vocal_track_idx, accompaniment_track_idx, quality_score
         FROM ktv_songs
         WHERE missing_at IS NULL
         ORDER BY (CASE WHEN id = $1 THEN 0 ELSE 1 END), updated_at DESC
         LIMIT $2`,
        [currentSongId ?? "", boundedLimit]
      );
    }

    return {
      currentPlaying,
      songs: listRes.rows.map(mapRow)
    };
  }

  async swapTrackInDatabase(songId: string): Promise<SwapTrackDbResult> {
    const song = await this.loadActiveSong(songId);
    if (song.audio_tracks_count < 2) {
      throw new AdminSongOpsError(400, "SINGLE_AUDIO_TRACK", "Song has fewer than 2 audio tracks");
    }

    const oldVocal = Number.isInteger(song.vocal_track_idx) ? song.vocal_track_idx : 0;
    const oldAcc = Number.isInteger(song.accompaniment_track_idx)
      ? (song.accompaniment_track_idx as number)
      : (oldVocal === 0 ? 1 : 0);

    const newVocal = oldAcc;
    const newAcc = oldVocal;
    const updatedMetadata = rebuildMetadataTrackRoles(song.technical_metadata, song.audio_tracks_count, newVocal, newAcc);

    await this.deps.pool.query(
      `UPDATE ktv_songs
       SET vocal_track_idx = $2,
           accompaniment_track_idx = $3,
           technical_metadata = $4::jsonb,
           updated_at = now()
       WHERE id = $1`,
      [song.id, newVocal, newAcc, JSON.stringify(updatedMetadata)]
    );

    const reloadedActivePlayback = await this.bumpIfCurrentlyPlaying(song.id);

    return {
      ok: true,
      songId: song.id,
      title: song.title,
      vocalTrackIdx: newVocal,
      accompanimentTrackIdx: newAcc,
      reloadedActivePlayback
    };
  }

  async enqueueFfmpegTrackSwap(songId: string): Promise<TrackSwapJobRecord> {
    const song = await this.loadActiveSong(songId);
    if (song.audio_tracks_count < 2) {
      throw new AdminSongOpsError(400, "SINGLE_AUDIO_TRACK", "Song has fewer than 2 audio tracks");
    }

    const resolved = await this.deps.mediaPathResolver.resolveAssetFile(song.file_path);
    if (!resolved.ok) {
      throw new AdminSongOpsError(404, "MEDIA_FILE_NOT_FOUND", `Media file unavailable: ${resolved.reason}`);
    }

    const existingActive = await this.deps.pool.query<JobRow>(
      `SELECT id, song_id, status, source_path, output_path, remuxed_to_mkv, error_message,
              created_at, started_at, finished_at, updated_at
       FROM admin_track_swap_jobs
       WHERE song_id = $1 AND status IN ('queued', 'waiting_playback', 'running')
       ORDER BY created_at DESC
       LIMIT 1`,
      [song.id]
    );
    if (existingActive.rows[0]) {
      return mapJobRow(existingActive.rows[0], song.title);
    }

    const jobId = `swap_${randomUUID()}`;
    const inserted = await this.deps.pool.query<JobRow>(
      `INSERT INTO admin_track_swap_jobs (id, song_id, status, source_path)
       VALUES ($1, $2, 'queued', $3)
       RETURNING id, song_id, status, source_path, output_path, remuxed_to_mkv, error_message,
                 created_at, started_at, finished_at, updated_at`,
      [jobId, song.id, resolved.filePath]
    );

    const record = mapJobRow(inserted.rows[0]!, song.title);
    this.scheduleWorker();
    return record;
  }

  async listTrackSwapJobs(limit = 30): Promise<TrackSwapJobRecord[]> {
    const bounded = Math.min(100, Math.max(1, Math.trunc(limit)));
    const result = await this.deps.pool.query<JobRow>(
      `SELECT j.id, j.song_id, s.title, j.status, j.source_path, j.output_path, j.remuxed_to_mkv,
              j.error_message, j.created_at, j.started_at, j.finished_at, j.updated_at
       FROM admin_track_swap_jobs j
       LEFT JOIN ktv_songs s ON s.id = j.song_id
       ORDER BY j.created_at DESC
       LIMIT $1`,
      [bounded]
    );
    return result.rows.map((row) => mapJobRow(row, row.title ?? undefined));
  }

  private scheduleWorker(): void {
    if (this.workerRunning) {
      return;
    }
    this.workerRunning = true;
    void this.runWorkerLoop().finally(() => {
      this.workerRunning = false;
    });
  }

  private async runWorkerLoop(): Promise<void> {
    while (true) {
      const next = await this.deps.pool.query<JobRow>(
        `SELECT id, song_id, status, source_path, output_path, remuxed_to_mkv, error_message,
                created_at, started_at, finished_at, updated_at
         FROM admin_track_swap_jobs
         WHERE status = 'queued'
         ORDER BY created_at ASC
         LIMIT 1`
      );
      const job = next.rows[0];
      if (!job) {
        return;
      }
      await this.executeTrackSwapJob(job);
    }
  }

  private async executeTrackSwapJob(job: JobRow): Promise<void> {
    let tempFilePath: string | null = null;
    try {
      await this.waitUntilSongNotPlaying(job.id, job.song_id);

      await this.deps.pool.query(
        `UPDATE admin_track_swap_jobs
         SET status = 'running', started_at = now(), updated_at = now()
         WHERE id = $1`,
        [job.id]
      );

      const song = await this.loadActiveSong(job.song_id);
      const resolved = await this.deps.mediaPathResolver.resolveAssetFile(song.file_path);
      if (!resolved.ok) {
        throw new Error(`Media file unavailable: ${resolved.reason}`);
      }

      const srcPath = resolved.filePath;
      const srcDir = dirname(srcPath);
      const srcExt = extname(srcPath).toLowerCase() || ".mkv";
      const audioCount = await probeAudioStreamCount(srcPath);
      if (audioCount < 2) {
        throw new Error(`ffprobe detected only ${audioCount} audio stream(s)`);
      }

      const buildArgs = (outPath: string): string[] => {
        const args = [
          "-hide_banner",
          "-loglevel", "error",
          "-y",
          "-i", srcPath,
          "-map", "0:v",
          "-map", "0:a:1",
          "-map", "0:a:0"
        ];
        for (let i = 2; i < audioCount; i += 1) {
          args.push("-map", `0:a:${i}`);
        }
        args.push("-map", "0:s?", "-c", "copy", outPath);
        return args;
      };

      let remuxedToMkv = false;
      tempFilePath = join(srcDir, `.ktv_swap_${job.id}${srcExt}`);

      try {
        await execFileAsync("ffmpeg", buildArgs(tempFilePath), { maxBuffer: 10 * 1024 * 1024 });
      } catch (firstErr) {
        await safeUnlink(tempFilePath);
        if (srcExt === ".mkv") {
          throw firstErr;
        }
        remuxedToMkv = true;
        tempFilePath = join(srcDir, `.ktv_swap_${job.id}.mkv`);
        await execFileAsync("ffmpeg", buildArgs(tempFilePath), { maxBuffer: 10 * 1024 * 1024 });
      }

      const outStat = await stat(tempFilePath);
      const outAudioCount = await probeAudioStreamCount(tempFilePath);
      if (outStat.size <= 0 || outAudioCount < 2) {
        throw new Error(`Swapped file verification failed (size=${outStat.size}, audioStreams=${outAudioCount})`);
      }

      let finalDiskPath = srcPath;
      let nextDbFilePath = song.file_path;
      let nextDbRelPath = song.relative_path;
      let nextDbFileName = song.file_name;
      let nextDbExt = song.extension;

      if (remuxedToMkv) {
        finalDiskPath = replaceExtension(srcPath, ".mkv");
        nextDbFilePath = replaceExtension(song.file_path, ".mkv");
        nextDbRelPath = replaceExtension(song.relative_path, ".mkv");
        nextDbFileName = basename(nextDbFilePath);
        nextDbExt = ".mkv";
        await rename(tempFilePath, finalDiskPath);
        tempFilePath = null;
        if (finalDiskPath !== srcPath) {
          await safeUnlink(srcPath);
        }
      } else {
        await rename(tempFilePath, finalDiskPath);
        tempFilePath = null;
      }

      // Physical streams are now canonical: track 0 = Original, track 1 = Instrumental
      const updatedMetadata = rebuildMetadataTrackRoles(song.technical_metadata, outAudioCount, 0, 1);

      await this.deps.pool.query(
        `UPDATE ktv_songs
         SET file_path = $2,
             relative_path = $3,
             file_name = $4,
             extension = $5,
             size_bytes = $6,
             mtime_ms = $7,
             audio_tracks_count = $8,
             vocal_track_idx = 0,
             accompaniment_track_idx = 1,
             technical_metadata = $9::jsonb,
             updated_at = now()
         WHERE id = $1`,
        [
          song.id,
          nextDbFilePath,
          nextDbRelPath,
          nextDbFileName,
          nextDbExt,
          outStat.size,
          Math.trunc(outStat.mtimeMs),
          outAudioCount,
          JSON.stringify(updatedMetadata)
        ]
      );

      await this.deps.pool.query(
        `UPDATE admin_track_swap_jobs
         SET status = 'completed',
             output_path = $2,
             remuxed_to_mkv = $3,
             finished_at = now(),
             updated_at = now()
         WHERE id = $1`,
        [job.id, finalDiskPath, remuxedToMkv]
      );
    } catch (err) {
      if (tempFilePath) {
        await safeUnlink(tempFilePath);
      }
      const message = err instanceof Error ? err.message : String(err);
      await this.deps.pool.query(
        `UPDATE admin_track_swap_jobs
         SET status = 'failed',
             error_message = $2,
             finished_at = now(),
             updated_at = now()
         WHERE id = $1`,
        [job.id, message.slice(0, 1000)]
      );
    }
  }

  private async waitUntilSongNotPlaying(jobId: string, songId: string): Promise<void> {
    const deadline = Date.now() + WAIT_PLAYBACK_MAX_MS;
    let markedWaiting = false;

    while (await this.isSongCurrentlyPlaying(songId)) {
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for active playback to release the file");
      }
      if (!markedWaiting) {
        markedWaiting = true;
        await this.deps.pool.query(
          `UPDATE admin_track_swap_jobs
           SET status = 'waiting_playback', updated_at = now()
           WHERE id = $1`,
          [jobId]
        );
      }
      await sleep(WAIT_PLAYBACK_POLL_MS);
    }
  }

  private async isSongCurrentlyPlaying(songId: string): Promise<boolean> {
    const room = await this.deps.repositories.rooms.findBySlug(this.deps.config.roomSlug);
    if (!room) return false;
    const session = await this.deps.repositories.playbackSessions.findByRoomId(room.id);
    if (!session?.currentQueueEntryId) return false;
    const entry = await this.deps.repositories.queueEntries.findById(session.currentQueueEntryId);
    return Boolean(entry && (entry.songId === songId || entry.assetId === songId));
  }

  private async bumpIfCurrentlyPlaying(songId: string): Promise<boolean> {
    const room = await this.deps.repositories.rooms.findBySlug(this.deps.config.roomSlug);
    if (!room) return false;
    const session = await this.deps.repositories.playbackSessions.findByRoomId(room.id);
    if (!session?.currentQueueEntryId) return false;
    const entry = await this.deps.repositories.queueEntries.findById(session.currentQueueEntryId);
    if (!entry || (entry.songId !== songId && entry.assetId !== songId)) {
      return false;
    }

    await this.deps.repositories.playbackSessions.bumpVersion?.(room.id);
    await this.broadcastLatestSnapshot(room.slug);
    return true;
  }

  private async broadcastLatestSnapshot(roomSlug: string): Promise<void> {
    const snapshot = await buildRoomControlSnapshot({
      roomSlug,
      config: this.deps.config,
      repositories: this.deps.repositories,
      ...(this.deps.mediaGateway ? { mediaGateway: this.deps.mediaGateway } : {})
    });
    if (snapshot) {
      this.deps.broadcaster?.broadcastRoomSnapshot(roomSlug, snapshot);
    }
  }

  private async loadActiveSong(songId: string): Promise<SongOpsRow> {
    const res = await this.deps.pool.query<SongOpsRow>(
      `SELECT id, title, artist_names, primary_artist_name, file_path, relative_path,
              file_name, extension, source_root, technical_metadata,
              audio_tracks_count, vocal_track_idx, accompaniment_track_idx, missing_at
       FROM ktv_songs
       WHERE id = $1
       LIMIT 1`,
      [songId]
    );
    const row = res.rows[0];
    if (!row || row.missing_at !== null) {
      throw new AdminSongOpsError(404, "SONG_NOT_FOUND", `Active song not found: ${songId}`);
    }
    return row;
  }

  private resolveRecycleBinRoot(): string {
    const configured = (this.deps.config.recycleBinDir ?? "").trim();
    if (configured) {
      return resolve(configured);
    }
    if (this.deps.config.mediaRoot.trim()) {
      return resolve(this.deps.config.mediaRoot, "..", "_Deleted_RecycleBin");
    }
    throw new AdminSongOpsError(500, "RECYCLE_BIN_NOT_CONFIGURED", "RECYCLE_BIN_DIR or MEDIA_ROOT must be configured");
  }
}

function rebuildMetadataTrackRoles(
  metadata: unknown,
  audioTracksCount: number,
  vocalIdx: number,
  accIdx: number
): Record<string, unknown> {
  const root = asRecord(metadata) ? { ...(metadata as Record<string, unknown>) } : {};
  const summary = asRecord(root.mediaInfoSummary)
    ? { ...(root.mediaInfoSummary as Record<string, unknown>) }
    : {};

  const existingTracks = Array.isArray(summary.audioTracks) ? summary.audioTracks : [];
  const totalTracks = Math.max(audioTracksCount, existingTracks.length, 2);
  const updatedTracks = [];

  for (let i = 0; i < totalTracks; i += 1) {
    const oneBased = i + 1;
    const prev = asRecord(existingTracks[i]) ? (existingTracks[i] as Record<string, unknown>) : {};
    let label = `Audio ${oneBased}`;
    if (i === vocalIdx) {
      label = "Original";
    } else if (i === accIdx) {
      label = "Instrumental";
    }
    updatedTracks.push({
      index: typeof prev.index === "number" ? prev.index : oneBased,
      id: typeof prev.id === "string" ? prev.id : `stream-${oneBased}`,
      label,
      language: typeof prev.language === "string" ? prev.language : null,
      codec: typeof prev.codec === "string" ? prev.codec : null,
      channels: typeof prev.channels === "number" ? prev.channels : 2
    });
  }

  summary.audioTracks = updatedTracks;
  root.mediaInfoSummary = summary;
  return root;
}

async function probeAudioStreamCount(filePath: string): Promise<number> {
  const { stdout } = await execFileAsync(
    "ffprobe",
    ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "json", filePath],
    { maxBuffer: 5 * 1024 * 1024 }
  );
  const parsed = JSON.parse(stdout) as { streams?: unknown[] };
  return Array.isArray(parsed.streams) ? parsed.streams.length : 0;
}

function safeRelativeSubpath(relativePath: string, resolvedFilePath: string, mediaRoot: string): string {
  const cleaned = relativePath.replace(/\\/gu, "/").replace(/^\/+/u, "");
  if (cleaned && !cleaned.split("/").includes("..")) {
    return cleaned;
  }
  if (mediaRoot.trim()) {
    const rel = relative(resolve(mediaRoot), resolvedFilePath);
    if (rel && !rel.startsWith("..")) {
      return rel;
    }
  }
  return basename(resolvedFilePath);
}

async function allocateUniqueTargetPath(desiredPath: string): Promise<string> {
  if (!(await pathExists(desiredPath))) {
    return desiredPath;
  }
  const dir = dirname(desiredPath);
  const ext = extname(desiredPath);
  const stem = basename(desiredPath, ext);
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  return join(dir, `${stem}_${stamp}${ext}`);
}

async function moveFileSafe(srcPath: string, destPath: string): Promise<void> {
  try {
    await rename(srcPath, destPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EXDEV") {
      await copyFile(srcPath, destPath);
      await unlink(srcPath);
      return;
    }
    throw err;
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

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    // Ignore cleanup failures
  }
}

function replaceExtension(filePath: string, newExt: string): string {
  const ext = extname(filePath);
  return ext ? `${filePath.slice(0, -ext.length)}${newExt}` : `${filePath}${newExt}`;
}

function mapJobRow(row: JobRow, title?: string): TrackSwapJobRecord {
  return {
    id: row.id,
    songId: row.song_id,
    ...(title ? { title } : {}),
    status: row.status,
    sourcePath: row.source_path,
    outputPath: row.output_path,
    remuxedToMkv: row.remuxed_to_mkv,
    errorMessage: row.error_message,
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at ? row.started_at.toISOString() : null,
    finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
    updatedAt: row.updated_at.toISOString()
  };
}

function asRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function normalizeArtistLookup(value: string): string {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ");
}

function isIgnorableFolderJunk(name: string): boolean {
  return name === ".DS_Store" || name === "Thumbs.db" || name.startsWith("._");
}

async function removeArtistFolderIfEmpty(artistDir: string, mediaRoot: string): Promise<string | null> {
  if (!mediaRoot.trim()) {
    return null;
  }
  const absRoot = resolve(mediaRoot);
  const absDir = resolve(artistDir);
  const rel = relative(absRoot, absDir);
  // Never delete MEDIA_ROOT itself or anything outside MEDIA_ROOT
  if (!rel || rel === "." || rel.startsWith("..")) {
    return null;
  }

  try {
    const entries = await readdir(absDir, { withFileTypes: true });
    const realEntries = entries.filter((e) => !isIgnorableFolderJunk(e.name));
    if (realEntries.length > 0) {
      return null;
    }

    // Remove hidden OS junk files (e.g., .DS_Store) so rmdir succeeds
    for (const junk of entries) {
      if (junk.isFile() && isIgnorableFolderJunk(junk.name)) {
        await unlink(join(absDir, junk.name)).catch(() => {});
      }
    }

    await rmdir(absDir);
    return absDir;
  } catch {
    return null;
  }
}
