import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  deleteAdminSong,
  fetchIngestPreview,
  fetchIngestStatus,
  searchAdminOpsSongs,
  startNewSongsIngest,
  swapSongTrackInDb,
  type AdminOpsSongItem,
  type IngestPendingPreviewResponse,
  type IngestStatusResponse
} from "../api/client.js";

export function AdminOpsView() {
  const [query, setQuery] = useState("");
  const [currentSong, setCurrentSong] = useState<AdminOpsSongItem | null>(null);
  const [songs, setSongs] = useState<AdminOpsSongItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [swappingSongId, setSwappingSongId] = useState<string | null>(null);
  const [deletingSongId, setDeletingSongId] = useState<string | null>(null);
  const [confirmDeleteSong, setConfirmDeleteSong] = useState<AdminOpsSongItem | null>(null);
  const [opsMessage, setOpsMessage] = useState<string | null>(null);
  const [opsError, setOpsError] = useState<string | null>(null);

  const [ingestStatus, setIngestStatus] = useState<IngestStatusResponse | null>(null);
  const [pendingPreview, setPendingPreview] = useState<IngestPendingPreviewResponse | null>(null);
  const [startingIngest, setStartingIngest] = useState(false);

  const loadSongOps = useCallback(async (searchText: string) => {
    setSearching(true);
    setOpsError(null);
    try {
      const res = await searchAdminOpsSongs(searchText, 30);
      setCurrentSong(res.currentPlaying);
      setSongs(res.songs);
    } catch (err) {
      setOpsError(err instanceof Error ? err.message : "加载歌曲失败");
    } finally {
      setSearching(false);
    }
  }, []);

  const loadIngestAll = useCallback(async () => {
    try {
      const [statusRes, previewRes] = await Promise.all([
        fetchIngestStatus(),
        fetchIngestPreview()
      ]);
      setIngestStatus(statusRes);
      setPendingPreview(previewRes);
    } catch (err) {
      setOpsError(err instanceof Error ? err.message : "加载入库状态失败");
    }
  }, []);

  useEffect(() => {
    void loadSongOps("");
    void loadIngestAll();
  }, [loadSongOps, loadIngestAll]);

  const isIngestRunning = ingestStatus?.activeJob?.status === "running";

  useEffect(() => {
    if (!isIngestRunning) {
      return;
    }
    const timer = setInterval(() => {
      void fetchIngestStatus()
        .then((status) => {
          setIngestStatus(status);
          if (!status.activeJob) {
            void fetchIngestPreview().then(setPendingPreview).catch(() => {});
            void loadSongOps(query);
          }
        })
        .catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [isIngestRunning, loadSongOps, query]);

  const handleSearchSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void loadSongOps(query);
  };

  const handleSwapTrack = async (song: AdminOpsSongItem) => {
    if (swappingSongId || deletingSongId) return;
    setSwappingSongId(song.id);
    setOpsError(null);
    setOpsMessage(null);
    try {
      const res = await swapSongTrackInDb(song.id);
      setOpsMessage(
        `已互换《${res.title}》原/伴唱标记：原唱=轨${res.vocalTrackIdx + 1}，伴唱=轨${res.accompanimentTrackIdx + 1}${res.reloadedActivePlayback ? "（已通知电视立即切轨）" : ""}`
      );
      await loadSongOps(query);
    } catch (err) {
      setOpsError(err instanceof Error ? err.message : "互换音轨失败");
    } finally {
      setSwappingSongId(null);
    }
  };

  const handleConfirmDelete = async () => {
    const target = confirmDeleteSong;
    if (!target || deletingSongId) return;
    setDeletingSongId(target.id);
    setOpsError(null);
    setOpsMessage(null);
    try {
      const res = await deleteAdminSong(target.id);
      const parts: string[] = [`已删除《${res.title}》并清除数据库记录`];
      if (res.movedTo) {
        parts.push(`文件已移至：${res.movedTo}`);
      }
      if (res.skippedActivePlayback) {
        parts.push("已自动切歌");
      }
      if (res.removedArtistDir) {
        parts.push(`已删除空歌手目录：${res.removedArtistDir}`);
      }
      if (res.removedArtists && res.removedArtists.length > 0) {
        parts.push(`已清除歌手记录：${res.removedArtists.join(", ")}`);
      }
      setOpsMessage(parts.join("；"));
      setConfirmDeleteSong(null);
      await loadSongOps(query);
    } catch (err) {
      setOpsError(err instanceof Error ? err.message : "删除歌曲失败");
      setConfirmDeleteSong(null);
    } finally {
      setDeletingSongId(null);
    }
  };

  const handleStartIngest = async (dryRun: boolean) => {
    if (startingIngest || isIngestRunning) return;
    setStartingIngest(true);
    setOpsError(null);
    setOpsMessage(null);
    try {
      const res = await startNewSongsIngest(dryRun);
      setOpsMessage(dryRun ? "已启动新歌预演扫描 (Dry-Run)" : "已启动 new_songs 一键整理入库");
      setIngestStatus((prev) => (prev ? { ...prev, activeJob: res.job } : prev));
      await loadIngestAll();
    } catch (err) {
      setOpsError(err instanceof Error ? err.message : "启动新歌入库失败");
    } finally {
      setStartingIngest(false);
    }
  };

  const displayJob = ingestStatus?.activeJob ?? ingestStatus?.lastJob ?? null;

  return (
    <main className="admin-shell">
      <header className="admin-header">
        <div className="admin-title">
          <span className="admin-eyebrow">Track &amp; Ingest Ops</span>
          <h1>曲库入库与音轨快切</h1>
          <p>一键互换当前播放或搜索歌曲的原唱/伴唱音轨标记（仅改数据库）、安全移出删除歌曲，或将 new_songs 目录的新歌自动 AI 识别整理入库。</p>
        </div>
        <div className="admin-header-beam" aria-hidden="true">
          <span />
        </div>
        <div className="admin-header-actions">
          <button
            className="secondary-button"
            type="button"
            onClick={() => {
              void loadSongOps(query);
              void loadIngestAll();
            }}
          >
            刷新状态
          </button>
        </div>
      </header>

      {opsMessage ? <p className="ops-banner ops-banner--ok">{opsMessage}</p> : null}
      {opsError ? <p className="ops-banner ops-banner--err">{opsError}</p> : null}

      {/* Section 1: Current Playing Song Track Swap & Delete */}
      <section className="ops-panel" aria-label="当前播放音轨互换">
        <div className="ops-panel__head">
          <div>
            <h2>当前正在播放</h2>
            <p className="ops-muted">发现正在唱的歌原唱/伴唱反了？点一下立即互换数据库音轨标记并通知电视刷新；也可以直接安全移除歌曲。</p>
          </div>
        </div>
        {currentSong ? (
          <SongTrackCard
            song={currentSong}
            swapping={swappingSongId === currentSong.id}
            deleting={deletingSongId === currentSong.id}
            highlight
            onSwap={() => void handleSwapTrack(currentSong)}
            onRequestDelete={() => setConfirmDeleteSong(currentSong)}
          />
        ) : (
          <p className="ops-muted">客厅当前没有正在播放的歌曲。</p>
        )}
      </section>

      {/* Section 2: Search Song & Swap Track / Delete */}
      <section className="ops-panel" aria-label="搜歌快速互换音轨">
        <div className="ops-panel__head">
          <div>
            <h2>查找歌曲 · 快速互换原/伴唱与删除</h2>
            <p className="ops-muted">支持歌名、歌手、简拼或文件名搜索；互换音轨仅改数据库标记，删除会将文件移入已删除文件夹并清理数据库。</p>
          </div>
          <form className="ops-search-form" onSubmit={handleSearchSubmit}>
            <input
              type="text"
              value={query}
              placeholder="输入歌名 / 歌手 / 简拼（如 邓紫棋、qlzw）"
              onChange={(event) => setQuery(event.target.value)}
            />
            <button className="primary-button" type="submit" disabled={searching}>
              {searching ? "搜索中…" : "搜索"}
            </button>
          </form>
        </div>

        <div className="ops-song-list">
          {songs.length > 0 ? (
            songs.map((song) => (
              <SongTrackCard
                key={song.id}
                song={song}
                swapping={swappingSongId === song.id}
                deleting={deletingSongId === song.id}
                highlight={song.isCurrentlyPlaying}
                onSwap={() => void handleSwapTrack(song)}
                onRequestDelete={() => setConfirmDeleteSong(song)}
              />
            ))
          ) : (
            <p className="ops-muted">{searching ? "正在查询曲库…" : "未找到匹配的歌曲"}</p>
          )}
        </div>
      </section>

      {/* Section 3: new_songs One-Click AI Ingest */}
      <section className="ops-panel" aria-label="新歌自动整理入库">
        <div className="ops-panel__head">
          <div>
            <h2>new_songs 一键整理入库</h2>
            <p className="ops-muted">
              目录：<code>{ingestStatus?.newSongsDir || "未配置"}</code>
              {" · "}
              Gemini：{ingestStatus?.geminiConfigured ? ingestStatus.geminiModels.join(", ") : "未配置"}
              {" · "}
              ACRCloud：{ingestStatus?.acrcloudConfigured ? `已用 ${ingestStatus.acrcloudUsed} / ${ingestStatus.acrcloudLimit}` : "未配置"}
              {" · "}
              识曲顺序：{ingestStatus?.audioRecognitionOrder?.length ? ingestStatus.audioRecognitionOrder.join(" → ") : "gemini → acrcloud"}
            </p>
          </div>
          <div className="ops-btn-group">
            <button
              className="secondary-button"
              type="button"
              disabled={startingIngest || isIngestRunning || !ingestStatus?.configured}
              onClick={() => void handleStartIngest(true)}
            >
              预演扫描 (Dry-Run)
            </button>
            <button
              className="primary-button"
              type="button"
              disabled={startingIngest || isIngestRunning || !ingestStatus?.configured}
              onClick={() => void handleStartIngest(false)}
            >
              {isIngestRunning ? "正在整理入库…" : "一键更新入库"}
            </button>
          </div>
        </div>

        <div className="ops-pending-box">
          <div className="ops-pending-box__title">
            <strong>待整理新歌队列（{pendingPreview?.files.length ?? 0} 个文件）</strong>
            {pendingPreview && !pendingPreview.exists ? (
              <span className="ops-chip ops-chip--warn">目录尚未创建，点击更新时自动创建</span>
            ) : null}
          </div>
          {pendingPreview && pendingPreview.files.length > 0 ? (
            <ul className="ops-pending-list">
              {pendingPreview.files.slice(0, 20).map((f) => (
                <li key={f.relativePath}>
                  <span>{f.relativePath}</span>
                  <small>{(f.sizeBytes / 1024 / 1024).toFixed(1)} MB</small>
                </li>
              ))}
              {pendingPreview.files.length > 20 ? (
                <li className="ops-muted">… 其余 {pendingPreview.files.length - 20} 个文件省略</li>
              ) : null}
            </ul>
          ) : (
            <p className="ops-muted">当前 new_songs 目录为空。通过 SMB 拷入新 MV 后点击「一键更新入库」即可自动识别重命名并写入曲库。</p>
          )}
        </div>

        {displayJob ? (
          <div className="ops-job-card">
            <div className="ops-job-card__header">
              <strong>
                任务 {displayJob.id} ({displayJob.dryRun ? "预演" : "正式"}) ·{" "}
                {displayJob.status === "running"
                  ? `处理中 ${displayJob.processedFiles}/${displayJob.totalFiles}`
                  : displayJob.status === "completed"
                    ? "已完成"
                    : "失败"}
              </strong>
              <span className="ops-muted">
                入库 {displayJob.counts.imported} · 洗版 {displayJob.counts.upgraded} · 重复 {displayJob.counts.duplicateSkipped} · 待复核 {displayJob.counts.needsReview} · 失败 {displayJob.counts.failed}
              </span>
            </div>

            {displayJob.currentFile ? (
              <p className="ops-muted">正在处理：{displayJob.currentFile}</p>
            ) : null}

            {displayJob.items.length > 0 ? (
              <div className="ops-item-table-wrap">
                <table className="ops-item-table">
                  <thead>
                    <tr>
                      <th>源文件</th>
                      <th>结果</th>
                      <th>识别方式</th>
                      <th>目标路径 / 说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayJob.items.map((item, idx) => (
                      <tr key={`${item.sourceRelativePath}-${idx}`}>
                        <td>{item.sourceRelativePath}</td>
                        <td>
                          <span className={`ops-chip ops-chip--${outcomeTone(item.outcome)}`}>
                            {outcomeLabel(item.outcome)}
                          </span>
                        </td>
                        <td>{methodLabel(item.method)}</td>
                        <td>{item.targetRelativePath ?? item.detail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}

            {displayJob.logs.length > 0 ? (
              <pre className="ops-log-box">{displayJob.logs.join("\n")}</pre>
            ) : null}
          </div>
        ) : null}
      </section>

      {confirmDeleteSong ? (
        <div
          className="ops-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-song-modal-title"
          onClick={() => {
            if (!deletingSongId) setConfirmDeleteSong(null);
          }}
        >
          <section
            className="ops-modal-card"
            onClick={(event) => event.stopPropagation()}
          >
            <h3 id="delete-song-modal-title">确认删除歌曲？</h3>
            <p className="ops-modal-song">
              <strong>{confirmDeleteSong.title}</strong>
              <span> - {confirmDeleteSong.displayArtists}</span>
            </p>
            <p className="ops-muted ops-song-card__meta">
              <code>{confirmDeleteSong.relativePath}</code>
            </p>
            <ul className="ops-modal-notes">
              <li>视频文件不会永久销毁，而是移动到已删除文件夹（<code>RECYCLE_BIN_DIR</code> 或 <code>_Deleted_RecycleBin</code>）。</li>
              <li>数据库中的该歌曲记录会被彻底清除。</li>
              <li>如果这是该歌手文件夹中的最后一首歌，会同时删除空歌手文件夹并从数据库清除该歌手记录。</li>
              {confirmDeleteSong.isCurrentlyPlaying ? (
                <li className="ops-modal-warn">该歌曲当前正在播放中，确认后将自动切到下一首。</li>
              ) : null}
            </ul>
            <div className="ops-modal-actions">
              <button
                className="secondary-button"
                type="button"
                disabled={Boolean(deletingSongId)}
                onClick={() => setConfirmDeleteSong(null)}
              >
                取消
              </button>
              <button
                className="danger-button"
                type="button"
                disabled={Boolean(deletingSongId)}
                onClick={() => void handleConfirmDelete()}
              >
                {deletingSongId === confirmDeleteSong.id ? "删除中…" : "确认删除"}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </main>
  );
}

function SongTrackCard({
  song,
  swapping,
  deleting,
  highlight,
  onSwap,
  onRequestDelete
}: {
  song: AdminOpsSongItem;
  swapping: boolean;
  deleting: boolean;
  highlight?: boolean;
  onSwap(): void;
  onRequestDelete(): void;
}) {
  const isDual = song.audioTracksCount >= 2;
  const vocalOneBased = song.vocalTrackIdx + 1;
  const accOneBased = (song.accompanimentTrackIdx ?? (song.vocalTrackIdx === 0 ? 1 : 0)) + 1;
  const busy = swapping || deleting;

  return (
    <article className={`ops-song-card${highlight ? " ops-song-card--active" : ""}`}>
      <div className="ops-song-card__info">
        <div className="ops-song-card__title">
          <strong>{song.title}</strong>
          <span>{song.displayArtists}</span>
          {song.isCurrentlyPlaying ? <span className="ops-chip ops-chip--ok">播放中</span> : null}
          <span className="ops-chip">{song.resolutionLabel}</span>
          <span className="ops-chip">{isDual ? `双音轨 (${song.audioTracksCount})` : "单音轨"}</span>
          {song.releaseYear ? <span className="ops-chip">{song.releaseYear}</span> : null}
        </div>
        <p className="ops-muted ops-song-card__meta">
          {isDual
            ? `当前标记：原唱 = 轨${vocalOneBased} / 伴唱 = 轨${accOneBased}`
            : "单音轨 MV（无独立伴唱轨）"}
          {" · "}
          <code>{song.relativePath}</code>
        </p>
      </div>
      <div className="ops-song-card__actions">
        <button
          className="primary-button"
          type="button"
          disabled={!isDual || busy}
          title={isDual ? "仅交换数据库中原唱与伴唱音轨索引标记" : "单音轨歌曲不支持互换"}
          onClick={onSwap}
        >
          {swapping ? "切换中…" : "互换原/伴唱音轨"}
        </button>
        <button
          className="danger-button"
          type="button"
          disabled={busy}
          title="移至已删除文件夹并从数据库清除记录"
          onClick={onRequestDelete}
        >
          {deleting ? "删除中…" : "删除"}
        </button>
      </div>
    </article>
  );
}

function outcomeLabel(outcome: string): string {
  switch (outcome) {
    case "imported": return "新歌入库";
    case "upgraded": return "画质洗版";
    case "duplicate_skipped": return "重复跳过";
    case "needs_review": return "待人工复核";
    case "copying_skipped": return "写入中跳过";
    default: return "失败";
  }
}

function outcomeTone(outcome: string): string {
  if (outcome === "imported" || outcome === "upgraded") return "ok";
  if (outcome === "duplicate_skipped" || outcome === "needs_review" || outcome === "copying_skipped") return "warn";
  return "err";
}

function methodLabel(method: string): string {
  switch (method) {
    case "hash_duplicate": return "Hash 查重";
    case "filename_gemini": return "文件名 + Gemini";
    case "audio_gemini": return "Gemini 听歌识曲";
    case "audio_acrcloud": return "ACRCloud 声纹";
    case "filename_fallback": return "文件名规则";
    default: return "未识别";
  }
}
