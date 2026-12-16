import { ModalToastHost } from '../Toast';
import { Dialog } from '@base-ui/react/dialog';
import { playbackLanguage, samePlaybackLanguage, type SubtitleCue, type SubtitleTrack } from '@afterframe/shared/subtitles';
import { useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { Icon } from '../components';
import type { LibraryControls, SubtitleChoice } from '../library';
import { PlayerGlyph } from './PlayerGlyph';
import { PlayerPortal, PlayerScrollArea } from './PlayerViewport';
import type { VideoWithAudioTracks } from './types';
import { AfSelect, ModalPortalContext } from '../UiControls';

export type CaptionSize = 'small' | 'medium' | 'large';
export type CaptionBg = 'box' | 'shadow' | 'translucent';
export interface CaptionStyle {
  size: CaptionSize;
  bg: CaptionBg;
  offset: number;
  timingRate?: number;
}

const captionStyleKey = 'afterframe.captionStyle';
export const defaultCaptionStyle: CaptionStyle = { size: 'medium', bg: 'box', offset: 0 };

export function readCaptionStyle(): CaptionStyle {
  try {
    const raw = JSON.parse(localStorage.getItem(captionStyleKey) || 'null');
    if (raw && typeof raw === 'object') {
      const size = (['small', 'medium', 'large'] as const).includes(raw.size) ? raw.size : 'medium';
      const bg = (['box', 'shadow', 'translucent'] as const).includes(raw.bg) ? raw.bg : 'box';
      // Old global timing corrections must not delay every unrelated title.
      return { size, bg, offset: 0 };
    }
  } catch { /* ignore */ }
  return defaultCaptionStyle;
}

export function writeCaptionStyle(style: CaptionStyle) {
  try { localStorage.setItem(captionStyleKey, JSON.stringify({ size: style.size, bg: style.bg })); }
  catch { /* ignore */ }
}

const captionTimingKey = 'afterframe.captionTiming';
const seriesGroupKey = 'afterframe.subtitleSeriesGroup';
export const SUBTITLE_OFFSET_LIMIT = 30;

export type TrackTimingComparison =
  | { status: 'diff'; offset: number; matches: number }
  | { status: 'same'; matches: number }
  | { status: 'unknown' };

export function readSubtitleChoice(scope: string): string | null {
  try { const url = JSON.parse(localStorage.getItem('afterframe.subtitleChoices') || '{}')[scope]; return typeof url === 'string' ? url : null; }
  catch { return null; }
}

export function writeSubtitleChoice(scope: string, url: string): void {
  try {
    const raw = JSON.parse(localStorage.getItem('afterframe.subtitleChoices') || '{}');
    const entries = Object.entries(raw).filter(([key]) => key !== scope);
    entries.push([scope, url]);
    localStorage.setItem('afterframe.subtitleChoices', JSON.stringify(Object.fromEntries(entries.slice(-100))));
  } catch { /* Storage unavailable */ }
}

export function readSeriesReleaseGroup(scope: string): string | null {
  try {
    const group = JSON.parse(localStorage.getItem(seriesGroupKey) || '{}')[scope];
    return typeof group === 'string' && group ? group : null;
  } catch { return null; }
}

export function writeSeriesReleaseGroup(scope: string, group: string): void {
  if (!group) return;
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(seriesGroupKey) || '{}');
    const entries = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? Object.entries(raw).filter(([storedKey]) => storedKey !== scope)
      : [];
    entries.push([scope, group]);
    localStorage.setItem(seriesGroupKey, JSON.stringify(Object.fromEntries(entries.slice(-100))));
  } catch { /* Storage unavailable */ }
}

export function readCaptionTiming(key: string): Pick<CaptionStyle, 'offset' | 'timingRate'> {
  try {
    const raw = JSON.parse(localStorage.getItem(captionTimingKey) || '{}')[key];
    return {
      offset: typeof raw?.offset === 'number' && Number.isFinite(raw.offset)
        ? Math.max(-SUBTITLE_OFFSET_LIMIT, Math.min(SUBTITLE_OFFSET_LIMIT, raw.offset))
        : 0,
      timingRate: typeof raw?.timingRate === 'number' && Number.isFinite(raw.timingRate) ? Math.max(0.9, Math.min(1.1, raw.timingRate)) : 1,
    };
  } catch { return { offset: 0, timingRate: 1 }; }
}

