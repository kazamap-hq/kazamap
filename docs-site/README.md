# docs-site

The kazamap docs site (`docs.kazamap.com`), built with Astro Starlight from the same Markdown as the in-app guide.

- Sources: `docs/guide/<id>.md` (English, the source of truth) and the packs' translations (`plugins/*/guides/<locale>/<id>.md`, `plugins/*/*/guides/<locale>/<id>.md`)
- Locales: English is the root. A language pack adds a locale with `guides/<locale>/docs-site.json` (the site path, `lang`, the label, the group names and the top page; `src/groups.mjs`). With no language pack in `plugins/`, the site is English only
- Which guides are published, for whom and in what order: `docs/guide/index.yaml` (a translation without an English version is a draft and is not published)
- `scripts/collect.mts` writes them into `src/content/docs/` (not in git); `npm run build` and `npm run dev` run it first
- Section headings get the id `sec-3-2`, the same as in the app, in every language (`src/rehype-section-ids.mjs`)
- `:icon-name:` uses `src/guide-icons.json`. When `webui/src/components/guide_icon_slots.ts` changes, run `npm run icons` (needs webui's node_modules) and commit the JSON

```bash
npm install          # in this folder only (not in a worktree)
npm run build        # → dist/
npm run preview
DOCS_BASE=/v0.1/ npm run build   # a version under its own path
```

## Screenshots

A guide shows one with `![alt](shot:<name>)`. On this site it is the picture for the page's language and theme; in the app it is only the alt text.

- `scripts/shots/list.mts`: the screenshots (the path, who is signed in, the part to take by its `data-tour` attribute)
- `npm run shots` takes them all into `docs/guide/shots/<locale>/<light|dark>/<name>.webp` (commit them; don't edit them by hand).
  `-- --only a,b` takes some; `-- --keep` leaves the stack running
- It makes an empty database `kazamap_shots` (on the golden tests' superuser, `GOLDEN_SUPERUSER_URL` in `api/.env`, or `SHOTS_SUPERUSER_URL`),
  starts the api, the tile-server and webui on 127.0.0.1:3141, 3142 and 5191 with the host's node_modules and `tsx` on PATH, and puts in fixed
  users and data (`scripts/shots/seed.mts`; no passwords, the browser gets a session). dev's database, config and processes aren't touched;
  Redis is db 10 of dev's redis-app and redis-tile
- The browser is the Chrome on this machine (`playwright-core`, no browser download). Logs and the config are in `.shots/`
- A screenshot that a translation doesn't have yet is the English one; a `shot:` name with no screenshot stops `collect`
