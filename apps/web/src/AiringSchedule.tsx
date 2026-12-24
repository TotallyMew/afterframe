import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { CollectionTabs, PageHeading, SelectField } from './DirectoryChrome';
import { Artwork, Icon } from './components';
import { request, routeWithParams, webHref } from './catalog';
import { currentLocationHref } from './router';
import { airingCountdown, airingWeek, localDayKey, type AiringEntry } from './airing';
import './airing.css';
import { FilterPopover, MobileFilterSheet, SwitchField, ViewToggle, COMPACT_BROWSE_QUERY, useMediaQuery } from './UiControls';
import type { LibraryControls } from './library';
import { ScheduleDetails } from './ScheduleDetails';
import { EmptyState } from './EmptyState';

const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' });
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function scheduleHref(entry: AiringEntry) {
  if (!/^(tv|movie)\/[1-9]\d{0,9}$/.test(entry.catalog || '')) return null;
  const params = new URLSearchParams({ back: currentLocationHref() });
  if (entry.catalog?.startsWith('tv/') && entry.catalogSeason) params.set('season', String(entry.catalogSeason));
  return webHref(routeWithParams(entry.catalog!, params));
}

function ScheduleEntry({ entry, now, next, onOpen }: Readonly<{ entry: AiringEntry; now: number; next: boolean; onOpen: (entry: AiringEntry, invoker: HTMLAnchorElement) => void }>) {
  const date = new Date(entry.airingAt * 1000);
  const poster = /^https:\/\/(s4\.anilist\.co|static\.tvmaze\.com|image\.tmdb\.org)\//.test(entry.poster || '') ? entry.poster : undefined;
  const episode = entry.episode ? `Ep ${entry.episode}` : 'Special';
  const label = entry.season ? `S${entry.season} · ${episode}` : episode;
  const href = scheduleHref(entry);
  const aired = entry.timeKnown ? entry.airingAt * 1000 <= now : localDayKey(date) < localDayKey(new Date(now));
  function open(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpen(entry, event.currentTarget);
  }
  const content = <>
      <span className="af-airing-art"><Artwork src={poster} loading="lazy" width={38} height={55} fallback={<Icon name="film" />} /></span>
      <span className="af-airing-copy">
        <strong title={entry.title}>{entry.title}</strong>
        <span className="af-airing-episode">{label} · <time dateTime={date.toISOString()} title={fullDate.format(date)}>{entry.timeKnown ? clock.format(date) : 'Time TBA'}</time></span>
        <span className={`af-airing-status${aired ? ' is-aired' : ''}`}>{next ? 'Next up · ' : ''}{aired ? 'Aired' : entry.timeKnown ? airingCountdown(entry.airingAt, now) : shortDate.format(date)}</span>
        {entry.network && <span className="af-airing-time">{entry.network}</span>}
        {!href && <span className="af-airing-time">Not in catalog</span>}
      </span>
  </>;
  return <li className={`${aired ? 'is-aired' : 'is-upcoming'}${next ? ' is-next' : ''}`}>
    {href ? <a className="af-airing-entry" href={href} aria-haspopup="dialog" onClickCapture={open}>{content}</a>
      : <div className="af-airing-entry is-unavailable" title="This title has no match in the connected catalog.">{content}</div>}
  </li>;
}

function SchedulePlaceholders() {
  return <ul aria-hidden="true" className="af-airing-placeholders">
    {[0, 1, 2].map(index => <li key={index}>
      <div className="af-airing-entry">
        <span className="af-airing-art" />
        <span className="af-airing-copy">
          <span className="af-airing-placeholder-title" />
          <span className="af-airing-placeholder-episode" />
          <span className="af-airing-placeholder-status" />
        </span>
      </div>
    </li>)}
  </ul>;
}

