//! kazamap-render: worker that renders raster tiles.
//!
//! Receives style + z/x/y + format from the tile-server via `POST /render` and returns an image. It keeps no state
//! (MVT, fonts and sprites are fetched from the style URLs; caching is the tile-server multi-level cache).
//! A renderer is thread-affine, so each thread holds its own renderer per style.
//! No default timeout is applied to rendering (tiles must always be produced). The number of concurrent renders is the thread count (RENDER_THREADS).
//! A tile is drawn at the same scale with a margin on all four sides (RENDER_MARGIN, default half a tile) and the center is cut out. Labels crossing a tile edge
//! are placed the same way by the neighboring tile, which sees the same area, so labels cut off by only one tile become rarer. 0 means no margin.

mod encode;
mod fetch;

use std::collections::HashMap;
use std::f64::consts::PI;
use std::num::NonZeroU32;
use std::sync::Arc;
use std::thread;
use std::time::Instant;

use image::imageops::FilterType;
use maplibre_native::{register_file_source, CameraUpdate, FileSourceType, ImageRenderer, ImageRendererBuilder, LatLng, Static};
use serde::Deserialize;
use tiny_http::{Header, Method, Request, Response, Server};

use encode::Format;

/// 256px tile. The MapLibre zoom is based on 512px, so a 256px tile at z is map zoom z-1; a 256px tile at z0 would be map zoom -1,
/// which cannot be drawn, so only z0 is drawn at 512px (map zoom 0) and scaled down (no margin either; the whole world is one tile).
const TILE_SIZE: u32 = 256;
const MAX_RATIO: u8 = 4;

struct Config {
    port: u16,
    threads: usize,
    fetch_threads: usize,
    /// Maximum number of tiles drawn by one renderer; it is recreated beyond that (memory slowly grew when drawing with the same Map forever).
    recreate_every: u32,
    /// When the process memory (RSS) exceeds this, the renderers of threads that finished drawing are all recreated. 0 disables the check.
    max_rss_mb: u64,
    /// Number of renderers (style x resolution) each thread keeps.
    styles_per_thread: usize,
    /// Margin on all four sides (ratio to the tile width). 0 means no margin.
    margin: f64,
}

fn env_or<T: std::str::FromStr>(key: &str, default: T) -> T {
    std::env::var(key).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

impl Config {
    fn from_env() -> Self {
        let cpus = thread::available_parallelism().map_or(2, |n| n.get());
        Self {
            port: env_or("RENDER_PORT", 3040),
            threads: env_or("RENDER_THREADS", cpus.clamp(1, 4)),
            fetch_threads: env_or("RENDER_FETCH_THREADS", 16),
            recreate_every: env_or("RENDER_RECREATE_EVERY", 500),
            max_rss_mb: env_or("RENDER_MAX_RSS_MB", 0),
            styles_per_thread: env_or("RENDER_STYLES_PER_THREAD", 8),
            margin: env_or("RENDER_MARGIN", 0.5_f64).clamp(0.0, 2.0),
        }
    }
}

#[derive(Deserialize)]
struct RenderRequest {
    /// Key that identifies a style (the tile-server builds it from the style version). Renderers with the same key are reused.
    style_key: String,
    style: serde_json::Value,
    z: u8,
    x: u32,
    y: u32,
    #[serde(default = "one")]
    ratio: u8,
    #[serde(default = "png")]
    format: String,
    /// Number of palette colors (PNG only). Full color when absent.
    colors: Option<u16>,
}

fn one() -> u8 {
    1
}
fn png() -> String {
    "png".into()
}

struct Slot {
    renderer: ImageRenderer<Static>,
    renders: u32,
    used: u64,
}

/// Renderers held by a rendering thread (per style_key, resolution and size).
struct Renderers {
    slots: HashMap<(String, u8, u32), Slot>,
    tick: u64,
}

impl Renderers {
    fn new() -> Self {
        Self { slots: HashMap::new(), tick: 0 }
    }

    fn render(&mut self, cfg: &Config, req: &RenderRequest) -> Result<image::RgbaImage, String> {
        // Drawn size (logical px, margin included). z0 is drawn at 512px and scaled down. No margin if the drawn height would exceed the map height (2^z tiles of 256px).
        let world = f64::from(TILE_SIZE) * 2_f64.powi(i32::from(req.z));
        let pad = if req.z == 0 { 0 } else { (f64::from(TILE_SIZE) * cfg.margin).round() as u32 };
        let pad = if f64::from(TILE_SIZE + pad * 2) > world { 0 } else { pad };
        let size = if req.z == 0 { TILE_SIZE * 2 } else { TILE_SIZE + pad * 2 };
        let key = (req.style_key.clone(), req.ratio, size);
        self.tick += 1;
        if !self.slots.contains_key(&key) {
            if self.slots.len() >= cfg.styles_per_thread.max(1) {
                // Drop the least recently used one.
                if let Some(old) = self.slots.iter().min_by_key(|(_, s)| s.used).map(|(k, _)| k.clone()) {
                    self.slots.remove(&old);
                }
            }
            let px = NonZeroU32::new(size).expect("tile size");
            let mut renderer = ImageRendererBuilder::new()
                .with_size(px, px)
                .with_pixel_ratio(f32::from(req.ratio))
                .build_static_renderer();
            renderer
                .load_style_from_json_str(req.style.to_string())
                .wait()
                .map_err(|e| format!("style: {e}"))?;
            self.slots.insert(key.clone(), Slot { renderer, renders: 0, used: 0 });
        }
        let slot = self.slots.get_mut(&key).expect("slot");
        slot.used = self.tick;
        slot.renders += 1;
        // The map center is the tile center, and the zoom has the same scale as a 256px tile (z-1; z0 is 512px at 0).
        // For rows at the top and bottom edge, the margin sticks out of the map (beyond latitude +-85), and MapLibre moves the center inward (the cut-out shifts).
        // So the center is moved inward by the overshoot and the cut-out position is shifted by the same amount (east-west is not adjusted because the map repeats).
        let zoom = if req.z == 0 { 0.0 } else { f64::from(req.z) - 1.0 };
        let half = f64::from(size) / 2.0;
        let cy = (f64::from(req.y) + 0.5) * f64::from(TILE_SIZE);
        let center_y = if req.z == 0 { cy } else { cy.clamp(half, world - half) };
        let shift = (cy - center_y).round() as i64;
        let camera = CameraUpdate::new().center(tile_center(req.z, req.x, center_y / f64::from(TILE_SIZE) - 0.5)).zoom(zoom).bearing(0.0).pitch(0.0);
        let image = slot.renderer.render_static(&camera).map_err(|e| format!("render: {e}"));
        if image.is_err() || slot.renders >= cfg.recreate_every {
            self.slots.remove(&key);
        }
        let mut img = image?.as_image().clone();
        let ratio = u32::from(req.ratio);
        let side = TILE_SIZE * ratio;
        if req.z == 0 {
            img = image::imageops::resize(&img, side, side, FilterType::Triangle);
        } else if pad > 0 {
            let top = (i64::from(pad) + shift) as u32;
            img = image::imageops::crop_imm(&img, pad * ratio, top * ratio, side, side).to_image();
        }
        Ok(img)
    }
}

/// Center of tile z/x/y (same calculation as tile_coords_to_latlng in maplibre_native). y is fractional (in tile units) for the center shifted at the edges.
fn tile_center(z: u8, x: u32, y: f64) -> LatLng {
    let n = 2_f64.powi(i32::from(z));
    let lng = (f64::from(x) + 0.5) / n * 360.0 - 180.0;
    let lat = (PI * (1.0 - 2.0 * (y + 0.5) / n)).sinh().atan().to_degrees();
    LatLng { lat, lng }
}

fn rss_mb() -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    status
        .lines()
        .find(|l| l.starts_with("VmRSS:"))
        .and_then(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok())
        .map_or(0, |kb| kb / 1024)
}

