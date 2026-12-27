import type { PlaybackPosition, SkipSegment } from '@afterframe/shared/playback';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { imagePath, type EpisodePosition, type Title } from '../catalog';
import { Artwork, Icon } from '../components';
import { PlayerGlyph } from './PlayerGlyph';
import { formatClock } from './route';
import {
  animePlayers,
  segmentNames,
  type ActiveMedia, type AnimeProvider, type EmnexStreamData, type VideoWithAudioTracks,
} from './types';

function formatStageSubtitle(
  displayItem: Title,
  displayEpisode?: EpisodePosition & { key?: string; duration?: number },
): string | undefined {
  if (!displayEpisode) return displayItem.description;
  const durationSuffix = displayEpisode.duration ? ` · ${displayEpisode.duration} min` : '';
  return `${displayItem.title} · S${displayEpisode.season} E${displayEpisode.number}${durationSuffix}`;
}

function resolveArchiveSourceUrl(nativeMedia: ActiveMedia['nativeMedia']): string {
  if (!nativeMedia) return '';
  if (nativeMedia.page) return nativeMedia.page;
  return nativeMedia.archive ? `https://archive.org/details/${encodeURIComponent(nativeMedia.archive)}` : '';
}

function mobilePlayMeta(ended: boolean, paused?: boolean) {
  if (ended) return { label: 'Replay', icon: <PlayerGlyph name="replay" /> };
  if (paused) return { label: 'Play', icon: <Icon name="play" /> };
  return { label: 'Pause', icon: <PlayerGlyph name="pause" /> };
}

