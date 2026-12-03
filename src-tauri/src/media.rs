// Audio & image media pipelines:
// - CRIWARE key resolution (SDHD / SDGS / SDHJ / custom key / HITOMIRI_HCA_KEY)
// - ACB preview range extraction via cridecoder::acb::utf::UtfTable
// - ACB/AWB/HCA -> WAV decoding via cridecoder
// - WAV -> MP3 encoding via mp3lame-encoder (LAME)
// - DDS/Image -> PNG encoding (OriginalDds + image_dds + image + png)
// - Standalone batch media converter (jackets -> PNG, WAV -> MP3, optional .ugc header sync)

use crate::ugc::replace_ugc_header;
use cridecoder::extract_acb_to_memory;
use cridecoder::hca::HcaDecoder;
use mp3lame_encoder::{Bitrate, Builder, FlushGap, InterleavedPcm, MonoPcm, Quality};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex};
use walkdir::WalkDir;

/// Serializes one-time global table initialization inside libmp3lame's `lame_init` /
/// `lame_init_params` so concurrent worker threads can encode safely in parallel.
static LAME_BUILD_LOCK: Mutex<()> = Mutex::new(());

pub fn default_batch_workers() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 24))
        .unwrap_or(4)
}

pub const KEY_SDHD: u64 = (0x0074_FF1Fu64 << 32) | 0xCE26_4700u64;
pub const KEY_SDGS: u64 = (0x0076_C19Bu64 << 32) | 0xDE43_685Cu64;
pub const KEY_SDHJ: u64 = (0x006B_4619u64 << 32) | 0x14D5_756Bu64;

pub fn parse_hca_key_text(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let (hex, rest) = if let Some(h) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        (true, h)
    } else {
        (false, s)
    };
    let digits = rest.strip_prefix('+').unwrap_or(rest);
    if digits.is_empty() {
        return None;
    }
    if hex {
        u64::from_str_radix(digits, 16).ok()
    } else {
        digits.parse::<u64>().ok()
    }
}

pub fn resolve_criware_key(mode: &str, explicit_key: &str) -> (u64, String) {
    if let Some(k) = parse_hca_key_text(explicit_key) {
        return (k, "CUSTOM_KEY".to_string());
    }
    match mode.trim().to_ascii_uppercase().as_str() {
        "SDHD" => return (KEY_SDHD, "SDHD".to_string()),
        "SDGS" => return (KEY_SDGS, "SDGS".to_string()),
        "SDHJ" => return (KEY_SDHJ, "SDHJ".to_string()),
        _ => {}
    }
    if let Ok(env_val) = std::env::var("HITOMIRI_HCA_KEY") {
        if let Some(k) = parse_hca_key_text(&env_val) {
            return (k, "HITOMIRI_HCA_KEY".to_string());
        }
    }
    (KEY_SDHD, "SDHD".to_string())
}

// ---------------------------------------------------------------------------
// ACB Preview Range (minimal @UTF field reader matching OptionAcbPreview.cs)
// ---------------------------------------------------------------------------
fn utf_get_blob<'a>(bytes: &'a [u8], row_index: usize, target_col: &str) -> Option<&'a [u8]> {
    if bytes.len() < 0x20 || &bytes[0..4] != b"@UTF" {
        return None;
    }
    let u16be = |p: usize| -> Option<u16> {
        bytes.get(p..p + 2).map(|s| u16::from_be_bytes([s[0], s[1]]))
    };
    let u32be = |p: usize| -> Option<u32> {
        bytes.get(p..p + 4).map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
    };
    let table_size = u32be(4)? as usize;
    let version = u16be(8)?;
    if version > 1 {
        return None;
    }
    let row_base = u16be(10)? as usize + 8;
    let strings = u32be(12)? as usize + 8;
    let blobs = u32be(16)? as usize + 8;
    let num_fields = u16be(24)? as usize;
    let row_size = u16be(26)? as usize;
    let num_rows = u32be(28)? as usize;
    let end = table_size.checked_add(8)?;
    if row_index >= num_rows || end > bytes.len() || row_base > end || strings > end || blobs > end {
        return None;
    }

    let read_cstr = |off: usize| -> Option<&str> {
        let slice = bytes.get(off..)?;
        let nul = slice.iter().position(|&b| b == 0)?;
        std::str::from_utf8(&slice[..nul]).ok()
    };
    let val_size = |ty: u8| -> Option<usize> {
        match ty {
            0 | 1 => Some(1),
            2 | 3 => Some(2),
            4 | 5 | 8 | 10 => Some(4),
            6 | 11 => Some(8),
            _ => None,
        }
    };

    let mut pos = 0x20usize;
    let mut row_col_off = 0usize;
    for _ in 0..num_fields {
        let info = *bytes.get(pos)?;
        let name_off = u32be(pos + 1)? as usize;
        pos += 5;
        let flag = info & 0xF0;
        let ty = info & 0x0F;
        let size = val_size(ty)?;
        let name = read_cstr(strings.checked_add(name_off)?).unwrap_or("");
        if (flag & 0x20) != 0 {
            // DEFAULT constant value inline
            if name == target_col && ty == 11 {
                let off = u32be(pos)? as usize;
                let len = u32be(pos + 4)? as usize;
                return bytes.get(blobs + off..blobs + off + len);
            }
            pos += size;
        } else if (flag & 0x40) != 0 {
            if name == target_col && ty == 11 {
                let cell = row_base + row_index * row_size + row_col_off;
                let off = u32be(cell)? as usize;
                let len = u32be(cell + 4)? as usize;
                return bytes.get(blobs + off..blobs + off + len);
            }
            row_col_off += size;
        }
    }
    None
}

