# The in-app AI

> For: people who ask the AI inside kazamap to look into tables or to draft SQL, imports and more.
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/ai-chat.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `webui/src/views/main/ai/`, `webui/src/locales/en_US/views/main/ai_chat.ts`, `webui/src/locales/en_US/views/main/ai_draft.ts`, `shared/ai/tools/`, `api/src/service/ai.ts`, `api/src/manager/ai/`.
> Connecting from AI clients outside kazamap, such as Claude and ChatGPT, is in [Using kazamap from an AI client (MCP)](mcp.md). Registering your own key is in [My account](personal-settings.md) §7, and the organization key in [System settings](system-settings.md) §6.

---

## 1. What the in-app AI is

A button in the header opens a chat with AI at the right of the screen. The AI works in kazamap with your own permissions (your current role). What you cannot do on the screens, the AI cannot do either.

- Look into the list and contents of tables, total things up with SQL
- Edit rows, make layers and maps (after a preview, once you agree in the chat)
- Draft imports, SQL, styles, sharing and more (you run them yourself on the screens)

## 2. Opening it

Click the speech bubble button ("Chat with AI") at the right of the header. Click it again to close the chat. The conversation stays when you close it.

The button is shown to people who can use the organization key or their own key.

- **Organization key**: an administrator has set up AI in the system settings, and you are among the people who can use it
- **Your own key**: you can register one in "AI keys" of My account (when the administrator allows it)

With neither key, the chat says "No AI is available. Register your own key in My page → AI keys."

## 3. The chat

![Chat with AI](shots/light/ai-chat.webp)

| Where | What |
|---|---|
| Top | "New chat" (clears the conversation) and "Close" |
| Send to | "Organization key" or "My key: Anthropic" and so on. With your own key you can also choose the "Model" |
| Middle | The conversation, including lines for the tools the AI used |
| Bottom | The message box and "Send". "Stop" while waiting for a reply |

- Ctrl (⌘) + Enter sends. Enter starts a new line
- On a wide screen the chat sits at the right, and you can drag its left edge to change its width. On a narrow screen it covers the page
- This browser remembers where to send and the model. When both keys can be used, the organization key is the default
- **The conversation lives only in this tab.** It is lost on reload (it stays when the page reloads after you switch roles)
- A long conversation is sent to the AI with its earlier part summarized. "Messages above are sent to the AI as a summary" is shown, and "Show summary" shows it

### 3.1 Tool lines

When the AI reads a table, edits rows and so on, a "Tool: {name}" line appears in the conversation. The tool names (`get_rows` and so on) are the same as in the table of [MCP](mcp.md) §4.

| Message | What it means |
|---|---|
| Running… | Running |
| Done | Finished |
| Preview (nothing changed yet) | A preview before a change. It runs once you agree in the chat |
| Waiting for your answer | Waiting for you to answer (§5) |
| You chose not to run it / Result not sent | You stopped it |
| Failed (…) | It failed |

- Open "Sent to the AI" to see exactly what the AI asked for and what was sent to it
- When a result has a link to a screen, "Open" is shown. Click it to go to that screen

## 4. What you can ask for

| Kind | Examples | How it works |
|---|---|---|
| Reading | The list, columns and rows of tables, read-only SQL, the lists and contents of layers, maps and imports, the guides | Changes nothing |
| Small changes | Adding, updating and deleting rows (up to 20 at a time), display names and groups of tables, the names and tags of layers, duplicating and deleting layers, saving SQL as a layer, making, changing and deleting maps, canceling imports | A preview first, then it runs once you agree in the chat |
| Drafts | Imports, schedules, empty tables, SQL that writes, styles, sharing | Only puts a draft. You run it yourself on the screens (§6) |

- Row edits go into the row history and can be reverted ([Viewing and editing tables](tables.md)). Deleted layers and maps cannot be brought back from the screens
- What the AI cannot do: run SQL that writes, start an import, hand over a file, switch roles, save sharing

## 5. What is sent to the AI

The conversation is sent to the AI service it goes to (for the organization key, the one the administrator chose; for your own key, that service). Before sending, kazamap asks:

