//! Encodes the rendered image as PNG or WebP. JPEG is not offered because it cannot carry transparency.
//!
//! maplibre-native-rs returns RGBA with premultiplied alpha already divided out (unpremultiply in the C++ `encodeImage`).

use image::RgbaImage;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Png,
    Webp,
}

impl Format {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "png" => Some(Self::Png),
            "webp" => Some(Self::Webp),
            _ => None,
        }
    }

    pub fn content_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Webp => "image/webp",
        }
    }
}

/// `colors` is the number of palette colors (2 to 256); None means full color. WebP is lossless, so color reduction applies to PNG only.
pub fn encode(img: &RgbaImage, format: Format, colors: Option<u16>) -> Result<Vec<u8>, String> {
    match (format, colors) {
        (Format::Png, None) => png_rgba(img),
        (Format::Png, Some(n)) => png_indexed(img, n),
        (Format::Webp, _) => Ok(webp::Encoder::from_rgba(img.as_raw(), img.width(), img.height()).encode_lossless().to_vec()),
    }
}

fn png_rgba(img: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut enc = png::Encoder::new(&mut out, img.width(), img.height());
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.set_compression(png::Compression::Fast);
    let mut w = enc.write_header().map_err(|e| e.to_string())?;
    w.write_image_data(img.as_raw()).map_err(|e| e.to_string())?;
    w.finish().map_err(|e| e.to_string())?;
    Ok(out)
}

/// PNG with a reduced palette (palette + tRNS). Maps are mostly flat fills, so no dithering is applied.
fn png_indexed(img: &RgbaImage, colors: u16) -> Result<Vec<u8>, String> {
    let (w, h) = (img.width() as usize, img.height() as usize);
    let image = quantizr::Image::new(img.as_raw(), w, h).map_err(|e| format!("{e:?}"))?;
    let mut opts = quantizr::Options::default();
    opts.set_max_colors(i32::from(colors)).map_err(|e| format!("{e:?}"))?;
    let mut result = quantizr::QuantizeResult::quantize(&image, &opts);
    result.set_dithering_level(0.0).map_err(|e| format!("{e:?}"))?;
    let mut indexes = vec![0u8; w * h];
    result.remap_image(&image, &mut indexes).map_err(|e| format!("{e:?}"))?;
    let palette = result.get_palette();
    let used = &palette.entries[..palette.count as usize];

    let mut out = Vec::new();
    let mut enc = png::Encoder::new(&mut out, img.width(), img.height());
    enc.set_color(png::ColorType::Indexed);
    enc.set_depth(png::BitDepth::Eight);
    enc.set_compression(png::Compression::Fast);
    enc.set_palette(used.iter().flat_map(|c| [c.r, c.g, c.b]).collect::<Vec<_>>());
    enc.set_trns(used.iter().map(|c| c.a).collect::<Vec<_>>());
    let mut wr = enc.write_header().map_err(|e| e.to_string())?;
    wr.write_image_data(&indexes).map_err(|e| e.to_string())?;
    wr.finish().map_err(|e| e.to_string())?;
    Ok(out)
}
