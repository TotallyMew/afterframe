import type { PlaybackPosition } from '@afterframe/shared/playback';
import type { SubtitleCue } from '@afterframe/shared/subtitles';
import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import type { CaptionStyle } from './SubtitleMenu';

// Keep WebVTT timing in the browser, but lay out phone captions in the same
// space as provider captions so neither sits behind the custom controls.
export function MobileTrackCaptions({ videoRef, style }: Readonly<{
  videoRef: RefObject<HTMLVideoElement | null>;
  style: CaptionStyle;
}>) {
  const [text, setText] = useState('');
  const originalTimes = useRef(new WeakMap<TextTrackCue, { start: number; end: number }>());
  useEffect(() => {
    const video = videoRef.current;
    const track = video?.textTracks[0];
    if (!video || !track) return;
    const originals = originalTimes.current;
    const retime = () => {
      for (const cue of Array.from(track.cues ?? [])) {
        let original = originals.get(cue);
        if (!original) { original = { start: cue.startTime, end: cue.endTime }; originals.set(cue, original); }
        const rate = style.timingRate ?? 1;
        const start = Math.max(0, (original.start + style.offset) / rate);
        const end = Math.max(start + 0.001, (original.end + style.offset) / rate);
        if (cue.startTime !== start) cue.startTime = start;
        if (cue.endTime !== end) cue.endTime = end;
      }
    };
    const sync = () => {
      if (track.mode === 'disabled') return;
      retime();
      const native = document.pictureInPictureElement === video;
      const mode = native ? 'showing' : 'hidden';
      if (track.mode !== mode) track.mode = mode;
      // Some engines report both adjacent cues when seeking to the boundary.
      const cues = Array.from(track.activeCues ?? []).filter(cue => cue.endTime > video.currentTime) as VTTCue[];
      setText(native ? '' : cues.map(cue => cue.getCueAsHTML?.().textContent ?? cue.text).join('\n'));
    };
    sync();
    track.addEventListener('cuechange', sync);
    video.textTracks.addEventListener('change', sync);
    video.addEventListener('enterpictureinpicture', sync);
    video.addEventListener('leavepictureinpicture', sync);
    video.addEventListener('timeupdate', sync);
    video.addEventListener('seeked', sync);
    return () => {
      track.removeEventListener('cuechange', sync);
      video.textTracks.removeEventListener('change', sync);
      video.removeEventListener('enterpictureinpicture', sync);
      video.removeEventListener('leavepictureinpicture', sync);
      video.removeEventListener('timeupdate', sync);
      video.removeEventListener('seeked', sync);
      for (const cue of Array.from(track.cues ?? [])) {
        const original = originals.get(cue);
        if (original) { cue.startTime = original.start; cue.endTime = original.end; }
      }
      if (track.mode === 'hidden') track.mode = 'showing';
    };
  }, [videoRef, style.offset, style.timingRate]);
  return text ? <div className="af-player-caption" data-size={style.size} data-bg={style.bg} aria-hidden="true">
    <div className="af-player-caption-cue"><span>{text}</span></div>
  </div> : null;
}

export function subtitleClockTime(position: PlaybackPosition, elapsedMs: number, playbackRate: number): number {
  // Stop predicting when progress stops arriving (buffering or a suspended iframe).
  const elapsed = position.paused || position.seeking ? 0 : Math.max(0, Math.min(500, elapsedMs)) / 1000;
  return Math.min(position.duration, position.currentTime + elapsed * playbackRate);
}

const prefixMaxEndCache = new WeakMap<SubtitleCue[], Float64Array>();

function getPrefixMaxEnd(cues: SubtitleCue[]): Float64Array {
  const cached = prefixMaxEndCache.get(cues);
  if (cached && cached.length === cues.length) return cached;
  const maxEnd = new Float64Array(cues.length);
  let running = -Infinity;
  for (let i = 0; i < cues.length; i++) {
    if (cues[i].end > running) running = cues[i].end;
    maxEnd[i] = running;
  }
  prefixMaxEndCache.set(cues, maxEnd);
  return maxEnd;
}

export function findActiveCues(cues: SubtitleCue[] | undefined, lookupTime: number): SubtitleCue[] {
  if (!cues?.length) return [];
  let low = 0;
  let high = cues.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (cues[mid].start <= lookupTime) low = mid + 1;
    else high = mid;
  }
  const prefixMaxEnd = getPrefixMaxEnd(cues);
  const matched: SubtitleCue[] = [];
  for (let i = low - 1; i >= 0 && prefixMaxEnd[i] > lookupTime; i--) {
    const cue = cues[i];
    if (lookupTime >= cue.start && lookupTime < cue.end) matched.push(cue);
  }
  matched.reverse();
  return matched;
}

export function findActiveCaptionText(cues: SubtitleCue[] | undefined, lookupTime: number): string {
  return findActiveCues(cues, lookupTime).map(cue => cue.text).join('\n');
}

function hasExplicitCoords(cue: SubtitleCue): boolean {
  const pos = cue.pos;
  if (!pos) return false;
  return pos.line !== undefined || pos.position !== undefined || (pos.anchor !== undefined && pos.anchor !== 2 && pos.anchor !== 8);
}

