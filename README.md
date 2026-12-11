# TimePuncher

Free, browser-based time calculators. Live at https://timepuncher-app.netlify.app

Static site: no build step. The repository root is the publish directory.

- `index.html`: homepage and tool catalog
- `tools/<id>/index.html`: one page per tool (20 tools)
- `guides/<slug>/index.html`: supporting articles
- `engine.js`: pure calculation functions
- `tools.js`: tool catalog and forms
- `share.js`: shareable links, copy, CSV export and print for every tool
- `app.js`: page wiring, service worker registration
- `sw.js`: offline cache. **Bump `CACHE` whenever you deploy content changes** so returning visitors get the new files.
- `og-image.png`: 1200×630 social share image

Every page must keep the Google Search Console verification meta tag.
