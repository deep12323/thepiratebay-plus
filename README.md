# ThePirateBay+ Stremio Addon

Standalone Node.js server hosting the ThePirateBay+ Stremio addon.

## Endpoints

- `GET /` — Landing page & install button
- `GET /manifest.json` — Stremio addon manifest
- `GET /stream/movie/:imdbId.json` — Movie streams
- `GET /stream/series/:imdbId:season:episode.json` — Series streams
- `GET /health` — Health check