pub fn read_acb_preview_range(acb_path: &Path) -> (f64, f64) {
    let Ok(bytes) = fs::read(acb_path) else {
        return (0.0, 0.0);
    };
    read_acb_preview_from_bytes(&bytes)
}

pub fn read_acb_preview_from_bytes(bytes: &[u8]) -> (f64, f64) {
    let Some(nested) = utf_get_blob(bytes, 0, "TrackEventTable") else {
        return (0.0, 0.0);
    };
    let Some(cmd) = utf_get_blob(nested, 1, "Command") else {
        return (0.0, 0.0);
    };
    if cmd.len() < 21 {
        return (0.0, 0.0);
    }
    let start = u32::from_be_bytes([cmd[3], cmd[4], cmd[5], cmd[6]]);
    let stop = u32::from_be_bytes([cmd[17], cmd[18], cmd[19], cmd[20]]);
    if stop <= start {
        return (0.0, 0.0);
    }
    (start as f64 / 1000.0, stop as f64 / 1000.0)
}

// ---------------------------------------------------------------------------
// ACB/AWB/HCA -> WAV via cridecoder
// ---------------------------------------------------------------------------
pub fn decode_acb_to_wav(acb_path: &Path, key: u64) -> Result<Vec<u8>, String> {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().min(8))
        .unwrap_or(4);
    decode_acb_to_wav_with_threads(acb_path, key, threads)
}

pub fn decode_acb_to_wav_with_threads(acb_path: &Path, key: u64, threads: usize) -> Result<Vec<u8>, String> {
    let bytes = fs::read(acb_path).map_err(|e| format!("Failed to read ACB: {e}"))?;
    let tracks = extract_acb_to_memory(Cursor::new(&bytes), Some(acb_path))
        .map_err(|e| format!("ACB extraction failed: {e}"))?;

    for track in tracks {
        if track.name.is_empty() {
            continue;
        }
        if track.extension.eq_ignore_ascii_case("wav") {
            return Ok(track.data);
        }
        if track.extension == "hca" {
            let mut dec = HcaDecoder::from_reader(Cursor::new(track.data))
                .map_err(|e| format!("HCA header parse failed: {e}"))?;
            dec.set_encryption_key(key, track.subkey as u64);
            let mut wav = Vec::new();
            if threads <= 1 {
                dec.decode_to_wav(&mut wav)
                    .map_err(|e| format!("HCA decode failed: {e}"))?;
            } else {
                dec.decode_to_wav_parallel(&mut wav, threads)
                    .map_err(|e| format!("HCA decode failed: {e}"))?;
            }
            return Ok(wav);
        }
    }
    Err("No primary HCA/WAV track found in ACB".to_string())
}

// ---------------------------------------------------------------------------
// WAV parser (PCM 8/16/24/32-bit int & IEEE float 32-bit, mono/stereo) -> LAME MP3
// Preserves full precision for 24/32-bit int & 32-bit float WAV via LAME IEEE float input.
// ---------------------------------------------------------------------------
enum PcmSamples {
    I16(Vec<i16>),
    F32(Vec<f32>),
}

impl PcmSamples {
    fn len(&self) -> usize {
        match self {
            Self::I16(v) => v.len(),
            Self::F32(v) => v.len(),
        }
    }

