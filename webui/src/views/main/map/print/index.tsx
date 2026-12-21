import { useLocaleKey, useMapPrintLocale } from "@_src/locales/helper"
import { createAppTheme } from "@_src/manager/theme"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Box, Button, Checkbox, CircularProgress, Dialog, Divider, FormControlLabel, MenuItem, Slider, Stack, TextField, ThemeProvider, ToggleButton, ToggleButtonGroup,
    Typography, useTheme,
} from "@mui/material"
import _ from "ansuko"
import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import type { LegendLayer } from "../legend"
import { BasemapUsable, type ResolvedBasemap } from "kazamap-shared/types/map"
import type { MapViewState } from "kazamap-shared/types/maps"
import type * as maplibregl from "maplibre-gl"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { FitMapTo, type UserLayer, useMapSettings, userSourceId } from "../utils"
import { BasemapOption } from "../basemap_mark"
import { BasemapLabelOf, MapView } from ".."
import { readStorage, writeStorage } from "../../pane_layout"
import { ExportFileName } from "../../style_export/build"
import { LOADING_SOURCE_ID } from "../../tile_loading"
import { type CapturedMap, CaptureMap, MaxCanvasSize } from "./capture"
import {
    CaptureImage, IMAGE_ATTR_PLACES, ImageTooLargeError, IMAGE_FORMATS, IMAGE_MAX_PX, IMAGE_RATIOS, type ImageAttrPlace, type ImageFormat, ImageLayoutOf, type ImageRatio, type ImageSpec,
    JPEG_QUALITY_KEYS, type JpegQuality, RgbaOf, TextColorOn,
} from "./image"
import { ImageFrame } from "./image_frame"
import {
    DEFAULT_PRINT_DPI, MetersPerPx, PAPER_SIZES, PRESET_SCALES, PRINT_DPIS, PRINT_LAYOUTS, type PaperOrientation, PaperMm, type PaperSize, type PrintLayout,
    PX_PER_MM, ScaleDenominator, ScaleText, ShownDenominator, ZoomForScale,
} from "./paper"
import { PrintPaper, type PrintPaperProps } from "./print_paper"
import { Paren } from "@_locales/punct"

// Map print / PDF: a full-screen dialog opened from "Print / PDF" in the bar above the map section.
// Left is the paper preview (paper laid out at real size and shrunk to show; the map in it can be moved to fit the extent). Right is the settings.
// "Print" raises the preview map's pixelRatio to dpi / 96, waits for all tiles and makes a PNG (capture.ts), puts it as the map part of the same paper component
// directly under body, applies the @page size and calls window.print() (for PDF, use the browser's "Save as PDF"). Title, legend, scale, bearing and attribution stay as HTML.
// With the switch at the top set to "Image", an image frame is shown over the map that fills the preview, and the map is moved to fit it and exported as PNG / JPEG (image.ts).
// The paper is laid out at real size (1 CSS mm = 96/25.4 px), so text and lines of the map go on paper at the same CSS px as on screen (12 px text is about 3.2 mm).

/** What the map screen passes (the map at the time of opening) */
export interface MapPrintSource {
    /** Key for remembering settings (the uid of a saved map) */
    key: string
    /** The view when opened and the size of the map on the map screen (CSS px; the zoom is set so this extent fits in the paper's map) */
    view: MapViewState
    size: { width: number, height: number }
    /** Basemap (null is the viewer's preference, then the default; decided the same way as on the map screen) */
    basemap: string | null
    userLayers: UserLayer[]
    /** Legend of the visible layers (front first) */
    legends: ({ key: string } & LegendLayer)[]
    /** Extent combining the features of the visible layers ("Fit to features"; null if none) */
    extent: LonLatBoxes | null
    /** Default attribution text of the data (the basemap's attribution comes from the preview map's style) */
    dataAttribution: string
    /** Default title (the map name) */
    title: string
}

const styles = {
    root: {
        display: "flex",
        height: "100%",
        minHeight: 0,
    },
    preview: {
        flex: 1,
        minWidth: 0,
        position: "relative",
        overflow: "hidden",
    },
    // At real size the paper does not fit, so it scrolls. The paper uses margin: auto and is centered only when it fits
    scroller: {
        position: "absolute",
        inset: 0,
        overflow: "auto",
        display: "flex",
        padding: "24px",
    },
    // Outer frame of the shrunk paper (size after shrinking). The paper inside stays at real size and is shrunk with transform
    sheet: {
        position: "relative",
        flexShrink: 0,
        margin: "auto",
        boxShadow: "0 2px 12px rgba(0, 0, 0, 0.35)",
    },
    zoom: {
        position: "absolute",
        top: "12px",
        insetInlineStart: "12px",
        zIndex: 4,
    },
    sheetInner: {
        position: "absolute",
        top: 0,
        left: 0,
        transformOrigin: "top left",
    },
    busy: {
        position: "absolute",
        inset: 0,
        zIndex: 5,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "1rem",
        background: "rgba(0, 0, 0, 0.45)",
        color: "#fff",
    },
    side: {
        width: "340px",
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
    },
    settings: {
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        padding: "1rem",
    },
    actions: {
        padding: "0.75rem 1rem",
        display: "flex",
        flexWrap: "wrap",
        justifyContent: "flex-end",
        gap: "0.5rem",
    },
    // Notice placed in the row above the operations (beside the buttons it would be too narrow)
    hint: {
        width: "100%",
    },
    // Map for images (fills the preview)
    imageMap: {
        position: "absolute",
        inset: 0,
    },
    // Paper placed directly under body only when printing (kept off screen otherwise)
    printRoot: {
        position: "fixed",
        left: "-100000px",
        top: 0,
    },
} satisfies StyleSet