export function writeCaptionTiming(key: string, style: CaptionStyle) {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(captionTimingKey) || '{}');
    const entries = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw).filter(([storedKey]) => storedKey !== key) : [];
    entries.push([key, { offset: style.offset, timingRate: style.timingRate ?? 1 }]);
    localStorage.setItem(captionTimingKey, JSON.stringify(Object.fromEntries(entries.slice(-100))));
  } catch { /* Storage unavailable */ }
}

export function resolveSubtitleTiming(
  localKey: string,
  synced: SubtitleChoice | undefined,
  track: { url: string; release?: string },
): Pick<CaptionStyle, 'offset' | 'timingRate'> {
  const local = readCaptionTiming(localKey);
  if (local.offset !== 0 || (local.timingRate ?? 1) !== 1) return local;
  if (!synced) return local;
  const matchesTrack = synced.url === track.url || Boolean(synced.release && track.release && synced.release === track.release);
  if (!matchesTrack) return local;
  return {
    offset: typeof synced.offset === 'number' && Number.isFinite(synced.offset)
      ? Math.max(-SUBTITLE_OFFSET_LIMIT, Math.min(SUBTITLE_OFFSET_LIMIT, synced.offset))
      : 0,
    timingRate: typeof synced.timingRate === 'number' && Number.isFinite(synced.timingRate)
      ? Math.max(0.9, Math.min(1.1, synced.timingRate))
      : 1,
  };
}

export function prioritizeRememberedTracks(
  candidates: SubtitleTrack[],
  opts: {
    localUrl: string | null;
    syncedEpisode?: SubtitleChoice;
    localGroup: string | null;
    syncedSeries?: SubtitleChoice;
    provider: string;
    lang: string;
    extractGroup: (release?: string) => string;
  },
): SubtitleTrack[] {
  const syncedEpMatches = opts.syncedEpisode && (!opts.syncedEpisode.provider || opts.syncedEpisode.provider === opts.provider)
    ? opts.syncedEpisode
    : undefined;
  const syncedEpLangMatches = Boolean(syncedEpMatches && (!syncedEpMatches.language || samePlaybackLanguage(syncedEpMatches.language, opts.lang)));
  const targetUrl = (syncedEpLangMatches ? syncedEpMatches?.url : undefined) || opts.localUrl;
  const targetRelease = syncedEpLangMatches ? syncedEpMatches?.release : undefined;
  const syncedSeriesMatches = opts.syncedSeries
    && (!opts.syncedSeries.provider || opts.syncedSeries.provider === opts.provider)
    && (!opts.syncedSeries.language || samePlaybackLanguage(opts.syncedSeries.language, opts.lang))
    ? opts.syncedSeries.releaseGroup || null
    : null;
  const targetGroup = syncedSeriesMatches || opts.localGroup;
  const trackGroup = (track: SubtitleTrack) => track.releaseGroup || opts.extractGroup(track.release);

  const exactUrl = targetUrl ? candidates.filter(track => track.url === targetUrl) : [];
  const exactUrlSet = new Set(exactUrl);
  const exactRelease = targetRelease
    ? candidates.filter(track => !exactUrlSet.has(track) && track.release === targetRelease)
    : [];
  const exactReleaseSet = new Set(exactRelease);
  const byGroup = targetGroup
    ? candidates.filter(track => !exactUrlSet.has(track) && !exactReleaseSet.has(track) && trackGroup(track) === targetGroup)
    : [];
  const byGroupSet = new Set(byGroup);
  const rest = candidates.filter(track => !exactUrlSet.has(track) && !exactReleaseSet.has(track) && !byGroupSet.has(track));
  return [...exactUrl, ...exactRelease, ...byGroup, ...rest];
}