    fn truncate_to_even(&mut self) {
        match self {
            Self::I16(v) => v.truncate(v.len() & !1),
            Self::F32(v) => v.truncate(v.len() & !1),
        }
    }
}

struct ParsedWav {
    sample_rate: u32,
    channels: u16,
    samples: PcmSamples, // interleaved
}

fn parse_wav(wav: &[u8]) -> Result<ParsedWav, String> {
    if wav.len() < 44 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return Err("Invalid RIFF/WAVE header".to_string());
    }
    let mut pos = 12usize;
    let mut audio_format: u16 = 0;
    let mut channels: u16 = 0;
    let mut sample_rate: u32 = 0;
    let mut bits_per_sample: u16 = 0;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= wav.len() {
        let id = &wav[pos..pos + 4];
        let size = u32::from_le_bytes([wav[pos + 4], wav[pos + 5], wav[pos + 6], wav[pos + 7]]) as usize;
        pos += 8;
        let end = pos.saturating_add(size).min(wav.len());
        if id == b"fmt " && end - pos >= 16 {
            audio_format = u16::from_le_bytes([wav[pos], wav[pos + 1]]);
            channels = u16::from_le_bytes([wav[pos + 2], wav[pos + 3]]);
            sample_rate = u32::from_le_bytes([wav[pos + 4], wav[pos + 5], wav[pos + 6], wav[pos + 7]]);
            bits_per_sample = u16::from_le_bytes([wav[pos + 14], wav[pos + 15]]);
            if audio_format == 0xFFFE && end - pos >= 26 {
                // WAVE_FORMAT_EXTENSIBLE subformat GUID prefix
                audio_format = u16::from_le_bytes([wav[pos + 24], wav[pos + 25]]);
            }
        } else if id == b"data" {
            data_slice = Some(&wav[pos..end]);
            break;
        }
        pos = end + (size & 1);
    }

    let data = data_slice.ok_or_else(|| "WAV missing data chunk".to_string())?;
    if channels == 0 || channels > 2 {
        return Err(format!("Unsupported WAV channel count {channels} (expected mono or stereo)"));
    }
    if sample_rate == 0 {
        return Err("Invalid WAV sample rate 0".to_string());
    }

    let mut samples = match (audio_format, bits_per_sample) {
        (1, 16) => {
            let mut out = Vec::with_capacity(data.len() / 2);
            for chunk in data.chunks_exact(2) {
                out.push(i16::from_le_bytes([chunk[0], chunk[1]]));
            }
            PcmSamples::I16(out)
        }
        (1, 8) => PcmSamples::I16(data.iter().map(|&b| ((b as i16) - 128) << 8).collect()),
        (1, 24) => {
            // Preserve full 24-bit dynamic range as IEEE float [-1.0, 1.0] for LAME.
            let mut out = Vec::with_capacity(data.len() / 3);
            const INV_24: f32 = 1.0 / 8_388_608.0;
            for chunk in data.chunks_exact(3) {
                let v = (chunk[0] as i32) | ((chunk[1] as i32) << 8) | ((chunk[2] as i8 as i32) << 16);
                out.push((v as f32 * INV_24).clamp(-1.0, 1.0));
            }
            PcmSamples::F32(out)
        }
        (1, 32) => {
            // Preserve full 32-bit PCM precision as IEEE float [-1.0, 1.0] for LAME.
            let mut out = Vec::with_capacity(data.len() / 4);
            const INV_32: f64 = 1.0 / 2_147_483_648.0;
            for chunk in data.chunks_exact(4) {
                let v = i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                out.push(((v as f64) * INV_32).clamp(-1.0, 1.0) as f32);
            }
            PcmSamples::F32(out)
        }
        (3, 32) => {
            // Feed 32-bit IEEE float directly into LAME without intermediate 16-bit quantization.
            let mut out = Vec::with_capacity(data.len() / 4);
            for chunk in data.chunks_exact(4) {
                let f = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                out.push(if f.is_finite() { f.clamp(-1.0, 1.0) } else { 0.0 });
            }
            PcmSamples::F32(out)
        }
        _ => {
            return Err(format!(
                "Unsupported WAV format={audio_format}, bits={bits_per_sample}"
            ));
        }
    };

    if channels == 2 {
        samples.truncate_to_even();
    }

    Ok(ParsedWav {
        sample_rate,
        channels,
        samples,
    })
}

