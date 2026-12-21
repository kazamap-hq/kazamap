# Putting a WAF in front of kazamap

> For: the person who publishes kazamap behind a WAF they run themselves (AWS WAF, CloudFront, a municipal "security cloud", ModSecurity, …) — i.e. who will answer "No WAF in kazamap" on the setup screen because the WAF sits in front (that question is not on the setup screen yet).
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/front-waf.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> **The exclusions below are a security decision — have a person review them before production**

---

## 1. Why kazamap needs exclusions

kazamap lets people **write SQL** (the SQL tab, query layers, the transform SQL of an import) and **edit arbitrary text** (table rows, styles). A WAF's default rules treat "SQL in the request" as an attack, so with the defaults these features stop working:

- OWASP CRS: the SQLi rules (942xxx), and also XSS (941xxx), LFI/RFI/RCE (930xxx–932xxx), the request body size, and the allowed methods / content types
- AWS WAF managed rules: `AWSManagedRulesSQLiRuleSet` and, in `AWSManagedRulesCommonRuleSet`, the body size (`SizeRestrictions_BODY`, over 8 KB) and the body XSS/LFI/RFI rules

kazamap does not try to make SQL "look safe" to a WAF. On the paths where SQL is the feature, the request is protected by kazamap itself instead:

1. **Login** — every path in §3 except `/tiles/` needs a logged-in session
2. **CSRF** — state-changing requests with a session cookie must come from the same origin (`Sec-Fetch-Site`, or `Origin` compared with `Host`)
3. **The SQL sandbox** — SQL runs as the user's DB role (`pg_role`), with a statement timeout for the SQL tab, and only for the API roles allowed by `sql_access`. In strict mode user SQL runs in a `READ ONLY` transaction; in simple mode the SQL tab can write, for admins and the people an admin allowed (`sql_write_access`). What it can reach is exactly what that role is `GRANT`ed

So the rule of thumb is: **relax the body/query rules only on the paths listed in §3, and keep everything else (login, setup, user management, static files) on the full rule set.**

---

## 2. What to put the WAF in front of

```
 client ──▶ [WAF / CDN / LB] ──▶ webui (nginx, port 80 in the container, WEBUI_PORT on the host)
                                    ├─ /            static files (the SPA)
                                    ├─ /api/…   ──▶ api       (strips /api)
                                    ├─ /tiles/… ──▶ tile-server
                                    ├─ /maps/…  ──▶ tile-server (map images)
                                    ├─ /cogs/…  ──▶ tile-server
                                    └─ /pmtiles/… ──▶ tile-server
```

- **Point the WAF only at the webui port.** It is the only entrance kazamap needs (`webui/nginx.conf.template`)
- **Do not expose the api port (`API_PORT`, default 3000) or the tile-server port (`TILE_PORT`, default 3030) to the outside.** Requests sent there skip the WAF
  - both bind to `127.0.0.1` on the host by default (`API_BIND_ADDRESS`, `TILE_BIND_ADDRESS` in `stack/.env`). A reverse proxy on the same host still reaches them there, but point it at the webui port anyway — webui is what routes `/api/`, `/tiles/`, `/maps/`, `/cogs/`, `/pmtiles/`
  - set them to a private IP (reachable only from your network / VPC) or `0.0.0.0` only when another host must call the api directly (e.g. with an API key). Requests that come in that way skip the WAF
  - Docker publishes ports past the host firewall (ufw and the like) in many setups, so "closed in the firewall" is not enough for a port bound to `0.0.0.0`; check with a security group or from another host
  - the bundled PostGIS (`BUILTIN_DB_PORT`, default 5433) also binds to `127.0.0.1` on the host by default (`BUILTIN_DB_BIND_ADDRESS`; before setup it still has the initial password). Open it only if someone needs to connect from another host. For production, use your own DB (`existing-db`)
- Do not expose tile-server's management API (`/layers` etc.) either; webui only forwards `/tiles/`, `/maps/`, `/cogs/` and `/pmtiles/`
  - `/maps/` carries the map images and the feature-info API (`GET /maps/{id}/{z}/{x}/{y}.png`, `GET /maps/{id}/features`), but webui forwards the whole prefix, and tile-server's map management (`PUT`, `DELETE /maps/{uid}`, `/maps/{uid}/info`, `seed`, `export`, `jobs`) lives under the same prefix. With the default `TILE_SERVER_AUTH=key` those answer 401 without the key. If you run tile-server without a key (`TILE_SERVER_AUTH=none`), allow only `GET`, `HEAD`, `OPTIONS` on `/maps/` at the WAF — better, only paths that end in `.png`, `.webp` or `/features`
