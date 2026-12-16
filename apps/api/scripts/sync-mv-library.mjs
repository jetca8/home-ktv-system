import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../../..");

const VIDEO_EXTS = new Set([
  ".mp4", ".mkv", ".avi", ".ts", ".mov", ".flv", ".vob", ".mpg", ".webm", ".wmv", ".rmvb"
]);

function loadEnvIfNeeded() {
  if (process.env.DATABASE_URL && process.env.MEDIA_ROOT) {
    return;
  }
  const envPath = path.join(REPO_ROOT, ".env");
  if (!fs.existsSync(envPath)) {
    return;
  }
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/u);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim().replace(/^["']|["']$/gu, "");
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

function parseArgs(argv) {
  const opts = {
    sqlitePath: path.resolve(REPO_ROOT, "../ktv_sandbox/mv_library.db"),
    mediaRoot: "",
    sandboxOnly: false,
    markMissing: false,
    batchSize: 500
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--sqlite" && argv[i + 1]) {
      opts.sqlitePath = path.resolve(argv[++i]);
    } else if (arg === "--media-root" && argv[i + 1]) {
      opts.mediaRoot = path.resolve(argv[++i]);
    } else if (arg === "--sandbox-only") {
      opts.sandboxOnly = true;
    } else if (arg === "--mark-missing") {
      opts.markMissing = true;
    } else if (arg === "--batch-size" && argv[i + 1]) {
      opts.batchSize = Math.max(50, Number.parseInt(argv[++i], 10) || 500);
    }
  }
  return opts;
}

function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ");
}

function cleanOptionalText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseSqliteTimestamp(value) {
  const raw = cleanOptionalText(value);
  if (!raw) return null;
  const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/u.test(raw)
    ? `${raw.replace(" ", "T")}Z`
    : raw;
  const parsed = new Date(isoCandidate);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function computeResolutionLabel(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (h >= 2160 || w >= 3840) return "4K";
  if (h >= 1080 || w >= 1920) return "1080p";
  if (h >= 720 || w >= 1280) return "720p";
  return "SD";
}

function buildAudioTracks(row) {
  const count = Math.max(1, Number(row.audio_tracks_count) || 1);
  const vocalIdx = Number.isInteger(row.vocal_track_idx) ? row.vocal_track_idx : 0;
  const accIdx = Number.isInteger(row.accompaniment_track_idx)
    ? row.accompaniment_track_idx
    : (count >= 2 ? (vocalIdx === 0 ? 1 : 0) : null);

  const tracks = [];
  for (let i = 0; i < count; i += 1) {
    const oneBased = i + 1;
    let label = `Audio ${oneBased}`;
    if (i === vocalIdx) {
      label = "Original";
    } else if (accIdx !== null && i === accIdx) {
      label = "Instrumental";
    }
    tracks.push({
      index: oneBased,
      id: `stream-${oneBased}`,
      label,
      language: null,
      codec: null,
      channels: 2
    });
  }
  return tracks;
}

function walkVideoFiles(rootDir) {
  const results = [];
  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (VIDEO_EXTS.has(ext)) {
          const stat = fs.statSync(fullPath);
          const relPosix = path.relative(rootDir, fullPath).split(path.sep).join("/");
          results.push({
            fullPath,
            relPosix,
            fileName: entry.name,
            ext,
            sizeBytes: stat.size,
            mtimeMs: Math.trunc(stat.mtimeMs)
          });
        }
      }
    }
  }
  walk(rootDir);
  return results;
}

function parseFilenameFallback(fileName) {
  const stem = path.basename(fileName, path.extname(fileName));
  const cleaned = stem
    .replace(/\s*\[[^\]]*\]\s*$/u, "")
    .replace(/\s*\(\d{4}\)\s*$/u, "")
    .trim();
  const sepIdx = cleaned.indexOf(" - ");
  if (sepIdx === -1) {
    return { title: cleaned, artists: ["Unknown"] };
  }
  const title = cleaned.slice(0, sepIdx).trim();
  const artistsRaw = cleaned.slice(sepIdx + 3).trim();
  const artists = artistsRaw
    .split(/\s*[,/]\s*/u)
    .map((s) => s.trim())
    .filter(Boolean);
  return { title: title || cleaned, artists: artists.length ? artists : ["Unknown"] };
}