function languagePriority(lang: string, preferredLanguage?: string): number {
  if (preferredLanguage && samePlaybackLanguage(lang, preferredLanguage)) return 0;
  if (lang === 'English') return 1;
  return 2;
}

function nextSubtitleTab(key: string, current: 'tracks' | 'style'): 'tracks' | 'style' {
  if (key === 'Home') return 'tracks';
  if (key === 'End') return 'style';
  return current === 'tracks' ? 'style' : 'tracks';
}

const captionSizeOptions: readonly (readonly [CaptionSize, string])[] = [
  ['small', 'Small'],
  ['medium', 'Medium'],
  ['large', 'Large'],
];

const captionBgOptions: readonly (readonly [CaptionBg, string])[] = [
  ['box', 'Dark box'],
  ['translucent', 'Soft'],
  ['shadow', 'Shadow'],
];

function clampSubtitleOffset(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Math.max(-SUBTITLE_OFFSET_LIMIT, Math.min(SUBTITLE_OFFSET_LIMIT, rounded));
}

function formatOffsetValue(offset: number): string {
  return `${offset > 0 ? '+' : ''}${offset.toFixed(1)}s`;
}

function formatTimingSeconds(seconds: number): string {
  const rounded = Math.round(seconds * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
}

function formatTimingBadge(timing?: TrackTimingComparison): { label: string; kind: 'later' | 'earlier' | 'same' } | null {
  if (!timing || timing.status === 'unknown') return null;
  if (timing.status === 'same' || Math.abs(timing.offset) < 0.5) {
    return { label: 'Same timing', kind: 'same' };
  }
  if (timing.offset >= 0.5) {
    return { label: `+${formatTimingSeconds(timing.offset)} later`, kind: 'later' };
  }
  return { label: `−${formatTimingSeconds(Math.abs(timing.offset))} earlier`, kind: 'earlier' };
}

function pickSuggestedCut(
  tracks: SubtitleTrack[],
  activeUrl: string | undefined,
  trackTimings: Record<string, TrackTimingComparison> | undefined,
): { track: SubtitleTrack; badge: { label: string; kind: 'later' | 'earlier' | 'same' } } | null {
  if (!trackTimings) return null;
  const candidates = tracks
    .filter(track => track.url !== activeUrl)
    .map(track => ({ track, timing: trackTimings[track.url] }))
    .filter((item): item is { track: SubtitleTrack; timing: Extract<TrackTimingComparison, { status: 'diff' }> } =>
      item.timing?.status === 'diff' && Math.abs(item.timing.offset) >= 0.5,
    );
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const aPlain = Number(Boolean(a.track.hearingImpaired || a.track.closedCaption || a.track.forced));
    const bPlain = Number(Boolean(b.track.hearingImpaired || b.track.closedCaption || b.track.forced));
    if (aPlain !== bPlain) return aPlain - bPlain;
    const aLater = Number(a.timing.offset > 0);
    const bLater = Number(b.timing.offset > 0);
    if (aLater !== bLater) return bLater - aLater;
    return Math.abs(a.timing.offset) - Math.abs(b.timing.offset);
  });
  const best = candidates[0];
  const badge = formatTimingBadge(best.timing);
  return badge ? { track: best.track, badge } : null;
}