fn text(code: u16, body: impl Into<String>) -> Response<std::io::Cursor<Vec<u8>>> {
    Response::from_string(body.into()).with_status_code(code)
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("header")
}

fn parse(request: &mut Request) -> Result<RenderRequest, String> {
    let mut body = String::new();
    request.as_reader().read_to_string(&mut body).map_err(|e| e.to_string())?;
    let req: RenderRequest = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    if req.z > 24 || u64::from(req.x) >= 1u64 << req.z || u64::from(req.y) >= 1u64 << req.z {
        return Err("tile out of range".into());
    }
    if req.ratio == 0 || req.ratio > MAX_RATIO {
        return Err(format!("ratio must be 1..={MAX_RATIO}"));
    }
    if Format::parse(&req.format).is_none() {
        return Err("format must be png or webp".into());
    }
    if let Some(n) = req.colors {
        if !(2..=256).contains(&n) {
            return Err("colors must be 2..=256".into());
        }
    }
    Ok(req)
}

fn serve(server: &Server, cfg: &Config) {
    let mut renderers = Renderers::new();
    loop {
        let Ok(mut request) = server.recv() else { return };
        let response = match (request.method(), request.url()) {
            (Method::Get, "/health") => text(200, "ok"),
            (Method::Post, "/render") => match parse(&mut request) {
                Err(e) => text(400, e),
                Ok(req) => {
                    let started = Instant::now();
                    let format = Format::parse(&req.format).expect("checked");
                    let colors = if format == Format::Png { req.colors } else { None };
                    // Whether every pixel is transparent (no seed is stored for an external destination).
                    let rendered = renderers.render(cfg, &req).and_then(|img| {
                        let empty = img.pixels().all(|p| p[3] == 0);
                        encode::encode(&img, format, colors).map(|bytes| (bytes, empty))
                    });
                    match rendered {
                        Ok((bytes, empty)) => {
                            log::debug!("{}/{}/{} {}ms", req.z, req.x, req.y, started.elapsed().as_millis());
                            Response::from_data(bytes)
                                .with_header(header("Content-Type", format.content_type()))
                                .with_header(header("X-Render-Ms", &started.elapsed().as_millis().to_string()))
                                .with_header(header("X-Render-Empty", if empty { "1" } else { "0" }))
                        }
                        Err(e) => {
                            log::warn!("{}/{}/{} {e}", req.z, req.x, req.y);
                            text(500, e)
                        }
                    }
                }
            },
            _ => text(404, "not found"),
        };
        let _ = request.respond(response);
        if cfg.max_rss_mb > 0 && rss_mb() > cfg.max_rss_mb {
            log::info!("rss {}MB > {}MB: recreate renderers of this thread", rss_mb(), cfg.max_rss_mb);
            renderers = Renderers::new();
        }
    }
}

fn main() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let cfg = Arc::new(Config::from_env());
    register_file_source(FileSourceType::Network, fetch::HttpSource::new(cfg.fetch_threads));
    let server = Arc::new(Server::http(("0.0.0.0", cfg.port)).expect("listen"));
    log::info!("kazamap-render listening on :{} threads={}", cfg.port, cfg.threads);
    let workers: Vec<_> = (0..cfg.threads)
        .map(|_| {
            let server = Arc::clone(&server);
            let cfg = Arc::clone(&cfg);
            thread::spawn(move || serve(&server, &cfg))
        })
        .collect();
    for w in workers {
        let _ = w.join();
    }
}
