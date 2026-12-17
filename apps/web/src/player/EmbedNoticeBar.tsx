import { animePlayers, type AnimeProvider } from './types';

export function EmbedNoticeBar({
  provider,
  providerControls = false,
  embedStatus,
  streamMeta,
  fallbackNotice,
  sourceOptions,
  onSelectProvider,
  onReturnToAfterframeControls,
}: Readonly<{
  provider: AnimeProvider;
  providerControls?: boolean;
  embedStatus: { message: string; canRetry: boolean };
  streamMeta?: string;
  fallbackNotice?: string;
  sourceOptions?: readonly AnimeProvider[];
  onSelectProvider?: (next: AnimeProvider) => void;
  onReturnToAfterframeControls?: () => void;
}>) {
  const isExternalControls = provider === 'aniflow' || provider === 'binge' || (provider === 'cinesrc' && providerControls);
  const modeLabel = isExternalControls ? 'External controls' : (streamMeta || 'Afterframe controls');
  const detail = fallbackNotice
    || embedStatus.message
    || (
      provider === 'cinesrc' && providerControls
        ? 'CineSrc controls are active so quality and server switching work.'
        : isExternalControls
          ? `${animePlayers[provider].label} handles playback controls for this stream.`
          : `Streaming via ${animePlayers[provider].label}.`
    );
  const hasSourceSwitcher = Boolean(sourceOptions && sourceOptions.length > 1 && onSelectProvider);
  const hasReturnAction = provider === 'cinesrc' && providerControls && Boolean(onReturnToAfterframeControls);

  return <div className="af-embed-notice" data-mode={isExternalControls ? 'external' : 'afterframe'}>
    <div className="af-embed-notice-info">
      <span className="af-source-badge" data-external={isExternalControls || undefined}>
        {animePlayers[provider].label} · {modeLabel}
      </span>
      <output className="af-embed-notice-text">{detail}</output>
    </div>
    {(hasSourceSwitcher || hasReturnAction) && (
      <div className="af-actions af-source-actions">
        {hasSourceSwitcher && (
          <div className="af-source-switcher" role="group" aria-label="Video source">
            {sourceOptions!.map(option => (
              <button
                key={option}
                type="button"
                className="af-button af-secondary af-source-btn"
                aria-pressed={provider === option}
                onClick={() => onSelectProvider!(option)}
              >
                {animePlayers[option].label}
              </button>
            ))}
          </div>
        )}
        {hasReturnAction && (
          <button type="button" className="af-button af-secondary af-source-btn" onClick={onReturnToAfterframeControls}>
            Return to Afterframe controls
          </button>
        )}
      </div>
    )}
  </div>;
}
