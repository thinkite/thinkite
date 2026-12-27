//! What kind of file some bytes are, and making pictures small enough for a model.

use std::io::Cursor;

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageFormat};

/// Larger files are not taken at all.
pub const MAX_BYTES: u64 = 20 * 1024 * 1024;

/// The largest picture that is sent: the length of a side, and the number of base64 characters.
const MAX_SIDE: u32 = 2_000;
const MAX_DATA: usize = 5 * 1024 * 1024;
/// A PNG up to this size is sent as it is. JPEG would only blur it.
const SMALL_DATA: usize = 384 * 1024;
const SMALL_AREA: u32 = 256 * 256;
const QUALITIES: [u8; 4] = [80, 70, 55, 40];

/// The type of a file that a model can look at or listen to, told by how it starts.
pub fn sniff(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"%PDF-") {
        return Some("application/pdf");
    }
    // Two letters alone prove nothing. The length of the header has to be one that exists.
    if bytes.starts_with(b"BM") {
        let header = u32::from_le_bytes(bytes.get(14..18)?.try_into().ok()?);
        return [12, 16, 40, 52, 56, 64, 108, 124].contains(&header).then_some("image/bmp");
    }
    opencode_ai::detect_media_type(bytes).filter(|mime| can_be_seen(mime))
}

fn can_be_seen(mime: &str) -> bool {
    mime.starts_with("image/") || mime.starts_with("audio/") || mime.starts_with("video/")
}

/// The type of any file. Text is never told apart any further.
pub fn detect(bytes: &[u8]) -> &'static str {
    sniff(bytes).unwrap_or(if is_text(bytes) { "text/plain" } else { "application/octet-stream" })
}

fn is_text(bytes: &[u8]) -> bool {
    let valid = std::str::from_utf8(bytes).map_or_else(|error| error.error_len().is_none(), |_| true);
    let strange = bytes.iter().filter(|byte| **byte < 9 || (14..32).contains(*byte)).count();
    valid && !bytes.contains(&0) && strange * 10 <= bytes.len() * 3
}

/// Makes a picture small enough for a model. Nothing if it can stay as it is, and a reason if there is no way.
pub fn shrink(name: &str, bytes: &[u8], mime: &str) -> Result<Option<(Vec<u8>, &'static str)>, String> {
    let picture = image::load_from_memory(bytes).map_err(|_| format!("Image could not be decoded: {name}"))?;
    let (width, height) = picture.dimensions();
    let size = encoded_size(bytes.len());
    let fits = width <= MAX_SIDE && height <= MAX_SIDE && size <= MAX_DATA;
    if fits && mime == "image/png" && (size <= SMALL_DATA || width * height <= SMALL_AREA) {
        return Ok(None);
    }
    let transparent = mime != "image/jpeg" && is_transparent(&picture);
    if fits {
        let smaller = |data: &Vec<u8>| encoded_size(data.len()) < size;
        return Ok((!transparent)
            .then(|| jpeg(&picture, QUALITIES[0]))
            .flatten()
            .filter(smaller)
            .map(|data| (data, "image/jpeg")));
    }
    let scale = (f64::from(MAX_SIDE) / f64::from(width.max(height))).min(1.0);
    let scaled = |side: u32| ((f64::from(side) * scale).round() as u32).max(1);
    let (mut w, mut h) = (scaled(width), scaled(height));
    loop {
        let resized = match (w, h) == (width, height) {
            true => picture.clone(),
            false => picture.resize_exact(w, h, FilterType::Lanczos3),
        };
        let as_png = || png(&resized).map(|data| (data, "image/png"));
        let as_jpeg = QUALITIES.iter().map(|quality| jpeg(&resized, *quality).map(|data| (data, "image/jpeg")));
        let small = |(data, _): &(Vec<u8>, &str)| encoded_size(data.len()) <= MAX_DATA;
        // JPEG knows no transparency and smears the letters in small pictures.
        let found = match transparent || w * h <= SMALL_AREA {
            true => as_png().filter(small).or_else(|| as_jpeg.flatten().find(small)),
            false => as_jpeg.flatten().find(small).or_else(|| as_png().filter(small)),
        };
        if found.is_some() {
            return Ok(found);
        }
        if (w, h) == (1, 1) {
            return Err(format!(
                "Image {name} is {width}x{height} with base64 size {size}, exceeding configured limits \
                 {MAX_SIDE}x{MAX_SIDE}/{MAX_DATA} bytes"
            ));
        }
        (w, h) = ((w * 3 / 4).max(1), (h * 3 / 4).max(1));
    }
}

