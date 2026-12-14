import type { PlaybackPosition, SkipSegment } from '@afterframe/shared/playback';
import type { SubtitleCue } from '@afterframe/shared/subtitles';
import type { RefObject } from 'react';
import type { EpisodePosition } from '../catalog';
import type { VideoWithAudioTracks } from './types';
import { usesTvInput } from '../tv-input';

export interface KeyboardShortcutContext {
  singleKeyEnabled: boolean;
  externalControls?: boolean;
  partyLocked?: boolean;
  activeSegment: SkipSegment | undefined;
  activeCues: { url: string; cues: SubtitleCue[] } | null;
  nativeCaptionsOn: boolean;
  mediaEmbed: boolean;
  hasNativeCaptions: boolean;
  preferredSubtitleLang: string;
  hasEpisodesDrawer?: boolean;
  positionRef: RefObject<PlaybackPosition>;
  endedRef: RefObject<boolean>;
  mutedRef: RefObject<boolean>;
  volumeRef: RefObject<number>;
  lastVolumeRef: RefObject<number>;
  adjacentRef: RefObject<{ previous?: EpisodePosition & { key?: string }; next?: EpisodePosition & { key?: string }; ready: boolean }>;
  onNavigateEpisodeRef: RefObject<(target: EpisodePosition & { key?: string }) => void>;
  subDownloadRef: RefObject<AbortController | null>;
  videoRef: RefObject<VideoWithAudioTracks | null>;
  sendCommand: (command: string, ...args: unknown[]) => void;
  jumpPlayback: (delta: number) => void;
  updateAudio: (nextVol: number, nextMuted: boolean) => void;
  showFeedback: (label: string) => void;
  skipSegment: (segment: SkipSegment) => void;
  toggleFullscreen: () => void;
  onToggleTheatre?: () => void;
  onToggleEpisodes?: () => void;
  setActiveCues: (cues: { url: string; cues: SubtitleCue[] } | null) => void;
  setNativeCaptionsOn: (on: boolean) => void;
  loadEmbedSubtitles: (autoSelectLang?: string) => Promise<void>;
  nudgeSubtitleOffset?: (delta: number) => void;
}

export function isShortcutBlocked(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return true;
  if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return true;
  if (usesTvInput() && /^(Arrow|Enter|Backspace|BrowserBack|GoBack)/.test(event.key)) return true;
  return event.target instanceof HTMLElement
    && Boolean(event.target.closest('button, a, input, textarea, select, summary, iframe, [contenteditable]'));
}

function handleSpaceShortcut(event: KeyboardEvent, ctx: KeyboardShortcutContext) {
  event.preventDefault();
  if (ctx.partyLocked) {
    ctx.showFeedback('Host-only controls');
    return;
  }
  const playing = !(ctx.positionRef.current.paused || ctx.endedRef.current);
  ctx.sendCommand(playing ? 'pause' : 'play');
  ctx.showFeedback(playing ? 'Paused' : 'Playing');
}

function handleSeekArrowShortcut(event: KeyboardEvent, key: string, ctx: KeyboardShortcutContext) {
  event.preventDefault();
  if (ctx.partyLocked) {
    ctx.showFeedback('Host-only controls');
    return;
  }
  const delta = key === 'arrowleft' ? -10 : 10;
  ctx.jumpPlayback(delta);
  ctx.showFeedback(delta < 0 ? '−10s' : '+10s');
}

function handleVolumeArrowShortcut(event: KeyboardEvent, key: string, ctx: KeyboardShortcutContext) {
  event.preventDefault();
  const delta = key === 'arrowup' ? 0.1 : -0.1;
  const base = ctx.mutedRef.current ? 0 : ctx.volumeRef.current;
  const nextVol = Math.max(0, Math.min(1, Math.round((base + delta) * 20) / 20));
  ctx.updateAudio(nextVol, nextVol === 0);
  ctx.showFeedback(nextVol === 0 ? 'Muted' : `Volume ${Math.round(nextVol * 100)}%`);
}

function handleShiftEpisodeShortcut(event: KeyboardEvent, key: string, ctx: KeyboardShortcutContext): boolean {
  if (!event.shiftKey) return false;
  if (key === 'n' && ctx.adjacentRef.current.next) {
    event.preventDefault();
    if (ctx.partyLocked) {
      ctx.showFeedback('Host-only controls');
      return true;
    }
    ctx.onNavigateEpisodeRef.current(ctx.adjacentRef.current.next);
    return true;
  }
  if (key === 'p' && ctx.adjacentRef.current.previous) {
    event.preventDefault();
    if (ctx.partyLocked) {
      ctx.showFeedback('Host-only controls');
      return true;
    }
    ctx.onNavigateEpisodeRef.current(ctx.adjacentRef.current.previous);
    return true;
  }
  return false;
}

