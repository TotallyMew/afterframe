import type { PlaybackPosition } from '@afterframe/shared/playback';
import type { SubtitleCue } from '@afterframe/shared/subtitles';
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { CaptionStyle } from './SubtitleMenu';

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

export function findActiveCaptionText(cues: SubtitleCue[] | undefined, lookupTime: number): string {
  if (!cues?.length) return '';
  let low = 0;
  let high = cues.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (cues[mid].start <= lookupTime) low = mid + 1;
    else high = mid;
  }
  const prefixMaxEnd = getPrefixMaxEnd(cues);
  const matched: string[] = [];
  for (let i = low - 1; i >= 0 && prefixMaxEnd[i] > lookupTime; i--) {
    const cue = cues[i];
    if (lookupTime >= cue.start && lookupTime < cue.end) matched.push(cue.text);
  }
  matched.reverse();
  return matched.join('\n');
}

export function SubtitleOverlay({ cues, position, playbackRate, style, videoRef }: Readonly<{
  cues: SubtitleCue[];
  position: PlaybackPosition;
  playbackRate: number;
  style: CaptionStyle;
  videoRef?: RefObject<HTMLVideoElement | null>;
}>) {
  const [text, setText] = useState('');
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
      setText(findActiveCaptionText(cues, time * timingRate - style.offset));
      if (!position.paused && !position.seeking && (videoRef?.current || elapsed < 500)) frame = requestAnimationFrame(draw);
    };
    draw();
    return () => { if (frame !== undefined) cancelAnimationFrame(frame); };
  }, [cues, position, playbackRate, timingRate, style.offset, videoRef]);

  // Only this small overlay updates between progress messages, not the player UI.
  return text ? <div className="af-player-caption" data-size={style.size} data-bg={style.bg} aria-hidden="true"><span>{text}</span></div> : null;
}
