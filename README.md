<div align="center">
  <img src="afterframe/public/art/favicon.svg" alt="Afterframe logo" width="64" height="64" />
  <h1>Afterframe</h1>
  <p><strong>A personal home for everything you watch and read.</strong></p>
  <p>Discover movies, TV, anime, and manga. Build your library. Pick up where you left off.</p>

  <p>
    <a href="https://github.com/TotallyMew/afterframe/actions/workflows/ci.yml"><img src="https://github.com/TotallyMew/afterframe/actions/workflows/ci.yml/badge.svg" alt="Security and quality CI" /></a>
    <img src="https://img.shields.io/badge/Node.js-22.19%2B-339933?logo=node.js&logoColor=white" alt="Node.js 22.19 or newer" />
    <img src="https://img.shields.io/badge/React-19-149ECA?logo=react&logoColor=white" alt="React 19" />
    <img src="https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white" alt="Docker ready" />
  </p>

  <p>
    <a href="#features">Features</a> ·
    <a href="#screenshots">Screenshots</a> ·
    <a href="#quick-start">Quick start</a> ·
    <a href="#configuration">Configuration</a> ·
    <a href="#deployment">Deployment</a> ·
    <a href="#development">Development</a>
  </p>

  <img src="docs/screenshots/home.png" alt="Afterframe home with a featured title and continue-reading shelf" width="100%" />
</div>

Afterframe is a self-hosted web app that brings discovery, a personal library, video playback, and manga reading together. Start in guest mode with browser-local storage, or create an account to sync your library and preferences across devices. Run it on Node.js, use the included Docker Compose stack, or deploy separate web and API services with PostgreSQL.

## Features

| Feature | What you can do |
| --- | --- |
| **Find your next favorite** | Search movies, TV, anime, and manga; explore personalized picks, new and upcoming premieres, seasonal anime, cast filmographies, studios, and franchise watch orders. Open search with `/` or `Ctrl+K` / `⌘K`. |
| **Make the library yours** | Track watch and reading status, rate titles and individual episodes, organize custom and rule-based smart folders, write spoiler-tagged notes, keep rewatch runs, and build ranked lists with poster-strip exports. |
| **Stay caught up** | See next episodes and unread chapters together in **Up Next**. Browse weekly anime and TV schedules with local times, countdowns, and library filters, and receive in-app episode and chapter notifications. |
| **Watch with continuity** | Resume playback, track watched coverage, auto-play the next episode, skip verified intros, recaps, credits, and anime filler, and adjust subtitle timing. Automatic provider fallback helps recover interrupted playback. |
| **Read your way** | Choose long-strip, single-page, or double-page reading, RTL/LTR direction, image fit, dimming, grayscale, and an OLED canvas. Cache chapters in your browser for offline reading, including automatic caching of upcoming chapters. |
| **Bring it to the living room** | The interface scales with your screen and supports D-pad or gamepad navigation automatically. Pair a phone through **TV & Remote**, or create **Watch Party** rooms with synchronized playback, chat, and reactions. |

Library statistics, reading insights, Year in Review, a binge estimator, and **Pick for Me** help you decide what comes next. Import MyAnimeList anime exports (`.xml` / `.xml.gz`) with a match preview, or export and merge Afterframe library backups as JSON.

**Offline manga:** download chapters from a manga's Downloads menu or the reader's settings, then open **Library → Downloads**. After a successful download, you can close the app and reopen it without a connection, move between downloaded chapters, and resume your page. Reading progress stays on the device and syncs after the same account reconnects. Downloads require HTTPS or localhost and available browser storage; clearing browser data removes them.

Accounts include editable profiles, synced playback and interface preferences, active-session management, password changes, and one-time recovery codes. No email address is required; save your recovery code when you create an account.

> Catalog metadata, chapter sources, skip timings, and playback providers depend on external services. Availability varies by title and provider. An airing or premiere date does not guarantee a playable source.