fn map_mp3_bitrate(kbps: u32) -> (Bitrate, u32) {
    match kbps {
        0..=128 => (Bitrate::Kbps128, 128),
        129..=160 => (Bitrate::Kbps160, 160),
        161..=192 => (Bitrate::Kbps192, 192),
        193..=224 => (Bitrate::Kbps224, 224),
        225..=256 => (Bitrate::Kbps256, 256),
        _ => (Bitrate::Kbps320, 320),
    }
}

pub fn encode_wav_to_mp3(wav_bytes: &[u8], bitrate_kbps: u32) -> Result<Vec<u8>, String> {
    let parsed = parse_wav(wav_bytes)?;
    let (brate, actual_kbps) = map_mp3_bitrate(bitrate_kbps);

    let mut encoder = {
        let _init_guard = LAME_BUILD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut builder = Builder::new().ok_or_else(|| "Failed to initialize LAME MP3 encoder".to_string())?;
        builder
            .set_num_channels(parsed.channels as u8)
            .map_err(|e| format!("LAME channels error: {e:?}"))?;
        builder
            .set_sample_rate(parsed.sample_rate)
            .map_err(|e| format!("LAME sample rate error: {e:?}"))?;
        builder
            .set_brate(brate)
            .map_err(|e| format!("LAME bitrate error: {e:?}"))?;
        // Quality::VeryNice (-q 3) is LAME/FFmpeg's recommended default: ~3.7x faster than -q 0
        // and yields equal or higher SNR at 256-320 kbps.
        builder
            .set_quality(Quality::VeryNice)
            .map_err(|e| format!("LAME quality error: {e:?}"))?;
        // Disable unpopulated CBR VBR/Info placeholder frame so decoders do not play 24ms of
        // leading silence (critical for rhythm-game audio sync).
        builder
            .set_to_write_vbr_tag(false)
            .map_err(|e| format!("LAME tag flag error: {e:?}"))?;
        // At 256-320 kbps, disable LAME's default polyphase lowpass filter so full high-frequency
        // spectrum (up to Nyquist 22.05/24 kHz) is preserved cleanly.
        if actual_kbps >= 256 {
            let rc = unsafe { mp3lame_encoder::ffi::lame_set_lowpassfreq(builder.as_ptr(), -1) };
            if rc < 0 {
                return Err(format!("LAME lowpass error: {rc}"));
            }
        }
        builder.build().map_err(|e| format!("LAME build error: {e:?}"))?
    };

    let frame_count = parsed.samples.len() / (parsed.channels as usize);
    let est_bytes = (frame_count / (parsed.sample_rate.max(1) as usize) + 2)
        .saturating_mul(actual_kbps as usize * 125)
        .saturating_add(16_384);
    let mut mp3_out = Vec::<u8>::with_capacity(est_bytes);

    // Encode in chunks to keep scratch buffer modest while supporting arbitrarily long songs.
    const CHUNK_FRAMES: usize = 1152 * 16;
    match (&parsed.samples, parsed.channels) {
        (PcmSamples::I16(buf), 1) => {
            for chunk in buf.chunks(CHUNK_FRAMES) {
                mp3_out.reserve(mp3lame_encoder::max_required_buffer_size(chunk.len()));
                let written = encoder
                    .encode(MonoPcm(chunk), mp3_out.spare_capacity_mut())
                    .map_err(|e| format!("LAME encode error: {e:?}"))?;
                unsafe { mp3_out.set_len(mp3_out.len() + written); }
            }
        }
        (PcmSamples::I16(buf), _) => {
            let chunk_samples = CHUNK_FRAMES * 2;
            for chunk in buf.chunks(chunk_samples) {
                let frames = chunk.len() / 2;
                mp3_out.reserve(mp3lame_encoder::max_required_buffer_size(frames));
                let written = encoder
                    .encode(InterleavedPcm(chunk), mp3_out.spare_capacity_mut())
                    .map_err(|e| format!("LAME encode error: {e:?}"))?;
                unsafe { mp3_out.set_len(mp3_out.len() + written); }
            }
        }
        (PcmSamples::F32(buf), 1) => {
            for chunk in buf.chunks(CHUNK_FRAMES) {
                mp3_out.reserve(mp3lame_encoder::max_required_buffer_size(chunk.len()));
                let written = encoder
                    .encode(MonoPcm(chunk), mp3_out.spare_capacity_mut())
                    .map_err(|e| format!("LAME encode error: {e:?}"))?;
                unsafe { mp3_out.set_len(mp3_out.len() + written); }
            }
        }
        (PcmSamples::F32(buf), _) => {
            let chunk_samples = CHUNK_FRAMES * 2;
            for chunk in buf.chunks(chunk_samples) {
                let frames = chunk.len() / 2;
                mp3_out.reserve(mp3lame_encoder::max_required_buffer_size(frames));
                let written = encoder
                    .encode(InterleavedPcm(chunk), mp3_out.spare_capacity_mut())
                    .map_err(|e| format!("LAME encode error: {e:?}"))?;
                unsafe { mp3_out.set_len(mp3_out.len() + written); }
            }
        }
    }

    // Use FlushGap (`lame_encode_flush`) so all internal PCM/MDCT buffers are flushed cleanly
    // instead of truncating the final ~43ms of the track.
    mp3_out.reserve(8192);
    let flushed = encoder
        .flush::<FlushGap>(mp3_out.spare_capacity_mut())
        .map_err(|e| format!("LAME flush error: {e:?}"))?;
    unsafe { mp3_out.set_len(mp3_out.len() + flushed); }

    Ok(mp3_out)
}

