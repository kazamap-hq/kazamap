# My account (your own settings)

> For: everyone who uses kazamap.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/personal-settings.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation** (the "?" next to each setting links to a section number).
> `:icon-…:` marks an icon on screen (shown as the icon in the in-app guide; the names are in `webui/src/components/guide_icons.tsx` as meaning names of `webui/src/resources/icons/index.ts`, unknown names stay as text). person = Account, display = DisplaySettings, imports = Import, schedules = ScheduledRun, exports = Export, api-key = ApiKey, ai = AI, security = Security.

---

## 1. What My account is

My account brings together **settings that apply only to you** and **lists of the work you started**. Changes here do not affect anyone else's screen.

Click :icon-person: at the top right and choose "My account" from the menu. The sections are listed on the left; the selected one opens on the right.

![My account, with Display open](shots/light/my-account.webp)

| Section | What you can do here |
|---|---|
| :icon-display: Display | Change how the screens look and how the map behaves (§2) |
| :icon-imports: Imports | See the progress and results of the data you imported (§3) |
| :icon-schedules: Schedules | See the schedules you registered (§4) |
| :icon-exports: Exports | Download the files you exported (§5) |
| :icon-api-key: API keys | Create keys to use kazamap from scripts and other tools (§6) |
| :icon-ai: AI keys | Use your own AI keys for conversations with the in-app AI (§7) |
| :icon-security: Security | Change your password and set up two-factor authentication (§8) |

Some sections may not appear, depending on how you sign in and on the administrator's settings.

## 2. Display

You can change how the screens look and how the map behaves when you work with it.

These settings are saved **only in the browser you are using**. On another computer or another browser, choose them again there. Changes take effect as soon as you choose, so there is no save button.

### 2.1 Theme and language

- **Theme**: Choose a light or dark screen. "Match OS" follows the light/dark setting of your computer or phone
- **Language**: Choose the language of the screens. To add languages, install a language pack (this is done by the server administrator). This does not change the language of emails such as password resets

### 2.2 Start screen

Choose which screen you start from after signing in or when you click the logo at the top left.

- **Data**: Start from the list of tables. Suits people who mostly look at and edit data
- **Map**: Start from the map. Suits people who mostly look at maps

### 2.3 Feature click area

Decide how far off you can click and still select a point, line or polygon on the map.

- **Exact point only**: Selects the features at the place you clicked
- **Include nearby**: Also selects features around the place you clicked. Useful for detailed maps

When several features overlap where you clicked, a list appears so you can pick one. To choose the text shown in that list, click "Label fields" on the map and use the "List labels" tab.

### 2.4 Main region

Choose the area shown when a map opens. This appears only when kazamap uses more than one country or region.

- **Default**: Opens on the area set by the administrator
- **A region name**: Opens on that country or region. Suits people who always look at the same one
- **Whole world**: Opens on the whole world

After it opens, you can move the map freely.

More countries and regions become available when a region pack is installed and the administrator turns it on in the system settings.

### 2.5 Guidance

Choose, by kind, whether to show the notes that appear here and there on the screens.

- **Hints**: Notes on how to use the screen
- **Constraints**: Notes such as "this operation has these rules"

Once you are used to them and they get in the way, turn them off. If you hid a note with "Don't show again" and want to see it again, switch the toggle once; the hidden notes come back.

## 3. Imports

The data imports you started are listed, newest first (up to the latest 100). Here you can see whether an import has finished or failed. Click a row to open that import and see the detailed results and errors.

Imports started by other people are not shown.

## 4. Schedules

The schedules you registered (settings that re-import data at a fixed interval) are listed.

Each row shows the last run and how it ended (while it runs, the stage and how far it has got, such as "Importing: 1 / 3 tables"). "View runs" shows the runs of the schedule, and running it now opens the run it started. A schedule of a whole zip shows its schema and the number of tables ("public (whole zip: 3 tables)"); its runs are described in [Import scenarios](import-scenarios.md#sec-6).

To change the frequency or stop a schedule, click "Open the target table" and change it on the "Info" tab of that table.

## 5. Exports

The data exports you started are listed. When an export finishes, you can download the file here.

While an export is running or a file is ready, :icon-exports: appears at the top right of the screen. You can download from there too.

## 6. API keys

You can create your own keys to use kazamap from your scripts and other tools (including AI clients such as Claude). If the administrator has turned off API keys for you, you can't create keys here and your existing keys don't work, but you can still see and revoke them.

- A new key is shown **only once, right when you create it**. Once you close the screen it cannot be shown again, so copy it at once and keep it somewhere safe
- A key can do the same things you can do on screen
- The database role you were using when you created the key becomes the key's role (the "Role" column in the list). Switching roles on screen later does not change the key's role. To use another role, switch to it first and create a new key
- Only keys that were allowed it when they were created can run statements that change data from the query tab
- Revoke keys that have leaked or that you no longer use with "Revoke" in the list. A revoked key stops working at once, and this cannot be undone

For how to call the API, see [API reference](api-reference.md).
For using kazamap from an AI client, see the guide "Using kazamap from an AI client (MCP)".

## 7. AI keys

You can use your own AI keys (Anthropic, OpenAI, Google) for conversations with the in-app AI. This appears only when the administrator allows it.

- Keys are stored encrypted **only in the browser you are using**. They are never sent to the kazamap server. On another computer or another browser, register them again
- After registering a key, click "Check" to see whether it connects to the AI
- To avoid unexpected bills, use a key with a spending limit set in the AI provider's console
- If you lose a computer, click "Disable the keys on all devices". The keys on your other computers stop working too (you will need to register them again everywhere)

## 8. Security

You can change your sign-in password and use two-factor authentication. This appears only when kazamap itself manages passwords.

- **Change password**: Enter your current password and a new one
- **Two-factor authentication**: Asks for a code from an authenticator app (Google Authenticator, 1Password, etc.) in addition to your password when you sign in. Available only for the server admin account. Keep the recovery codes shown when you set it up; you need them to sign in if you lose your phone

If you sign in with a company account, a Google account or similar, this section does not appear. Change your password and two-factor authentication on that account's side.
