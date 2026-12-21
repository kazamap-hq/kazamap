# Using kazamap from an AI client (MCP)

> For: a kazamap user who wants to work with their data from Claude, ChatGPT, Claude Code or another MCP client, and the administrator who sets it up.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/mcp.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**

---

## 1. What it is

kazamap has a remote MCP server at **`https://<your kazamap>/api/mcp`**. It offers the AI the **same tools as the chat inside kazamap** (list tables, describe a table, read rows, run a SELECT, small edits, drafts) and calls the kazamap API as you.

There are two ways to connect, and the tools are the same in both:

| Way | For | You need |
|---|---|---|
| **The URL and a login** (§2) | Clients that let you add a connector or a remote server by URL: Claude (claude.ai, Claude Desktop, mobile), ChatGPT, Claude Code, Codex, Gemini CLI, VS Code, Cursor, MCP Inspector | Nothing but the URL. You log in to kazamap and choose what the client may do |
| **An API key** (§3) | Scripts and clients without the login, including clients that can only start a local program (the `claude_desktop_config.json` file) | An API key (`kz_…`) from My account |

In both:

- The AI can do exactly what you allowed (the role, and whether it may write). There is no other way in and no extra permission for AI clients
- Heavy changes (imports, scheduled imports, SQL that writes) are never run by the AI. It saves a **draft** and gives you a URL; you open it in kazamap, check it and run it yourself

---

## 2. Connect with the URL

### 2.1 The URL

In kazamap: **My account → Connected AI**. It shows the URL to give the client, with a copy button. It is `https://<your kazamap>/api/mcp`.

- Claude (claude.ai, Claude Desktop, mobile) and ChatGPT connect **from their providers' servers**, not from your computer. They can reach kazamap only if it is on the internet over https. Claude Code, Codex, Gemini CLI, VS Code, Cursor and MCP Inspector connect from your computer, so a kazamap on your company network works for them
- If **Connected AI** is not in My account, the administrator has not allowed AI clients for your role (§6), or you are the local administrator (`local-admin`), who cannot connect AI clients

### 2.2 Add kazamap to the client

| Client | How |
|---|---|
| Claude (claude.ai, Claude Desktop) | Settings → Connectors → Add custom connector, and paste the URL |
| ChatGPT | In the settings where ChatGPT lists apps and plugins, add a custom MCP server with the URL |
| Claude Code | `claude mcp add --transport http kazamap https://kazamap.example.com/api/mcp`, then `/mcp` in Claude Code and choose kazamap to log in |
| Codex, Gemini CLI, VS Code, Cursor, MCP Inspector | Add a remote (Streamable HTTP) server with the URL |

The client opens kazamap in your browser. Log in as usual (if you are not logged in already), and kazamap shows the consent screen (§2.3).

### 2.3 The consent screen

The consent screen says which client wants to connect and asks what it may do:

- **Where it goes back to.** The host the client returns to (for example `claude.ai`, `chatgpt.com`, or "an app running on this device" for a client on your own computer) is shown large. Trust this host, not the name: anyone can register a client, and the name is what the client calls itself — kazamap does not check it
- **Role.** The database role the client uses, if you may use more than one. The connection stays on this role; switching roles in the browser does not change it
- **Writes.** Whether the connection may write (off by default; shown only when you may write). It cannot be changed later: disconnect and connect again
- What happens to the data: the client reads the row values it asks for with this role, and sends them to its AI provider

Press **Allow**, and the browser goes back to the client. **Deny** tells the client you refused.

The **Allow** button waits half a second after the screen is in front before it can be pressed. This is on purpose (it stops a page from making you click it by surprise).

### 2.4 Manage connections

**My account → Connected AI** lists your connections: the name, the host it goes back to, the role, whether it may write, when you allowed it and when it was last used.

- **Disconnect** ends one connection at once; **Disconnect all** ends all of them. The client has to ask you again (§2.3)
- A connection stays while it is used: it ends after 30 days without use (the administrator can change this, §6)
- Your connections also end when your password is reset or changed. If an administrator suspends you or removes the role from the roles you may use, the connection stops working until that is undone

---

## 3. Connect with an API key

### 3.1 Create an API key

In kazamap: **My account → API keys → Create**. Choose the role, and an expiry if you like. The key (`kz_…`) is shown only once — copy it.