/// Like `shrink`, for a picture in base64.
pub async fn shrink_encoded(name: String, data: String, mime: &'static str) -> Result<(String, &'static str), String> {
    let work = move || {
        let bytes = BASE64_STANDARD.decode(&data).map_err(|_| format!("Image could not be decoded: {name}"))?;
        Ok(match shrink(&name, &bytes, mime)? {
            Some((smaller, mime)) => (BASE64_STANDARD.encode(smaller), mime),
            None => (data, mime),
        })
    };
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|error| Err(error.to_string()))
}

/// Whether `image` can read it. Other pictures go to the model as they are.
pub fn is_resizable(mime: &str) -> bool {
    matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/bmp")
}

fn encoded_size(bytes: usize) -> usize {
    bytes.div_ceil(3) * 4
}

fn png(picture: &DynamicImage) -> Option<Vec<u8>> {
    let mut data = Cursor::new(vec![]);
    picture.write_to(&mut data, ImageFormat::Png).ok()?;
    Some(data.into_inner())
}

fn jpeg(picture: &DynamicImage, quality: u8) -> Option<Vec<u8>> {
    let mut data = vec![];
    picture.to_rgb8().write_with_encoder(JpegEncoder::new_with_quality(&mut data, quality)).ok()?;
    Some(data)
}

/// Looks at up to 64 × 64 points spread over the picture.
fn is_transparent(picture: &DynamicImage) -> bool {
    if !picture.color().has_alpha() {
        return false;
    }
    let (width, height) = picture.dimensions();
    let (columns, rows) = (width.min(64), height.min(64));
    let clear = |(column, row)| {
        picture.get_pixel((2 * column + 1) * width / (2 * columns), (2 * row + 1) * height / (2 * rows)).0[3] < 250
    };
    let points = (0..rows).flat_map(|row| (0..columns).map(move |column| (column, row)));
    points.filter(|point| clear(*point)).count() * 20 > (columns * rows) as usize
}

#[cfg(test)]
mod tests {
    use image::{Rgb, RgbImage};

    use super::*;

    #[test]
    fn kinds() {
        assert_eq!(detect(b"\x89PNG\r\n\x1a\n...."), "image/png");
        assert_eq!(detect(b"%PDF-1.7 x"), "application/pdf");
        assert_eq!(detect(b"BMW is a car maker"), "text/plain");
        assert_eq!(detect("schön".as_bytes()), "text/plain");
        // The sample may end in the middle of a letter.
        assert_eq!(detect(&"schö".as_bytes()[..4]), "text/plain");
        assert_eq!(detect(b"a\0b"), "application/octet-stream");
        assert_eq!(detect(b""), "text/plain");
    }

    #[test]
    fn large_pictures_are_made_smaller() {
        let noise = |x: u32, y: u32| Rgb([(x * 7 + y * 13) as u8, (x * y) as u8, (x ^ y) as u8]);
        let picture = DynamicImage::from(RgbImage::from_fn(3000, 1500, noise));
        let (data, mime) = shrink("a.png", &png(&picture).unwrap(), "image/png").unwrap().unwrap();
        assert_eq!(mime, "image/jpeg");
        assert_eq!(image::load_from_memory(&data).unwrap().dimensions(), (2000, 1000));
        let small = png(&picture.crop_imm(0, 0, 20, 20)).unwrap();
        assert_eq!(shrink("a.png", &small, "image/png"), Ok(None));
        assert_eq!(shrink("a.png", b"no", "image/png"), Err("Image could not be decoded: a.png".to_owned()));
    }
}