- **Forward the `Host`, `Origin` and `Sec-Fetch-Site` headers unchanged.** The CSRF check (§1) compares them; a CDN that rewrites `Host` to the origin's name (CloudFront's default) makes writes from browsers without `Sec-Fetch-Site` fail with 403. On CloudFront, use an origin request policy that forwards all viewer headers (e.g. `AllViewer`), and don't cache `/api/`

---

## 3. Paths that carry SQL or free text

All paths are as the WAF sees them (with the `/api` prefix).

| Path (prefix) | Methods | What is in the request | Rules that misfire |
|---|---|---|---|
| `/api/queries/` | POST | `run`, `layer`: the SQL the user typed | SQLi, size |
| `/api/layers` | POST, PUT | a query layer's SQL, the style JSON, filters | SQLi, XSS, size |
| `/api/maps` | POST, PUT | the map document (layers, view) | size |
| `/api/imports` | POST, PATCH, HEAD, DELETE | the import Plan (JSON up to 1 MB, with transform SQL and lookup tables); the file itself via tus (`PATCH /api/imports/uploads/:id`, chunks of 50 MB, `Content-Type: application/offset+octet-stream`); URLs to fetch (`inspect`, `sample`); addresses to geocode | SQLi, XSS, LFI/RFI, size, content type |
| `/api/tables/` | POST, PUT | `:uid/rows`: edited cell values (any text, geometries up to 10,000 vertices; up to 8 MB); `:uid/layer`: filter values; `:uid/geometry` | SQLi, XSS, size |
| `/api/tables/` | GET | `?filter=` on `:uid/rows` (the grid filter as JSON — free text values) | SQLi in query args, query string size |
| `/tiles/` | GET | query parameters of layers that take parameters (bound as values, never spliced into SQL) | SQLi in query args |

Everything else — `/api/auth/*` (login), `/api/setup*`, `/api/users`, `/api/user`, `/api/system`, `/api/scenarios`, `/api/rasters`, `/maps/`, `/cogs/`, `/pmtiles/`, static files — **keeps the full rule set**.

Notes:

- A password containing quotes may trip the SQLi rules on `/api/auth/signin`. Don't relax the rules there for that; ask the user to choose another password, or allow that one case after looking at the WAF log
- `/api/setup` carries DB passwords and settings. **Finish the setup before you open kazamap to the outside** (or open it only to your own IP while setting up). After setup it is admin-only
- `GET /api/tables/:uid/rows/:pk` puts the row's key (URL-encoded JSON of the key values) in the path. A key value that looks like SQL or a path (`'`, `../`) can trip the `_URIPATH` rules. The template doesn't relax them; if your keys are free text, look at the WAF log (§7)
- Methods: kazamap uses GET, POST, PUT, DELETE, and for uploads HEAD and PATCH. Don't block PUT, PATCH, DELETE globally

---

## 4. AWS WAF template

### 4.1 How it is built

AWS's managed rule groups can't be scoped "except these paths" per rule, so the template uses **labels** (the pattern AWS documents for excluding a rule on some URIs):

1. Add the managed rule groups, and set **only the rules that misfire** (§3) to **Count**. Counted rules still add their label to the request
2. Right after them, a custom rule **blocks** a request that carries one of those labels **unless** its path starts with one of the §3 prefixes

So every other path is blocked exactly as with the defaults, and the §3 paths lose only those rules (the other rules in the groups — Log4j, known bad inputs, IP reputation, … — still block everywhere).

The body inspection limit is **8 KB on an ALB** (fixed) and **16 KB on CloudFront** by default (up to 64 KB, at extra cost). Body rules only look at that much; larger bodies are let through to the rest of the evaluation ("Continue"), and `SizeRestrictions_BODY` matches them. That is why the size rule is in the exclusion as well.

### 4.2 Rules

Use this as the `Rules` of a web ACL (`aws wafv2 create-web-acl … --rules file://kazamap-waf-rules.json --cli-binary-format raw-in-base64-out`; without that option, AWS CLI v2 reads `SearchString` as base64 and fails with `Invalid base64`). You can check the rules without creating anything with `aws wafv2 check-capacity --scope REGIONAL --rules file://kazamap-waf-rules.json --cli-binary-format raw-in-base64-out` (`--scope CLOUDFRONT --region us-east-1` for CloudFront). The template is 1,172 WCU (measured with `check-capacity`, both scopes), under the 1,500 WCU a web ACL gets without extra charge; adding more managed groups can go over it. Change the metric names to taste. The priorities matter: the custom rules must come **after** the managed groups (labels are visible only to later rules).