function loadSqliteData(sqlitePath) {
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const artistCols = new Set(
      sqlite.prepare("PRAGMA table_info(artists)").all().map((col) => String(col.name || "").toLowerCase())
    );
    const popScoreExpr = artistCols.has("popularity_score") ? "COALESCE(popularity_score, 0)" : "0";
    const aiScoreExpr = artistCols.has("ai_popularity_score") ? "COALESCE(ai_popularity_score, 0)" : "0";
    const popTierExpr = artistCols.has("popularity_tier") ? "COALESCE(popularity_tier, 5)" : "5";

    const artists = sqlite.prepare(`
      SELECT id, name, pinyin_initial, pinyin_short, region, artist_type,
             ${popScoreExpr} AS popularity_score,
             ${aiScoreExpr} AS ai_popularity_score,
             ${popTierExpr} AS popularity_tier
      FROM artists
    `).all();

    const artistById = new Map();
    const artistByLowerName = new Map();
    for (const a of artists) {
      artistById.set(a.id, a);
      artistByLowerName.set(normalizeText(a.name), a);
    }

    const links = sqlite.prepare(`
      SELECT mv_id, artist_id, artist_order
      FROM mv_artists
      ORDER BY mv_id ASC, artist_order ASC
    `).all();

    const artistsByMvId = new Map();
    for (const link of links) {
      const art = artistById.get(link.artist_id);
      if (!art) continue;
      let list = artistsByMvId.get(link.mv_id);
      if (!list) {
        list = [];
        artistsByMvId.set(link.mv_id, list);
      }
      list.push(art);
    }

    const mvs = sqlite.prepare(`
      SELECT
        id, title, title_pinyin, display_artists, album,
        release_year, release_date, decade, language, genre, is_chorus, version_type,
        duration_sec, width, height, video_codec,
        audio_tracks_count, vocal_track_idx, accompaniment_track_idx,
        quality_score, relative_path, file_size_bytes, file_hash,
        play_count, rating, added_at
      FROM mvs
    `).all();

    return { artists, artistByLowerName, artistsByMvId, mvs };
  } finally {
    sqlite.close();
  }
}

