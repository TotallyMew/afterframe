import { animePlayers, type AnimeProvider } from './types';

export function EmbedNoticeBar({
  provider,
  embedStatus,
  streamMeta,
  fallbackNotice,
}: Readonly<{
  provider: AnimeProvider;
  embedStatus: { message: string; canRetry: boolean };
  streamMeta?: string;
  fallbackNotice?: string;
}>) {
  const isExternalControls = provider === 'aniflow' || provider === 'binge';
  const modeLabel = isExternalControls ? 'External controls' : (streamMeta || 'Afterframe controls');
  const detail = fallbackNotice
    || embedStatus.message
    || (
      isExternalControls
        ? `${animePlayers[provider].label} handles playback controls for this stream.`
        : `Streaming via ${animePlayers[provider].label}.`
    );

  return <div className="af-embed-notice" data-mode={isExternalControls ? 'external' : 'afterframe'}>
    <div className="af-embed-notice-info">
      <span className="af-source-badge" data-external={isExternalControls || undefined}>
        {animePlayers[provider].label} · {modeLabel}
      </span>
      <output className="af-embed-notice-text">{detail}</output>
    </div>
  </div>;
}
