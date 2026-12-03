# Afterframe Roadmap

This roadmap tracks the curated 26-feature plan for Afterframe, ordered by shared architectural dependencies.

---

## Phase 1 — What's New, Reader Foundations & Discovery Quick Wins

- [x] **#60 What's New / New Features Section** — Built-in release highlights dialog, unread dot in Header/Browse/Footer, and `/whats-new` page so users can discover new features at a glance.
- [x] **#32 Auto-Sync Reader Progress to Library Status** — Automatically mark manga as `Reading` when reading starts (configurable in Settings) and `Completed` on the final chapter.
- [x] **#54 Reading Speed & Unified Time Stats** — Track active reading time and chapters/pages read inside `ComicReader`, surfacing reading hours and pace in Library Stats and manga pages.
- [x] **#5 "Pick Something to Watch" Randomizer** — Filter *Plan to Watch*, *Plan to Read*, or any custom folder by media type, genre, and max runtime, then roll a pick.
- [x] **#7 Binge / Pacing Estimator** — Remaining watch/read time and estimated finish date on series and manga pages based on personal watch/reading pace.
- [x] **#14 Clickable Cast, Directors & Studios** — Link credits and studios on detail pages to `/person/:id` and `/studio/:id` filmography pages with library badges and personal affinity stats.

---

## Phase 2 — Cross-Media Graph & Deep Discovery

- [x] **#15 Movie Collections & Franchise Watch Orders** — TMDB `belongs_to_collection` sets and AniList franchise trees (prequels, sequels, canon films) with progress rings.
- [x] **#11 Anime → Manga Handoff (*"Continue in the Manga"*)** — Link finished anime directly to the source manga and approximate handoff chapter with one-click reader jump.
- [x] **#12 Adaptation & Universe Links** — Cross-link manga ↔ anime ↔ live-action TV/movies across mediums.
- [x] **#17 Episode-Level Ratings & IMDb Episode Rating Heatmap** — Season-by-season score grid alongside personal 1–10 episode ratings and Catalog/My ratings toggle.
- [x] **#16 Watchlist-Aware Recommendations** — Seed focused recommendation shelves from selected favorites or a custom folder.
- [x] **#48 Seasonal Lineup Tracker** — Per-season airing board (*Winter/Spring/Summer/Fall*) tracking pickups, drops, and end-of-season wrap-ups.

---

## Phase 3 — Library Depth & Smart Organization

*Bundles personal-library schema additions into a single SQLite + PostgreSQL migration.*

- [x] **#3 Personal Notes & Micro-Reviews** — Spoiler-tagged notes and mini-reviews on titles, ratings, and individual episodes.
- [x] **#6 Rewatch Runs** — Fresh Episode 1 progress tracks without overwriting original completion dates or watch history.
- [x] **#8 Ranked Lists & Poster Strips** — Ordered `#1, #2, #3…` folders with drag-and-drop ranking and exportable poster collage cards.
- [x] **#50 Head-to-Head Rating & Rank Helper** — Optional pairwise comparison prompt (*"Better than X or Y?"*) to calibrate ratings and place items in ranked lists.
- [x] **#9 Smart (Dynamic) Folders** — Saved rule-based folders that auto-populate from library and catalog filters.
- [x] **#4 Deeper Stats & "Year in Review"** — 1–10 score distribution chart, top genres/decades, monthly activity calendar, and unified watch + reading hours.

---

## Phase 4 — Daily Loop, Manga Alerts & Offline Reading

- [x] **#18 Manga Chapter Release Notifications** — Poll followed manga for new chapters in preferred language and unify alerts inside Notifications.
- [x] **#13 Unified Daily "Up Next" Queue** — Combined Home queue blending next unwatched episode and next unread chapter, prioritizing fresh releases.
- [x] **#30 Offline Chapter Caching** — IndexedDB chapter storage with cache management inside `ComicReader` and manga detail pages.
- [x] **#53 Smart Auto-Cache (*"Keep Next 5 Chapters Ready"*)** — Hands-free pre-caching of upcoming chapters (including newly released chapters) with automatic cleanup once read.

---

## Phase 5 — Flagship Living-Room & Real-Time Systems

- [x] **#23 Watch Party (Synced Rooms)** — Lightweight SSE rooms for synchronized playback, host-only toggle, chat, and reactions across self-hosted friends and family.
- [x] **#39 10-Foot TV / Couch Mode** — Full-app D-pad/Arrow spatial navigation, living-room focus styling, and QR-code phone pairing at `/couch`.
- [x] **#58 Phone-as-Remote Second Screen** — Reuses real-time SSE + QR pairing at `/remote/:code` so a phone acts as a live remote, keyboard search, and now-playing companion.
- [x] **#59 TV Cinema Ambient Screensaver** — Idle editorial backdrop showcase of *Plan to Watch* or *10/10 Favorites* with live clock and one-click play.
