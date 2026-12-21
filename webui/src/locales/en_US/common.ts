const COMMON_EN_US = {
    dialog: {
        title: {
            default: "Confirm",
            error: "Error",
            prompt: "Input",
            progress: "Processing",
        },
        buttons: {
            ok: "OK",
            cancel: "Cancel",
        }
    },
    /** Guides (docs/guide; webui/src/guides): links from the screens and the dialog */
    guide: {
        /** Word inside the bold review warning that a guide's leading note keeps (English "review" is always matched; components/guide.tsx) */
        review_word: "review",
        link: "Guide",
        link_section: "Guide §{section}",
        titles: {
            "existing-db": "Installing into an existing PostgreSQL",
            "map-search": "Searching for a place on the map",
            mcp: "Using kazamap from an AI client (MCP)",
            "personal-settings": "My account (your own settings)",
            "system-settings": "System settings",
            "table-display-names": "Display names and groups for tables and columns",
        } as Record<string, string>,
        loading: "Loading…",
        failed: "Could not load the guide.",
        close: "Close",
        /** To the previous guide (after following a link inside a guide) */
        back: "Back",
        /** Account menu item (opens the guide for the current screen) */
        menu: "Guide",
    },
    /** Search box of the lists (components/search_field.tsx) */
    search: {
        clear: "Clear search",
    },
    /** The web UI and the API are on different versions (components/build_mismatch.tsx) */
    build: {
        mismatch: "A new version is available. Please reload the page.",
        deployMismatch: "The web UI ({webui}) and the server ({api}) are on different versions. Ask your administrator to deploy matching images.",
        reload: "Reload",
    },
    /** aria-label of the language switcher (components/languageSelector.tsx) */
    language: "Language",
    /** Long text clamping (components/clamp_text.tsx) */
    clamp: { more: "Show all", less: "Show less" },
    /** Error reports (components/error_report.tsx) */
    errorReport: {
        area_failed: "This part could not be displayed",
        area_hint: "An error occurred in this part. The rest of the screen still works.",
        retry: "Retry",
        close: "Close",
        number: "Report number: {uid}",
        number_hint: "If the problem persists, give this number to your administrator.",
        send: "Send to developers",
        send_title: "Send this error to the developers",
        send_intro: "The content below will be sent to the kazamap developers. Data values, names and places are masked as ‹…›. Please check it before sending.",
        loading: "Preparing the content…",
        payload_label: "Content to send",
        comment_label: "Comment (optional)",
        comment_hint: "What were you doing when it happened? Do not write personal information or data values (the comment is sent as is).",
        with_origin: "Include the source (URL)",
        with_origin_hint: "Only the host and path are sent (the query is dropped; private addresses are never sent).",
        with_raw_message: "Include the failure message as is",
        with_raw_message_hint: "The message is sent unmasked, including column names and values.",
        ai_draft: "Let AI draft it",
        ai_draft_raw: "Also give the AI the failure message (with column names and values)",
        ai_draft_consent_title: "Send to the AI",
        ai_draft_consent: "The content to send (masked) and the failure message (unmasked, including column names and values) will be sent to \"{target}\" to draft the comment in English. You can edit the draft here before sending.",
        ai_draft_consent_masked: "The content to send (masked) will be sent to \"{target}\" to draft the comment in English. You can edit the draft here before sending.",
        ai_draft_consent_ok: "Send",
        ai_draft_running: "The AI is writing…",
        ai_draft_replace: "Replace your comment with the AI draft?",
        ai_draft_done: "The AI draft is in. Read and edit it before sending.",
        ai_draft_failed: "Could not draft it. {reason}",
        submit: "Send",
        sending: "Sending…",
        cancel: "Cancel",
        sent: "Sent. Receipt number: {receipt}",
        failed: "Could not send. Copy the content and give it to your administrator, or paste it into a GitHub issue.",
        disabled: "Your administrator has turned off sending errors to the developers.",
        expired: "The time to send this has passed. Give the report number to your administrator.",
        changed: "The content has changed. Please check it again before sending.",
        copy: "Copy content",
        copied: "Copied",
        open_issue: "Open a GitHub issue",
        issue_long: "(The content is long. Paste the copied content here.)",
    },
    /** Punctuation (locales/punct.ts: list separator, note parentheses (with the space before), label and value, bullet, range) */
    punct: {
        list: ", ",
        paren: " ({text})",
        label: ": ",
        bullet: "• ",
        range: "–",
    },
    /** App-wide error screen (components/errorBoundary.tsx; shown outside MUI and the locale Provider; no {…} placeholders) */
    crash: {
        title: "An unexpected error occurred",
        hint: "Reloading the page may fix this. If the problem persists, contact your administrator.",
        report: "If the problem persists, give this number to your administrator.",
        number: "Report number: ",
        retry: "Retry",
        reload: "Reload",
        send: "Send to developers",
        send_intro: "The content below will be sent to the kazamap developers. Data values, names and places are masked as ‹…›. Please check it before sending.",
        comment: "Comment (optional). Do not write personal information or data values (the comment is sent as is).",
        loading: "Preparing the content…",
        submit: "Send",
        sending: "Sending…",
        sent: "Sent. Receipt number: ",
        failed: "Could not send. Copy the content and give it to your administrator, or paste it into a GitHub issue.",
        disabled: "Your administrator has turned off sending errors to the developers.",
        expired: "The time to send this has passed. Give the report number to your administrator.",
        changed: "The content has changed. Please check it again before sending.",
        copy: "Copy content",
        copied: "Copied",
        open_issue: "Open a GitHub issue",
        issue_long: "(The content is long. Paste the copied content here.)",
    },
}

export default COMMON_EN_US