```json
[
  {
    "Name": "aws-ip-reputation",
    "Priority": 0,
    "Statement": { "ManagedRuleGroupStatement": { "VendorName": "AWS", "Name": "AWSManagedRulesAmazonIpReputationList" } },
    "OverrideAction": { "None": {} },
    "VisibilityConfig": { "SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "aws-ip-reputation" }
  },
  {
    "Name": "aws-common",
    "Priority": 1,
    "Statement": {
      "ManagedRuleGroupStatement": {
        "VendorName": "AWS",
        "Name": "AWSManagedRulesCommonRuleSet",
        "RuleActionOverrides": [
          { "Name": "SizeRestrictions_BODY", "ActionToUse": { "Count": {} } },
          { "Name": "SizeRestrictions_QUERYSTRING", "ActionToUse": { "Count": {} } },
          { "Name": "CrossSiteScripting_BODY", "ActionToUse": { "Count": {} } },
          { "Name": "GenericLFI_BODY", "ActionToUse": { "Count": {} } },
          { "Name": "GenericRFI_BODY", "ActionToUse": { "Count": {} } }
        ]
      }
    },
    "OverrideAction": { "None": {} },
    "VisibilityConfig": { "SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "aws-common" }
  },
  {
    "Name": "aws-known-bad-inputs",
    "Priority": 2,
    "Statement": { "ManagedRuleGroupStatement": { "VendorName": "AWS", "Name": "AWSManagedRulesKnownBadInputsRuleSet" } },
    "OverrideAction": { "None": {} },
    "VisibilityConfig": { "SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "aws-known-bad-inputs" }
  },
  {
    "Name": "aws-sqli",
    "Priority": 3,
    "Statement": {
      "ManagedRuleGroupStatement": {
        "VendorName": "AWS",
        "Name": "AWSManagedRulesSQLiRuleSet",
        "RuleActionOverrides": [
          { "Name": "SQLi_BODY", "ActionToUse": { "Count": {} } },
          { "Name": "SQLiExtendedPatterns_BODY", "ActionToUse": { "Count": {} } },
          { "Name": "SQLi_QUERYARGUMENTS", "ActionToUse": { "Count": {} } },
          { "Name": "SQLiExtendedPatterns_QUERYARGUMENTS", "ActionToUse": { "Count": {} } }
        ]
      }
    },
    "OverrideAction": { "None": {} },
    "VisibilityConfig": { "SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "aws-sqli" }
  },
  {
    "Name": "kazamap-body-rules-outside-content-paths",
    "Priority": 10,
    "Statement": {
      "AndStatement": {
        "Statements": [
          {
            "OrStatement": {
              "Statements": [
                { "LabelMatchStatement": { "Scope": "LABEL", "Key": "awswaf:managed:aws:core-rule-set:SizeRestrictions_Body" } },
                { "LabelMatchStatement": { "Scope": "LABEL", "Key": "awswaf:managed:aws:core-rule-set:CrossSiteScripting_Body" } },
                { "LabelMatchStatement": { "Scope": "LABEL", "Key": "awswaf:managed:aws:core-rule-set:GenericLFI_Body" } },
                { "LabelMatchStatement": { "Scope": "LABEL", "Key": "awswaf:managed:aws:core-rule-set:GenericRFI_Body" } },
                { "LabelMatchStatement": { "Scope": "LABEL", "Key": "awswaf:managed:aws:sql-database:SQLi_Body" } },
                { "LabelMatchStatement": { "Scope": "LABEL", "Key": "awswaf:managed:aws:sql-database:SQLiExtendedPatterns_Body" } }
              ]
            }
          },
          {
            "NotStatement": {
              "Statement": {
                "OrStatement": {
                  "Statements": [
                    { "ByteMatchStatement": { "FieldToMatch": { "UriPath": {} }, "PositionalConstraint": "STARTS_WITH", "SearchString": "/api/queries/", "TextTransformations": [{ "Priority": 0, "Type": "URL_DECODE" }, { "Priority": 1, "Type": "NORMALIZE_PATH" }] } },
                    { "ByteMatchStatement": { "FieldToMatch": { "UriPath": {} }, "PositionalConstraint": "STARTS_WITH", "SearchString": "/api/layers", "TextTransformations": [{ "Priority": 0, "Type": "URL_DECODE" }, { "Priority": 1, "Type": "NORMALIZE_PATH" }] } },
                    { "ByteMatchStatement": { "FieldToMatch": { "UriPath": {} }, "PositionalConstraint": "STARTS_WITH", "SearchString": "/api/maps", "TextTransformations": [{ "Priority": 0, "Type": "URL_DECODE" }, { "Priority": 1, "Type": "NORMALIZE_PATH" }] } },
                    { "ByteMatchStatement": { "FieldToMatch": { "UriPath": {} }, "PositionalConstraint": "STARTS_WITH", "SearchString": "/api/imports", "TextTransformations": [{ "Priority": 0, "Type": "URL_DECODE" }, { "Priority": 1, "Type": "NORMALIZE_PATH" }] } },
                    { "ByteMatchStatement": { "FieldToMatch": { "UriPath": {} }, "PositionalConstraint": "STARTS_WITH", "SearchString": "/api/tables/", "TextTransformations": [{ "Priority": 0, "Type": "URL_DECODE" }, { "Priority": 1, "Type": "NORMALIZE_PATH" }] } }
                  ]
                }
              }
            }
          }
        ]
      }
    },
    "Action": { "Block": {} },
    "VisibilityConfig": { "SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "kazamap-body-rules" }
  },
  {
    "Name": "kazamap-query-rules-outside-filter-paths",
    "Priority": 11,
    "Statement": {
      "AndStatement": {
        "Statements": [
          {
            "OrStatement": {
              "Statements": [
                { "LabelMatchStatement": { "Scope": "LABEL", "Key": "awswaf:managed:aws:core-rule-set:SizeRestrictions_QueryString" } },
                { "LabelMatchStatement": { "Scope": "LABEL", "Key": "awswaf:managed:aws:sql-database:SQLi_QueryArguments" } },
                { "LabelMatchStatement": { "Scope": "LABEL", "Key": "awswaf:managed:aws:sql-database:SQLiExtendedPatterns_QueryArguments" } }
              ]
            }
          },
          {
            "NotStatement": {
              "Statement": {
                "OrStatement": {
                  "Statements": [
                    { "ByteMatchStatement": { "FieldToMatch": { "UriPath": {} }, "PositionalConstraint": "STARTS_WITH", "SearchString": "/api/tables/", "TextTransformations": [{ "Priority": 0, "Type": "URL_DECODE" }, { "Priority": 1, "Type": "NORMALIZE_PATH" }] } },
                    { "ByteMatchStatement": { "FieldToMatch": { "UriPath": {} }, "PositionalConstraint": "STARTS_WITH", "SearchString": "/tiles/", "TextTransformations": [{ "Priority": 0, "Type": "URL_DECODE" }, { "Priority": 1, "Type": "NORMALIZE_PATH" }] } }
                  ]
                }
              }
            }
          }
        ]
      }
    },
    "Action": { "Block": {} },
    "VisibilityConfig": { "SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "kazamap-query-rules" }
  },
  {
    "Name": "kazamap-login-rate",
    "Priority": 20,
    "Statement": {
      "RateBasedStatement": {
        "Limit": 100,
        "EvaluationWindowSec": 300,
        "AggregateKeyType": "IP",
        "ScopeDownStatement": { "ByteMatchStatement": { "FieldToMatch": { "UriPath": {} }, "PositionalConstraint": "STARTS_WITH", "SearchString": "/api/auth/", "TextTransformations": [{ "Priority": 0, "Type": "URL_DECODE" }, { "Priority": 1, "Type": "NORMALIZE_PATH" }] } }
      }
    },
    "Action": { "Block": {} },
    "VisibilityConfig": { "SampledRequestsEnabled": true, "CloudWatchMetricsEnabled": true, "MetricName": "kazamap-login-rate" }
  }
]
```