function SubtitleStylePanel({
  captionStyle,
  onChangeCaptionStyle,
}: Readonly<{
  captionStyle: CaptionStyle;
  onChangeCaptionStyle: (next: CaptionStyle) => void;
}>) {
  const formattedOffset = formatOffsetValue(captionStyle.offset);
  const stepOffset = (delta: number) => {
    onChangeCaptionStyle({ ...captionStyle, offset: clampSubtitleOffset(captionStyle.offset + delta) });
  };

  return <div className="af-sub-style-panel" role="tabpanel" id="af-sub-panel-style" aria-labelledby="af-sub-tab-style">
    <div>
      <p className="af-meta">Text size</p>
      <div className="af-player-choice-group">
        {captionSizeOptions.map(([val, label]) => (
          <button key={val} type="button" aria-pressed={captionStyle.size === val}
            onClick={() => onChangeCaptionStyle({ ...captionStyle, size: val })}>{label}</button>
        ))}
      </div>
    </div>
    <div>
      <p className="af-meta">Background</p>
      <div className="af-player-choice-group">
        {captionBgOptions.map(([val, label]) => (
          <button key={val} type="button" aria-pressed={captionStyle.bg === val}
            onClick={() => onChangeCaptionStyle({ ...captionStyle, bg: val })}>{label}</button>
        ))}
      </div>
    </div>
    <div>
      <div className="af-sub-sync-head">
        <span className="af-meta">Timing offset</span>
        <output className="af-tabular af-sub-sync-val">{formattedOffset}</output>
      </div>
      <div className="af-player-choice-group af-sub-sync-row af-sub-offset-row">
        <button type="button" data-allow-rapid-click="" onClick={() => stepOffset(-5)}>5s earlier</button>
        <button type="button" data-allow-rapid-click="" onClick={() => stepOffset(-0.5)}>0.5s earlier</button>
        <button type="button" disabled={captionStyle.offset === 0} onClick={() => onChangeCaptionStyle({ ...captionStyle, offset: 0 })}>Reset</button>
        <button type="button" data-allow-rapid-click="" onClick={() => stepOffset(0.5)}>0.5s later</button>
        <button type="button" data-allow-rapid-click="" onClick={() => stepOffset(5)}>5s later</button>
      </div>
      <p className="af-meta">Use earlier if subtitles arrive late, or later if they appear before the dialogue.</p>
    </div>
    <div>
      <div className="af-sub-sync-head">
        <span className="af-meta">Subtitle speed</span>
        <output className="af-tabular af-sub-sync-val">{((captionStyle.timingRate ?? 1) * 100).toFixed(1)}%</output>
      </div>
      <div className="af-player-choice-group af-sub-sync-row">
        <button type="button" data-allow-rapid-click="" aria-label="Slow subtitles down" onClick={() => onChangeCaptionStyle({ ...captionStyle, timingRate: Math.max(0.9, Math.round(((captionStyle.timingRate ?? 1) - 0.001) * 1000) / 1000) })}>−0.1%</button>
        <button type="button" aria-label="Reset subtitle speed" disabled={(captionStyle.timingRate ?? 1) === 1} onClick={() => onChangeCaptionStyle({ ...captionStyle, timingRate: 1 })}>Reset</button>
        <button type="button" data-allow-rapid-click="" aria-label="Speed subtitles up" onClick={() => onChangeCaptionStyle({ ...captionStyle, timingRate: Math.min(1.1, Math.round(((captionStyle.timingRate ?? 1) + 0.001) * 1000) / 1000) })}>+0.1%</button>
      </div>
      <p className="af-meta">Increase if subtitles fall behind as you watch. Timing is saved for this track and video source.</p>
    </div>
  </div>;
}

function SubtitleTrackOption({
  track,
  index,
  selected,
  timing,
  onChooseTrack,
}: Readonly<{
  track: SubtitleTrack;
  index: number;
  selected: boolean;
  timing?: TrackTimingComparison;
  onChooseTrack: (track: SubtitleTrack) => void;
}>) {
  const cc = Boolean(track.closedCaption) || /\bcc\b|\bclosed[\s._-]+captions?\b/i.test(track.release || '');
  const dub = Boolean(track.dubScript);
  const sdh = Boolean(track.hearingImpaired) && !cc;
  const jpSub = Boolean(track.subScript) && !track.forced && !dub && !cc && !sdh;
  const badge = selected ? null : formatTimingBadge(timing);
  const releaseId = `af-sub-release-${index}`;
  const hasBadges = Boolean(track.forced || cc || sdh || dub || jpSub || badge);
  return (
    <button type="button" className="af-subtitle-choice" aria-pressed={selected}
      aria-label={[`${track.language} · Track ${index + 1}`, dub && 'Dub', track.forced && 'Forced', cc && 'CC', sdh && 'SDH', jpSub && 'JP Sub', badge?.label].filter(Boolean).join(' ')}
      aria-describedby={track.release ? releaseId : undefined}
      title={track.release || undefined}
      onClick={() => onChooseTrack(track)}>
      <span className="af-subtitle-choice-main">
        <span className="af-subtitle-choice-label">{track.language} · Track {index + 1}</span>
        {hasBadges && (
          <span className="af-subtitle-badges">
            {dub && <span className="af-subtitle-badge" title="Matches English dub dialogue">Dub</span>}
            {track.forced && <span className="af-subtitle-badge" title="Foreign dialogue only">Forced</span>}
            {cc && <span className="af-subtitle-badge" title="Closed captions">CC</span>}
            {sdh && <span className="af-subtitle-badge" title="Subtitles for the deaf and hard of hearing">SDH</span>}
            {jpSub && <span className="af-subtitle-badge" title="Translated from Japanese audio; wording may differ from English dub">JP Sub</span>}
            {badge && <span className={`af-subtitle-badge af-subtitle-badge-${badge.kind}`}>{badge.label}</span>}
          </span>
        )}
      </span>
      {track.release && <span id={releaseId} className="af-subtitle-release">{track.release}</span>}
      {selected && <Icon name="check" />}
    </button>
  );
}