## Screenshots

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Your library, at a glance</strong><br />
      Status, ratings, statistics, and custom folders.<br /><br />
      <img src="docs/screenshots/library.png" alt="Personal library with watch statistics, status filters, and folders" width="100%" />
    </td>
    <td width="50%" valign="top">
      <strong>A closer look at every title</strong><br />
      Details, ratings, cast, and episode navigation.<br /><br />
      <img src="docs/screenshots/details.png" alt="Title details with metadata, ratings, and cast" width="100%" />
    </td>
  </tr>
</table>

<details>
  <summary><strong>See the mobile manga reader</strong></summary>
  <br />
  <p align="center">
    <img src="docs/screenshots/manga-reader-mobile.png" alt="Mobile manga reader with edge-to-edge pages and floating reading controls" width="320" />
  </p>
</details>

## Quick start

### Node.js

Requires **Node.js 22.19+** and npm. From the repository root:

```sh
npm ci
npm run build
npm start --workspace @afterframe/api
```

Open **[localhost:4173](http://localhost:4173)**. The API also serves the built frontend, so one process is enough for a local install. It binds to `127.0.0.1` by default; `PORT` changes the port.

For the full movie, TV, and anime catalog, add a TMDB read access token to `afterframe/.env` before starting:

```dotenv
TMDB_READ_TOKEN=your-tmdb-read-access-token
```

You can also connect TMDB through **Settings → Integrations** on a local install. Get credentials from [TMDB API settings](https://www.themoviedb.org/settings/api). Local accounts use SQLite in `afterframe/data/accounts.sqlite` by default.

### Docker Compose

Requires Docker with Compose. Copy [`.env.example`](.env.example) to `.env` in the **repository root**, then fill in a unique random database password and your catalog token:

```dotenv
POSTGRES_PASSWORD=replace-with-a-long-random-password
TMDB_READ_TOKEN=your-tmdb-read-access-token
```

`POSTGRES_PASSWORD` is required; Compose rejects an unset or empty value. You can generate a password with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Then start the stack:

```sh
docker compose up -d --build --wait
```

Open **[localhost:4173](http://localhost:4173)**. Compose runs `web`, `api`, and PostgreSQL; only the web port is published, on loopback. Account, library, metadata-cache, and usage-budget data persist in the `postgres-data` volume. Set `AFTERFRAME_PORT` to change the published port.

For an existing database, changing `POSTGRES_PASSWORD` in `.env` also requires changing the PostgreSQL role password. The variable initializes new databases; it does not change credentials in an existing volume.

Compose defaults to PostgreSQL 18. When reusing an existing PostgreSQL 17 volume, set `POSTGRES_IMAGE=postgres:17` and `POSTGRES_VOLUME_PATH=/var/lib/postgresql/data` in `.env`. Keep the database's original major version until you perform a planned migration; see the [official image's storage and upgrade guidance](https://hub.docker.com/_/postgres).

If your variables already live in `afterframe/.env`, include `POSTGRES_PASSWORD` there and use `docker compose --env-file afterframe/.env up -d --build --wait`.

## Configuration

BingeAPI is the final playback fallback after EmnexMovies/EmnexAnime and CineSrc, using its own controls and direct third-party video delivery. CineSrc gets up to three server attempts, including the default, with an eight-second startup deadline per attempt. Playback position is carried across server and provider switches. Startup deadlines stop when media loads, including when browser autoplay requires a Play click. Buffering during playback has a separate recovery deadline. Set `AFTERFRAME_DISABLE_BINGE=1` on both web and API services to disable it and remove its frame origin from CSP. No API key, Afterframe session token, or video proxy is used. TV specials (season 0) are unsupported by BingeAPI. See its [embed documentation](https://bingeapi.com/docs/).

For a local Node install, the API start script loads `afterframe/.env` and `apps/api/.env` if present. Compose reads the root `.env` unless you pass `--env-file`. Hosted services should use platform environment variables.

| Variable | Purpose |
| --- | --- |
| `TMDB_READ_TOKEN` / `TMDB_API_KEY` | Either credential enables the full movie, TV, and anime catalog. |
| `OMDB_API_KEY` | Optional fallback for IMDb ratings absent from the official dataset. [Get a key](https://www.omdbapi.com/apikey.aspx). |
| `MAL_CLIENT_ID` | Optional MyAnimeList scores for mapped anime and manga. [API settings](https://myanimelist.net/apiconfig). |
| `EMNEX_API_KEY` | Enables EmnexAnime playback for mapped anime episodes. CineSrc and BingeAPI provide alternative playback paths. |
| `EMNEX_MOVIES_API_KEY` | Enables EmnexMovies custom HLS playback (secondary player after CineSrc, before BingeAPI) for movies and regular TV episodes. Set `AFTERFRAME_DISABLE_EMNEX_MOVIES=1` to disable it. |
| `AFTERFRAME_ACCOUNTS_DATABASE_URL` | Stores accounts and libraries in PostgreSQL. Omit for local SQLite storage. |
| `DATABASE_URL` | Persists metadata caching and usage budgets in PostgreSQL. Without it, those caches and counters use memory, and the IMDb snapshot uses a local file. |
| `AFTERFRAME_ORIGIN` | The public HTTPS origin, for example `https://afterframe.example.com`. Required in production unless explicitly running in local-production mode. |
| `AFTERFRAME_REGISTRATION` | Set to `closed` to disable new sign-ups after creating your accounts. |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | Optional Cloudflare Turnstile challenge for registration. Set the site key on both web and API services, and keep the secret key on the API. |
| `AFTERFRAME_DAILY_EGRESS_MB` / `AFTERFRAME_MONTHLY_EGRESS_MB` | Media-proxy transfer caps; defaults are `2048` MB per day and `30720` MB per month. |

Integration keys can be edited in the UI for local installs. Public HTTPS installs manage them on the server.

<details>
  <summary><strong>Optional content configuration and IMDb ratings</strong></summary>

| Variable | Purpose |
| --- | --- |
| `AFTERFRAME_ANNOUNCEMENTS_FILE` | JSON file of verified season announcements using `seriesId`, `season`, and `source`. |
| `AFTERFRAME_COMIC_TRANSCRIPTS_FILE` | JSON file of publisher-authorized chapter text transcripts. |
| `MANGADEX_BLOCKED_GROUPS` | Comma-separated MangaDex scanlation group IDs to exclude. |

IMDb scores use the official `title.ratings.tsv.gz` dataset first, with OMDb as an optional fallback. The API checks for updates daily and keeps a compact lookup index in memory. Restarts reuse a compressed snapshot in PostgreSQL or `afterframe/data/imdb-ratings.tsv.gz` locally. Failed refreshes keep the last good ratings. Episode heatmaps identify IMDb scores and TMDB fallbacks.

The API caches up to 600 catalog entries or 8 MiB of serialized data, whichever comes first. Every 30 minutes it checks for recent browsing. During idle periods it skips speculative refreshes and evicts data already saved in PostgreSQL toward a 2 MiB target. Release notifications and database cleanup continue independently. The first request for a cold catalog page may take longer.

During playback, the player sends matching progress and history updates together. It skips unchanged positions and coverage while paused. Pause and exit still flush changes immediately, and unsent entries remain available for retry on the same account.

IMDb provides this dataset for personal, non-commercial use. See the [dataset documentation and terms](https://data.imdb.com/non-commercial-datasets/).

</details>

## Deployment

### Public hosting and Railway

Use a public HTTPS origin and keep the API and database on a private network. The Compose defaults are for local access; a public deployment needs an HTTPS reverse proxy and `AFTERFRAME_ORIGIN`. Set `AFTERFRAME_ALLOW_LOCAL_PROD=0` when using Compose for public hosting.

For Railway, deploy separate `web` and `api` services plus PostgreSQL. Attach the public domain to `web` and set `/api/health` as the healthcheck path on both app services.

| Service | Variables |
| --- | --- |
| `web` | `AFTERFRAME_SERVICE=web`, `PORT=8080`, `AFTERFRAME_API_URL=http://${{api.RAILWAY_PRIVATE_DOMAIN}}:8080`, `AFTERFRAME_ORIGIN=https://your-public-domain` |
| `api` | `AFTERFRAME_SERVICE=api`, `PORT=8080`, `AFTERFRAME_ORIGIN=https://your-public-domain`, `AFTERFRAME_ACCOUNTS_DATABASE_URL=${{Postgres.DATABASE_URL}}`, `DATABASE_URL=${{Postgres.DATABASE_URL}}`, plus catalog credentials |

These references assume Railway services named `api` and `Postgres`. For source deployments, also set the build variable `AFTERFRAME_SERVICE` to select the matching Docker stage. For image deployments, use matching `linux/amd64` builds of the `web` and `api` targets with versioned tags. The publish workflow also builds a `backup` target for PostgreSQL backup jobs.

### Data and backups

Guest libraries and offline chapters live in the current browser. Signed-in libraries live in SQLite or PostgreSQL. A library JSON export is useful for moving personal data; keep database backups as well when operating a shared instance.

To migrate SQLite accounts, stop writes, set `AFTERFRAME_ACCOUNTS_DATABASE_URL` to an empty PostgreSQL database, and run:

```sh
npm run import:accounts --workspace @afterframe/api -- /path/to/accounts-snapshot.sqlite
```

The import preserves account IDs, password hashes, libraries, folders, playback preferences, recovery codes, and release-notification history.

Keep `.env` files, database snapshots, recovery codes, and backup credentials private. The repository excludes local environment files and runtime data; if a credential has ever been published, rotate it even after removing it from the latest files.

## Development

Run the API and Vite in separate terminals:

```sh
npm run dev:api
```

```sh
npm run dev:web
```

Open **[localhost:5174](http://localhost:5174)**. Vite proxies backend routes to port `4173`; set `AFTERFRAME_API_URL` in the Vite process environment if your API runs elsewhere.

### Workspaces

| Path | Responsibility |
| --- | --- |
| [`apps/web`](apps/web) | React, TypeScript, Vite, the player and reader UI, and the production static/proxy server. |
| [`apps/api`](apps/api) | Catalog integrations, accounts, libraries, media proxies, realtime rooms, notifications, and storage. |
| [`packages/shared`](packages/shared) | Design tokens, discovery helpers, library models, subtitles, and playback calculations. |
| [`apps/anime-api`](apps/anime-api) | Optional standalone scraper service; see its [setup guide](apps/anime-api/README.md). Normal anime playback uses the main API's provider integrations. |
| [`afterframe`](afterframe) | Public artwork and the compatibility server entry point. Local configuration and runtime data also live here and are ignored by Git. |

### Checks

```sh
npm run typecheck   # Web and API TypeScript checks
npm run lint        # API, anime API, web, and shared code
npm test            # API and web test suites
npm run test:anime  # Standalone anime API tests
npm run build      # Production frontend bundle
npm run test:e2e   # Build and verify offline reading in Chromium (install with: npx playwright install chromium)
npm audit --omit=dev --audit-level=high
```

## Credits

- Movie and TV metadata by [TMDB](https://www.themoviedb.org/). This product uses the TMDB API but is not endorsed or certified by TMDB. Regional streaming-availability data is supplied by [JustWatch](https://www.justwatch.com/).
- Ratings from [IMDb](https://data.imdb.com/non-commercial-datasets/), [OMDb](https://www.omdbapi.com/), and [MyAnimeList](https://myanimelist.net/).
- Anime mappings by [AniBridge](https://github.com/anibridge/anibridge-mappings); skip segments by [AniSkip](https://aniskip.com/) and [TheIntroDB](https://theintrodb.org/).
- Anime schedules by [AniList](https://anilist.co/); TV schedules by [TVmaze](https://www.tvmaze.com/), licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
- Manga metadata and artwork by [MangaDex](https://mangadex.org/) and credited chapter sources and scanlation groups.
- Public-domain and Creative Commons editions via the [Internet Archive](https://archive.org/) and [Wikimedia Commons](https://commons.wikimedia.org/).