- `run_query` is always read-only, whether or not the key may write with SQL
- Small edits (`edit_rows`, `update_table_meta`, …) run when the AI confirms its own preview; kazamap does not ask you again (your client's tool approval is the check). If the AI should only read, create the key with a role that can only read. Give the key an expiry
- In strict mode, a key can write only if you tick **Allow writes with this key** when creating it. Without it, kazamap refuses every change made with the key (`api_key_write_not_allowed`), and the server does not offer the small-edit tools to the AI at all; reading and drafts still work. This is checked by kazamap, not by the client, so the AI cannot get around it by calling the API itself with the same key
- Revoke the key on the same page when you stop using it. A revoked or expired key makes the client fail to connect (401)

### 3.2 Clients that can send a header

Give the client the URL of §2.1 and the header `Authorization: Bearer kz_…`. For Claude Code:

```bash
claude mcp add --transport http kazamap https://kazamap.example.com/api/mcp --header "Authorization: Bearer kz_..."
```

### 3.3 Clients that only start a local program (the bridge)

Some clients can only start a program on your computer and talk to it over stdio (for example the `claude_desktop_config.json` file of Claude Desktop). For them, kazamap has a small bridge, `kazamap-mcp`: it passes the client's messages to `/api/mcp` with your API key and passes the answers back. It has no tools of its own, so it does not need to be updated when kazamap gets new tools.

The bridge is not published on npm yet. Build it from the repository:

```bash
cd mcp
npm install
npm run build
```

This makes one file, `mcp/dist/kazamap-mcp.js` (Node.js 20 or later). Copy it anywhere; it needs nothing else.

It reads environment variables:

| Variable | Meaning |
|---|---|
| `KAZAMAP_URL` | The kazamap URL you open in the browser, e.g. `https://kazamap.example.com`. The bridge connects to `<KAZAMAP_URL>/api/mcp` |
| `KAZAMAP_API_KEY` | Your API key (`kz_…`) |
| `KAZAMAP_API_URL` | Optional. The API itself, if it is not at `<KAZAMAP_URL>/api` (e.g. `http://localhost:3000` in development). The bridge connects to `<KAZAMAP_API_URL>/mcp` |

If the API is reached over plain `http` (other than `localhost`), the bridge still starts but prints a warning: the key and your data travel unencrypted. It does not follow a redirect to another host (so the key is not sent elsewhere); if your kazamap answers with one, set the URL to the address that serves the API directly.

In `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "kazamap": {
      "command": "node",
      "args": ["/path/to/kazamap-mcp.js"],
      "env": { "KAZAMAP_URL": "https://kazamap.example.com", "KAZAMAP_API_KEY": "kz_..." }
    }
  }
}
```

Restart Claude Desktop after saving. If it cannot find `node`, write the full path of `node` in `command` (`which node` shows it). For Claude Code the same is `claude mcp add kazamap -e KAZAMAP_URL=https://kazamap.example.com -e KAZAMAP_API_KEY=kz_... -- node /path/to/kazamap-mcp.js`, but §2 or §3.2 needs no local program.

---

## 4. What the AI can do

| Kind | Tools | How it runs |
|---|---|---|
| Read | `list_tables`, `describe_table`, `get_rows`, `run_query`, `list_layers`, `get_layer`, `list_maps`, `get_map`, `list_rasters`, `list_imports`, `get_import`, `try_date_format`, `get_guide`, … | Changes nothing |
| Small, reversible changes | `edit_rows`, `update_table_meta`, `rename_layer`, `cancel_import`, `refresh_table`, `scan_tables`, `save_query_layer`, `create_layer`, `update_layer_tags`, `duplicate_layer`, `delete_layer`, `create_map`, `update_map`, `delete_map` | Two calls: a dry run that changes nothing, then the real call with `confirm: true` and the dry run's `preview_token`. A good client asks you before each call |
| Drafts | `draft_sql`, `draft_import`, `draft_schedule_import`, `draft_create_table`, `draft_style`, `draft_share` | Saves a draft only and returns `open_url`. Open it in kazamap (logged in as yourself); it shows the draft and you run it (a style draft opens in the style editor, and you save it; a style for one map opens that map, and you save the map; a sharing draft opens the share dialog, and you save it and use the public link button yourself; an import draft opens the import screen: a URL is fetched up to the sample by itself (through the kazamap server), a file is chosen by you, and the draft's settings are filled in at the destination step, then you press Import) |

The server also offers resources (`kazamap://tables`, `kazamap://tables/{uid}`, `kazamap://tables/{uid}/sample`, `kazamap://layers`, `kazamap://rasters`, `kazamap://import/targets`, `kazamap://import/plan-schema`, `kazamap://guides`) that you can attach in clients that support them.

Edits made with `edit_rows` are in the row history and can be reverted in kazamap. Layers and maps deleted with `delete_layer` and `delete_map` cannot be restored in kazamap, so the AI asks you first. A draft is kept for 7 days by default (`ai.draft.ttl_days`) and only you can open it.

---

## 5. Things to know

- **Row values go to your AI provider.** `get_rows`, `run_query` and the `sample` resource send values from your database to the AI client and, through it, to its provider. The tool descriptions tell the AI to ask you first unless you asked for the data, but kazamap itself does not stop it — your client's tool approval is the only real check
- **A connection or a key is you.** Anyone who has it can do what you allowed. The client keeps the connection's tokens; an API key you write into a client's settings sits in a plain-text file on your computer (such as `claude_desktop_config.json`). Disconnect the connection or revoke the key if it leaks
- **The role is fixed.** A connection uses the role chosen on the consent screen, a key the role it was created with; switching roles in the browser does not change them. If an administrator removes that role from the roles you may use, the connection or key fails until the role is given back (or you connect again or create a new key with another role)
- **Check the host on the consent screen.** If you did not just add kazamap to a client, or the host is not the client you are using, press **Deny**

---

## 6. For administrators

### 6.1 Who may connect

**System settings → AI → Connections from AI clients** (`ai.mcp_oauth` in `app.yaml`):

| Setting | Meaning |
|---|---|
| Who can use it (`access`) | Signed-in users (`user`, the default), Admins only (`admin`), or No one (`none`). `none` closes the login for AI clients: no consent screen, and existing connections stop working. API keys are a separate setting (`api_key.access`, System settings → App → API keys) |
| Access token lifetime (`access_token_ttl_sec`) | Default 3600 (1 hour). The client renews it by itself |
| Days to stay connected (`refresh_token_ttl_days`) | Default 30. Counted from the last use |
| Return addresses (`redirect_uris`, `allow_loopback`) | Strict mode only (below) |

The local administrator (`local-admin`) cannot connect AI clients, as with API keys. The audit log has the consents, disconnections and refusals under `[MCP_OAUTH_AUDIT]`; writes made through a connection carry its `mcp_grant_uid` in `[QUERIES_AUDIT]` and the other audit logs.

### 6.2 Return addresses

A client says where the browser goes back after the consent screen. kazamap compares it exactly.

- **Simple mode:** any `https` address, and addresses on the user's own computer (`localhost`, `127.0.0.1`; any port). Other schemes (such as `cursor://`) are dropped
- **Strict mode:** only the list in the settings. The default list has `https://claude.ai/api/mcp/auth_callback`, `https://chatgpt.com/connector_platform_oauth_redirect`, `https://vscode.dev/redirect` and `https://www.cursor.com/agents/mcp/oauth/callback`; addresses on the user's own computer are allowed by a separate switch (on by default). Add or remove entries for your clients

### 6.3 Network

- Claude and ChatGPT connect from their providers' servers (§2.1). For them kazamap must be reachable from the internet over https, including `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource…`, `/api/oauth/…` and `/api/mcp`. The webui's nginx already routes these; a proxy in front of it must pass them through
- **Set the app URL** (System settings → App → App URL, `public_url`). Without it, kazamap builds the addresses it tells the clients (`issuer`, the resource URL) from the request's `Host`. A CDN in front that caches `/.well-known/oauth-*` without the `Host` in its key can then serve one host's answer for another. The resource URL must also be exactly the URL the user gives the client
- Do not cache `/api/oauth/…` and `/api/mcp`. The consent screen (`/oauth/consent`) must not be put in a frame; nginx sends `frame-ancestors 'none'` and `X-Frame-Options: DENY` for it whatever `WEBUI_CSP_MODE` is — keep them if a proxy rewrites headers