/** Marker for the paper placed directly under body only while printing (@media print hides everything else) */
const PRINT_ROOT_CLASS = "kazamap-print-root"
const printCss = (widthMm: number, heightMm: number) => `
@page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }
@media print {
  html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
  body > *:not(.${PRINT_ROOT_CLASS}) { display: none !important; }
  .${PRINT_ROOT_CLASS} { position: static !important; left: auto !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
}`

/** Map text (title, attribution, etc.) that was rewritten. Used only when the default it was based on is the same as now (when the map name or layers change it returns to the default) */
interface Edited {
    base: string
    text: string
}
const editedText = (e: Edited | undefined, base: string) => e && e.base === base ? e.text : base
const editedOf = (text: string, base: string): Edited | undefined => text === base ? undefined : { base, text }

/** Print or image */
const PRINT_MODES = ["print", "image"] as const
type PrintMode = typeof PRINT_MODES[number]
const clampPx = (v: number) => Math.min(IMAGE_MAX_PX, Math.max(1, Math.round(v)))
/** Aspect ratio (null for free) */
const ratioOf = (r: ImageRatio, paperRatio: number) => {
    if (r === "paper") { return paperRatio }
    if (r === "free") { return null }
    const [a, b] = r.split(":").map(Number)
    return a / b
}

/** Settings remembered in the browser per map (the date is not remembered) */
interface Remembered {
    paper: PaperSize
    orientation: PaperOrientation
    layout: PrintLayout
    dpi: number
    title?: Edited
    subtitle: string
    note: string
    dateOn: boolean
    scaleBarOn: boolean
    scaleTextOn: boolean
    northOn: boolean
    basemap?: Edited
    basemapAttrOn: boolean
    basemapAttr?: Edited
    dataAttrOn: boolean
    dataAttr?: Edited
    /** Layers left out of the legend (key of legends in MapPrintSource) */
    legendOff: string[]
    mode: PrintMode
    imageRatio: ImageRatio
    imageWidth: number
    imageHeight: number
    imageMargin: number
    imageMarginColor: string
    /** Transparent margin (PNG only) */
    imageMarginTransparent: boolean
    imageFormat: ImageFormat
    imageQuality: JpegQuality
    /** Empty means the title */
    fileName: string
    imageAttrOn: boolean
    imageAttrPlace: ImageAttrPlace
    /** Background color and opacity (%) of the attribution placed inside the map */
    imageAttrBg: string
    imageAttrOpacity: number
}
const PRINT_KEY = (key: string) => `kazamap:print:${key}`
const isEdited = (v: unknown): v is Edited => _.isPlainObject(v) && typeof (v as Edited).base === "string" && typeof (v as Edited).text === "string"
/** Reads the remembered settings (broken or old values return to defaults) */
const readRemembered = (key: string): Remembered => {
    let raw: Record<string, unknown> = {}
    try {
        const parsed: unknown = JSON.parse(readStorage(PRINT_KEY(key)) ?? "{}")
        if (_.isPlainObject(parsed)) { raw = parsed as Record<string, unknown> }
    } catch {
        // Defaults if broken
    }
    const oneOf = <T,>(v: unknown, list: readonly T[], d: T): T => list.includes(v as T) ? v as T : d
    const bool = (v: unknown, d: boolean) => typeof v === "boolean" ? v : d
    const str = (v: unknown) => typeof v === "string" ? v : ""
    const edited = (v: unknown) => isEdited(v) ? v : undefined
    const color = (v: unknown) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : "#ffffff"
    const px = (v: unknown, d: number, min = 1) => typeof v === "number" && Number.isFinite(v) ? Math.min(IMAGE_MAX_PX, Math.max(min, Math.round(v))) : d
    return {
        paper: oneOf(raw.paper, PAPER_SIZES, "a4"),
        orientation: oneOf<PaperOrientation>(raw.orientation, ["landscape", "portrait"], "landscape"),
        layout: oneOf(raw.layout, PRINT_LAYOUTS, "legend_right"),
        dpi: oneOf<number>(raw.dpi, PRINT_DPIS, DEFAULT_PRINT_DPI),
        title: edited(raw.title),
        subtitle: str(raw.subtitle),
        note: str(raw.note),
        dateOn: bool(raw.dateOn, true),
        scaleBarOn: bool(raw.scaleBarOn, true),
        scaleTextOn: bool(raw.scaleTextOn, true),
        northOn: bool(raw.northOn, true),
        basemap: edited(raw.basemap),
        basemapAttrOn: bool(raw.basemapAttrOn, true),
        basemapAttr: edited(raw.basemapAttr),
        dataAttrOn: bool(raw.dataAttrOn, true),
        dataAttr: edited(raw.dataAttr),
        legendOff: Array.isArray(raw.legendOff) ? raw.legendOff.filter(v => typeof v === "string") : [],
        mode: oneOf(raw.mode, PRINT_MODES, "print"),
        imageRatio: oneOf(raw.imageRatio, IMAGE_RATIOS, "paper"),
        imageWidth: px(raw.imageWidth, 1920),
        imageHeight: px(raw.imageHeight, 1080),
        imageMargin: px(raw.imageMargin, 0, 0),
        imageMarginColor: color(raw.imageMarginColor),
        imageMarginTransparent: bool(raw.imageMarginTransparent, false),
        imageFormat: oneOf(raw.imageFormat, IMAGE_FORMATS, "png"),
        imageQuality: oneOf(raw.imageQuality, JPEG_QUALITY_KEYS, "high"),
        fileName: str(raw.fileName),
        imageAttrOn: bool(raw.imageAttrOn, true),
        imageAttrPlace: oneOf(raw.imageAttrPlace, IMAGE_ATTR_PLACES, "bottom_right"),
        imageAttrBg: color(raw.imageAttrBg),
        imageAttrOpacity: typeof raw.imageAttrOpacity === "number" && raw.imageAttrOpacity >= 0 && raw.imageAttrOpacity <= 100 ? Math.round(raw.imageAttrOpacity) : 80,
    }
}