function orderSubtitleLanguages(subTracks: SubtitleTrack[] | null, preferredLanguage?: string): string[] {
  if (!subTracks?.length) return [];
  const unique = [...new Set(subTracks.map(t => t.language))];
  return unique.sort((a, b) => {
    const diff = languagePriority(a, preferredLanguage) - languagePriority(b, preferredLanguage);
    return diff === 0 ? a.localeCompare(b) : diff;
  });
}

function enableNativeCaptionTrack(
  videoRef: RefObject<VideoWithAudioTracks | null>,
  rememberSubtitles: boolean,
  controls: LibraryControls,
  onEnableNative: () => void,
) {
  const track = videoRef.current?.textTracks[0];
  if (!track) return;
  track.mode = 'showing';
  onEnableNative();
  if (rememberSubtitles) {
    void controls.setPreference('subtitleLanguage', playbackLanguage(track.language) || track.label, 'Preferred subtitles');
  }
}

function disableNativeCaptionTrack(
  videoRef: RefObject<VideoWithAudioTracks | null>,
  rememberSubtitles: boolean,
  controls: LibraryControls,
  onTurnOff: () => void,
) {
  onTurnOff();
  if (videoRef.current?.textTracks[0]) videoRef.current.textTracks[0].mode = 'disabled';
  if (rememberSubtitles) void controls.setPreference('subtitleLanguage', '', 'Preferred subtitles');
}