export function handleCoreShortcutKey(event: KeyboardEvent, key: string, ctx: KeyboardShortcutContext): boolean {
  if (ctx.positionRef.current.duration <= 0) return handleShiftEpisodeShortcut(event, key, ctx);
  if (key === ' ') {
    handleSpaceShortcut(event, ctx);
    return true;
  }
  if (key === 'arrowleft' || key === 'arrowright') {
    handleSeekArrowShortcut(event, key, ctx);
    return true;
  }
  if (key === 'arrowup' || key === 'arrowdown') {
    handleVolumeArrowShortcut(event, key, ctx);
    return true;
  }
  return handleShiftEpisodeShortcut(event, key, ctx);
}

function toggleCaptionShortcut(ctx: KeyboardShortcutContext) {
  if (ctx.activeCues || ctx.nativeCaptionsOn) {
    ctx.subDownloadRef.current?.abort();
    ctx.setActiveCues(null);
    ctx.setNativeCaptionsOn(false);
    if (ctx.videoRef.current?.textTracks[0]) ctx.videoRef.current.textTracks[0].mode = 'disabled';
    ctx.showFeedback('Subtitles off');
    return;
  }
  if (!ctx.mediaEmbed && ctx.videoRef.current?.textTracks[0]) {
    ctx.videoRef.current.textTracks[0].mode = 'showing';
    ctx.setNativeCaptionsOn(true);
    ctx.showFeedback('Subtitles on');
    return;
  }
  void ctx.loadEmbedSubtitles(ctx.preferredSubtitleLang || 'English');
  ctx.showFeedback('Subtitles on');
}

function handleSingleKeyToggle(event: KeyboardEvent, key: string, ctx: KeyboardShortcutContext): boolean {
  if (key === 's' && ctx.activeSegment) {
    event.preventDefault();
    if (ctx.partyLocked) {
      ctx.showFeedback('Host-only controls');
      return true;
    }
    ctx.skipSegment(ctx.activeSegment);
    return true;
  }
  if (key === 'f') {
    event.preventDefault();
    ctx.toggleFullscreen();
    return true;
  }
  if (key === 't' && ctx.onToggleTheatre && !document.fullscreenElement) {
    event.preventDefault();
    ctx.onToggleTheatre();
    return true;
  }
  if (key === 'e' && ctx.hasEpisodesDrawer && ctx.onToggleEpisodes) {
    event.preventDefault();
    ctx.onToggleEpisodes();
    return true;
  }
  return false;
}

export function handleSingleKeyShortcut(event: KeyboardEvent, key: string, ctx: KeyboardShortcutContext) {
  if (handleSingleKeyToggle(event, key, ctx)) return;
  if (key === 'm') {
    event.preventDefault();
    const nextMuted = !(ctx.mutedRef.current || ctx.volumeRef.current === 0);
    const nextVol = nextMuted ? ctx.volumeRef.current : (ctx.volumeRef.current || ctx.lastVolumeRef.current);
    ctx.updateAudio(nextVol, nextMuted);
    ctx.showFeedback(nextMuted ? 'Muted' : `Volume ${Math.round(nextVol * 100)}%`);
    return;
  }
  if (key === 'c' && !ctx.externalControls && (ctx.mediaEmbed || ctx.hasNativeCaptions)) {
    event.preventDefault();
    toggleCaptionShortcut(ctx);
    return;
  }
  if ((key === 'g' || key === 'h') && !ctx.externalControls && (ctx.activeCues || ctx.nativeCaptionsOn) && ctx.nudgeSubtitleOffset) {
    event.preventDefault();
    const step = event.shiftKey ? 5 : 0.5;
    ctx.nudgeSubtitleOffset(key === 'g' ? -step : step);
    return;
  }
  if (ctx.positionRef.current.duration <= 0) return;
  if (key === 'j' || key === 'l') {
    event.preventDefault();
    if (ctx.partyLocked) {
      ctx.showFeedback('Host-only controls');
      return;
    }
    const delta = key === 'j' ? -10 : 10;
    ctx.jumpPlayback(delta);
    ctx.showFeedback(delta < 0 ? '−10s' : '+10s');
    return;
  }
  if (/^\d$/.test(key)) {
    event.preventDefault();
    if (ctx.partyLocked) {
      ctx.showFeedback('Host-only controls');
      return;
    }
    const target = (Number(key) / 10) * ctx.positionRef.current.duration;
    ctx.sendCommand('seek', target);
    ctx.showFeedback(`${Number(key) * 10}%`);
  }
}