export function useOutsideMenuClose(
  audioMenuRef: RefObject<HTMLDetailsElement | null>,
  subtitleMenuRef: RefObject<HTMLDetailsElement | null>,
  settingsMenuRef: RefObject<HTMLDetailsElement | null>,
) {
  useEffect(() => {
    const menus = () => [audioMenuRef.current, subtitleMenuRef.current, settingsMenuRef.current]
      .filter((m): m is HTMLDetailsElement => Boolean(m));
    let boundsFrame = 0;
    const fitMenus = () => {
      cancelAnimationFrame(boundsFrame);
      boundsFrame = requestAnimationFrame(() => {
        const headerBottom = document.querySelector('.af-header')?.getBoundingClientRect().bottom ?? 0;
        for (const menu of menus()) {
          const popup = menu.querySelector<HTMLElement>('.af-player-popup');
          if (!menu.open || !popup) continue;
          const box = menu.closest('.af-video-box');
          const top = Math.max(0, box?.getBoundingClientRect().top ?? 0, headerBottom);
          const bottom = Math.min(popup.getBoundingClientRect().bottom, window.innerHeight);
          popup.style.setProperty('--player-popup-available-height', `${Math.max(0, Math.floor(bottom - top - 12))}px`);
        }
      });
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      for (const menu of menus()) {
        if (menu.open && (!target || !menu.contains(target))) menu.open = false;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      for (const menu of menus()) {
        if (menu.open) {
          event.preventDefault();
          menu.open = false;
          menu.querySelector('summary')?.focus();
        }
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('toggle', fitMenus, true);
    document.addEventListener('scroll', fitMenus, true);
    window.addEventListener('resize', fitMenus);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('toggle', fitMenus, true);
      document.removeEventListener('scroll', fitMenus, true);
      window.removeEventListener('resize', fitMenus);
      cancelAnimationFrame(boundsFrame);
    };
  }, [audioMenuRef, subtitleMenuRef, settingsMenuRef]);
}

export function useLiveAnnouncements(
  activeSegment: SkipSegment | undefined,
  singleKeyEnabled: boolean,
  countdown: number | null,
  nextEpisode: (EpisodePosition & { key?: string }) | undefined,
  actionFeedback: { label: string; nonce: number } | null,
  undoSkip: { from: number; kind: SkipSegment['kind'] } | null,
): string {
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const prevSegmentKeyRef = useRef('');
  const prevCountdownActiveRef = useRef(false);

  useEffect(() => {
    const segKey = activeSegment ? `${activeSegment.kind}:${activeSegment.start}` : '';
    if (segKey && segKey !== prevSegmentKeyRef.current) {
      setLiveAnnouncement(`Skip ${segmentNames[activeSegment!.kind].toLowerCase()} available${singleKeyEnabled ? ', press S' : ''}`);
    }
    prevSegmentKeyRef.current = segKey;
  }, [activeSegment, singleKeyEnabled]);

  useEffect(() => {
    const active = countdown !== null && Boolean(nextEpisode);
    if (active && !prevCountdownActiveRef.current && nextEpisode) {
      setLiveAnnouncement(`Up next: Episode ${nextEpisode.number} starting in ${countdown} seconds`);
    }
    prevCountdownActiveRef.current = active;
  }, [countdown, nextEpisode]);

  useEffect(() => {
    if (actionFeedback?.label) setLiveAnnouncement(actionFeedback.label);
  }, [actionFeedback]);

  useEffect(() => {
    if (undoSkip) setLiveAnnouncement(`Skipped ${segmentNames[undoSkip.kind].toLowerCase()}. Undo available.`);
  }, [undoSkip]);

  return liveAnnouncement;
}

function buildVideoBoxClassName(opts: {
  controlsActive: boolean;
  paused?: boolean;
  ended: boolean;
  hasPlayed: boolean;
  autoplayBlocked: boolean;
}): string {
  return [
    'af-video-box',
    opts.controlsActive ? 'controls-active' : '',
    opts.paused || opts.ended ? 'is-paused' : '',
    opts.ended ? 'is-ended' : '',
    opts.hasPlayed ? 'has-played' : '',
    opts.autoplayBlocked ? 'is-autoplay-blocked' : '',
  ].filter(Boolean).join(' ');
}

function PlaybackUnavailableCard({
  backdrop,
  message,
  sourceOptions,
  onRetrySources,
  onSelectProvider,
}: Readonly<{
  backdrop?: string;
  message: string;
  sourceOptions?: readonly AnimeProvider[];
  onRetrySources?: () => void;
  onSelectProvider?: (next: AnimeProvider) => void;
}>) {
  return <div className="af-embed-recovery" role="alert">
    {backdrop && <img src={backdrop} alt="" />}
    <div className="af-embed-recovery-card">
      <strong>Playback unavailable</strong>
      <p>{message}</p>
      <div className="af-actions">
        {onRetrySources && <button type="button" className="af-button af-primary" onClick={onRetrySources}>Retry</button>}
        {sourceOptions && sourceOptions.length > 1 && onSelectProvider && sourceOptions.map(option => (
          <button key={option} type="button" className="af-button af-secondary" onClick={() => onSelectProvider(option)}>
            Try {animePlayers[option].label}
          </button>
        ))}
      </div>
    </div>
  </div>;
}

function VideoErrorOverlay({
  sourcePage,
}: Readonly<{
  sourcePage: string;
}>) {
  return <div className="af-video-error" role="alert">
    <p>The video could not load.</p>
    {sourcePage && <div className="af-actions">
      <a className="af-button af-primary" href={sourcePage} target="_blank" rel="noopener noreferrer">Open source</a>
    </div>}
  </div>;
}

function PlayerPauseOverlay({
  titleText,
  subTitleText,
  position,
  displayTime,
  ended,
  autoplayBlocked,
  partyLocked,
  partyHostName,
  mediaEmbed,
  onPlay,
}: Readonly<{
  titleText: string;
  subTitleText?: string;
  position: PlaybackPosition;
  displayTime: number;
  ended: boolean;
  autoplayBlocked: boolean;
  partyLocked?: boolean;
  partyHostName?: string;
  mediaEmbed: boolean;
  onPlay: () => void;
}>) {
  const showPlayBtn = (autoplayBlocked || (!partyLocked && (position.paused || ended))) && (position.duration > 0 || !mediaEmbed);
  const statusText = autoplayBlocked && partyLocked
    ? `Synced to ${partyHostName || 'host'} · Tap to resume audio`
    : ended
      ? 'Finished'
      : displayTime <= 0
        ? 'Ready to play'
        : partyLocked
          ? `Paused · ${partyHostName || 'Host'} controls playback`
          : 'Paused';
  return <div className="af-player-pause">
    <div className="af-player-pause-copy" aria-hidden="true">
      <p className="af-player-pause-status">{statusText}</p>
      <p className="af-player-pause-title">{titleText}</p>
      {subTitleText && <p className="af-player-pause-desc">{subTitleText}</p>}
      {position.duration > 0 && <p className="af-player-remaining af-tabular">{formatClock(Math.max(0, position.duration - displayTime))} remaining</p>}
    </div>
    {showPlayBtn && <button
      type="button"
      className="af-pause-center-play"
      aria-label={autoplayBlocked ? 'Resume synced playback' : ended ? 'Replay video' : 'Resume playback'}
      onClick={onPlay}
    >
      {ended && !autoplayBlocked ? <PlayerGlyph name="replay" /> : <Icon name="play" />}
    </button>}
  </div>;
}

export function MobileTransportControls({
  position,
  ended,
  partyLocked,
  adjacent,
  onNavigateEpisode,
  onJumpPlayback,
  onTogglePlay,
}: Readonly<{
  position: PlaybackPosition;
  ended: boolean;
  partyLocked?: boolean;
  adjacent: { previous?: EpisodePosition & { key?: string }; next?: EpisodePosition & { key?: string } };
  onNavigateEpisode: (episode: EpisodePosition & { key?: string }) => void;
  onJumpPlayback: (delta: number) => void;
  onTogglePlay: () => void;
}>) {
  if (partyLocked) return null;
  const noDuration = position.duration <= 0;
  const playMeta = mobilePlayMeta(ended, position.paused);
  return <section className={`af-mobile-transport${adjacent.previous || adjacent.next ? ' has-episode-navigation' : ''}`} aria-label="Touch playback controls">
    {adjacent.previous && <button type="button" className="af-mobile-touch-btn" aria-label="Previous episode" title="Previous episode" data-click-guard="episode-nav" onClick={() => onNavigateEpisode(adjacent.previous!)}><PlayerGlyph name="prev" /></button>}
    <button type="button" className="af-mobile-touch-btn" aria-label="Back 10 seconds" data-allow-rapid-click="" disabled={noDuration} onClick={() => onJumpPlayback(-10)}><PlayerGlyph name="back10" /></button>
    <button type="button" className="af-mobile-touch-btn af-mobile-touch-play" aria-label={playMeta.label} onClick={onTogglePlay}>
      {playMeta.icon}
    </button>
    <button type="button" className="af-mobile-touch-btn" aria-label="Forward 10 seconds" data-allow-rapid-click="" disabled={noDuration} onClick={() => onJumpPlayback(10)}><PlayerGlyph name="fwd10" /></button>
    {adjacent.next && <button type="button" className="af-mobile-touch-btn" aria-label="Next episode" title="Next episode" data-click-guard="episode-nav" onClick={() => onNavigateEpisode(adjacent.next!)}><PlayerGlyph name="next" /></button>}
  </section>;
}

function NextEpisodeCountdownCard({
  nextEpisode,
  countdown,
  nextStillUrl,
  blurNextStill,
  onPlayNow,
  onCancel,
}: Readonly<{
  nextEpisode: EpisodePosition & { key?: string };
  countdown: number;
  nextStillUrl?: string;
  blurNextStill: boolean;
  onPlayNow: () => void;
  onCancel: () => void;
}>) {
  const countdownRingDash = `${Math.round((countdown / 10) * 100)} 100`;
  return <section className="af-next-countdown" aria-label="Next episode">
    <div className="af-next-countdown-top">
      {nextStillUrl && <span className="af-next-countdown-thumb">
        <Artwork src={nextStillUrl} className={blurNextStill ? 'af-blurred' : undefined} loading="lazy" fallback={<Icon name="film" />} />
      </span>}
      <div className="af-next-countdown-meta">
        <span className="af-next-countdown-kicker">Up next · S{nextEpisode.season} E{nextEpisode.number}</span>
        <strong>{nextEpisode.title || `Episode ${nextEpisode.number}`}</strong>
        <p className="af-tabular">Starting in {countdown}s</p>
      </div>
      <svg className="af-countdown-ring" viewBox="0 0 36 36" width="32" height="32" aria-hidden="true">
        <circle className="af-countdown-ring-track" cx="18" cy="18" r="15.9" />
        <circle className="af-countdown-ring-fill" cx="18" cy="18" r="15.9" strokeDasharray={countdownRingDash} />
      </svg>
    </div>
    <div className="af-actions">
      <button type="button" className="af-button af-primary" data-click-guard="episode-nav" onClick={onPlayNow}>Play now</button>
      <button type="button" className="af-button af-secondary" onClick={onCancel}>Cancel</button>
    </div>
  </section>;
}

function computeStageVisibility(opts: {
  mediaEmbed: boolean;
  isNativeVideo: boolean;
  isCineSrc: boolean;
  providerControls: boolean;
  isEmnex: boolean;
  isEmnexMovies?: boolean;
  allSourcesFailed: boolean;
  embedStatus: { message: string; canRetry: boolean };
  pictureVisible: boolean;
  provider: AnimeProvider;
  emnexStream: EmnexStreamData | null;
  emnexFallbackNotice?: string;
  movieStreamMeta?: string;
}) {
  const hasMsg = Boolean(opts.embedStatus.message);
  const isCustomHls = opts.isEmnex || Boolean(opts.isEmnexMovies);
  const showCineLoading = !opts.allSourcesFailed && hasMsg && !opts.embedStatus.canRetry && (opts.isCineSrc || (isCustomHls && !opts.pictureVisible));
  const showAllSourcesFailed = opts.allSourcesFailed && opts.mediaEmbed;
  const showPictureLayer = !opts.allSourcesFailed && (opts.isNativeVideo || (opts.isCineSrc && !opts.providerControls && opts.pictureVisible));
  const showEmbedNotice = opts.mediaEmbed && !opts.allSourcesFailed && (opts.provider === 'binge' || (opts.isCineSrc && opts.providerControls) || Boolean(opts.emnexStream?.fallbackFrom) || (opts.isEmnex && Boolean(opts.emnexFallbackNotice)));
  const emnexStreamMeta = opts.isEmnex && opts.emnexStream
    ? `${opts.emnexStream.provider} · ${opts.emnexStream.type.toUpperCase()}`
    : opts.movieStreamMeta;
  return { showCineLoading, showAllSourcesFailed, showPictureLayer, showEmbedNotice, emnexStreamMeta };
}

export function StageStatusOverlays({
  showCineLoading,
  showAllSourcesFailed,
  showPictureLayer,
  backdrop,
  embedStatusMessage,
  sourceOptions,
  onRetrySources,
  onSelectProvider,
  tapSeek,
  buffering,
  showVideoError,
  sourcePage,
  actionFeedback,
  onPictureClick,
  onPictureDoubleClick,
}: Readonly<{
  showCineLoading: boolean;
  showAllSourcesFailed: boolean;
  showPictureLayer: boolean;
  backdrop?: string;
  embedStatusMessage: string;
  sourceOptions?: readonly AnimeProvider[];
  onRetrySources?: () => void;
  onSelectProvider?: (next: AnimeProvider) => void;
  tapSeek: { side: 'left' | 'right'; seconds: number; nonce: number } | null;
  buffering: boolean;
  showVideoError: boolean;
  sourcePage: string;
  actionFeedback: { label: string; nonce: number } | null;
  onPictureClick: (event: React.MouseEvent<HTMLDivElement>) => void;
  onPictureDoubleClick: (event: React.MouseEvent<HTMLDivElement>) => void;
}>) {
  return <>
    {showCineLoading && <div className="af-embed-loading">
      {backdrop && <img src={backdrop} alt="" />}
      <div className="af-player-loading-content">
        <progress className="af-playback-spinner" aria-label="Loading video" />
        <p className="af-player-loading-title">Finding a working server</p>
        <output className="af-player-loading-detail">{embedStatusMessage}</output>
      </div>
    </div>}

    {showAllSourcesFailed && <PlaybackUnavailableCard
      backdrop={backdrop}
      message={embedStatusMessage}
      sourceOptions={sourceOptions}
      onRetrySources={onRetrySources}
      onSelectProvider={onSelectProvider}
    />}

    {showPictureLayer && <div
      className="af-video-picture"
      aria-hidden="true"
      onMouseDown={event => { if (event.detail > 1) event.preventDefault(); }}
      onClick={onPictureClick}
      onDoubleClick={onPictureDoubleClick}
    />}

    {tapSeek && <div
      key={tapSeek.nonce}
      className={`af-tap-seek af-tap-seek-${tapSeek.side}`}
      aria-hidden="true"
    >
      <span>{tapSeek.side === 'left' ? `« ${tapSeek.seconds}s` : `${tapSeek.seconds}s »`}</span>
    </div>}

    {buffering && !showCineLoading && !showAllSourcesFailed && !showVideoError && <div className="af-video-buffering">
      <progress className="af-playback-spinner" aria-label="Buffering video" />
      <output>Buffering…</output>
    </div>}

    {showVideoError && <VideoErrorOverlay sourcePage={sourcePage} />}

    {actionFeedback && <div key={actionFeedback.nonce} className="af-action-feedback" aria-hidden="true">
      <span>{actionFeedback.label}</span>
    </div>}
  </>;
}

export function StagePlayerOverlay({
  showOverlay,
  titleText,
  subTitleText,
  hasDisplayEpisode,
  backHref,
  position,
  displayTime,
  ended,
  autoplayBlocked,
  partyLocked,
  partyHostName,
  mediaEmbed,
  adjacent,
  captions,
  countdown,
  nextStillUrl,
  blurNextStill,
  activeSegment,
  undoSkip,
  coverCineSrcIntro,
  onPlay,
  onTogglePlay,
  onJumpPlayback,
  onNavigateEpisode,
  onPlayNextNow,
  onCancelCountdown,
  onSkipSegment,
  onRevertSkip,
  controlsNode,
}: Readonly<{
  showOverlay: boolean;
  titleText: string;
  subTitleText?: string;
  hasDisplayEpisode: boolean;
  backHref: string;
  position: PlaybackPosition;
  displayTime: number;
  ended: boolean;
  autoplayBlocked: boolean;
  partyLocked?: boolean;
  partyHostName?: string;
  mediaEmbed: boolean;
  adjacent: { previous?: EpisodePosition & { key?: string }; next?: EpisodePosition & { key?: string }; ready: boolean };
  captions: ReactNode;
  countdown: number | null;
  nextStillUrl?: string;
  blurNextStill: boolean;
  activeSegment: SkipSegment | undefined;
  undoSkip: { from: number; kind: SkipSegment['kind'] } | null;
  coverCineSrcIntro?: boolean;
  onPlay: () => void;
  onTogglePlay: () => void;
  onJumpPlayback: (delta: number) => void;
  onNavigateEpisode: (episode: EpisodePosition & { key?: string }) => void;
  onPlayNextNow: () => void;
  onCancelCountdown: () => void;
  onSkipSegment: (segment: SkipSegment) => void;
  onRevertSkip: () => void;
  controlsNode: ReactNode;
}>) {
  if (!showOverlay) {
    if (partyLocked || countdown === null || !adjacent.next) return null;
    return <div className="af-player-lower">
      <NextEpisodeCountdownCard
        nextEpisode={adjacent.next}
        countdown={countdown}
        nextStillUrl={nextStillUrl}
        blurNextStill={blurNextStill}
        onPlayNow={onPlayNextNow}
        onCancel={onCancelCountdown}
      />
    </div>;
  }

  const coverCineSrcSkip = Boolean(coverCineSrcIntro && !partyLocked && activeSegment?.kind === 'intro');
  const skipButton = !partyLocked && activeSegment ? (
    <button
      type="button"
      className="af-player-skip"
      data-kind={activeSegment.kind}
      data-cinesrc-cover={coverCineSrcSkip ? '' : undefined}
      onClick={() => onSkipSegment(activeSegment)}
    >
      <PlayerGlyph name="next" />
      <span>Skip {segmentNames[activeSegment.kind].toLowerCase()}</span>
      <kbd className="af-kbd af-skip-kbd">S</kbd>
    </button>
  ) : null;

  return <>
    <PlayerPauseOverlay
      titleText={titleText}
      subTitleText={subTitleText}
      position={position}
      displayTime={displayTime}
      ended={ended}
      autoplayBlocked={autoplayBlocked}
      partyLocked={partyLocked}
      partyHostName={partyHostName}
      mediaEmbed={mediaEmbed}
      onPlay={onPlay}
    />

    <MobileTransportControls
      position={position}
      ended={ended}
      partyLocked={partyLocked}
      adjacent={adjacent}
      onNavigateEpisode={onNavigateEpisode}
      onJumpPlayback={onJumpPlayback}
      onTogglePlay={onTogglePlay}
    />

    <div className="af-player-header">
      <div className="af-player-ident">
        <a className="af-player-back" href={backHref}><Icon name="left" /><span>Back to details</span></a>
        <div className="af-player-context" aria-hidden="true">
          <p className="af-player-context-title">{titleText}</p>
          {hasDisplayEpisode && subTitleText && <p className="af-player-context-ep">{subTitleText}</p>}
        </div>
      </div>
    </div>

    {captions}

    {coverCineSrcSkip && skipButton}

    <div className="af-player-lower">
      {!partyLocked && countdown !== null && adjacent.next && <NextEpisodeCountdownCard
        nextEpisode={adjacent.next}
        countdown={countdown}
        nextStillUrl={nextStillUrl}
        blurNextStill={blurNextStill}
        onPlayNow={onPlayNextNow}
        onCancel={onCancelCountdown}
      />}

      {!coverCineSrcSkip && skipButton}

      {!partyLocked && !activeSegment && undoSkip && <output className="af-player-undo-skip">
        <span>Skipped {segmentNames[undoSkip.kind].toLowerCase()}</span>
        <button type="button" className="af-text-link" onClick={onRevertSkip}>Undo</button>
      </output>}

      {controlsNode}
    </div>
  </>;
}

export function deriveStageFlags(opts: {
  media: ActiveMedia;
  provider: AnimeProvider;
  isEmnex: boolean;
  isEmnexMovies?: boolean;
  isCineSrc: boolean;
  providerControls: boolean;
  isNativeVideo: boolean;
  allSourcesFailed: boolean;
  displayItem: Title;
  displayEpisode?: EpisodePosition & { key?: string; duration?: number };
  position: PlaybackPosition;
  displayTime: number;
  volume: number;
  controlsActive: boolean;
  ended: boolean;
  hasPlayed: boolean;
  autoplayBlocked: boolean;
  embedStatus: { message: string; canRetry: boolean };
  pictureVisible: boolean;
  emnexStream: EmnexStreamData | null;
  emnexServer: string;
  emnexFallbackNotice?: string;
  movieStreamMeta?: string;
  nextStillPath?: string | null;
  blurPref: boolean | undefined;
}) {
  const showNativeVideo = !opts.allSourcesFailed && (opts.isEmnex || Boolean(opts.isEmnexMovies) || (!opts.media.embed && Boolean(opts.media.nativeMedia)));
  const playedPct = opts.position.duration > 0 ? `${(opts.displayTime / opts.position.duration) * 100}%` : '0%';
  const volumePct = `${Math.round(opts.volume * 100)}%`;
  const titleText = opts.displayEpisode?.title || opts.displayItem.title;
  const subTitleText = formatStageSubtitle(opts.displayItem, opts.displayEpisode);
  const sourcePage = resolveArchiveSourceUrl(opts.media.nativeMedia);
  const nextStillUrl = imagePath(opts.nextStillPath, 'w300');
  const blurNextStill = Boolean(nextStillUrl && opts.blurPref !== false);
  const videoBoxClassName = buildVideoBoxClassName({
    controlsActive: opts.controlsActive,
    paused: opts.position.paused,
    ended: opts.ended,
    hasPlayed: opts.hasPlayed,
    autoplayBlocked: opts.autoplayBlocked,
  });
  const visibility = computeStageVisibility({
    mediaEmbed: opts.media.embed,
    isNativeVideo: opts.isNativeVideo,
    isCineSrc: opts.isCineSrc,
    providerControls: opts.providerControls,
    isEmnex: opts.isEmnex,
    isEmnexMovies: opts.isEmnexMovies,
    allSourcesFailed: opts.allSourcesFailed,
    embedStatus: opts.embedStatus,
    pictureVisible: opts.pictureVisible,
    provider: opts.provider,
    emnexStream: opts.emnexStream,
    emnexFallbackNotice: opts.emnexFallbackNotice,
    movieStreamMeta: opts.movieStreamMeta,
  });
  const activeEmnexServer = opts.emnexServer || opts.emnexStream?.provider || '';
  const captionsSrc = opts.media.embed ? undefined : opts.media.nativeMedia?.captions;
  return {
    showNativeVideo,
    playedPct,
    volumePct,
    titleText,
    subTitleText,
    sourcePage,
    nextStillUrl,
    blurNextStill,
    videoBoxClassName,
    activeEmnexServer,
    captionsSrc,
    ...visibility,
  };
}

export function StageNativeVideo({
  show,
  videoRef,
  src,
  crossOrigin,
  poster,
  titleText,
  captionsSrc,
  onLoadedMetadata,
  onDurationChange,
  onTimeUpdate,
  onSeeking,
  onProgress,
  onPlay,
  onPause,
  onWaiting,
  onPlaying,
  onVolumeChange,
  onRateChange,
  onEnded,
  onError,
}: Readonly<{
  show: boolean;
  videoRef: RefObject<VideoWithAudioTracks | null>;
  src?: string;
  crossOrigin?: 'anonymous';
  poster?: string;
  titleText: string;
  captionsSrc?: string;
  onLoadedMetadata: (event: React.SyntheticEvent<HTMLVideoElement>) => void;
  onDurationChange: (event: React.SyntheticEvent<HTMLVideoElement>) => void;
  onTimeUpdate: (event: React.SyntheticEvent<HTMLVideoElement>) => void;
  onSeeking: () => void;
  onProgress: (event: React.SyntheticEvent<HTMLVideoElement>) => void;
  onPlay: () => void;
  onPause: (event: React.SyntheticEvent<HTMLVideoElement>) => void;
  onWaiting: (event: React.SyntheticEvent<HTMLVideoElement>) => void;
  onPlaying: () => void;
  onVolumeChange: (event: React.SyntheticEvent<HTMLVideoElement>) => void;
  onRateChange: (event: React.SyntheticEvent<HTMLVideoElement>) => void;
  onEnded: (event: React.SyntheticEvent<HTMLVideoElement>) => void;
  onError: () => void;
}>) {
  if (!show) return null;
  return (
    <video
      ref={videoRef}
      src={src}
      crossOrigin={crossOrigin}
      playsInline
      preload="auto"
      poster={poster}
      aria-label={titleText}
      onLoadedMetadata={onLoadedMetadata}
      onDurationChange={onDurationChange}
      onTimeUpdate={onTimeUpdate}
      onSeeking={onSeeking}
      onProgress={onProgress}
      onPlay={onPlay}
      onPause={onPause}
      onWaiting={onWaiting}
      onPlaying={onPlaying}
      onVolumeChange={onVolumeChange}
      onRateChange={onRateChange}
      onEnded={onEnded}
      onError={onError}
    >
      <track
        kind="captions"
        label={captionsSrc ? 'English (auto-generated)' : undefined}
        srcLang={captionsSrc ? 'en' : undefined}
        src={captionsSrc}
      />
    </video>
  );
}