function SubtitleTracksPanel({
  active,
  isEmbed,
  videoRef,
  nativeCaptionsOn,
  rememberSubtitles,
  controls,
  orderedLanguages,
  subLang,
  showForcedFilter,
  forcedOnly,
  tracksForLangCount,
  forcedCount,
  tracksForLang,
  activeCuesUrl,
  subStatus,
  captionStyle,
  trackTimings,
  comparingTimings,
  onCompareTimings,
  onChangeCaptionStyle,
  onEnableNative,
  onSelectLanguage,
  onForcedOnlyChange,
  onChooseTrack,
  onTurnOff,
}: Readonly<{
  active: boolean;
  isEmbed: boolean;
  videoRef: RefObject<VideoWithAudioTracks | null>;
  nativeCaptionsOn: boolean;
  rememberSubtitles: boolean;
  controls: LibraryControls;
  orderedLanguages: string[];
  subLang: string;
  showForcedFilter: boolean;
  forcedOnly: boolean;
  tracksForLangCount: number;
  forcedCount: number;
  tracksForLang: SubtitleTrack[];
  activeCuesUrl?: string;
  subStatus: string;
  captionStyle: CaptionStyle;
  trackTimings?: Record<string, TrackTimingComparison>;
  comparingTimings?: boolean;
  onCompareTimings?: () => void;
  onChangeCaptionStyle: (next: CaptionStyle) => void;
  onEnableNative: () => void;
  onSelectLanguage: (lang: string) => void;
  onForcedOnlyChange: (next: boolean) => void;
  onChooseTrack: (track: SubtitleTrack) => void;
  onTurnOff: () => void;
}>) {
  const visibleTracks = showForcedFilter && forcedOnly ? tracksForLang.filter(track => track.forced) : tracksForLang;
  const suggestedCut = pickSuggestedCut(visibleTracks, activeCuesUrl, trackTimings);
  const stepQuickOffset = (delta: number) => {
    onChangeCaptionStyle({ ...captionStyle, offset: clampSubtitleOffset(captionStyle.offset + delta) });
  };
  const offOption = <button type="button" className="af-subtitle-choice" aria-pressed={!active} onClick={onTurnOff}>
    <span className="af-subtitle-choice-main"><span className="af-subtitle-choice-label">Subtitles off</span></span>
    {!active && <Icon name="check" />}
  </button>;
  if (!isEmbed) {
    return (
      <div className="af-subtitle-tracks-panel">
        <section className="af-subtitle-off" aria-label="Subtitle selection">{offOption}</section>
        <section className="af-subtitle-tracks" aria-label="Subtitle versions">
          <button type="button" className="af-subtitle-choice" aria-pressed={nativeCaptionsOn}
            onClick={() => enableNativeCaptionTrack(videoRef, rememberSubtitles, controls, onEnableNative)}>
            <span>English (auto-generated)</span>{nativeCaptionsOn && <Icon name="check" />}
          </button>
        </section>
      </div>
    );
  }

  return <div className="af-subtitle-tracks-panel" role="tabpanel" id="af-sub-panel-tracks" aria-labelledby="af-sub-tab-tracks">
    <section className="af-subtitle-off" aria-label="Subtitle selection">{offOption}</section>
    {orderedLanguages.length > 0 && <div className="af-player-language">
      <span>Language</span>
      <AfSelect ariaLabel="Subtitle language" className="af-subtitle-language-select" value={subLang}
        scrollHint={orderedLanguages.length > 6 ? 'Scroll for more languages' : undefined} onChange={language => {
        onForcedOnlyChange(false);
        onSelectLanguage(language);
      }} options={orderedLanguages.map(language => ({ value: language, label: language }))} />
    </div>}
    {activeCuesUrl && (
      <div className="af-subtitle-quick-sync" role="group" aria-label="Quick subtitle sync">
        <div className="af-subtitle-quick-sync-head">
          <span className="af-meta">Quick sync</span>
          <output className="af-tabular af-sub-sync-val">{formatOffsetValue(captionStyle.offset)}</output>
        </div>
        <div className="af-subtitle-quick-sync-actions">
          <button type="button" aria-label="Shift subtitles 5 seconds earlier" onClick={() => stepQuickOffset(-5)}>−5s</button>
          <button type="button" aria-label="Shift subtitles 0.5 seconds earlier" onClick={() => stepQuickOffset(-0.5)}>−0.5s</button>
          <button type="button" aria-label="Shift subtitles 0.5 seconds later" onClick={() => stepQuickOffset(0.5)}>+0.5s</button>
          <button type="button" aria-label="Shift subtitles 5 seconds later" onClick={() => stepQuickOffset(5)}>+5s</button>
          <button type="button" aria-label="Reset subtitle offset" disabled={captionStyle.offset === 0} onClick={() => onChangeCaptionStyle({ ...captionStyle, offset: 0 })}>Reset</button>
        </div>
      </div>
    )}
    <section className="af-subtitle-versions" aria-label="Subtitle versions">
      <div className="af-subtitle-versions-head">
        <p className="af-meta">{visibleTracks.length} {visibleTracks.length === 1 ? 'track' : 'tracks'}</p>
        {activeCuesUrl && visibleTracks.length > 1 && onCompareTimings && (
          <button type="button" className="af-subtitle-compare-btn" disabled={comparingTimings} onClick={onCompareTimings}>
            {comparingTimings ? 'Comparing…' : 'Compare timings'}
          </button>
        )}
      </div>
      {suggestedCut && (
        <button type="button" className="af-subtitle-cut-suggestion" onClick={() => onChooseTrack(suggestedCut.track)}>
          Try {suggestedCut.badge.label} cut
        </button>
      )}
      {showForcedFilter && <div className="af-player-choice-group af-subtitle-filter" role="group" aria-label="Filter subtitle tracks">
        <button type="button" aria-pressed={!forcedOnly} onClick={() => onForcedOnlyChange(false)}>
          All ({tracksForLangCount})
        </button>
        <button type="button" aria-pressed={forcedOnly} onClick={() => onForcedOnlyChange(true)}>
          Forced ({forcedCount})
        </button>
      </div>}
      <div className="af-subtitle-tracks">
        {visibleTracks.map(track => (
          <SubtitleTrackOption
            key={track.url}
            track={track}
            index={tracksForLang.indexOf(track)}
            selected={activeCuesUrl === track.url}
            timing={trackTimings?.[track.url]}
            onChooseTrack={onChooseTrack}
          />
        ))}
      </div>
    </section>
    {subStatus && <output className="af-meta">{subStatus}</output>}
  </div>;
}