function buildSongRecord(mvRow, mvArtists, overrides) {
  const filePath = overrides.filePath;
  const relPosix = overrides.relPosix;
  const fileName = path.basename(filePath);
  const ext = path.extname(fileName).toLowerCase();
  const extNoDot = ext.replace(/^\./u, "");
  const sizeBytes = overrides.sizeBytes ?? (Number(mvRow.file_size_bytes) || 0);
  const mtimeMs = overrides.mtimeMs ?? Date.now();

  const artistNames = mvArtists.length > 0
    ? mvArtists.map((a) => a.name.trim()).filter(Boolean)
    : String(mvRow.display_artists || "Unknown")
        .split(/\s*[/,]\s*/u)
        .map((s) => s.trim())
        .filter(Boolean);

  const artistInitials = mvArtists.length > 0
    ? [...new Set(mvArtists.map((a) => normalizeText(a.pinyin_short || "")).filter(Boolean))]
    : [];

  const primaryArtist = artistNames[0] || "Unknown";
  const displayArtists = mvRow.display_artists || artistNames.join(" / ");
  const titleInitials = String(mvRow.title_pinyin || "").trim().toLowerCase();

  const styleTags = mvRow.genre
    ? String(mvRow.genre).split(/\s*[,/]\s*/u).map((s) => s.trim()).filter(Boolean)
    : [];

  const audioTracks = buildAudioTracks(mvRow);
  const resolutionLabel = computeResolutionLabel(mvRow.width, mvRow.height);
  const nowIso = new Date().toISOString();

  const technicalMetadata = {
    mediaInfoSummary: {
      container: extNoDot || null,
      durationMs: mvRow.duration_sec ? Math.round(Number(mvRow.duration_sec) * 1000) : null,
      videoCodec: mvRow.video_codec || null,
      resolution: mvRow.width && mvRow.height
        ? { width: Number(mvRow.width), height: Number(mvRow.height) }
        : null,
      fileSizeBytes: sizeBytes,
      audioTracks
    },
    mediaInfoProvenance: {
      source: "ffprobe",
      sourceVersion: "mv_library_sqlite",
      probedAt: nowIso,
      importedFrom: filePath
    }
  };

  return {
    id: mvRow.id ? `mv:${mvRow.id}` : `sandbox:${normalizeText(fileName)}`,
    sqliteMvId: mvRow.id ?? null,
    title: String(mvRow.title || "").trim(),
    normalizedTitle: normalizeText(mvRow.title),
    titlePinyin: titleInitials,
    titleInitials,
    primaryArtistName: primaryArtist,
    normalizedPrimaryArtistName: normalizeText(primaryArtist),
    displayArtists,
    artistNames,
    artistInitials,
    styleTags,
    filePath,
    relativePath: relPosix,
    fileName,
    extension: ext,
    sizeBytes,
    mtimeMs,
    technicalStatus: "probed",
    technicalMetadata,
    sourceRoot: overrides.sourceRoot,
    requestCount: Math.max(0, Number(mvRow.play_count) || 0),
    language: String(mvRow.language || "Unknown").trim() || "Unknown",
    releaseYear: mvRow.release_year ? Number(mvRow.release_year) : null,
    decade: String(mvRow.decade || "Unknown").trim() || "Unknown",
    genre: cleanOptionalText(mvRow.genre),
    isChorus: Number(mvRow.is_chorus) || (artistNames.length > 1 ? 1 : 0),
    versionType: String(mvRow.version_type || (audioTracks.length >= 2 ? "KTV" : "Official")).trim(),
    durationSec: mvRow.duration_sec ? Number(mvRow.duration_sec) : null,
    videoWidth: mvRow.width ? Number(mvRow.width) : null,
    videoHeight: mvRow.height ? Number(mvRow.height) : null,
    videoCodec: cleanOptionalText(mvRow.video_codec),
    resolutionLabel,
    audioTracksCount: audioTracks.length,
    vocalTrackIdx: Number.isInteger(mvRow.vocal_track_idx) ? mvRow.vocal_track_idx : 0,
    accompanimentTrackIdx: Number.isInteger(mvRow.accompaniment_track_idx)
      ? mvRow.accompaniment_track_idx
      : (audioTracks.length >= 2 ? 1 : null),
    qualityScore: Number(mvRow.quality_score) || 0,
    album: cleanOptionalText(mvRow.album),
    releaseDate: cleanOptionalText(mvRow.release_date),
    fileHash: cleanOptionalText(mvRow.file_hash),
    rating: Math.max(0, Math.trunc(Number(mvRow.rating) || 0)),
    createdAt: parseSqliteTimestamp(mvRow.added_at)
  };
}