- `UriPath` is matched after `URL_DECODE` and `NORMALIZE_PATH` — the way webui's nginx sees the path. nginx decodes the path and resolves `..` and `//` before it routes, so a match on the raw prefix would let `/api/queries/../auth/signin` (or `%2e%2e`) take the exclusion while it reaches `/api/auth/signin`. The login rate rule uses the same transformations for the same reason. Do not add `LOWERCASE`: nginx routes case-sensitively and kazamap's paths are lowercase (the api is case-sensitive too, so `/api/AUTH/signin` is a 404)
- The names of the counted rules and of the labels match AWS's list (`aws wafv2 describe-managed-rule-group`). `SQLiExtendedPatterns_BODY` does not exist in the default version (1.3) of `AWSManagedRulesSQLiRuleSet`; it exists from 2.0. The template names it so that it works with either version (on a version without the rule it does nothing). When you move to a newer version, list its rules with the same command
- If you add other groups that have body rules (`AWSManagedRulesLinuxRuleSet`, `AWSManagedRulesUnixRuleSet`, …), treat their `_BODY` rules the same way: Count in the group, and add their labels to the first custom rule
- Dropped from the template on purpose: the Admin protection group (kazamap's admin screens are SPA routes, and the API's admin checks are on the server)

### 4.3 Rate limits