function SubtitleTabs({
  tab,
  onSelectTab,
}: Readonly<{
  tab: 'tracks' | 'style';
  onSelectTab: (next: 'tracks' | 'style') => void;
}>) {
  const handleTabKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = nextSubtitleTab(event.key, tab);
    onSelectTab(next);
    document.getElementById(`af-sub-tab-${next}`)?.focus();
  };

  return (
    <div className="af-player-tabs" role="tablist" aria-label="Subtitle options" onKeyDown={handleTabKey}>
      <button id="af-sub-tab-tracks" type="button" role="tab" aria-selected={tab === 'tracks'} tabIndex={tab === 'tracks' ? 0 : -1} onClick={() => onSelectTab('tracks')}>Tracks</button>
      <button id="af-sub-tab-style" type="button" role="tab" aria-selected={tab === 'style'} tabIndex={tab === 'style' ? 0 : -1} onClick={() => onSelectTab('style')}>Style &amp; sync</button>
    </div>
  );
}

export function SubtitleMenu({
  menuRef,
  videoRef,
  isEmbed,
  useMobileSheets,
  activeCues,
  nativeCaptionsOn,
  subTracks,
  subLang,
  subStatus,
  rememberSubtitles,
  preferredLanguage,
  captionStyle,
  trackTimings,
  comparingTimings,
  onCompareTimings,
  controls,
  onOpen,
  onTurnOff,
  onEnableNative,
  onSelectLanguage,
  onChooseTrack,
  onChangeCaptionStyle,
}: Readonly<{
  menuRef: RefObject<HTMLDetailsElement | null>;
  videoRef: RefObject<VideoWithAudioTracks | null>;
  isEmbed: boolean;
  useMobileSheets?: boolean;
  activeCues: { url: string; cues: SubtitleCue[] } | null;
  nativeCaptionsOn: boolean;
  subTracks: SubtitleTrack[] | null;
  subLang: string;
  subStatus: string;
  rememberSubtitles: boolean;
  preferredLanguage?: string;
  captionStyle: CaptionStyle;
  trackTimings?: Record<string, TrackTimingComparison>;
  comparingTimings?: boolean;
  onCompareTimings?: () => void;
  controls: LibraryControls;
  onOpen: (target?: HTMLDetailsElement) => void;
  onTurnOff: () => void;
  onEnableNative: () => void;
  onSelectLanguage: (lang: string) => void;
  onChooseTrack: (track: SubtitleTrack) => void;
  onChangeCaptionStyle: (next: CaptionStyle) => void;
}>) {
  const [tab, setTab] = useState<'tracks' | 'style'>('tracks');
  const [forcedOnly, setForcedOnly] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const selectPortal = useRef<HTMLDivElement>(null);
  const active = Boolean(activeCues || nativeCaptionsOn);
  const buttonLabel = active ? 'Subtitles on' : 'Subtitles';
  const activeClass = active ? 'has-subtitles' : '';

  const orderedLanguages = useMemo(() => orderSubtitleLanguages(subTracks, preferredLanguage), [subTracks, preferredLanguage]);
  const tracksForLang = useMemo(() => (subTracks ?? []).filter(t => t.language === subLang), [subTracks, subLang]);
  const forcedCount = useMemo(() => tracksForLang.filter(t => t.forced).length, [tracksForLang]);
  const showForcedFilter = forcedCount > 0 && forcedCount < tracksForLang.length;

  const body = <>
    {isEmbed && <SubtitleTabs tab={tab} onSelectTab={setTab} />}

    {tab === 'tracks' || !isEmbed ? (
      <SubtitleTracksPanel
        active={active}
        isEmbed={isEmbed}
        videoRef={videoRef}
        nativeCaptionsOn={nativeCaptionsOn}
        rememberSubtitles={rememberSubtitles}
        controls={controls}
        orderedLanguages={orderedLanguages}
        subLang={subLang}
        showForcedFilter={showForcedFilter}
        forcedOnly={forcedOnly}
        tracksForLangCount={tracksForLang.length}
        forcedCount={forcedCount}
        tracksForLang={tracksForLang}
        activeCuesUrl={activeCues?.url}
        subStatus={subStatus}
        captionStyle={captionStyle}
        trackTimings={trackTimings}
        comparingTimings={comparingTimings}
        onCompareTimings={onCompareTimings}
        onChangeCaptionStyle={onChangeCaptionStyle}
        onEnableNative={onEnableNative}
        onSelectLanguage={onSelectLanguage}
        onForcedOnlyChange={setForcedOnly}
        onChooseTrack={onChooseTrack}
        onTurnOff={() => disableNativeCaptionTrack(videoRef, rememberSubtitles, controls, onTurnOff)}
      />
    ) : (
      <SubtitleStylePanel
        captionStyle={captionStyle}
        onChangeCaptionStyle={onChangeCaptionStyle}
      />
    )}
  </>;

  if (useMobileSheets) {
    return <ModalPortalContext.Provider value={selectPortal}>
      <button
        type="button"
        className={`af-player-btn af-player-utility ${activeClass}`}
        aria-label={buttonLabel}
        title={buttonLabel}
        onClick={() => { setSheetOpen(true); onOpen(); }}
      >
        <PlayerGlyph name="cc" />
      </button>
      <Dialog.Root open={sheetOpen} onOpenChange={setSheetOpen}>
        <PlayerPortal>
          <Dialog.Backdrop className="af-scrim af-sheet-scrim" />
          <Dialog.Popup className="af-mobile-sheet af-player-sheet">
            <div className="af-sheet-handle" aria-hidden="true" />
            <header className="af-sheet-head">
              <Dialog.Title>Subtitles</Dialog.Title>
              <div className="af-sheet-head-actions">
                <Dialog.Close className="af-icon-button" aria-label="Close subtitles"><Icon name="close" /></Dialog.Close>
              </div>
            </header>
            <PlayerScrollArea moreLabel={tab === 'tracks' ? 'More tracks below' : 'More subtitle options below'}><div className="af-player-subtitle-content">{body}</div></PlayerScrollArea>
            <div ref={selectPortal} className="af-modal-portal-host af-subtitle-select-portal" />
            <ModalToastHost />
          </Dialog.Popup>
        </PlayerPortal>
      </Dialog.Root>
    </ModalPortalContext.Provider>;
  }

  return <ModalPortalContext.Provider value={selectPortal}><details
    ref={menuRef}
    className="af-player-menu af-player-subtitles"
    onToggle={event => {
      if (event.currentTarget.open) onOpen(event.currentTarget);
    }}
  >
    <summary
      className={`af-player-btn af-player-utility ${activeClass}`}
      aria-label={buttonLabel}
      title={`${buttonLabel} (C)`}
    >
      <PlayerGlyph name="cc" />
    </summary>
    <div className="af-player-popup af-subtitle-popup">
      <div className="af-player-popup-head">
        <span>Subtitles</span>
      </div>
      {body}
    </div>
    <div ref={selectPortal} className="af-modal-portal-host af-subtitle-select-portal" />
  </details></ModalPortalContext.Provider>;
}
