import type { RoomSnapshot } from "@home-ktv/player-contracts";
import type { CSSProperties } from "react";
import { useRef } from "react";
import { PairingQr } from "../components/PairingQr.js";
import { PlaybackStatusBanner } from "../components/PlaybackStatusBanner.js";
import { formatPlaybackClock, type TvDisplayState } from "./tv-display-model.js";
import { tvTheme } from "../theme.js";

export interface PlayingScreenProps {
  displayState: TvDisplayState;
  snapshot: RoomSnapshot;
  playbackPositionMs: number;
  durationMs: number | null;
  onFirstPlayPromptClick?: () => void;
  showStateLabel?: boolean;
}

export function PlayingScreen({
  displayState,
  snapshot,
  playbackPositionMs,
  durationMs,
  onFirstPlayPromptClick,
  showStateLabel = true
}: PlayingScreenProps) {
  const target = snapshot.currentTarget;
  const modeLabel = modeLabelFor(target?.vocalMode ?? "unknown");
  const clock = formatPlaybackClock(playbackPositionMs, durationMs);
  const audioTrackLabel = audioTrackLabelFor(target?.selectedTrackRef ?? null);
  const requester = requesterDisplay(
    target?.currentQueueEntryPreview.requestedByName ?? target?.currentQueueEntryPreview.requestedByUserPhone ?? null
  );
  const nextPreview = target?.nextQueueEntryPreview ?? null;
  const nextRequester = requesterDisplay(
    nextPreview?.requestedByName ?? nextPreview?.requestedByUserPhone ?? null
  );
  const pointerActivatedPromptRef = useRef(false);

  const activateFirstPlayPrompt = () => {
    onFirstPlayPromptClick?.();
  };

  return (
    <section style={styles.screen}>
      <div style={styles.topRail}>
        <div style={styles.statusSlot}>
          <PlaybackStatusBanner notice={snapshot.notice} />
        </div>
        <div style={styles.topRightGroup}>
          {target ? (
            <div aria-label="当前与下一首" style={styles.nowPlayingOsd}>
              <span style={styles.osdCurrentLine}>
                {`正在唱 · ${target.currentQueueEntryPreview.songTitle}${target.currentQueueEntryPreview.artistName?.trim() ? ` - ${target.currentQueueEntryPreview.artistName.trim()}` : ""}${requester ? ` · 点歌：${requester.name}` : ""}`}
              </span>
              <span style={styles.osdNextLine}>
                {nextPreview
                  ? `下一首 · ${nextPreview.songTitle}${nextPreview.artistName?.trim() ? ` - ${nextPreview.artistName.trim()}` : ""}${nextRequester ? ` · 点歌：${nextRequester.name}` : ""}`
                  : "下一首 · 暂无排队"}
              </span>
            </div>
          ) : null}
          <PairingQr pairing={snapshot.pairing} variant="corner" />
        </div>
      </div>
      <footer aria-label="播放状态" style={styles.footer}>
        {requester ? (
          <span aria-label={`点歌人 ${requester.name}`} style={styles.requesterLine}>
            <span style={styles.requesterAvatar} aria-hidden="true">{requester.initial}</span>
            <span style={styles.requesterLabel}>点歌人</span>
            <span style={styles.requesterName}>{requester.name}</span>
          </span>
        ) : null}
        <span style={styles.timeValue}>{clock}</span>
        <span style={styles.metaLine}>
          <span style={{ ...styles.modePill, ...modeAccent(target?.vocalMode ?? "unknown") }}>{modeLabel}</span>
          <span style={styles.audioTrackText}>{audioTrackLabel}</span>
          {showStateLabel ? <span style={{ ...styles.stateText, ...stateAccent(displayState.tone) }}>{displayState.stateLabel}</span> : null}
        </span>
      </footer>
      {displayState.firstPlayPrompt.visible ? (
        <button
          aria-label="点击电视开始播放"
          onClick={() => {
            if (pointerActivatedPromptRef.current) {
              pointerActivatedPromptRef.current = false;
              return;
            }
            activateFirstPlayPrompt();
          }}
          onPointerDown={(event) => {
            event.stopPropagation();
            pointerActivatedPromptRef.current = true;
            activateFirstPlayPrompt();
          }}
          style={styles.firstPlayPrompt}
          type="button"
        >
          <span style={styles.promptHeading}>
            {displayState.firstPlayPrompt.heading}
          </span>
          <span style={styles.promptBody}>{displayState.firstPlayPrompt.body}</span>
        </button>
      ) : null}
    </section>
  );
}

function modeLabelFor(vocalMode: string): string {
  if (vocalMode === "original") {
    return "原唱";
  }

  if (vocalMode === "instrumental") {
    return "伴唱";
  }

  if (vocalMode === "dual") {
    return "双轨";
  }

  return "未识别";
}

function audioTrackLabelFor(trackRef: NonNullable<RoomSnapshot["currentTarget"]>["selectedTrackRef"] | null): string {
  if (!trackRef) {
    return "音轨待确认";
  }

  const displayIndex = Number.isFinite(trackRef.index) ? trackRef.index + 1 : null;
  if (displayIndex !== null) {
    return `音轨 ${displayIndex}`;
  }

  return "音轨待确认";
}

function requesterDisplay(name: string | null): { name: string; initial: string } | null {
  const normalized = name?.trim();
  if (!normalized) {
    return null;
  }
  return {
    name: normalized,
    initial: normalized.slice(0, 1).toUpperCase()
  };
}

function modeAccent(vocalMode: string): CSSProperties {
  if (vocalMode === "original") {
    return {
      color: tvTheme.colors.success
    };
  }

  if (vocalMode === "instrumental") {
    return {
      color: tvTheme.colors.accent
    };
  }

  return {
    color: tvTheme.colors.text
  };
}

