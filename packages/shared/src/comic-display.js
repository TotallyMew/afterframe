const languageNames = new Intl.DisplayNames(undefined, { type: 'language', fallback: 'code' });
const providers = new Map([
  ['weeb', 'Weeb Central'],
  ['scans', 'Manga Scans'],
  ['atsu', 'Atsumaru'],
  ['pill', 'MangaPill'],
]);

export function comicLanguage(code) {
  try { return languageNames.of(code) || code; }
  catch { return code; }
}

export function comicEditionCredit(chapter) {
  const group = chapter.groups?.map(entry => typeof entry === 'string' ? entry : entry?.name).filter(Boolean).join(' · ');
  const provider = providers.get(chapter.id.split('-')[0]);
  return provider ? [provider, group].filter(Boolean).join(' · ') : group || chapter.source || '';
}

export function groupComicEditions(chapters) {
  const groups = new Map();
  for (const chapter of chapters) {
    const key = chapter.number != null && chapter.number !== '' ? String(chapter.number) : String(chapter.id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(chapter);
  }
  return [...groups.values()];
}
