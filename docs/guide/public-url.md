# The address of the kazamap screen (public URL)

> For: the person who sets up and runs kazamap — who decides the address people open kazamap at, or who changed it and can no longer sign in.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/public-url.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**

---

## 1. What it is used for

kazamap builds absolute links from the **public URL** (the address of the screen, e.g. `https://map.example.org`) where no browser request is at hand:

- the OIDC callback URL (`{public URL}/api/auth/callback`) and the default return address after sign-out — both must be registered at your IdP
- the links in e-mails (setting or resetting a password, the temporary password mail)
- the sign-in address written to the first server admin credentials file, and the URLs the `kazamap` CLI prints

The screen and the api always share one origin (the api is `{public URL}/api`).

## 2. Where it is set

The setup screen asks for it at the top of the "App" section, filled in with the address you opened the setup screen at. Afterwards it is changed in **System settings → App → App URL**. It is stored as `public_url` in `app.yaml` and takes effect at once.

- Only the origin: scheme (`http`/`https`), host and port. A path, query or fragment is rejected
- The value may be exactly `${KZ_ENV_PUBLIC_URL}`; kazamap then reads it from the environment variable `KZ_ENV_PUBLIC_URL` of the api container. No other `${…}` is allowed here, because this value is shown on screen and in e-mails
- When it is empty, kazamap falls back to the api's environment variable `API_BASE_URL` (in compose: `APP_BASE_URL`), and then to `http://localhost:3000`. You usually do not need the environment variable

## 3. Changing it

- If it differs from the address you have open now, the screen warns you. Saving is not blocked (a proxy in front may make the admin open kazamap at another address)
- **With OIDC sign-in, register the new callback URL (and the return address after sign-out) at your IdP before you save.** The confirmation screen shows both. For Cognito, the screen rebuilds the sign-out URL (`logout_url`) it built earlier
- A sign-in already in progress at the IdP when you save still completes

## 4. When you can no longer sign in

If sign-in fails after the change (for example the IdP rejects the new callback URL):

1. Open `/admin/login` on the address you can reach and sign in with the **server admin account**. It uses a password and relative URLs, so it does not depend on the public URL. Fix the public URL in System settings
2. If you cannot reach the screen at all, edit `app.yaml` in the config directory (`/var/lib/kazamap` in the api container by default). kazamap re-reads it on the next request:
   - remove the `public_url:` line (kazamap falls back to `API_BASE_URL`), or
   - copy `app.yaml.bak` (the content before the last save) back over `app.yaml`. This also undoes the other app settings changed in that save

```bash
docker compose exec api sh -c 'sed -i "/^public_url:/d" /var/lib/kazamap/app.yaml'
```

```bash
docker compose exec api sh -c 'cp /var/lib/kazamap/app.yaml.bak /var/lib/kazamap/app.yaml'
```

## 5. Link previews for public links (OGP)

A public link (`/p/<token>`) shows a card (name and cover image) when it is pasted into a chat or social app. The screen is a single-page app and cannot emit `og:` tags itself, so the **webui's nginx** (`webui/nginx.conf.template`) serves a small HTML page to link-preview bots only:

- Requests for `/p/<token>` whose `User-Agent` matches a known preview bot (Facebook, X/Twitter, Slack, Discord, LINE, WhatsApp, Telegram, Apple, LinkedIn, Mastodon, Misskey, Bluesky, Reddit …) are rewritten to `/api/public/<token>/og`. Everybody else gets the normal screen
- The page carries the name, the cover URL, the link itself and a fixed description ("A map shared on kazamap" / "A layer shared on kazamap", in the system's default language) — nothing else (no owner, no SQL, no data). Slack shows no card for a page without a description A link that cannot be opened (stopped, regenerated, public links turned off) answers 404, so no card appears
- `og:url` and `og:image` are absolute, built from the public URL (§2). Without a public URL (and without `API_BASE_URL`) they are left out. `og:image` and the large card appear only when a cover was taken
- A bot that sends a token with unusual characters gets a plain 404 from nginx. That only means no card

**If a front stage other than the webui's nginx answers `/p/*` itself** (for example a static site on S3 + CloudFront with the api behind another path), add the same branch there: for the preview bots' `User-Agent`, forward `/p/<token>` to `{public URL}/api/public/<token>/og` (CloudFront Function or Lambda@Edge, a Cloudflare Worker, a load balancer rule …). Without it the link still opens for people; only the card is missing. A WAF in front of the webui (see `front-waf.md`) needs no change: it passes the bots' requests through to nginx.

To check, request the link as a bot and look for the tags:

```bash
curl -s -A "Twitterbot/1.0" https://map.example.org/p/<token> | grep 'og:'
```