async function upsertSongSingle(pgClient, r, runId) {
  await pgClient.query(
    `
    INSERT INTO ktv_songs (
      id, title, normalized_title, title_pinyin, title_initials,
      primary_artist_name, normalized_primary_artist_name, artist_names, style_tags,
      file_path, relative_path, file_name, extension, size_bytes, mtime_ms,
      parse_strategy, parse_confidence, technical_status, technical_metadata,
      source_root, ssh_host, first_seen_run_id, last_seen_run_id, missing_at,
      request_count, sqlite_mv_id, display_artists, artist_initials,
      language, release_year, decade, genre, is_chorus, version_type,
      duration_sec, video_width, video_height, video_codec, resolution_label,
      audio_tracks_count, vocal_track_idx, accompaniment_track_idx, quality_score,
      album, release_date, file_hash, rating, created_at, updated_at
    )
    VALUES (
      $1, $2, $3, $4, $5,
      $6, $7, $8, $9,
      $10, $11, $12, $13, $14, $15,
      $16, $17, $18, $19::jsonb,
      $20, $21, $22, $23, NULL,
      $24, $25, $26, $27,
      $28, $29, $30, $31, $32, $33,
      $34, $35, $36, $37, $38,
      $39, $40, $41, $42,
      $43, $44, $45, $46, COALESCE($47::timestamptz, now()), now()
    )
    ON CONFLICT (id) DO UPDATE SET
      title = EXCLUDED.title,
      normalized_title = EXCLUDED.normalized_title,
      title_pinyin = EXCLUDED.title_pinyin,
      title_initials = EXCLUDED.title_initials,
      primary_artist_name = EXCLUDED.primary_artist_name,
      normalized_primary_artist_name = EXCLUDED.normalized_primary_artist_name,
      artist_names = EXCLUDED.artist_names,
      style_tags = CASE
        WHEN array_length(ktv_songs.style_tags, 1) > 0 THEN ktv_songs.style_tags
        ELSE EXCLUDED.style_tags
      END,
      file_path = EXCLUDED.file_path,
      relative_path = EXCLUDED.relative_path,
      file_name = EXCLUDED.file_name,
      extension = EXCLUDED.extension,
      size_bytes = EXCLUDED.size_bytes,
      mtime_ms = EXCLUDED.mtime_ms,
      technical_status = EXCLUDED.technical_status,
      technical_metadata = EXCLUDED.technical_metadata,
      source_root = EXCLUDED.source_root,
      last_seen_run_id = EXCLUDED.last_seen_run_id,
      missing_at = NULL,
      request_count = GREATEST(ktv_songs.request_count, EXCLUDED.request_count),
      sqlite_mv_id = EXCLUDED.sqlite_mv_id,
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
      rating = GREATEST(ktv_songs.rating, EXCLUDED.rating),
      updated_at = now()
    `,
    [
      r.id, r.title, r.normalizedTitle, r.titlePinyin, r.titleInitials,
      r.primaryArtistName, r.normalizedPrimaryArtistName, r.artistNames, r.styleTags,
      r.filePath, r.relativePath, r.fileName, r.extension, r.sizeBytes, r.mtimeMs,
      "hybrid", 1.0, r.technicalStatus, JSON.stringify(r.technicalMetadata),
      r.sourceRoot, "mv_library_sqlite", runId, runId,
      r.requestCount, r.sqliteMvId, r.displayArtists, r.artistInitials,
      r.language, r.releaseYear, r.decade, r.genre, r.isChorus, r.versionType,
      r.durationSec, r.videoWidth, r.videoHeight, r.videoCodec, r.resolutionLabel,
      r.audioTracksCount, r.vocalTrackIdx, r.accompanimentTrackIdx, r.qualityScore,
      r.album, r.releaseDate, r.fileHash, r.rating, r.createdAt
    ]
  );
}

async function syncArtists(pgClient, artists, songCountByArtistName) {
  await pgClient.query("BEGIN");
  try {
    for (const a of artists) {
      const count = songCountByArtistName.get(normalizeText(a.name)) || 0;
      if (count === 0) continue;
      await pgClient.query(
        `
        INSERT INTO ktv_artists (
          id, name, normalized_name, pinyin_initial, pinyin_short,
          region, artist_type, song_count,
          popularity_score, ai_popularity_score, popularity_tier,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          normalized_name = EXCLUDED.normalized_name,
          pinyin_initial = EXCLUDED.pinyin_initial,
          pinyin_short = EXCLUDED.pinyin_short,
          region = EXCLUDED.region,
          artist_type = EXCLUDED.artist_type,
          song_count = EXCLUDED.song_count,
          popularity_score = EXCLUDED.popularity_score,
          ai_popularity_score = EXCLUDED.ai_popularity_score,
          popularity_tier = EXCLUDED.popularity_tier,
          updated_at = now()
        `,
        [
          a.id,
          a.name,
          normalizeText(a.name),
          String(a.pinyin_initial || "#").toUpperCase(),
          normalizeText(a.pinyin_short || ""),
          cleanOptionalText(a.region),
          cleanOptionalText(a.artist_type),
          count,
          Number.isFinite(Number(a.popularity_score)) ? Number(a.popularity_score) : 0,
          Number.isFinite(Number(a.ai_popularity_score)) ? Math.trunc(Number(a.ai_popularity_score)) : 0,
          Number.isFinite(Number(a.popularity_tier)) ? Math.trunc(Number(a.popularity_tier)) : 5
        ]
      );
    }

    // Advance ktv_artists sequence so future PostgreSQL-only inserts never collide with imported IDs
    await pgClient.query(`
      DO $$
      DECLARE
        seq_name TEXT;
        max_id BIGINT;
      BEGIN
        seq_name := pg_get_serial_sequence('public.ktv_artists', 'id');
        IF seq_name IS NOT NULL THEN
          SELECT COALESCE(MAX(id), 0) INTO max_id FROM public.ktv_artists;
          PERFORM setval(seq_name, GREATEST(max_id, 1), max_id > 0);
        END IF;
      END $$;
    `);

    await pgClient.query("COMMIT");
  } catch (err) {
    await pgClient.query("ROLLBACK");
    throw err;
  }
}

