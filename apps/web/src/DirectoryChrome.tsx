import { useEffect, useId, type InputHTMLAttributes, type ReactNode } from 'react';
import { routeWithParams, webHref } from './catalog';
import { Icon } from './components';
import { AfSelect } from './UiControls';

export const runtimeOptions = [['short', 'Under 90 min'], ['standard', '90–119 min'], ['long', '120–149 min'], ['epic', '150 min and up']] as const;

export function SelectField({ label, name, value = '', options, empty, onChange }: Readonly<{
  label: string;
  name: string;
  value?: string;
  options: readonly (readonly [string, string])[];
  empty?: string;
  onChange?: (value: string) => void;
}>) {
  const labelId = useId();
  const selectOptions = [
    ...(empty ? [{ value: '', label: empty }] : []),
    ...options.map(([key, text]) => ({ value: key, label: text })),
  ];
  return <div className="af-field-group">
    <span className="af-field-label" id={labelId}>{label}</span>
    <AfSelect
      name={name}
      defaultValue={onChange ? undefined : value}
      value={onChange ? value : undefined}
      onChange={onChange}
      ariaLabelledBy={labelId}
      options={selectOptions}
    />
  </div>;
}

export function InputField({ label, ...props }: Readonly<{ label: string } & InputHTMLAttributes<HTMLInputElement>>) {
  return <label className="af-field-group">{label}<input className="af-input" {...props} /></label>;
}

export function PageHeading({ title, children }: Readonly<{ title: string; children?: ReactNode }>) {
  useEffect(() => { document.title = `${title} · Afterframe`; }, [title]);
  return <header className="af-directory-heading"><h1>{title}</h1>{children && <p className="af-meta">{children}</p>}</header>;
}

export function RouteTabs({ tabs, active, label }: Readonly<{ tabs: readonly (readonly [string, string])[]; active: string; label: string }>) {
  return <nav className="af-route-tabs" aria-label={label}>
    {tabs.map(([href, title]) => <a href={webHref(href)} key={href} aria-current={href === active ? 'page' : undefined}>{title}</a>)}
  </nav>;
}

export function CollectionTabs({ type, active }: Readonly<{ type: 'anime' | 'tv'; active: string }>) {
  return <RouteTabs label={type === 'anime' ? 'Anime collection' : 'TV collection'} active={active} tabs={[
    ...(type === 'anime' ? [['anime', 'Seasonal'], ['anime?view=all', 'All anime']] as const : [['tv', 'All TV shows']] as const),
    [`${type}?view=schedule`, 'Weekly airing schedule'],
  ]} />;
}

const resultFilterLabels: Record<string, (value: string) => string> = {
  query: value => `Title: ${value}`,
  q: value => `Search: ${value}`,
  category: value => value,
  genre: value => value,
  decade: value => `${value}s`,
  imdb: value => `IMDb ≥ ${value}`,
  from: value => `From ${value}`,
  to: value => `Through ${value}`,
  runtime: value => runtimeOptions.find(([key]) => key === value)?.[1] ?? '',
  after: value => `Added from ${value}`,
  before: value => `Added through ${value}`,
  rating: value => `Personal rating ≥ ${value}`,
  coverage: value => ({ unstarted: 'Unstarted', started: 'Started', complete: 'Complete' })[value] ?? '',
};

export function ResultsSummary({ count, route, filters, clear, clearSearch, labels = {}, loading = false }: Readonly<{
  count?: number | null; route: string; filters: URLSearchParams; clear: string; clearSearch?: string; loading?: boolean;
  labels?: Record<string, (value: string) => string>;
}>) {
  const display = { ...resultFilterLabels, ...labels };
  const active = [...filters].flatMap(([key, value]) => {
    if (!value) return [];
    const label = display[key]?.(value);
    return label ? [{ key, label }] : [];
  });
  const remove = (key: string) => {
    if (key === 'q' && clearSearch) return clearSearch;
    const remaining = new URLSearchParams(filters);
    remaining.delete(key);
    remaining.delete('page');
    return remaining.size ? webHref(routeWithParams(route, remaining)) : clear;
  };
  if (count == null && !active.length && !loading) return null;
  const noun = count === 1 ? 'title' : 'titles';
  const countText = loading ? 'Loading titles…' : count == null ? '' : `${count.toLocaleString()} ${noun}`;
  return <div className="af-results-bar">
    {(count != null || loading) && <output className="af-meta af-results-count">{countText}</output>}
    {active.length > 0 && <>
      <ul className="af-applied-filters" aria-label="Applied filters">
        {active.map(({ key, label }) => <li key={key}><a href={remove(key)} aria-label={`Remove filter ${label}`}>{label}<Icon name="close" /></a></li>)}
      </ul>
      <a className="af-text-link" href={clear}>Clear filters</a>
    </>}
  </div>;
}