- **Login** (`kazamap-login-rate` above): kazamap counts failed logins **per account** (10 in 15 minutes), so a third party can lock a user out. Counting **per IP** is the WAF's job. 100 requests / 5 minutes / IP is a starting point; `/api/auth/` also serves `me` and the OIDC callback, so don't go much lower without looking at your logs
- **Tiles**: kazamap doesn't limit `/tiles/` (or the map images under `/maps/`) — a tile that isn't cached is built in the DB on every request, and an image tile is also drawn. If the map is public, add a rate-based rule scoped to `/tiles/` and `/maps/` and put a CDN cache in front (tile URLs carry `?v=` and are safe to cache). One screen of the map loads tens to a few hundred tiles, and panning loads more; measure before you pick a number, and start with the action set to Count

### 4.4 Applying it

1. Create the web ACL with **every rule in Count** first (or attach it to a staging copy), and use kazamap normally for a while
2. In the WAF logs / sampled requests, look for kazamap requests that would have been blocked (`terminatingRuleId`, or the labels). Typical checks:
   - run a SQL with `UNION`, `--`, `'…'` in the SQL tab and save it as a layer
   - edit a table row with text like `<b>x</b>` or `../a`, and save a polygon with many vertices
   - import a file of a few hundred MB (tus upload) and an import with transform SQL
   - filter the table grid with a value containing a quote
3. Switch the rules to their actions (the template's `Action` / `None` override) once nothing legitimate shows up

---

## 5. Other WAFs (ModSecurity + OWASP CRS, appliances, …)

Translate §3 into your WAF's terms:

| Concern | What to do | CRS 4 |
|---|---|---|
| SQL / free text in the body on the §3 paths | turn off the injection rules for those paths only | `ctl:ruleRemoveByTag` for `attack-sqli` (942xxx), `attack-xss` (941xxx), `attack-lfi`, `attack-rfi`, `attack-rce` (930xxx–932xxx) where the paths start with the §3 prefixes |
| Query-string filters on `/api/tables/` and `/tiles/` | the same for query args only | `ctl:ruleRemoveTargetByTag=attack-sqli;ARGS_GET` on those paths |
| Body size | allow large bodies on `/api/imports` (uploads), 8 MB on `/api/tables/`, 1 MB elsewhere is enough | `SecRequestBodyLimit` / `SecRequestBodyNoFilesLimit`, or turn off body access for `PATCH /api/imports/uploads/` |
| Methods | allow GET, HEAD, POST, PUT, PATCH, DELETE | `tx.allowed_methods` (the CRS default allows only `GET HEAD POST OPTIONS`; rule 911100) |
| Content types | allow `application/json`, `multipart/form-data`, and `application/offset+octet-stream` (tus) | `tx.allowed_request_content_type` (rule 920420) |
| Login rate | per IP on `/api/auth/` | your WAF's rate limiting (CRS doesn't do it) |

An example for ModSecurity v3 + CRS 4 (put it **before** the CRS rules are included, e.g. in `REQUEST-900-EXCLUSION-RULES-BEFORE-CRS.conf`; check the tags against your CRS version):

