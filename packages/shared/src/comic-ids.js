export const comicIdSource = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
export const weebIdSource = '[0-7][0-9a-hjkmnp-tv-z]{25}';
export const chapterNumberSource = String.raw`[0-9]{1,5}(?:\.[0-9]{1,4})?`;
export const comicChapterIdSource = `(?:${comicIdSource}|weeb-${weebIdSource}|scans-${chapterNumberSource}|atsu-[A-Za-z0-9_-]{1,64}~${chapterNumberSource}|pill-[1-9][0-9]{0,9}-[0-9]{1,16})`;
export const comicIdPattern = new RegExp(`^${comicIdSource}$`);
export const comicChapterIdPattern = new RegExp(`^${comicChapterIdSource}$`);