| When | Message | Buttons |
|---|---|---|
| At the start of a conversation, and when you change the service | "This conversation will be sent to "{target}": your messages, the screen state (the screen you have open and your current role) and tool results (table names, columns and so on; you will be asked before row values are sent). …" | Send |
| When a tool result has row values | "The result of "{name}" contains the values of {rows} rows. Send it to the AI?" | Send, Don't send, Don't ask again in this conversation |
| When the AI wants to read what is at a URL | "The AI wants to read {host} with "{name}". … Check that the URL does not carry data you read." | Fetch, Cancel |
| When you open an outside link in a reply | "This opens {host}. Check that the URL does not carry your data." | Open |

- After you choose "Send" for row values, the same tool does not ask again in this conversation. "Don't ask again in this conversation" stops asking for every tool
- Row values sent to the AI are cut down to 30 rows and 40 columns
- **In strict mode**, kazamap asks about row values every time ("Don't ask again in this conversation" is not shown). It also asks "The AI wants to run "{name}"" before the AI makes a change

## 6. Opening a draft

When the AI makes a draft, "Open" is shown on its tool line. Click it to open the screen for that kind of draft. "Draft made by AI" is shown at the top, with when it was made and how long it is kept.

| Draft | Screen | What you do |
|---|---|---|
| SQL | The [SQL](sql.md) screen, with the SQL in it | Check it and click "Run" |
| Import, schedule | The [import](import.md) screen, with the settings in it. For a URL a sample is fetched; for a file you choose it | Check it and click "Import". "Don't Use the Draft" drops it |
| Empty table | The new table dialog, from "Open the New Table Dialog" | Check it and make the table |
| Style | The style editor of the layer (or the map) | Check it on the map and save |
| Sharing | The share dialog | Check the people and their access, and save. You make public links yourself |

- A style draft also shows a notice on the layer (or the map) it is for until you save it. "Open and Check" opens the draft, and "Don't Use" deletes it. This also works for drafts made by an AI connected with [MCP](mcp.md)
- Only the person who made a draft can open it. Drafts are kept for 7 days by default
- If you have SQL in progress or unsaved style changes, you are asked whether to replace them
- SQL and import drafts are meant to be run with the role they were made with. When your current role differs, "This draft was made with the role {draft}." is shown with a button to switch

## 7. Asking the AI from other screens

These buttons open the chat and send a set question right away.

- "Ask AI" when an import fails (on the import screen, Jobs, and Imports in My account): asks why it failed and how to fix it
- "Ask AI" on a table with problems in the import destinations: asks how to fix the settings

"Ask AI for suggestions" and translating column names in imports, and "Let AI draft it" in reports to the developers, also use AI ([Importing data](import.md)).

## 8. The organization key and your own key

| | Organization key | Your own key |
|---|---|---|
| Set up by | An administrator ([System settings](system-settings.md) §6) | You ([My account](personal-settings.md) §7) |
| AI services | The one the administrator chose | Anthropic, OpenAI, Google (Gemini) |
| Model | The one the administrator chose | You choose it in the chat |
| Cost | Paid by the organization | Paid by you |
| Where the key is kept | On the kazamap server; never sent to the browser | Only in this browser (encrypted); never sent to the kazamap server |

For your own key, use one with a spending limit set in the AI service's console.

## 9. When it stops

| Message | What to do |
|---|---|
| Stopped after {count} tool calls. Continue? | Click "Continue" (up to 20 calls per message) |
| The key was not accepted (authentication failed). | For your own key, register it again. For the organization key, contact your administrator |
| Rate limit reached. Wait a moment and retry. | Wait a little and click "Retry" |
| The AI did not answer in time. | Click "Retry" |
| The conversation is too long for the AI. Start a new chat. | Start a "New chat" |
| Your key is not on this device. | Register your own key in this browser |
| Your saved key can no longer be used. | Register it again (after changing your password, for example) |
| The organization's AI is not available to you (administrator settings). | Contact your administrator, or use your own key |

You are also told when a reply was too long and cut off, or when the AI declined to answer.