const htmlText = (html: string) => new DOMParser().parseFromString(html, "text/html").body.textContent?.trim() ?? ""
/** Attribution of the basemap (attribution of the style's sources other than userLayers and the loading placeholder) */
const basemapAttributionOf = (map: maplibregl.Map) => _.uniq(Object.entries(map.getStyle().sources).flatMap(([id, s]) =>
    id === LOADING_SOURCE_ID || id.startsWith(userSourceId("")) || !("attribution" in s) || !s.attribution ? [] : [htmlText(s.attribution)]).filter(Boolean)).join(" / ")

/** Today (local) as yyyy-mm-dd */
const today = () => {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

interface Camera {
    lat: number
    zoom: number
    bearing: number
    pitch: number
}
const cameraOf = (map: maplibregl.Map): Camera => ({ lat: map.getCenter().lat, zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() })

/** Full-screen dialog for printing the map or exporting it as an image. onClose is called when it is closed */
export const MapPrintDialog = ({ source, onClose }: { source: MapPrintSource, onClose: () => void }) => {
    const L = useMapPrintLocale()
    const locale = useLocaleKey()
    const bcp47 = locale.replace("_", "-")
    const theme = useTheme()
    // The paper is white, so the legend text etc. is drawn with the light theme
    const paperTheme = useMemo(() => createAppTheme("light", theme.direction === "rtl"), [theme.direction])

    // ---- Settings (remembered in the browser per map) ----
    const [remembered] = useState(() => readRemembered(source.key))
    const [paper, setPaper] = useState<PaperSize>(remembered.paper)
    const [orientation, setOrientation] = useState<PaperOrientation>(remembered.orientation)
    const [layout, setLayout] = useState<PrintLayout>(remembered.layout)
    const [dpi, setDpi] = useState<number>(remembered.dpi)
    const [title, setTitle] = useState(() => editedText(remembered.title, source.title))
    const [subtitle, setSubtitle] = useState(remembered.subtitle)
    const [note, setNote] = useState(remembered.note)
    const [dateOn, setDateOn] = useState(remembered.dateOn)
    const [date, setDate] = useState(today)
    const [scaleBarOn, setScaleBarOn] = useState(remembered.scaleBarOn)
    const [scaleTextOn, setScaleTextOn] = useState(remembered.scaleTextOn)
    const [northOn, setNorthOn] = useState(remembered.northOn)
    const [basemapAttrOn, setBasemapAttrOn] = useState(remembered.basemapAttrOn)
    const [dataAttrOn, setDataAttrOn] = useState(remembered.dataAttrOn)
    const [dataAttr, setDataAttr] = useState(() => editedText(remembered.dataAttr, source.dataAttribution))
    const [legendOff, setLegendOff] = useState<string[]>(remembered.legendOff)
    const legends = source.legends.filter(l => !legendOff.includes(l.key))
    const [mode, setMode] = useState<PrintMode>(remembered.mode)
    const [imageRatio, setImageRatio] = useState<ImageRatio>(remembered.imageRatio)
    const [imageWidth, setImageWidth] = useState(remembered.imageWidth)
    const [imageHeight, setImageHeight] = useState(remembered.imageHeight)
    const [imageMargin, setImageMargin] = useState(remembered.imageMargin)
    const [imageMarginColor, setImageMarginColor] = useState(remembered.imageMarginColor)
    const [imageMarginTransparent, setImageMarginTransparent] = useState(remembered.imageMarginTransparent)
    const [imageAttrBg, setImageAttrBg] = useState(remembered.imageAttrBg)
    const [imageAttrOpacity, setImageAttrOpacity] = useState(remembered.imageAttrOpacity)
    const [imageFormat, setImageFormat] = useState<ImageFormat>(remembered.imageFormat)
    const [imageQuality, setImageQuality] = useState<JpegQuality>(remembered.imageQuality)
    const [fileName, setFileName] = useState(remembered.fileName)
    const [imageAttrOn, setImageAttrOn] = useState(remembered.imageAttrOn)
    const [imageAttrPlace, setImageAttrPlace] = useState<ImageAttrPlace>(remembered.imageAttrPlace)

    // Basemap (the map's own by default). The default attribution is taken from the preview map's style and fetched again when the basemap changes
    const mapSettings = useMapSettings()
    const [basemap, setBasemap] = useState<string | null>(() => editedText(remembered.basemap, source.basemap ?? "") || null)
    const [resolved, setResolved] = useState<ResolvedBasemap | null>(null)
    const basemaps = useMemo(
        () => (mapSettings.data?.basemaps ?? []).filter(b => b.id === resolved?.id || BasemapUsable(b, "view")),
        [mapSettings.data, resolved],
    )
    const [basemapAttrBase, setBasemapAttrBase] = useState("")
    const [basemapAttr, setBasemapAttr] = useState("")
    // Rewritten attribution (together with the default it was based on; changing the basemap and changing it back brings the rewrite back)
    const basemapAttrEdit = useRef<Edited | undefined>(remembered.basemapAttr)
    const editBasemapAttr = (text: string) => {
        basemapAttrEdit.current = editedOf(text, basemapAttrBase)
        setBasemapAttr(text)
    }
    const [widthMm, heightMm] = PaperMm(paper, orientation)

    // ---- Preview map ----
    // The map is recreated for print and image (they are placed differently). When recreating, the current view is passed
    const [print, setPrint] = useState(() => ({ view: source.view, maxCanvasSize: MaxCanvasSize() }))
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    const switchMode = (next: PrintMode) => {
        if (next === mode) { return }
        if (map) {
            const c = map.getCenter()
            setPrint({ view: { center: [c.lng, c.lat], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() }, maxCanvasSize: MaxCanvasSize() })
        }
        setMap(null)
        setMode(next)
    }
    const [camera, setCamera] = useState<Camera>(() => ({ lat: source.view.center[1], zoom: source.view.zoom, bearing: source.view.bearing, pitch: source.view.pitch }))
    // Zoom at which the extent seen on the map screen fits in the paper's map (the image uses the map part of the frame = target) with the same center and bearing
    const fitView = useCallback((m: maplibregl.Map, target?: { w: number, h: number }) => {
        const { w, h } = target ?? { w: m.getContainer().clientWidth, h: m.getContainer().clientHeight }
        const { width, height } = source.size
        const zoom = w && h && width && height ? source.view.zoom + Math.log2(Math.min(w / width, h / height)) : source.view.zoom
        m.jumpTo({ ...source.view, zoom })
    }, [source.view, source.size])
    useEffect(() => {
        if (!map) { return }
        const update = () => setCamera(cameraOf(map))
        update()
        map.on("move", update)
        return () => { map.off("move", update) }
    }, [map])
    const basemapAttrBaseRef = useRef<string | null>(null)
    useEffect(() => {
        if (!map) { return }
        const update = () => {
            const base = basemapAttributionOf(map)
            if (base === basemapAttrBaseRef.current) { return }
            basemapAttrBaseRef.current = base
            setBasemapAttrBase(base)
            setBasemapAttr(editedText(basemapAttrEdit.current, base))
        }
        update()
        map.on("styledata", update)
        return () => { map.off("styledata", update) }
    }, [map])

    // Remember (on every change)
    const rememberedJson = JSON.stringify({
        paper, orientation, layout, dpi, title: editedOf(title, source.title), subtitle, note, dateOn, scaleBarOn, scaleTextOn, northOn,
        basemap: editedOf(basemap ?? "", source.basemap ?? ""), basemapAttrOn, basemapAttr: basemapAttrBase ? editedOf(basemapAttr, basemapAttrBase) : remembered.basemapAttr,
        dataAttrOn,
        dataAttr: editedOf(dataAttr, source.dataAttribution), legendOff,
        mode, imageRatio, imageWidth, imageHeight, imageMargin, imageMarginColor, imageMarginTransparent, imageFormat, imageQuality, fileName,
        imageAttrOn, imageAttrPlace, imageAttrBg, imageAttrOpacity,
    } satisfies Remembered)
    useEffect(() => { writeStorage(PRINT_KEY(source.key), rememberedJson) }, [source.key, rememberedJson])

    // Shrink the paper to a visible size (never enlarge). The Dialog draws its contents later, so the element is received with a ref function
    const [previewEl, setPreviewEl] = useState<HTMLDivElement | null>(null)
    const [area, setArea] = useState<{ width: number, height: number } | null>(null)
    useEffect(() => {
        const el = previewEl
        if (!el) { return }
        const observer = new ResizeObserver(() => setArea({ width: el.clientWidth, height: el.clientHeight }))
        observer.observe(el)
        return () => observer.disconnect()
    }, [previewEl])
    const paperPx = { width: widthMm * PX_PER_MM, height: heightMm * PX_PER_MM }
    // Real size: one mm of paper is shown as one CSS mm (roughly the actual size on screen). To see how large the map's text and lines are on paper
    const [actualSize, setActualSize] = useState(false)
    const scale = actualSize ? 1 : area ? Math.min(1, (area.width - 48) / paperPx.width, (area.height - 48) / paperPx.height) : 0.2
    // The preview map is drawn to match the shrunk display size (at the real-size pixelRatio a large paper would be heavy)
    const [busy, setBusy] = useState(false)
    useEffect(() => {
        if (map && !busy && mode === "print") { map.setPixelRatio(Math.max(0.1, scale * window.devicePixelRatio)) }
    }, [map, scale, busy, mode])

    // ---- Scale and bearing ----
    const pitched = camera.pitch > 0.5
    const exactScale = ScaleDenominator(camera.lat, camera.zoom)
    const scaleLabel = useCallback((d: number) => ScaleText(d, L.scale_template, bcp47, { myriad: L.scale_myriad, thousand: L.scale_thousand }),
        [bcp47, L.scale_template, L.scale_myriad, L.scale_thousand])
    const preset = PRESET_SCALES.find(p => Math.abs(exactScale / p - 1) < 0.005) ?? null
    const setScale = (d: number) => map?.jumpTo({ zoom: ZoomForScale(map.getCenter().lat, d) })

    const dateText = dateOn && date ? new Date(`${date}T00:00:00`).toLocaleDateString(bcp47, { dateStyle: "long" }) : ""
    const attributions = [basemapAttrOn ? basemapAttr.trim() : "", dataAttrOn ? dataAttr.trim() : ""].filter(Boolean)
    const attributionOff = (!basemapAttrOn && !!basemapAttrBase) || (!dataAttrOn && !!source.dataAttribution)
    const paperProps: Omit<PrintPaperProps, "map"> = {
        widthMm,
        heightMm,
        layout,
        title: title.trim(),
        subtitle: subtitle.trim(),
        note: note.trim(),
        date: dateText,
        legends,
        scaleBar: scaleBarOn && !pitched ? MetersPerPx(camera.lat, camera.zoom) : null,
        scaleText: scaleTextOn && !pitched ? scaleLabel(ShownDenominator(exactScale)) : "",
        bearing: northOn ? camera.bearing : null,
        attributions,
    }

    // ---- Print and image ----
    const [error, setError] = useState<string | null>(null)
    const [lowered, setLowered] = useState<string | null>(null)
    const [printed, setPrinted] = useState<{ url: string, captured: CapturedMap, paper: Omit<PrintPaperProps, "map"> } | null>(null)
    const [busyLabel, setBusyLabel] = useState("")
    const abortRef = useRef<AbortController | null>(null)
    useEffect(() => () => abortRef.current?.abort(), [])
    /** Draws and captures the map and passes it to done (while drawing there is a spinner and Cancel) */
    const run = async <T,>(label: string, work: (m: maplibregl.Map, signal: AbortSignal) => Promise<T>, done: (result: T) => void) => {
        if (!map) { return }
        const abort = new AbortController()
        abortRef.current = abort
        setBusy(true)
        setBusyLabel(label)
        setError(null)
        setLowered(null)
        try {
            done(await work(map, abort.signal))
        } catch (e) {
            if (!abort.signal.aborted) {
                console.warn("[MAP_PRINT]", e)
                setError(e instanceof ImageTooLargeError ? L.image_too_large : L.failed.replace("{message}", e instanceof Error ? e.message : String(e)))
            }
        } finally {
            abortRef.current = null
            setBusy(false)
        }
    }
    const startPrint = () => run(L.rendering.replace("{dpi}", String(dpi)), (m, signal) => CaptureMap(m, dpi, signal), captured => {
        if (captured.dpi < dpi - 1) { setLowered(L.lowered.replace("{dpi}", String(captured.dpi))) }
        setPrinted({ url: URL.createObjectURL(captured.blob), captured, paper: paperProps })
    })

    // ---- Image ----
    const ratio = ratioOf(imageRatio, widthMm / heightMm)
    const shownHeight = ratio ? clampPx(imageWidth / ratio) : imageHeight
    // Attribution text (burned in; offered for copying when removed). Shown even when it is off for print
    const imageAttribution = [basemapAttr.trim(), dataAttr.trim()].filter(Boolean).join(" / ")
    const imageSpec: ImageSpec = {
        width: imageWidth,
        height: shownHeight,
        margin: imageMargin,
        // Transparent is for PNG only (JPEG is filled with a color)
        marginColor: imageMarginTransparent && imageFormat === "png" ? null : imageMarginColor,
        attrBackground: RgbaOf(imageAttrBg, imageAttrOpacity),
        attrTextColor: TextColorOn(imageAttrBg),
        attribution: imageAttrOn && imageAttribution ? imageAttribution : null,
        place: imageAttrPlace,
    }
    const imageLayout = mode === "image" && area ? ImageLayoutOf(imageSpec, area) : null
    // Fit the extent only for the first map (switching between print and image carries the view over)
    const fitted = useRef(false)
    const imageMapSize = imageLayout?.map
    useEffect(() => {
        if (!map || fitted.current) { return }
        fitted.current = true
        fitView(map, imageMapSize)
    }, [map, fitView, imageMapSize])
    // Fit to features (jump without animation; for an image, fit within the map part of the frame)
    const FIT_PAD = 24
    const fitFeatures = () => {
        if (!map) { return }
        const l = imageLayout
        const padding = mode === "image" && l && area ? {
            top: l.frame.y + l.map.y + FIT_PAD,
            left: l.frame.x + l.map.x + FIT_PAD,
            right: area.width - (l.frame.x + l.map.x + l.map.w) + FIT_PAD,
            bottom: area.height - (l.frame.y + l.map.y + l.map.h) + FIT_PAD,
        } : FIT_PAD
        FitMapTo(map, source.extent, { padding, maxZoom: 18, duration: 0 })
    }
    const startImage = () => {
        const layout = imageLayout
        if (!layout) { return }
        const spec = imageSpec
        return run(L.rendering_image.replace("{px}", `${spec.width}×${spec.height}`), (m, signal) => CaptureImage(m, layout, spec, imageFormat, imageQuality, signal), image => {
            if (image.lowered) { setLowered(L.image_lowered.replace("{px}", `${image.width}×${image.height}`)) }
            const url = URL.createObjectURL(image.blob)
            const a = document.createElement("a")
            a.href = url
            a.download = ExportFileName(fileName.trim() || title.trim() || L.file_name, imageFormat === "jpeg" ? "jpg" : "png")
            a.click()
            URL.revokeObjectURL(url)
        })
    }
    const [copied, setCopied] = useState(false)
    const attributionInput = useRef<HTMLTextAreaElement | null>(null)
    const copyAttribution = async () => {
        try {
            await navigator.clipboard.writeText(imageAttribution)
            setCopied(true)
        } catch {
            // The clipboard is not available (an insecure connection, etc.). Select the text and let the user copy it by hand
            attributionInput.current?.focus()
            attributionInput.current?.select()
        }
    }
    // Print once the image has been read. When the print screen is closed (afterprint) the paper is removed
    const printedUrl = printed?.url
    useEffect(() => () => { if (printedUrl) { URL.revokeObjectURL(printedUrl) } }, [printedUrl])
    const onImageLoad = () => {
        if (!printed) { return }
        const style = document.createElement("style")
        style.textContent = printCss(printed.paper.widthMm, printed.paper.heightMm)
        document.head.appendChild(style)
        const finish = () => {
            window.removeEventListener("afterprint", finish)
            style.remove()
            setPrinted(null)
        }
        window.addEventListener("afterprint", finish)
        window.print()
    }

    const check = (label: string, value: boolean, onChange: (v: boolean) => void, disabled = false) => (
        <FormControlLabel control={<Checkbox size="small" checked={value} disabled={disabled} onChange={e => onChange(e.target.checked)} />} label={label} />
    )

    const pxField = (label: string, value: number, onChange: (v: number) => void, disabled = false, min = 1) => (
        <TextField
            size="small"
            type="number"
            label={label}
            value={value}
            disabled={disabled}
            onChange={e => {
                const v = Number(e.target.value)
                if (Number.isFinite(v)) { onChange(Math.min(IMAGE_MAX_PX, Math.max(min, Math.round(v)))) }
            }}
            sx={{ flex: 1 }}
            slotProps={{ htmlInput: { min, max: IMAGE_MAX_PX } }}
        />
    )
    const mapView = (
        <MapView
            purpose="view"
            basemap={basemap}
            onBasemapChange={setBasemap}
            onBasemapResolved={setResolved}
            userLayers={source.userLayers}
            onMapChange={setMap}
            print={print}
        />
    )

    return (
        <Dialog fullScreen open onClose={busy ? undefined : onClose}>
            <Box style={styles.root}>
                <Box ref={setPreviewEl} style={styles.preview} sx={{ bgcolor: "action.hover" }}>
                    {mode === "print" ? (
                        <>
                            <Box style={styles.scroller}>
                                <Box style={{ ...styles.sheet, width: paperPx.width * scale, height: paperPx.height * scale }}>
                                    <Box style={{ ...styles.sheetInner, transform: `scale(${scale})` }}>
                                        <ThemeProvider theme={paperTheme}>
                                            <PrintPaper {...paperProps} map={mapView} />
                                        </ThemeProvider>
                                    </Box>
                                </Box>
                            </Box>
                            <ToggleButtonGroup
                                size="small"
                                exclusive
                                value={actualSize ? "actual" : "fit"}
                                onChange={(_e, v: string | null) => { if (v) { setActualSize(v === "actual") } }}
                                style={styles.zoom}
                                sx={{ bgcolor: "background.paper" }}
                            >
                                <ToggleButton value="fit">{L.zoom.fit}</ToggleButton>
                                <ToggleButton value="actual">{L.zoom.actual}</ToggleButton>
                            </ToggleButtonGroup>
                        </>
                    ) : (
                        <>
                            <Box style={styles.imageMap}>{mapView}</Box>
                            {imageLayout && area && <ImageFrame layout={imageLayout} spec={imageSpec} area={area} />}
                        </>
                    )}
                    {busy && (
                        <Box style={styles.busy}>
                            <CircularProgress color="inherit" />
                            <Typography>{busyLabel}</Typography>
                            <Button variant="outlined" color="inherit" onClick={() => abortRef.current?.abort()}>{L.cancel}</Button>
                        </Box>
                    )}
                </Box>
                <Box style={styles.side} sx={{ bgcolor: "background.paper", borderInlineStart: 1, borderColor: "divider" }}>
                    <Stack spacing={2} style={styles.settings}>
                        <Typography variant="h6">{L.title}</Typography>
                        <ToggleButtonGroup size="small" exclusive fullWidth disabled={busy} value={mode} onChange={(_e, v: PrintMode | null) => { if (v) { switchMode(v) } }}>
                            {PRINT_MODES.map(m => <ToggleButton key={m} value={m}>{L.modes[m]}</ToggleButton>)}
                        </ToggleButtonGroup>
                        {mode === "print" && (
                            <>
                                <Stack direction="row" spacing={1}>
                                    <TextField select size="small" label={L.paper} value={paper} onChange={e => setPaper(e.target.value as PaperSize)} sx={{ flex: 1 }}>
                                        {PAPER_SIZES.map(p => <MenuItem key={p} value={p}>{L.papers[p]}</MenuItem>)}
                                    </TextField>
                                    <ToggleButtonGroup size="small" exclusive value={orientation} onChange={(_e, v: PaperOrientation | null) => { if (v) { setOrientation(v) } }}>
                                        <ToggleButton value="landscape">{L.orientation.landscape}</ToggleButton>
                                        <ToggleButton value="portrait">{L.orientation.portrait}</ToggleButton>
                                    </ToggleButtonGroup>
                                </Stack>
                                <TextField select size="small" label={L.layout} value={layout} onChange={e => setLayout(e.target.value as PrintLayout)}>
                                    {PRINT_LAYOUTS.map(l => <MenuItem key={l} value={l}>{L.layouts[l]}</MenuItem>)}
                                </TextField>
                                {layout !== "map_only" && source.legends.length === 0 && (
                                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.no_legend}</Typography>
                                )}
                                {layout !== "map_only" && source.legends.length > 0 && (
                                    <Box>
                                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.legend}</Typography>
                                        <Stack>
                                            {source.legends.map(l => (
                                                <Box key={l.key}>
                                                    {check(l.name, !legendOff.includes(l.key), on => setLegendOff(off => on ? off.filter(k => k !== l.key) : [...off, l.key]))}
                                                </Box>
                                            ))}
                                        </Stack>
                                    </Box>
                                )}
                            </>
                        )}
                        <TextField select size="small" label={L.basemap} value={resolved?.id ?? ""} disabled={basemaps.length === 0} onChange={e => setBasemap(e.target.value)}>
                            {basemaps.map(b => <MenuItem key={b.id} value={b.id}><BasemapOption label={BasemapLabelOf(b, locale)} basemap={b} /></MenuItem>)}
                        </TextField>
                        {mode === "print" && (
                            <>
                                <TextField select size="small" label={L.dpi} value={dpi} onChange={e => setDpi(Number(e.target.value))}>
                                    {PRINT_DPIS.map(d => <MenuItem key={d} value={d}>{L.dpi_value.replace("{n}", String(d))}</MenuItem>)}
                                </TextField>

                                <Divider />
                                <Typography variant="subtitle2">{L.texts}</Typography>
                                <TextField size="small" label={L.map_title} value={title} onChange={e => setTitle(e.target.value)} />
                                <TextField size="small" label={L.subtitle} value={subtitle} onChange={e => setSubtitle(e.target.value)} />
                                <TextField size="small" label={L.note} value={note} onChange={e => setNote(e.target.value)} multiline minRows={2} />
                                <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                                    <Checkbox size="small" checked={dateOn} onChange={e => setDateOn(e.target.checked)} slotProps={{ input: { "aria-label": L.date } }} />
                                    <TextField size="small" type="date" label={L.date} value={date} disabled={!dateOn} onChange={e => setDate(e.target.value)} sx={{ flex: 1 }} slotProps={{ inputLabel: { shrink: true } }} />
                                </Stack>

                                <Divider />
                                <Typography variant="subtitle2">{L.parts}</Typography>
                                {pitched && (
                                    <Alert severity="info" action={<Button color="inherit" size="small" onClick={() => map?.easeTo({ pitch: 0 })}>{L.flatten}</Button>}>{L.pitched}</Alert>
                                )}
                                <Box>
                                    {check(L.scale_bar, scaleBarOn, setScaleBarOn, pitched)}
                                    {check(L.scale_text, scaleTextOn, setScaleTextOn, pitched)}
                                    {check(L.north, northOn, setNorthOn)}
                                </Box>
                                <TextField
                                    select
                                    size="small"
                                    label={L.scale_set}
                                    value={preset ?? ""}
                                    disabled={pitched || !map}
                                    onChange={e => { if (e.target.value !== "") { setScale(Number(e.target.value)) } }}
                                    slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
                                >
                                    <MenuItem value="">{`${L.scale_free}${Paren(scaleLabel(ShownDenominator(exactScale)))}`}</MenuItem>
                                    {PRESET_SCALES.map(d => <MenuItem key={d} value={d}>{scaleLabel(d)}</MenuItem>)}
                                </TextField>
                                <Stack direction="row" spacing={1}>
                                    <Button size="small" disabled={!map} onClick={() => { if (map) { fitView(map) } }}>{L.reset_view}</Button>
                                    <Button size="small" disabled={!map || !source.extent?.length} onClick={fitFeatures}>{L.fit_features}</Button>
                                </Stack>
                            </>
                        )}
                        {mode === "image" && (
                            <>
                                <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.image_hint}</Typography>
                                <TextField select size="small" label={L.image_ratio} value={imageRatio} onChange={e => setImageRatio(e.target.value as ImageRatio)}>
                                    {IMAGE_RATIOS.map(r => (
                                        <MenuItem key={r} value={r}>
                                            {r === "paper" ? L.image_ratios.paper.replace("{paper}", `${L.papers[paper]} ${L.orientation[orientation]}`) : r === "free" ? L.image_ratios.free : r}
                                        </MenuItem>
                                    ))}
                                </TextField>
                                <Stack direction="row" spacing={1}>
                                    {pxField(L.image_width, imageWidth, setImageWidth)}
                                    {pxField(L.image_height, shownHeight, h => { if (ratio) { setImageWidth(clampPx(h * ratio)) } else { setImageHeight(h) } })}
                                </Stack>
                                {/* How many times the frame's look is scaled up when drawing (it changes with the window size) */}
                                {imageLayout && (
                                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                                        {L.image_scale.replace("{n}", (1 / imageLayout.k).toLocaleString(bcp47, { maximumFractionDigits: 1 }))}
                                    </Typography>
                                )}
                                <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                                    {pxField(L.image_margin, imageMargin, setImageMargin, false, 0)}
                                    <TextField
                                        size="small"
                                        type="color"
                                        label={L.image_margin_color}
                                        value={imageMarginColor}
                                        disabled={imageMarginTransparent && imageFormat === "png"}
                                        onChange={e => setImageMarginColor(e.target.value)}
                                        sx={{ width: "7rem" }}
                                    />
                                </Stack>
                                {check(L.image_margin_transparent, imageMarginTransparent && imageFormat === "png", setImageMarginTransparent, imageFormat !== "png")}
                                <Stack direction="row" spacing={1}>
                                    <ToggleButtonGroup size="small" exclusive value={imageFormat} onChange={(_e, v: ImageFormat | null) => { if (v) { setImageFormat(v) } }}>
                                        {IMAGE_FORMATS.map(f => <ToggleButton key={f} value={f}>{L.image_formats[f]}</ToggleButton>)}
                                    </ToggleButtonGroup>
                                    {imageFormat === "jpeg" && (
                                        <TextField select size="small" label={L.image_quality} value={imageQuality} onChange={e => setImageQuality(e.target.value as JpegQuality)} sx={{ flex: 1 }}>
                                            {JPEG_QUALITY_KEYS.map(q => <MenuItem key={q} value={q}>{L.image_qualities[q]}</MenuItem>)}
                                        </TextField>
                                    )}
                                </Stack>
                                <TextField
                                    size="small"
                                    label={L.file_name_label}
                                    value={fileName}
                                    placeholder={title.trim() || L.file_name}
                                    onChange={e => setFileName(e.target.value)}
                                    slotProps={{ inputLabel: { shrink: true }, input: { endAdornment: <Typography variant="body2" sx={{ color: "text.secondary" }}>{imageFormat === "jpeg" ? ".jpg" : ".png"}</Typography> } }}
                                />
                                <Stack direction="row" spacing={1}>
                                    <Button size="small" disabled={!map} onClick={() => { if (map) { fitView(map, imageLayout?.map) } }}>{L.reset_view}</Button>
                                    <Button size="small" disabled={!map || !source.extent?.length} onClick={fitFeatures}>{L.fit_features}</Button>
                                </Stack>
                            </>
                        )}

                        <Divider />
                        <Typography variant="subtitle2">{L.attribution}</Typography>
                        {mode === "image" && (
                            <>
                                {check(L.image_attr_on, imageAttrOn, setImageAttrOn)}
                                <TextField select size="small" label={L.image_attr_place} value={imageAttrPlace} disabled={!imageAttrOn} onChange={e => setImageAttrPlace(e.target.value as ImageAttrPlace)}>
                                    {IMAGE_ATTR_PLACES.map(p => <MenuItem key={p} value={p}>{L.image_attr_places[p]}</MenuItem>)}
                                </TextField>
                                {imageAttrPlace !== "below" && (
                                    <Stack direction="row" spacing={2} sx={{ alignItems: "center" }}>
                                        <TextField
                                            size="small"
                                            type="color"
                                            label={L.image_attr_bg}
                                            value={imageAttrBg}
                                            disabled={!imageAttrOn}
                                            onChange={e => setImageAttrBg(e.target.value)}
                                            sx={{ width: "7rem" }}
                                        />
                                        <Box sx={{ flex: 1 }}>
                                            <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.image_attr_opacity.replace("{n}", String(imageAttrOpacity))}</Typography>
                                            <Slider
                                                size="small"
                                                min={0}
                                                max={100}
                                                step={5}
                                                value={imageAttrOpacity}
                                                disabled={!imageAttrOn}
                                                onChange={(_e, v) => setImageAttrOpacity(v as number)}
                                                slotProps={{ input: { "aria-label": L.image_attr_opacity.replace("{n}", "") } }}
                                            />
                                        </Box>
                                    </Stack>
                                )}
                            </>
                        )}
                        {mode === "print"
                            ? check(L.basemap_attribution, basemapAttrOn, setBasemapAttrOn)
                            : <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.basemap_attribution}</Typography>}
                        <TextField
                            size="small"
                            value={basemapAttr}
                            disabled={mode === "print" && !basemapAttrOn}
                            onChange={e => editBasemapAttr(e.target.value)}
                            multiline
                            minRows={1}
                            slotProps={{ htmlInput: { "aria-label": L.basemap_attribution } }}
                        />
                        {mode === "print"
                            ? check(L.data_attribution, dataAttrOn, setDataAttrOn)
                            : <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.data_attribution}</Typography>}
                        <TextField
                            size="small"
                            value={dataAttr}
                            disabled={mode === "print" && !dataAttrOn}
                            onChange={e => setDataAttr(e.target.value)}
                            multiline
                            minRows={1}
                            slotProps={{ htmlInput: { "aria-label": L.data_attribution } }}
                        />
                        {mode === "print" && attributionOff && <Alert severity="warning">{L.attribution_off}</Alert>}
                        {mode === "image" && imageLayout?.attribution?.truncated && <Alert severity="warning">{L.image_attr_truncated}</Alert>}
                        {mode === "image" && !imageAttrOn && (
                            <>
                                <Alert severity="warning">{L.image_attribution_note}</Alert>
                                <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
                                    <TextField
                                        size="small"
                                        value={imageAttribution}
                                        multiline
                                        minRows={1}
                                        sx={{ flex: 1 }}
                                        inputRef={attributionInput}
                                        slotProps={{ htmlInput: { readOnly: true, "aria-label": L.image_attribution } }}
                                    />
                                    <Button size="small" startIcon={<Icon.Copy />} disabled={!imageAttribution} onClick={() => void copyAttribution()} onBlur={() => setCopied(false)}>
                                        {copied ? L.copied : L.copy}
                                    </Button>
                                </Stack>
                            </>
                        )}
                        {lowered !== null && <Alert severity="info" onClose={() => setLowered(null)}>{lowered}</Alert>}
                        {error && <Alert severity="error" onClose={() => setError(null)}>{error}</Alert>}
                    </Stack>
                    <Divider />
                    <Box style={styles.actions}>
                        {mode === "print" && <Typography variant="caption" style={styles.hint} sx={{ color: "text.secondary" }}>{L.pdf_hint}</Typography>}
                        <Button onClick={onClose} disabled={busy}>{L.close}</Button>
                        {mode === "print"
                            ? <Button variant="contained" startIcon={<Icon.Print />} disabled={!map || busy} onClick={() => void startPrint()}>{L.print}</Button>
                            : <Button variant="contained" startIcon={<Icon.SaveImage />} disabled={!map || busy || !imageLayout} onClick={() => void startImage()}>{L.save_image}</Button>}
                    </Box>
                </Box>
            </Box>
            {printed && createPortal(
                <Box className={PRINT_ROOT_CLASS} style={styles.printRoot}>
                    <ThemeProvider theme={paperTheme}>
                        <PrintPaper
                            {...printed.paper}
                            map={<img src={printed.url} alt="" onLoad={onImageLoad} style={{ display: "block", width: "100%", height: "100%" }} />}
                        />
                    </ThemeProvider>
                </Box>,
                document.body,
            )}
        </Dialog>
    )
}
