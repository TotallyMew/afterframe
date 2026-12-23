# Afterframe Anime

An independent scraper written in this repository. It reads anime website HTML and episode fragments, extracts the video host's player configuration locally, and relays HLS and subtitles. It does not call Emnex, Consumet, AniWatch APIs, hosted extractors, or remote key services. It parses HTML with htmlparser2 and uses css-select to find elements.

The first source adapter targets the markup currently served at `https://hianime.fm`. This is a source website using the HiAnime name, not a claim that it is the original HiAnime service. Video files remain hosted by that website's media hosts; self-hosting this service does not make copies of an anime library.

## Run locally

From the repository root, with Node.js 22.19 or newer:

```sh
npm ci
npm run dev:anime
```

The service listens at `http://127.0.0.1:4180`. Configure the Afterframe API in `afterframe/.env`:

```dotenv
ANIME_SCRAPER_URL=http://127.0.0.1:4180
```

Then restart the Afterframe API. Anime uses the native player and this scraper exclusively. Failures offer a retry rather than switching to an external provider. Movies and TV retain their existing providers.

Optional scraper configuration lives in `apps/anime-api/.env` (copy `.env.example`). If you set `ANIME_SCRAPER_API_KEY`, set the same value on Afterframe. Keep the service on loopback or a private network; public hosting needs HTTPS and an API key. Media URLs use expiring signed grants and do not require the API key.

## Docker

The root `docker compose up -d --build --wait` command includes the scraper as the private `anime` service. Its port is not published. It needs no database, browser, or external extractor service.

To run only the scraper:

```sh
docker build --target anime -t afterframe-anime .
docker run --rm -p 127.0.0.1:4180:4180 afterframe-anime
```

Set `ANIME_MEDIA_SECRET` to a stable, random secret of at least 32 characters to keep existing playback links working across restarts. Without it, a restart requires reloading the episode. For Docker Compose, set it in the environment or the env file passed to Compose. `ANIME_SOURCE_ORIGIN` changes the website origin for compatible markup; it does not make arbitrary websites compatible.

## API

JSON endpoints accept `x-api-key` when a key is configured. Responses use appropriate HTTP statuses and `{ "code": "SOURCE_CHANGED", "error": "..." }` on failure. API calls are limited to 120 per minute per connecting IP. Health checks are process readiness, not a promise of source availability.

| Request | Result |
| --- | --- |
| `GET /health` | Process readiness |
| `GET /v1/sources` | Adapter and capabilities |
| `GET /v1/search?q=frieren&page=1` | Scraped titles and source IDs |
| `GET /v1/anime/frieren-beyond-journeys-end-481` | Title details |
| `GET /v1/anime/frieren-beyond-journeys-end-481/episodes` | Sorted episode IDs, numbers, titles |
| `GET /v1/anime/frieren-beyond-journeys-end-481/servers?episode=1` | Supported sub/dub servers |
| `GET /v1/anime/frieren-beyond-journeys-end-481/stream?episode=1&type=sub` | Signed HLS and subtitle URLs |
| `GET /v1/catalog/anilist/154587` | Verified source mapping |
| `GET /v1/catalog/mal/52991/stream?episode=1&type=dub` | Map and extract a catalog episode |
| `GET /v1/media/<signed-grant>` | HLS playlist, segment, key, audio, or subtitle |

Stream responses contain `hls`, `subtitles`, `type`, `provider`, `servers`, `availableTypes`, `intro`, `outro`, and optionally `fallbackFrom`. Media links are relative to the service origin. HLS variant, audio, segment, and encryption-key URIs are rewritten through the relay. The Afterframe API proxies these under `/api/anime/media/`, so the browser connects to Afterframe's origin.

Add `refresh=1` to a stream request to refresh episode availability, servers, player configuration, and the decoder instead of reusing their cached values. Refresh requests are limited to six per minute per connecting IP. Afterframe's Reload action uses this path.

AniList is used only for title metadata and AniList ↔ MAL IDs. Source matching requires the exact MAL ID from a decoded source embed; a name match alone never selects a show. You can use source IDs directly without AniList. The adapter exposes only players for which we have a local extractor (currently ZokoAnime and ZokoStream). Unknown players are excluded, not sent to another extraction API.

## Maintenance and verification

```sh
npm test --workspace @afterframe/anime-api
```

Tests are offline with representative source fragments and simulated media. They cover malformed markup, exact-ID matching, audio fallback, cache behavior, signed links, playlist rewriting, and private-address rejection. Live extraction is separate because source markup, video hosts, regional availability, and throttling can change.

Edit `sources/hianime.mjs` for website selectors and player configuration parsing. Edit `catalog.mjs` for verified catalog matching. `http.mjs` enforces HTTPS, public destination addresses, checked redirects, DNS pinning, response limits, and deadlines. `media.mjs` handles grants and HLS rewriting. No upstream JavaScript is evaluated.