export function partitionActiveCues(active: SubtitleCue[]): {
  positioned: SubtitleCue[];
  top: SubtitleCue[];
  bottom: SubtitleCue[];
} {
  const positioned: SubtitleCue[] = [];
  const top: SubtitleCue[] = [];
  const bottom: SubtitleCue[] = [];
  const hasShortDialogue = active.some(c => !c.pos?.isSign && (c.end - c.start) < 6);
  const hasMultiple = active.length > 1;
  for (const cue of active) {
    if (hasExplicitCoords(cue)) {
      positioned.push(cue);
      continue;
    }
    const isLongOverlay = (cue.end - cue.start) >= 8 && hasShortDialogue;
    const isTopAnchor = cue.pos?.anchor === 8;
    const isSeparatedSign = Boolean(cue.pos?.isSign) && (hasMultiple || /^\[[^\]\n]+\]$/.test(cue.text.trim()));
    if (isTopAnchor || isLongOverlay || isSeparatedSign) {
      top.push(cue);
    } else {
      bottom.push(cue);
    }
  }
  return { positioned, top, bottom };
}

function positionedCueStyle(cue: SubtitleCue): CSSProperties {
  const pos = cue.pos ?? {};
  const anchor = pos.anchor;
  let top = pos.line;
  let left = pos.position;
  let tx = '-50%';
  let ty = '-50%';
  let textAlign: CSSProperties['textAlign'] = pos.align === 'start' ? 'left' : pos.align === 'end' ? 'right' : 'center';

  if (anchor !== undefined && top === undefined && left === undefined) {
    const col = (anchor - 1) % 3; // 0: left, 1: center, 2: right
    const row = Math.floor((anchor - 1) / 3); // 0: bottom, 1: middle, 2: top
    left = col === 0 ? 8 : col === 2 ? 92 : 50;
    top = row === 2 ? 8 : row === 1 ? 50 : 90;
    tx = col === 0 ? '0%' : col === 2 ? '-100%' : '-50%';
    ty = row === 2 ? '0%' : row === 0 ? '-100%' : '-50%';
    textAlign = col === 0 ? 'left' : col === 2 ? 'right' : 'center';
  } else {
    if (top === undefined) top = 88;
    if (left === undefined) left = 50;
    if (pos.align === 'start') tx = '0%';
    else if (pos.align === 'end') tx = '-100%';
    if (top <= 15) ty = '0%';
    else if (top >= 85) ty = '-100%';
  }

  return {
    top: `${top}%`,
    left: `${left}%`,
    transform: `translate(${tx}, ${ty})`,
    textAlign,
  };
}

function sameCueSlice(a: SubtitleCue[], b: SubtitleCue[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function SubtitleOverlay({ cues, position, playbackRate, style, videoRef }: Readonly<{
  cues: SubtitleCue[];
  position: PlaybackPosition;
  playbackRate: number;
  style: CaptionStyle;
  videoRef?: RefObject<HTMLVideoElement | null>;
}>) {
  const [active, setActive] = useState<SubtitleCue[]>([]);
  const anchorRef = useRef<{ sample: PlaybackPosition; position: PlaybackPosition; at: number; rate: number } | null>(null);
  const timingRate = style.timingRate ?? 1;
  useEffect(() => {
    const now = performance.now();
    const previous = anchorRef.current;
    if (!previous || previous.sample !== position) {
      anchorRef.current = { sample: position, position, at: now, rate: playbackRate };
    } else if (previous.rate !== playbackRate) {
      anchorRef.current = { sample: position, position: { ...position, currentTime: subtitleClockTime(previous.position, now - previous.at, previous.rate) }, at: now, rate: playbackRate };
    }
    const anchor = anchorRef.current!;
    let frame: number | undefined;
    const draw = () => {
      const elapsed = performance.now() - anchor.at;
      const time = videoRef?.current?.currentTime ?? subtitleClockTime(anchor.position, elapsed, anchor.rate);
      const next = findActiveCues(cues, time * timingRate - style.offset);
      setActive(prev => (sameCueSlice(prev, next) ? prev : next));
      if (!position.paused && !position.seeking && (videoRef?.current || elapsed < 500)) frame = requestAnimationFrame(draw);
    };
    draw();
    return () => { if (frame !== undefined) cancelAnimationFrame(frame); };
  }, [cues, position, playbackRate, timingRate, style.offset, videoRef]);

  if (!active.length) return null;
  const { positioned, top, bottom } = partitionActiveCues(active);

  // Only this small overlay updates between progress messages, not the player UI.
  return <>
    {positioned.map((cue, idx) => (
      <div
        key={`pos-${cue.start}-${cue.end}-${idx}`}
        className="af-player-caption af-player-caption-positioned"
        data-size={style.size}
        data-bg={style.bg}
        style={positionedCueStyle(cue)}
        aria-hidden="true"
      >
        <div className="af-player-caption-cue"><span>{cue.text}</span></div>
      </div>
    ))}
    {top.length > 0 && (
      <div className="af-player-caption af-player-caption-top" data-size={style.size} data-bg={style.bg} aria-hidden="true">
        {top.map((cue, idx) => (
          <div key={`top-${cue.start}-${cue.end}-${idx}`} className="af-player-caption-cue"><span>{cue.text}</span></div>
        ))}
      </div>
    )}
    {bottom.length > 0 && (
      <div className="af-player-caption" data-size={style.size} data-bg={style.bg} aria-hidden="true">
        {bottom.map((cue, idx) => (
          <div key={`bot-${cue.start}-${cue.end}-${idx}`} className="af-player-caption-cue"><span>{cue.text}</span></div>
        ))}
      </div>
    )}
  </>;
}