export function AiringSchedulePage({ type, controls }: Readonly<{ type: 'anime' | 'tv'; controls?: LibraryControls }>) {
  const [now, setNow] = useState(Date.now);
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [data, setData] = useState<AiringEntry[]>();
  const [showUnavailable, setShowUnavailable] = useState(false);
  const [includeShortsAndKids, setIncludeShortsAndKids] = useState(false);
  const [libraryOnly, setLibraryOnly] = useState(false);
  const [view, setView] = useState<'week' | 'list'>();
  const [selected, setSelected] = useState<AiringEntry>();
  const invoker = useRef<HTMLElement | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const compact = useMediaQuery(COMPACT_BROWSE_QUERY);
  const mode = view || (compact ? 'list' : 'week');
  const [unavailableCount, setUnavailableCount] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const board = useRef<HTMLDivElement>(null);
  const today = localDayKey(new Date(now));
  const week = useMemo(() => airingWeek(new Date(now), offset), [today, offset]); // eslint-disable-line react-hooks/exhaustive-deps
  const from = week.start.getTime() / 1000;
  const to = week.end.getTime() / 1000;

  useEffect(() => {
    let timer: number | undefined;
    let lastRefresh = Date.now();
    const tick = () => {
      if (document.hidden) return;
      const time = Date.now();
      setNow(time);
      if (time - lastRefresh >= 5 * 60000) {
        lastRefresh = time;
        setRetry(value => value + 1);
      }
    };
    const visibility = () => {
      window.clearInterval(timer);
      if (!document.hidden) {
        tick();
        timer = window.setInterval(tick, 30000);
      }
    };
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  const lastScopeKey = useRef('');

  useEffect(() => {
    const task = new AbortController();
    const scopeKey = `${type}:${from}:${to}:${showUnavailable ? 1 : 0}:${includeShortsAndKids ? 1 : 0}`;
    if (lastScopeKey.current !== scopeKey) {
      lastScopeKey.current = '';
      setLoading(true);
      setData(undefined);
    }
    setError('');
    const params = new URLSearchParams({ type, from: String(from), to: String(to) });
    if (type === 'anime' && showUnavailable) params.set('includeUnavailable', '1');
    if (type === 'anime' && includeShortsAndKids) params.set('includeShortsAndKids', '1');
    request<{ results: AiringEntry[]; unavailableCount?: number }>(`/api/airing-schedule?${params}`, { signal: task.signal })
      .then(result => {
        if (!Array.isArray(result.results) || result.results.some(entry => !entry || typeof entry.title !== 'string' || !Number.isFinite(entry.airingAt))) {
          throw new Error('Could not read the airing schedule. Please try again.');
        }
        if (!task.signal.aborted) {
          lastScopeKey.current = scopeKey;
          setData(result.results);
          setUnavailableCount(result.unavailableCount ?? 0);
        }
      })
      .catch(cause => { if (!task.signal.aborted) setError(cause.message); })
      .finally(() => { if (!task.signal.aborted) setLoading(false); });
    return () => task.abort();
  }, [type, from, to, retry, showUnavailable, includeShortsAndKids]);

  // On compact screens start at today, while retaining the Sunday–Saturday reading order.
  useEffect(() => {
    const container = board.current;
    const column = container?.querySelector<HTMLElement>('[data-today="true"]');
    if (mode === 'week' && container && column) container.scrollLeft = column.offsetLeft - container.offsetLeft;
  }, [from, data, mode]);

  const libraryKeys = new Set(libraryOnly && controls ? [...Object.keys(controls.library.saved), ...Object.keys(controls.library.watched), ...Object.keys(controls.library.progress)].map(key => key.split('/')[0]) : []);
  const visible = [...(data ?? [])].filter(entry => !libraryOnly || libraryKeys.has((entry.catalog || '').replace('/', '-'))).sort((a, b) => a.airingAt - b.airingAt || a.title.localeCompare(b.title));
  const next = visible.find(entry => entry.timeKnown && entry.airingAt * 1000 > now)?.id;
  const groups = new Map(week.days.map(date => [localDayKey(date), [] as AiringEntry[]]));
  for (const entry of visible) groups.get(localDayKey(new Date(entry.airingAt * 1000)))?.push(entry);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll('_', ' ');
  const weekEnd = week.days[6];
  const weekLabel = `${shortDate.format(week.start)} – ${week.start.getMonth() === weekEnd.getMonth() ? new Intl.DateTimeFormat(undefined, { day: 'numeric' }).format(weekEnd) : shortDate.format(weekEnd)}`;
  const filterCount = Number(includeShortsAndKids) + Number(showUnavailable);
  const additionalFilters = <div className="af-airing-filters">
    <SwitchField label="Include shorts & children's anime" checked={includeShortsAndKids} onChange={setIncludeShortsAndKids} />
    <SwitchField label="Show unavailable titles" description={unavailableCount ? `${unavailableCount} without a catalog match this week` : undefined} checked={showUnavailable} onChange={setShowUnavailable} />
  </div>;
  const emptyMessage = libraryOnly ? 'No titles from your library are scheduled this week.' : type === 'anime' && !showUnavailable && unavailableCount > 0
    ? 'No catalog titles are scheduled for this week. Enable “Show unavailable titles” to see more releases.'
    : type === 'anime' ? 'No episodes match these filters this week. Try changing the filters or week.'
    : 'No catalog-matched weekly scripted episodes are scheduled for this week. Try another week.';

  return <div className="af-wrap af-directory af-airing-page">
    <PageHeading title={type === 'anime' ? 'Anime' : 'TV Shows'} />
    <div className="af-catalog-tools">
      <CollectionTabs type={type} active={`${type}?view=schedule`} />
      <div className="af-field-bar af-airing-controls">
        {controls && <SelectField label="Titles" name="scope" value={libraryOnly ? 'library' : 'all'} options={[
          ['all', 'All titles'], ['library', 'My library'],
        ]} onChange={value => setLibraryOnly(value === 'library')} />}
        <div className="af-field-group af-airing-week-field">
          <span className="af-field-label">Week</span>
          <div className="af-airing-navigation" aria-label="Schedule week">
            <button className="af-icon-button" type="button" aria-label="Previous week" disabled={offset <= -4} onClick={() => setOffset(value => value - 1)}><Icon name="left" /></button>
            <span>{weekLabel}</span>
            <button className="af-icon-button" type="button" aria-label="Next week" disabled={offset >= 4} onClick={() => setOffset(value => value + 1)}><Icon name="right" /></button>
          </div>
        </div>
        {type === 'anime' && (compact
          ? <MobileFilterSheet open={filtersOpen} onOpenChange={setFiltersOpen} activeCount={filterCount}>{additionalFilters}</MobileFilterSheet>
          : <FilterPopover open={filtersOpen} onOpenChange={setFiltersOpen} activeCount={filterCount}>{additionalFilters}</FilterPopover>)}
        {offset !== 0 && <button className="af-button af-secondary" type="button" onClick={() => setOffset(0)}>This week</button>}
        <ViewToggle label="Schedule layout" value={mode} onChange={setView} options={[
          { value: 'week', label: 'Week view', icon: <Icon name="grid" /> },
          { value: 'list', label: 'List view', icon: <Icon name="list" /> },
        ]} />
      </div>
    </div>
    <section className="af-airing" aria-labelledby="airing-heading">
      <h2 id="airing-heading" className="sr-only">Weekly airing schedule</h2>
      <div className="af-results-bar">
        {loading && <output className="af-meta af-results-count">Loading weekly schedule…</output>}
        {!loading && !error && <output className="af-meta af-results-count">{visible.length} {visible.length === 1 ? 'episode' : 'episodes'} this week</output>}
        <p className="af-meta af-airing-context">{type === 'tv' ? 'Weekly scripted series from US broadcasts & global streaming services' : 'Japanese weekly series'} · {timezone}</p>
      </div>
      {error && <p className="af-state" role="alert">{error} <button className="af-text-link" type="button" onClick={() => setRetry(value => value + 1)}>Retry</button></p>}
      {!error && <>
        {!loading && visible.length === 0 ? <EmptyState icon="clock" title="No episodes this week" description={emptyMessage} actions={libraryOnly ? <button className="af-button af-primary" onClick={() => setLibraryOnly(false)}>Show all titles</button> : undefined} />
          : <div className={`af-airing-board${mode === 'list' ? ' is-list' : ''}`} ref={board} role="region" aria-label="Seven-day airing schedule" aria-busy={loading} tabIndex={0}>
          {week.days.map(date => {
            const key = localDayKey(date);
            const isToday = key === today;
            const entries = groups.get(key)!;
            const nextIndex = entries.findIndex(entry => entry.airingAt * 1000 > now);
            const markerIndex = nextIndex < 0 ? entries.length : nextIndex;
            const marker = <li className="af-airing-now"><time dateTime={new Date(now).toISOString()}>Now · {clock.format(now)}</time></li>;
            return <section key={key} className="af-airing-day" data-today={isToday} aria-label={`${weekday.format(date)}, ${shortDate.format(date)}${isToday ? ', today' : ''}`}>
              <header><h3>{weekday.format(date)}{isToday && <span>Today</span>}</h3><time dateTime={key}>{shortDate.format(date)}</time></header>
              {loading ? <SchedulePlaceholders /> : entries.length ? <ul>{entries.map((entry, index) => <Fragment key={entry.id}>
                {isToday && index === markerIndex && marker}
                <ScheduleEntry entry={entry} now={now} next={entry.id === next} onOpen={(entry, anchor) => { invoker.current = anchor; setSelected(entry); }} />
              </Fragment>)}{isToday && markerIndex === entries.length && marker}</ul> : <p className="af-airing-empty">No episodes scheduled</p>}
            </section>;
          })}
        </div>}
      </>}
      <p className="af-meta af-airing-source">Schedule data by {type === 'anime' ? <a href="https://anilist.co">AniList</a> : <><a href="https://www.tvmaze.com">TVmaze</a> · <a href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA</a></>}. Broadcast times may differ from streaming availability.</p>
    </section>
    {selected && scheduleHref(selected) && <ScheduleDetails entry={selected} type={type} controls={controls} href={scheduleHref(selected)!} returnFocus={invoker.current} onClose={() => setSelected(undefined)} />}
  </div>;
}