// ---------------------------------------------------------------------------
// DDS / Image -> PNG (exact OriginalDds + image_dds + image fallback)
// ---------------------------------------------------------------------------
fn decode_dds_original(f: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    if f.len() < 128 {
        return None;
    }
    let d = |i: usize| -> i32 {
        i32::from_le_bytes([f[4 * i], f[4 * i + 1], f[4 * i + 2], f[4 * i + 3]])
    };
    const MAGIC: i32 = 542327876;
    const DXT1: i32 = 827611204;
    const DXT3: i32 = 861165636;
    const DXT5: i32 = 894720068;

    let t: isize = if d(0) != MAGIC { -1 } else { 0 };
    let mut height = d((3 + t) as usize);
    let mut width = d((4 + t) as usize);
    let g = d((20 + t) as usize);
    let m = if (g & 4) != 0 { d((21 + t) as usize) } else { 0 };
    let p = d((22 + t) as usize);
    let k = d((23 + t) as usize) as u32;
    let b = d((24 + t) as usize) as u32;
    let y = d((25 + t) as usize) as u32;
    let s = d((26 + t) as usize) as u32;
    let alpha_pixels = (g & 1) != 0;
    let rgb = (g & 64) != 0;

    let kind = if !rgb && m == DXT1 {
        1
    } else if !rgb && m == DXT3 {
        3
    } else if !rgb && m == DXT5 {
        5
    } else if rgb && !alpha_pixels && p == 24 {
        24
    } else if rgb && alpha_pixels && p == 32 {
        32
    } else {
        return None;
    };

    if kind < 24 {
        height = ((height as u32) >> 2 << 2) as i32;
        width = ((width as u32) >> 2 << 2) as i32;
    }
    if width <= 0 || height <= 0 {
        return None;
    }
    let w = width as usize;
    let h = height as usize;
    let c = (128 + 4 * t) as usize;
    let mut out = vec![0u8; w * h * 4];

    if kind >= 24 {
        let bpp = kind / 8;
        if c + w * h * bpp > f.len() {
            return None;
        }
        let shift = |mask: u32| -> u32 { if mask == 0 { 0 } else { mask.trailing_zeros() } };
        let (sa, sx, sc, st) = (shift(k), shift(b), shift(y), shift(s));
        for i in 0..(w * h) {
            let at = c + i * bpp;
            let n = (f[at] as u32)
                | ((f[at + 1] as u32) << 8)
                | ((f[at + 2] as u32) << 16)
                | if bpp == 4 { (f[at + 3] as u32) << 24 } else { 0 };
            out[4 * i] = ((n & k) >> sa) as u8;
            out[4 * i + 1] = ((n & b) >> sx) as u8;
            out[4 * i + 2] = ((n & y) >> sc) as u8;
            out[4 * i + 3] = if bpp == 4 { ((n & s) >> st) as u8 } else { 255 };
        }
        return Some((w as u32, h as u32, out));
    }

    let block = if kind == 1 { 8usize } else { 16usize };
    let (bw, bh) = (w / 4, h / 4);
    if c + bw * bh * block > f.len() {
        return None;
    }
    let mut colors = [0u8; 16];
    let mut alpha = [255u8; 16];

    for by in 0..bh {
        for bx in 0..bw {
            let at = c + (by * bw + bx) * block;
            let color_at = if kind == 1 { at } else { at + 8 };
            alpha.fill(255);
            if kind == 3 {
                for i in 0..16 {
                    let v = (f[at + i / 2] >> (4 * (i & 1))) & 15;
                    alpha[i] = v * 17;
                }
            } else if kind == 5 {
                let a0 = f[at] as i32;
                let a1 = f[at + 1] as i32;
                let mut bits: u64 = 0;
                for i in 0..6 {
                    bits |= (f[at + 2 + i] as u64) << (8 * i);
                }
                for i in 0..16 {
                    let code = ((bits >> (3 * i)) & 7) as i32;
                    alpha[i] = match code {
                        0 => a0 as u8,
                        1 => a1 as u8,
                        _ if a0 > a1 => (((8 - code) * a0 + (code - 1) * a1) / 7) as u8,
                        6 => 0,
                        7 => 255,
                        _ => (((6 - code) * a0 + (code - 1) * a1) / 5) as u8,
                    };
                }
            }

            let c0 = (f[color_at] as u16) | ((f[color_at + 1] as u16) << 8);
            let c1 = (f[color_at + 2] as u16) | ((f[color_at + 3] as u16) << 8);
            let unpack = |v: u16, idx: usize, dst: &mut [u8; 16]| {
                dst[4 * idx] = (((v >> 11) & 31) as u32 * 255 / 31) as u8;
                dst[4 * idx + 1] = (((v >> 5) & 63) as u32 * 255 / 63) as u8;
                dst[4 * idx + 2] = ((v & 31) as u32 * 255 / 31) as u8;
            };
            unpack(c0, 0, &mut colors);
            unpack(c1, 1, &mut colors);
            for ch in 0..3 {
                if kind != 1 || c0 > c1 {
                    colors[8 + ch] = ((2 * colors[ch] as u16 + colors[4 + ch] as u16) / 3) as u8;
                    colors[12 + ch] = ((colors[ch] as u16 + 2 * colors[4 + ch] as u16) / 3) as u8;
                } else {
                    colors[8 + ch] = ((colors[ch] as u16 + colors[4 + ch] as u16) / 2) as u8;
                    colors[12 + ch] = 0;
                }
            }

            let indices = u32::from_le_bytes([
                f[color_at + 4],
                f[color_at + 5],
                f[color_at + 6],
                f[color_at + 7],
            ]);
            for i in 0..16 {
                let idx = ((indices >> (2 * i)) & 3) as usize;
                let x = bx * 4 + (i & 3);
                let yy = by * 4 + (i >> 2);
                let to = 4 * (yy * w + x);
                out[to] = colors[4 * idx];
                out[to + 1] = colors[4 * idx + 1];
                out[to + 2] = colors[4 * idx + 2];
                out[to + 3] = alpha[i];
            }
        }
    }

    Some((w as u32, h as u32, out))
}