async function main() {
  loadEnvIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  const mediaRoot = opts.mediaRoot || process.env.MEDIA_ROOT;

  if (!databaseUrl) {
    console.error("[ERROR] DATABASE_URL is required.");
    process.exit(1);
  }
  if (!mediaRoot) {
    console.error("[ERROR] MEDIA_ROOT (or --media-root) is required.");
    process.exit(1);
  }
  if (!fs.existsSync(opts.sqlitePath)) {
    console.error(`[ERROR] SQLite file not found: ${opts.sqlitePath}`);
    process.exit(1);
  }

  const runId = `sqlite_sync_${new Date().toISOString()}`;
  console.log("=================================================================");
  console.log(`Sync mv_library.db -> PostgreSQL | Mode: ${opts.sandboxOnly ? "SANDBOX-ONLY" : "FULL"}`);
  console.log(`SQLite     : ${opts.sqlitePath}`);
  console.log(`Media root : ${mediaRoot}`);
  console.log("=================================================================");

  const { artists, artistByLowerName, artistsByMvId, mvs } = loadSqliteData(opts.sqlitePath);
  console.log(`Loaded from SQLite: ${mvs.length} mvs, ${artists.length} artists.`);

  const recordsToSync = [];
  const songCountByArtistName = new Map();

  const tallyArtists = (names) => {
    for (const name of names) {
      const key = normalizeText(name);
      songCountByArtistName.set(key, (songCountByArtistName.get(key) || 0) + 1);
    }
  };

  if (opts.sandboxOnly) {
    const byRelLower = new Map();
    const byBaseLower = new Map();
    const byTitleArtist = new Map();

    for (const mv of mvs) {
      const rel = String(mv.relative_path || "").replace(/\\/gu, "/").trim();
      byRelLower.set(rel.toLowerCase(), mv);
      const base = path.posix.basename(rel).toLowerCase();
      if (!byBaseLower.has(base)) {
        byBaseLower.set(base, mv);
      }
      const primaryKey = `${normalizeText(mv.title)}|${normalizeText(String(mv.display_artists || "").split("/")[0])}`;
      if (!byTitleArtist.has(primaryKey)) {
        byTitleArtist.set(primaryKey, mv);
      }
    }

    const diskFiles = walkVideoFiles(mediaRoot);
    console.log(`Found ${diskFiles.length} video file(s) in sandbox media root:`);

    for (const file of diskFiles) {
      let matched = byRelLower.get(file.relPosix.toLowerCase())
        || byBaseLower.get(file.fileName.toLowerCase());

      let matchType = matched ? "sqlite-exact" : "";
      if (!matched) {
        const parsed = parseFilenameFallback(file.fileName);
        const key = `${normalizeText(parsed.title)}|${normalizeText(parsed.artists[0])}`;
        matched = byTitleArtist.get(key);
        if (matched) {
          matchType = "sqlite-title-artist";
        } else {
          matchType = "filename-fallback";
          const isKtv = /\[KTV_/iu.test(file.fileName);
          const is4k = /_4K\]/iu.test(file.fileName);
          matched = {
            id: null,
            title: parsed.title,
            title_pinyin: "",
            display_artists: parsed.artists.join(" / "),
            album: null,
            release_year: null,
            release_date: null,
            decade: "Unknown",
            language: "Unknown",
            genre: null,
            is_chorus: parsed.artists.length > 1 ? 1 : 0,
            version_type: isKtv ? "KTV" : "Official",
            duration_sec: null,
            width: is4k ? 3840 : 1920,
            height: is4k ? 2160 : 1080,
            video_codec: "h264",
            audio_tracks_count: isKtv ? 2 : 1,
            vocal_track_idx: 0,
            accompaniment_track_idx: isKtv ? 1 : null,
            quality_score: 0,
            file_hash: null,
            play_count: 0,
            rating: 0,
            added_at: null
          };
        }
      }

      const mvArtists = matched.id
        ? (artistsByMvId.get(matched.id) || [])
        : parseFilenameFallback(file.fileName).artists
            .map((name) => artistByLowerName.get(normalizeText(name)))
            .filter(Boolean);

      const rec = buildSongRecord(matched, mvArtists, {
        filePath: file.fullPath,
        relPosix: file.relPosix,
        sizeBytes: file.sizeBytes,
        mtimeMs: file.mtimeMs,
        sourceRoot: mediaRoot
      });
      recordsToSync.push(rec);
      tallyArtists(rec.artistNames);
      console.log(
        `  - [${matchType}] ${rec.id} | ${rec.title} - ${rec.displayArtists} ` +
        `| tracks=${rec.audioTracksCount} | ${rec.resolutionLabel} | ${rec.fileName}`
      );
    }
  } else {
    for (const mv of mvs) {
      const relPosix = String(mv.relative_path || "").replace(/\\/gu, "/").replace(/^\/+/u, "");
      if (!relPosix) continue;
      const fullPath = path.posix.join(mediaRoot.replace(/\\/gu, "/"), relPosix);
      const mvArtists = artistsByMvId.get(mv.id) || [];
      const rec = buildSongRecord(mv, mvArtists, {
        filePath: fullPath,
        relPosix,
        sourceRoot: mediaRoot
      });
      recordsToSync.push(rec);
      tallyArtists(rec.artistNames);
    }
  }

  const pgClient = new Client({ connectionString: databaseUrl });
  await pgClient.connect();

  try {
    const startMs = Date.now();
    for (let i = 0; i < recordsToSync.length; i += opts.batchSize) {
      const chunk = recordsToSync.slice(i, i + opts.batchSize);
      await pgClient.query("BEGIN");
      try {
        for (const rec of chunk) {
          await upsertSongSingle(pgClient, rec, runId);
        }
        await pgClient.query("COMMIT");
      } catch (err) {
        await pgClient.query("ROLLBACK");
        throw err;
      }
      if (!opts.sandboxOnly && ((i + chunk.length) % 5000 === 0 || i + chunk.length === recordsToSync.length)) {
        const sec = ((Date.now() - startMs) / 1000).toFixed(1);
        console.log(`  Songs synced: ${i + chunk.length}/${recordsToSync.length} (${sec}s)`);
      }
    }

    if (!opts.sandboxOnly && opts.markMissing) {
      const res = await pgClient.query(
        `UPDATE ktv_songs SET missing_at = now(), updated_at = now()
         WHERE ssh_host = 'mv_library_sqlite' AND last_seen_run_id <> $1 AND missing_at IS NULL`,
        [runId]
      );
      console.log(`Marked ${res.rowCount} removed song(s) as missing.`);
    }

    await syncArtists(pgClient, artists, songCountByArtistName);
    const totalSec = ((Date.now() - startMs) / 1000).toFixed(1);
    console.log(`\n[DONE] Synced ${recordsToSync.length} song(s) and ${songCountByArtistName.size} active artist(s) in ${totalSec}s.`);
  } finally {
    await pgClient.end();
  }
}

main().catch((err) => {
  console.error("[SYNC FAILED]", err);
  process.exit(1);
});