```apache
# kazamap: SQL and free text on the content paths (front-waf §3)
SecRule REQUEST_FILENAME "@rx ^/api/(queries/|layers|maps|imports|tables/)" \
    "id:10001,phase:1,pass,nolog,t:none,t:urlDecodeUni,t:normalizePath,\
    ctl:ruleRemoveByTag=attack-sqli,\
    ctl:ruleRemoveByTag=attack-xss,\
    ctl:ruleRemoveByTag=attack-lfi,\
    ctl:ruleRemoveByTag=attack-rfi,\
    ctl:ruleRemoveByTag=attack-rce"

# kazamap: grid filters and tile parameters in the query string
SecRule REQUEST_FILENAME "@rx ^/(api/tables/|tiles/)" \
    "id:10002,phase:1,pass,nolog,t:none,t:urlDecodeUni,t:normalizePath,\
    ctl:ruleRemoveTargetByTag=attack-sqli;ARGS_GET"

# kazamap: tus uploads (the file itself; kazamap checks the size)
SecRule REQUEST_FILENAME "@beginsWith /api/imports/uploads" \
    "id:10003,phase:1,pass,nolog,t:none,t:urlDecodeUni,t:normalizePath,chain"
    SecRule REQUEST_METHOD "@streq PATCH" "ctl:requestBodyAccess=Off"

# kazamap: methods and content types
SecAction "id:10004,phase:1,pass,nolog,\
    setvar:'tx.allowed_methods=GET HEAD POST PUT PATCH DELETE OPTIONS',\
    setvar:'tx.allowed_request_content_type=|application/x-www-form-urlencoded| |multipart/form-data| |application/json| |application/offset+octet-stream|'"
```

Higher paranoia levels (2–3) add more rules with the same tags and more false positives on free text; the path-scoped removals above cover them. A WAF level (low, medium, high) planned for the setup screen is meant to map to paranoia levels 1, 2, 3.

---

## 6. The client's IP and the number of proxies

- webui's nginx appends to `X-Forwarded-For` (`$proxy_add_x_forwarded_for`) and sets `X-Real-IP` to the address nginx saw — with a WAF/LB in front, that is the LB, not the client
- **The api does not use the client IP for any decision today** (no `trust proxy`; the login limit counts by account). The IP only matters for your logs
- When you know how many proxies are in front (CDN → LB → webui), the real client is that many entries from the right of `X-Forwarded-For`. Log it there (or in the WAF logs), not from `X-Real-IP`. kazamap will take this number as a setting (`trusted_proxies`) when it starts counting by IP; until then, IP-based limits belong to the WAF (§4.3)

---

## 7. When something stops working

| What you see | Likely cause | Fix |
|---|---|---|
| The SQL tab or "save as layer" fails with 403 (an HTML page from the WAF, not kazamap's JSON) | SQLi rules on `/api/queries/` | the §4.2 / §5 exclusion is missing or the path prefix differs (a sub path in front of kazamap?) |
| Saving a row or a long style fails with 403 only when it is large | `SizeRestrictions_BODY` (over 8 KB) | the size label must be in the first custom rule |
| A file upload stops at 0 % or at the first chunk | body size, PATCH or `application/offset+octet-stream` blocked | §5 methods / content types; on AWS, the size label |
| The table grid filter fails with 403 for some values | SQLi in query args | the second custom rule (`/api/tables/`) |
| The table grid filter fails with 403 for values like `<b>`, `../a`, `http://…` or `x.bak` | the XSS / LFI / RFI / restricted-extension rules on query args (`CrossSiteScripting_QUERYARGUMENTS`, `GenericLFI_QUERYARGUMENTS`, `GenericRFI_QUERYARGUMENTS`, `RestrictedExtensions_QUERYARGUMENTS`; CRS 941xxx / 930xxx / 931xxx on `ARGS_GET`). The template does not relax these | if your data needs such values, check the WAF log and relax only the rule that fired, only for `/api/tables/` (add its label to the second custom rule; on CRS, `ctl:ruleRemoveTargetByTag=…;ARGS_GET`) |
| A user can't log in for 15 minutes even with the right password | someone is guessing passwords against one account | per-IP rate limit on `/api/auth/` (§4.3); to let the user in right away, delete `signin_attempts:*` in the app Redis |
| The WAF shows no traffic at all but kazamap is reachable | clients reach the api or tile-server port directly | §2: close `API_PORT` / `TILE_PORT` |