fn encode_rgba_to_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, width, height);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut writer = enc.write_header().map_err(|e| format!("PNG header error: {e}"))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| format!("PNG encode error: {e}"))?;
    }
    Ok(out)
}

pub fn jacket_bytes_to_png(bytes: &[u8], file_name_hint: &str) -> Result<Vec<u8>, String> {
    let lower = file_name_hint.to_ascii_lowercase();
    if lower.ends_with(".dds") || bytes.starts_with(b"DDS ") {
        if let Some((w, h, rgba)) = decode_dds_original(bytes) {
            return encode_rgba_to_png(w, h, &rgba);
        }
        // Fallback for BC7 / BC4 / BC5 / exotic DX10 DDS textures.
        if let Ok(dds) = image_dds::ddsfile::Dds::read(&mut Cursor::new(bytes)) {
            if let Ok(img) = image_dds::image_from_dds(&dds, 0) {
                return encode_rgba_to_png(img.width(), img.height(), img.as_raw());
            }
        }
        return Err(format!("Unsupported DDS texture format: {file_name_hint}"));
    }

    // Standard PNG / JPEG / WebP / BMP jacket
    let img = image::load_from_memory(bytes)
        .map_err(|e| format!("Image decode failed ({file_name_hint}): {e}"))?
        .to_rgba8();
    encode_rgba_to_png(img.width(), img.height(), img.as_raw())
}