function stateAccent(tone: TvDisplayState["tone"]): CSSProperties {
  if (tone === "danger") {
    return {
      color: tvTheme.colors.danger
    };
  }

  if (tone === "warning") {
    return {
      color: tvTheme.colors.warning
    };
  }

  if (tone === "ready") {
    return {
      color: tvTheme.colors.success
    };
  }

  return {
    color: tvTheme.colors.text
  };
}

const styles = {
  screen: {
    minHeight: "100vh",
    position: "relative"
  },
  topRail: {
    alignItems: "start",
    display: "flex",
    gap: 24,
    justifyContent: "space-between",
    left: 24,
    minWidth: 0,
    position: "absolute",
    right: 24,
    top: 24,
    zIndex: 3
  },
  statusSlot: {
    minWidth: 0
  },
  topRightGroup: {
    alignItems: "flex-start",
    display: "flex",
    gap: 12,
    marginLeft: "auto",
    minWidth: 0
  },
  nowPlayingOsd: {
    backdropFilter: "blur(16px)",
    background: "rgba(10, 15, 28, 0.68)",
    border: `1px solid ${tvTheme.colors.border}`,
    borderRadius: 10,
    boxShadow: "0 16px 48px rgba(0, 0, 0, 0.3)",
    display: "grid",
    gap: 5,
    maxWidth: 540,
    minWidth: 0,
    padding: "11px 16px"
  },
  osdCurrentLine: {
    color: tvTheme.colors.text,
    display: "block",
    fontSize: 17,
    fontWeight: 850,
    lineHeight: 1.25,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap"
  },
  osdNextLine: {
    color: tvTheme.colors.textMuted,
    display: "block",
    fontSize: 14,
    fontWeight: 750,
    lineHeight: 1.25,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap"
  },
  footer: {
    backdropFilter: "blur(16px)",
    background: "rgba(0, 0, 0, 0.5)",
    border: `1px solid ${tvTheme.colors.border}`,
    borderRadius: tvTheme.radii.panel,
    bottom: 14,
    boxSizing: "border-box",
    boxShadow: "0 18px 64px rgba(0, 0, 0, 0.32)",
    color: tvTheme.colors.text,
    display: "grid",
    gap: 6,
    justifyItems: "start",
    left: 14,
    maxWidth: "min(760px, calc(100vw - 28px))",
    minWidth: 0,
    padding: "10px 14px 11px",
    position: "absolute",
    width: "max-content",
    zIndex: 3
  },
  requesterLine: {
    alignItems: "center",
    display: "flex",
    gap: 6,
    width: "100%",
    minWidth: 0
  },
  requesterAvatar: {
    alignItems: "center",
    background: "linear-gradient(135deg, rgba(34, 211, 238, 0.95), rgba(37, 245, 139, 0.9))",
    border: "1px solid rgba(255, 255, 255, 0.36)",
    borderRadius: 999,
    color: "#03120B",
    display: "inline-flex",
    flex: "0 0 auto",
    fontSize: 14,
    fontWeight: 900,
    height: 24,
    justifyContent: "center",
    lineHeight: 1,
    width: 24
  },
  requesterLabel: {
    color: tvTheme.colors.textMuted,
    flex: "0 0 auto",
    fontSize: 14,
    fontWeight: 800
  },
  requesterName: {
    color: tvTheme.colors.text,
    display: "block",
    fontSize: 14,
    fontWeight: 900,
    maxWidth: "5.5em",
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap"
  },
  timeValue: {
    color: tvTheme.colors.text,
    display: "block",
    fontSize: 26,
    fontWeight: 950,
    lineHeight: 1,
    whiteSpace: "nowrap"
  },
  metaLine: {
    alignItems: "center",
    color: tvTheme.colors.textMuted,
    display: "flex",
    flexWrap: "wrap",
    fontSize: 15,
    fontWeight: 760,
    gap: 8,
    lineHeight: 1.2,
    maxWidth: "100%",
    minWidth: 0,
    overflowWrap: "anywhere",
    width: "100%"
  },
  modePill: {
    fontWeight: 900
  },
  audioTrackText: {
    color: tvTheme.colors.textMuted,
    minWidth: 0
  },
  stateText: {
    fontWeight: 850
  },
  firstPlayPrompt: {
    appearance: "none",
    backdropFilter: "blur(18px)",
    background: tvTheme.colors.surface,
    border: "1px solid rgba(251, 191, 36, 0.46)",
    borderRadius: tvTheme.radii.panel,
    boxShadow: "0 24px 80px rgba(0, 0, 0, 0.42)",
    color: tvTheme.colors.text,
    cursor: "pointer",
    display: "grid",
    fontFamily: tvTheme.fonts.body,
    gap: 18,
    left: "50%",
    maxWidth: 940,
    padding: "30px 40px",
    position: "absolute",
    placeItems: "center",
    textAlign: "center",
    top: "50%",
    transform: "translate(-50%, -50%)",
    width: "min(940px, calc(100vw - 160px))"
  },
  promptHeading: {
    color: tvTheme.colors.warning,
    display: "block",
    fontFamily: tvTheme.fonts.heading,
    fontSize: 44,
    fontWeight: 950,
    letterSpacing: 0,
    lineHeight: 1.08,
    margin: 0,
    overflowWrap: "anywhere",
    width: "100%"
  },
  promptBody: {
    color: tvTheme.colors.text,
    display: "block",
    fontSize: 26,
    fontWeight: 800,
    lineHeight: 1.28,
    margin: 0,
    maxWidth: 820,
    overflowWrap: "anywhere",
    width: "100%"
  }
} satisfies Record<string, CSSProperties>;
