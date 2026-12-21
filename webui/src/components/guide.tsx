import { GuideSectionId, IsGuideId, LoadGuide, type AnyGuideId, type GuideId } from "@_src/guides"
import { GuideRefOf, ParseGuideRef } from "kazamap-shared/helpers/guide_refs"
import { useGuideLocale, useLocaleKey } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import {
    Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Link, useMediaQuery, type Theme,
} from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react"
import { GuideIconSlotsIn, type IconSlot } from "./guide_icon_slots"
import { GuideIcons } from "./guide_icons"
import { RenderMarkdown } from "./markdown"

// Links to the guides (webui/src/guides) and the dialog that opens them for reading.
// Markdown becomes HTML with RenderMarkdown, the same as for AI replies (components/markdown.ts: raw HTML and images become text, and DOMPurify runs last).
// The guides are bundled with the build (the core guides and those of packs included in the build). External links open in a new tab; relative links (to documents in the repository) are shown as plain text.

/**
 * Of the note under the first heading (a > paragraph), keeps only the first line ("Audience: ...") and the review notice. The rest is for writers (location of the English version,
 * rules for heading numbers, location of the screen code). Cut the same way as collect of the docs site (ToSitePage in docs-site/scripts/collect.mts).
 */
const trimHeaderNote = (markdown: string, reviewWord: string): string => {
    const lines = markdown.replace(/\r\n/g, "\n").split("\n")
    const titleAt = lines.findIndex(l => /^#\s/.test(l))
    const start = lines.findIndex((l, i) => i > titleAt && l.trim() !== "")
    if (titleAt < 0 || start < 0 || !lines[start].startsWith(">")) { return markdown }
    let end = start
    while (end < lines.length && lines[end].startsWith(">")) { end++ }
    const quote = lines.slice(start, end)
    const warnings = quote.slice(1).flatMap(l => [...l.matchAll(/\*\*[^*]+\*\*/g)].map(m => m[0]).filter(b => b.toLowerCase().includes("review") || (!!reviewWord && b.includes(reviewWord))))
    return [...lines.slice(0, start), quote[0], ...warnings.map(w => `> ${w}`), ...lines.slice(end)].join("\n")
}

/** Markdown to HTML (headings get an id with the section number). */
const renderGuide = (markdown: string, reviewWord: string): Promise<string> => RenderMarkdown(trimHeaderNote(markdown, reviewWord), "guide", {
    headingId: text => {
        const section = text.match(/^(\d+(?:\.\d+)*)\.?\s/)?.[1]
        return section ? GuideSectionId(section) : null
    },
})

/** Link that opens a guide (section is the section number such as "3.2"; label replaces the default "Guide" text). */
export const GuideLink = ({ guide, section, label }: { guide: AnyGuideId, section?: string, label?: string }) => {
    const L = useGuideLocale()
    const [open, setOpen] = useState(false)
    return (
        <>
            <Link
                component="button"
                type="button"
                variant="body2"
                onClick={() => setOpen(true)}
                sx={{ display: "inline-flex", alignItems: "center", gap: 0.5, verticalAlign: "baseline", textAlign: "left" }}
            >
                <Icon.Guide sx={{ fontSize: "1em" }} />
                {label ?? (section ? L.link_section.replace("{section}", section) : L.link)}
            </Link>
            {open && <GuideDialog guide={guide} section={section} onClose={() => setOpen(false)} />}
        </>
    )
}

/** Link to the guide of an error code (table in shared/helpers/guide_refs.ts, the same as the guide in api responses; nothing is shown for codes without a guide). */
export const GuideRefLink = ({ code }: { code: string | null | undefined }) => {
    const ref = GuideRefOf(code)
    return ref ? <GuideLink {...ParseGuideRef(ref)} /> : null
}

/** Dialog that opens a guide and scrolls to section (from GuideLink, HelpTip and the "Guide" item of the account menu).
 * Links to other chapters inside a guide open in the same dialog, and [Back] returns to the previous chapter. */
export const GuideDialog = ({ guide, section, onClose }: { guide: AnyGuideId, section?: string, onClose: () => void }) => {
    const L = useGuideLocale()
    const locale = useLocaleKey()
    const fullScreen = useMediaQuery((theme: Theme) => theme.breakpoints.down("sm"))
    const contentRef = useRef<HTMLDivElement>(null)
    // Id of the current chapter and section (sec-3-2). Chapters reached by a link after opening are pushed to history.
    const [page, setPage] = useState<{ guide: AnyGuideId, sectionId?: string }>({ guide, sectionId: section ? GuideSectionId(section) : undefined })
    const [history, setHistory] = useState<{ guide: AnyGuideId, sectionId?: string }[]>([])
    const query = useQuery({
        queryKey: ["guide", page.guide, locale],
        queryFn: async () => {
            const g = await LoadGuide(page.guide, locale)
            return g ? {
                html: await renderGuide(g.markdown, L.review_word),
                locale: g.locale,
                // For a chapter without a short name in the screen texts, use the first heading of the guide
                title: g.markdown.match(/^#\s+(.+)$/m)?.[1].replace(/`/g, "").trim(),
            } : null
        },
        staleTime: Infinity,
    })

    // After opening, scroll to the section (after rendering). A chapter without a section goes to the top.
    useEffect(() => {
        if (!query.data) { return }
        const target = page.sectionId ? contentRef.current?.querySelector(`#${page.sectionId}`) : null
        if (target) { target.scrollIntoView({ block: "start" }) } else { contentRef.current?.scrollTo({ top: 0 }) }
    }, [query.data, page])

    // Icons in the guide (:icon-name:), searched again whenever the html changes
    const html = query.data?.html
    // The same object while the html is the same: React compares dangerouslySetInnerHTML by object and would write the html again on every render,
    // removing the spans the icons are rendered into
    const innerHtml = useMemo(() => ({ __html: html ?? "" }), [html])
    const [iconSlots, setIconSlots] = useState<IconSlot[]>([])
    useLayoutEffect(() => {
        setIconSlots(html === undefined ? [] : GuideIconSlotsIn(contentRef.current))
    }, [html])

    /** Link to another guide chapter (marked with data-guide by markdown.ts). */
    const onContentClick = (e: MouseEvent<HTMLDivElement>) => {
        const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[data-guide]")
        if (!a) { return }
        e.preventDefault()
        // Only core chapters or guides of packs included in the build
        const id = a.dataset.guide ?? ""
        if (!IsGuideId(id)) { return }
        setHistory(h => [...h, page])
        setPage({ guide: id, sectionId: a.dataset.guideSection || undefined })
    }
    const back = () => {
        const prev = history.at(-1)
        if (!prev) { return }
        setHistory(h => h.slice(0, -1))
        setPage(prev)
    }

    return (
        <Dialog open onClose={onClose} fullScreen={fullScreen} maxWidth="md" fullWidth scroll="paper">
            <DialogTitle>{(Object.hasOwn(L.titles, page.guide) ? L.titles[page.guide as GuideId] : undefined) ?? query.data?.title ?? page.guide}</DialogTitle>
            <DialogContent dividers ref={contentRef} onClick={onContentClick}>
                {query.isPending && <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}><CircularProgress size={16} />{L.loading}</Box>}
                {(query.isError || query.data === null) && <Alert severity="error">{L.failed}</Alert>}
                {query.data && (
                    <Box
                        lang={query.data.locale.replace("_", "-")}
                        sx={{
                            typography: "body2",
                            overflowWrap: "anywhere",
                            "& h1": { typography: "h5", fontWeight: 700, mt: 0 },
                            "& h2": { typography: "h6", fontWeight: 700, mt: 3, pt: 1, borderTop: 1, borderColor: "divider" },
                            "& h3": { typography: "subtitle1", fontWeight: 700, mt: 2 },
                            "& blockquote": { m: 0, my: 1, pl: 1.5, borderLeft: 3, borderColor: "divider", color: "text.secondary" },
                            "& hr": { display: "none" },
                            "& code": { fontFamily: "monospace", fontSize: "0.85em", px: 0.5, borderRadius: 0.5, bgcolor: "action.hover", overflowWrap: "break-word" },
                            "& pre": { p: 1.5, borderRadius: 1, bgcolor: "action.hover", overflowX: "auto", fontSize: "0.8rem" },
                            "& pre code": { p: 0, bgcolor: "transparent", fontSize: "inherit" },
                            "& table": { display: "block", overflowX: "auto", borderCollapse: "collapse", my: 1 },
                            // Cells do not use anywhere (the minimum column width would shrink to one character and words in narrow columns would break midway). Long words are left to the table's horizontal scroll.
                            "& th, & td": { border: 1, borderColor: "divider", px: 1, py: 0.5, verticalAlign: "top", textAlign: "left", overflowWrap: "break-word" },
                            // Japanese tables break at phrase boundaries (auto-phrase). In browsers without it, short words such as a two-character word are not split at the minimum width. Same as docs-site/src/site.css.
                            "&:lang(ja) th, &:lang(ja) td": { wordBreak: "auto-phrase", minWidth: "3em" },
                            "& th": { bgcolor: "action.hover" },
                            "& li": { my: 0.25 },
                            "& ul:has(> li > input[type=checkbox])": { listStyle: "none", pl: 1 },
                            "& [data-icon]": { display: "inline-flex", fontSize: "1.25em", verticalAlign: "-0.25em", color: "text.secondary" },
                        }}
                        dangerouslySetInnerHTML={innerHtml}
                    />
                )}
                {query.data && <GuideIcons slots={iconSlots} />}
            </DialogContent>
            <DialogActions>
                {history.length > 0 && <Button onClick={back} sx={{ mr: "auto" }}>{L.back}</Button>}
                <Button onClick={onClose}>{L.close}</Button>
            </DialogActions>
        </Dialog>
    )
}