// ---------------------------------------------------------------------------
// Standalone Batch Media Converter (Tab 2: 曲绘转 PNG / WAV 转 MP3)
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchMediaRequest {
    pub input_dir: String,
    pub output_dir: String, // empty => convert in-place alongside source files
    pub convert_jackets_to_png: bool,
    pub convert_wav_to_mp3: bool,
    pub mp3_bitrate: u32,
    pub recursive: bool,
    pub update_ugc_headers: bool,
    pub delete_source: bool,
    pub overwrite: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchMediaReport {
    pub scanned_files: usize,
    pub png_converted: usize,
    pub mp3_converted: usize,
    pub ugc_updated: usize,
    pub skipped: usize,
    pub failed: usize,
    pub output_root: String,
    pub elapsed_ms: u128,
    pub logs: Vec<String>,
    pub errors: Vec<String>,
}

pub fn run_batch_media_convert<F>(
    req: &BatchMediaRequest,
    mut on_progress: F,
) -> Result<BatchMediaReport, String>
where
    F: FnMut(usize, usize, &str),
{
    let start = std::time::Instant::now();
    let in_root = PathBuf::from(req.input_dir.trim());
    if !in_root.is_dir() {
        return Err(format!("Input directory does not exist: {}", in_root.display()));
    }
    let in_place = req.output_dir.trim().is_empty();
    let out_root = if in_place {
        in_root.clone()
    } else {
        PathBuf::from(req.output_dir.trim())
    };
    if !in_place {
        fs::create_dir_all(&out_root).map_err(|e| format!("Cannot create output dir: {e}"))?;
    }

    let walker = if req.recursive {
        WalkDir::new(&in_root)
    } else {
        WalkDir::new(&in_root).max_depth(1)
    };

    let mut targets = Vec::<(PathBuf, &'static str)>::new();
    for entry in walker.into_iter().flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        let ext = entry
            .path()
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if req.convert_jackets_to_png && matches!(ext.as_str(), "dds" | "jpg" | "jpeg" | "webp" | "bmp") {
            targets.push((entry.path().to_path_buf(), "img"));
        } else if req.convert_wav_to_mp3 && ext == "wav" {
            targets.push((entry.path().to_path_buf(), "wav"));
        }
    }

    let mut report = BatchMediaReport {
        scanned_files: targets.len(),
        png_converted: 0,
        mp3_converted: 0,
        ugc_updated: 0,
        skipped: 0,
        failed: 0,
        output_root: out_root.display().to_string(),
        elapsed_ms: 0,
        logs: Vec::new(),
        errors: Vec::new(),
    };

    // Track renames per directory so we can update sibling .ugc @JACKET / @BGM references.
    let mut dir_renames = HashMap::<PathBuf, Vec<(String, String, &'static str)>>::new();

    if !in_place {
        let mut unique_parents = std::collections::HashSet::<PathBuf>::new();
        for (src_path, kind) in &targets {
            let rel = src_path.strip_prefix(&in_root).unwrap_or(src_path);
            let new_ext = if *kind == "img" { "png" } else { "mp3" };
            let dst_path = out_root.join(rel).with_extension(new_ext);
            if let Some(parent) = dst_path.parent() {
                unique_parents.insert(parent.to_path_buf());
            }
        }
        for parent in unique_parents {
            let _ = fs::create_dir_all(parent);
        }
    }

    enum MediaWorkOutcome {
        Skipped {
            idx: usize,
            rel_display: String,
        },
        Converted {
            idx: usize,
            kind: &'static str,
            rel_display: String,
            old_name: String,
            new_name: String,
            parent_dir: Option<PathBuf>,
        },
        Failed {
            idx: usize,
            rel_display: String,
            err: String,
        },
    }

    let total = targets.len();
    let worker_count = default_batch_workers().min(total.max(1));
    let mut indexed_logs: Vec<(usize, String)> = Vec::with_capacity(total);
    let mut indexed_errors: Vec<(usize, String)> = Vec::new();
    let mut completed = 0usize;

    if total > 0 {
        on_progress(0, total, &format!("并行转换中（{worker_count} 线程）..."));

        let process_one = |idx: usize, src_path: &PathBuf, kind: &'static str| -> MediaWorkOutcome {
            let rel = src_path.strip_prefix(&in_root).unwrap_or(src_path);
            let rel_display = rel.display().to_string();
            let new_ext = if kind == "img" { "png" } else { "mp3" };
            let dst_path = out_root.join(rel).with_extension(new_ext);
            if dst_path.exists() && !req.overwrite {
                return MediaWorkOutcome::Skipped { idx, rel_display };
            }
            if let Some(parent) = dst_path.parent() {
                let _ = fs::create_dir_all(parent);
            }

            let res = (|| -> Result<(), String> {
                let raw = fs::read(src_path).map_err(|e| format!("Read failed: {e}"))?;
                let out_bytes = if kind == "img" {
                    let hint = src_path.file_name().and_then(|n| n.to_str()).unwrap_or("jacket.dds");
                    jacket_bytes_to_png(&raw, hint)?
                } else {
                    encode_wav_to_mp3(&raw, req.mp3_bitrate)?
                };
                fs::write(&dst_path, out_bytes).map_err(|e| format!("Write failed: {e}"))?;
                Ok(())
            })();

            match res {
                Ok(()) => {
                    let old_name = src_path.file_name().unwrap_or_default().to_string_lossy().into_owned();
                    let new_name = dst_path.file_name().unwrap_or_default().to_string_lossy().into_owned();
                    if req.delete_source && dst_path != *src_path {
                        let _ = fs::remove_file(src_path);
                    }
                    MediaWorkOutcome::Converted {
                        idx,
                        kind,
                        rel_display,
                        old_name,
                        new_name,
                        parent_dir: dst_path.parent().map(|p| p.to_path_buf()),
                    }
                }
                Err(err) => MediaWorkOutcome::Failed {
                    idx,
                    rel_display,
                    err,
                },
            }
        };

        let (tx, rx) = mpsc::channel::<MediaWorkOutcome>();
        std::thread::scope(|scope| {
            let targets_ref = &targets;
            let process_ref = &process_one;
            scope.spawn(move || {
                let pool = rayon::ThreadPoolBuilder::new()
                    .num_threads(worker_count)
                    .build();
                match pool {
                    Ok(pool) => {
                        pool.install(|| {
                            targets_ref
                                .par_iter()
                                .enumerate()
                                .for_each_with(tx, |sender, (idx, (src_path, kind))| {
                                    let _ = sender.send(process_ref(idx, src_path, *kind));
                                });
                        });
                    }
                    Err(_) => {
                        for (idx, (src_path, kind)) in targets_ref.iter().enumerate() {
                            let _ = tx.send(process_ref(idx, src_path, *kind));
                        }
                    }
                }
            });

            for outcome in rx {
                completed += 1;
                match outcome {
                    MediaWorkOutcome::Skipped { idx, rel_display } => {
                        report.skipped += 1;
                        on_progress(completed, total, &rel_display);
                        indexed_logs.push((idx, format!("[SKIP] {rel_display} (已存在)")));
                    }
                    MediaWorkOutcome::Converted {
                        idx,
                        kind,
                        rel_display,
                        old_name,
                        new_name,
                        parent_dir,
                    } => {
                        if kind == "img" {
                            report.png_converted += 1;
                        } else {
                            report.mp3_converted += 1;
                        }
                        if let Some(dir) = parent_dir {
                            let directive = if kind == "img" { "JACKET" } else { "BGM" };
                            dir_renames
                                .entry(dir)
                                .or_default()
                                .push((old_name, new_name.clone(), directive));
                        }
                        on_progress(completed, total, &rel_display);
                        indexed_logs.push((idx, format!("[OK] {rel_display} → {new_name}")));
                    }
                    MediaWorkOutcome::Failed { idx, rel_display, err } => {
                        report.failed += 1;
                        let msg = format!("[FAIL] {rel_display}: {err}");
                        on_progress(completed, total, &rel_display);
                        indexed_errors.push((idx, msg.clone()));
                        indexed_logs.push((idx, msg));
                    }
                }
            }
        });
    }

    indexed_logs.sort_by_key(|(idx, _)| *idx);
    indexed_errors.sort_by_key(|(idx, _)| *idx);
    report.logs = indexed_logs.into_iter().map(|(_, s)| s).collect();
    report.errors = indexed_errors.into_iter().map(|(_, s)| s).collect();

    // Update sibling .ugc files' @JACKET / @BGM headers when requested (preserving @SONGID untouched!).
    if req.update_ugc_headers {
        for (dir, pairs) in dir_renames {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_file() || p.extension().and_then(|e| e.to_str()) != Some("ugc") {
                    continue;
                }
                let Ok(mut text) = fs::read_to_string(&p) else {
                    continue;
                };
                let mut changed = false;
                for (old_name, new_name, directive) in &pairs {
                    let target = format!("@{directive}\t{old_name}");
                    if text.contains(&target) {
                        text = replace_ugc_header(&text, directive, new_name);
                        changed = true;
                    }
                }
                if changed && fs::write(&p, text.as_bytes()).is_ok() {
                    report.ugc_updated += 1;
                }
            }
        }
    }

    on_progress(targets.len(), targets.len(), "完成");
    report.elapsed_ms = start.elapsed().as_millis();
    Ok(report)
}
