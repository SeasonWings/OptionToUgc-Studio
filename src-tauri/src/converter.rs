// Option -> UGC conversion engine producing:
//   music/<版本或分类>/music<id>/
// Supports DDS -> PNG jacket conversion, WAV -> MP3 audio encoding, optional single-song ZIP,
// and automatic OriginalMusicScan musicID parity verification.

use crate::c2s;
use crate::catalog::OptionSongEntry;
use crate::media::{
    decode_acb_to_wav_with_threads, default_batch_workers, encode_wav_to_mp3, jacket_bytes_to_png,
    resolve_criware_key,
};
use crate::scan::{chart_version_group, group_headers, normalize_music_id, read_ugc_header, resolve_category, scan_ugc_music_root, UgcHeader};
use crate::ugc::{self, UgcChartMeta, UgcSongMeta};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertRequest {
    pub song_keys: Vec<String>,
    pub output_root: String,
    pub group_by: String,        // "genre" | "version"
    pub song_dir_style: String,  // "musicId" | "dataName"
    pub genre_policy: Option<String>,
    pub sync_genre_header: Option<bool>,
    pub jacket_format: String,   // "png" | "dds"
    pub audio_format: String,    // "mp3" | "wav" | "skip"
    pub mp3_bitrate: u32,        // 128 | 192 | 256 | 320
    pub criware_mode: String,    // "SDHD" | "SDGS" | "SDHJ"
    pub hca_key: String,
    pub export_zip: bool,
    pub overwrite: bool,
    pub verify: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertProgressEvent {
    pub index: usize,
    pub total: usize,
    pub converted: usize,
    pub failed: usize,
    pub skipped: usize,
    pub verified: Option<usize>,
    pub done: bool,
    pub current_music_id: Option<String>,
    pub current_title: Option<String>,
    pub current_relative_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertLogEvent {
    pub level: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertedSongItem {
    pub music_id: String,
    pub normalized_music_id: String,
    pub title: String,
    pub group_folder: String,
    pub category: String,
    pub chart_version: String,
    pub version_group: String,
    pub song_folder: String,
    pub relative_dir: String,
    pub output_dir: String,
    pub zip_path: Option<String>,
    pub difficulties: Vec<i32>,
    pub chart_count: usize,
    pub audio_file: Option<String>,
    pub jacket_file: Option<String>,
    pub verified: bool,
    pub scanned_music_id: Option<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertReport {
    pub music_root: String,
    pub zip_root: Option<String>,
    pub group_by: String,
    pub key_label: String,
    pub total: usize,
    pub converted: usize,
    pub skipped: usize,
    pub failed: usize,
    pub verified: usize,
    pub cancelled: bool,
    pub elapsed_ms: u128,
    pub items: Vec<ConvertedSongItem>,
    pub warnings: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UgcPreviewChart {
    pub file_name: String,
    pub difficulty: i32,
    pub level: String,
    pub song_id: String,
    pub genre: String,
    pub category: String,
    pub chart_version: String,
    pub version_group: String,
    pub bgm: String,
    pub jacket: String,
    pub preview_text: String,
    pub total_lines: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UgcPreviewResponse {
    pub music_id: String,
    pub relative_dir: String,
    pub charts: Vec<UgcPreviewChart>,
}

fn is_reserved_win(name: &str) -> bool {
    let base = name.split('.').next().unwrap_or("");
    let upper = base.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.as_bytes()[3].is_ascii_digit()
            && upper.as_bytes()[3] != b'0')
}

pub fn sanitize_folder_name(name: &str, fallback: &str) -> String {
    let raw = name.trim();
    if raw.is_empty() {
        return fallback.to_string();
    }
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if (ch as u32) < 32 || "<>:\"/\\|?*".contains(ch) {
            cleaned.push('_');
        } else {
            cleaned.push(ch);
        }
    }
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']);
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." || is_reserved_win(trimmed) {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn resolve_music_root(output_root: &str) -> PathBuf {
    let full = PathBuf::from(output_root.trim());
    if full
        .file_name()
        .and_then(|n| n.to_str())
        .map_or(false, |n| n.eq_ignore_ascii_case("music"))
    {
        full
    } else {
        full.join("music")
    }
}

pub fn compute_group_folder(song: &OptionSongEntry, group_by: &str) -> String {
    if group_by == "version" {
        let ver = if !song.release_tag.is_empty() {
            song.release_tag.as_str()
        } else if !song.release_fallback.is_empty() {
            song.release_fallback.as_str()
        } else {
            "UNKNOWN"
        };
        sanitize_folder_name(ver, "UNKNOWN")
    } else {
        let g = if song.genre.is_empty() { "UNKNOWN" } else { song.genre.as_str() };
        sanitize_folder_name(g, "UNKNOWN")
    }
}

pub fn compute_song_folder(song: &OptionSongEntry, song_dir_style: &str) -> String {
    if song_dir_style == "dataName" {
        sanitize_folder_name(&song.data_name, &format!("music{}", song.id))
    } else {
        format!("music{}", song.id)
    }
}

pub struct GeneratedChart {
    pub file_name: String,
    pub difficulty: i32,
    pub header: UgcHeader,
    pub text: String,
}

pub fn genre_policy_of(policy: Option<&str>, sync: Option<bool>) -> &str {
    match policy {
        Some(policy @ ("original" | "folder" | "group")) => policy,
        _ if sync == Some(true) => "group",
        _ => "original",
    }
}

pub fn generated_grouping<'a>(charts: &'a [GeneratedChart], group_folder: &'a str) -> (&'a str, &'a str) {
    let (genre, authored, version) = group_headers(
        |diff| charts.iter().find(|c| c.difficulty == diff).map(|c| &c.header), group_folder,
    );
    (resolve_category(genre, authored, version, group_folder), version)
}

pub fn generate_song_charts(
    song: &OptionSongEntry,
    group_by: &str,
    genre_policy: &str,
    jacket_format: &str,
    audio_format: &str,
) -> Result<(Vec<GeneratedChart>, String, String, Vec<String>), String> {
    let group_folder = compute_group_folder(song, group_by);
    let want_png = jacket_format.eq_ignore_ascii_case("png");
    let want_mp3 = audio_format.eq_ignore_ascii_case("mp3");

    let target_jacket = if song.jacket_path.is_some() {
        if want_png {
            let p = Path::new(&song.jacket);
            p.with_extension("png")
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| song.jacket.clone())
        } else {
            song.jacket.clone()
        }
    } else {
        String::new()
    };

    let bgm_file = if want_mp3 {
        "audio.mp3".to_string()
    } else {
        "audio.wav".to_string()
    };

    let meta = UgcSongMeta {
        id: song.id,
        release_tag_id: song.release_tag_id,
        star_difficulty: song.star_difficulty,
        title: song.title.clone(),
        sort: song.sort.clone(),
        artist: song.artist.clone(),
        genre: match genre_policy {
            "folder" => String::new(),
            "group" => group_folder.clone(),
            _ => song.genre.clone(),
        },
        chart_version: if song.release_tag.trim().is_empty() {
            song.release_fallback.trim().to_string()
        } else {
            song.release_tag.trim().to_string()
        },
        jacket: target_jacket.clone(),
        bgm_file: bgm_file.clone(),
        release_date: song.release_date.clone(),
        release_tag: song.release_tag.clone(),
        world_end_attribute: song.world_end_attribute.clone(),
        preview_start: song.preview_start,
        preview_stop: song.preview_stop,
    };

    let mut out = Vec::new();
    let mut used_diffs = HashSet::<i32>::new();
    let mut warnings = Vec::new();

    for ch in &song.charts {
        let text = if ch.is_raw_ugc {
            let mut raw = fs::read_to_string(&ch.path)
                .map_err(|e| format!("Read raw UGC failed: {e}"))?
                .trim_start_matches('\u{FEFF}')
                .to_string();
            if genre_policy != "original" {
                raw = ugc::update_ugc_header(&raw, "GENRE", (genre_policy == "group").then_some(&group_folder));
            }
            if !meta.chart_version.is_empty() {
                raw = ugc::replace_ugc_header(&raw, "CHARTVER", &meta.chart_version);
            }
            if target_jacket != song.jacket {
                raw = ugc::replace_ugc_header(&raw, "JACKET", &target_jacket);
            }
            if want_mp3 {
                raw = ugc::replace_ugc_header(&raw, "BGM", &bgm_file);
            }
            raw
        } else {
            let bytes = fs::read(&ch.path).map_err(|e| format!("Read C2S failed: {e}"))?;
            let doc = c2s::parse_bytes(&bytes)?;
            ugc::emit(
                &doc,
                &meta,
                &UgcChartMeta {
                    official_difficulty: ch.official_difficulty,
                    level: ch.level.clone(),
                    constant: ch.constant,
                    designer: ch.designer.clone(),
                    default_bpm: ch.default_bpm,
                },
            )?
        };

        let header = read_ugc_header(&text);
        if !ch.is_raw_ugc && (header.genre != meta.genre.trim() || header.chart_version != meta.chart_version) {
            return Err(format!("Generated GENRE or CHARTVER differs from export metadata for {}", ch.ugc_file_name));
        }
        if header.id != song.music_id {
            return Err(format!(
                "SONGID mismatch in {}: expected '{}', got '{}'",
                ch.ugc_file_name, song.music_id, header.id
            ));
        }
        if !used_diffs.insert(header.difficulty) {
            warnings.push(format!(
                "Duplicate difficulty {} skipped ({})",
                header.difficulty, ch.ugc_file_name
            ));
            continue;
        }
        out.push(GeneratedChart {
            file_name: ch.ugc_file_name.clone(),
            difficulty: header.difficulty,
            header,
            text,
        });
    }

    Ok((out, target_jacket, bgm_file, warnings))
}

fn write_zip(zip_path: &Path, entries: &[(String, Vec<u8>)]) -> Result<(), String> {
    if let Some(parent) = zip_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Cannot create zip parent dir: {e}"))?;
    }
    let file = File::create(zip_path).map_err(|e| format!("Cannot create zip: {e}"))?;
    let mut writer = ZipWriter::new(file);
    for (name, data) in entries {
        let lower = name.to_ascii_lowercase();
        let method = if lower.ends_with(".mp3") || lower.ends_with(".png") {
            CompressionMethod::Stored
        } else {
            CompressionMethod::Deflated
        };
        let opts = SimpleFileOptions::default().compression_method(method);
        writer
            .start_file(name, opts)
            .map_err(|e| format!("ZIP entry error: {e}"))?;
        writer
            .write_all(data)
            .map_err(|e| format!("ZIP write error: {e}"))?;
    }
    writer.finish().map_err(|e| format!("ZIP finish error: {e}"))?;
    Ok(())
}

pub fn convert_songs<FP, FL>(
    songs: &[OptionSongEntry],
    req: &ConvertRequest,
    cancelled: &AtomicBool,
    mut on_progress: FP,
    mut on_log: FL,
) -> Result<ConvertReport, String>
where
    FP: FnMut(ConvertProgressEvent),
    FL: FnMut(ConvertLogEvent),
{
    if req.output_root.trim().is_empty() {
        return Err("Output directory is required.".to_string());
    }
    let start = std::time::Instant::now();
    let music_root = resolve_music_root(&req.output_root);
    let zip_root = if req.export_zip {
        Some(music_root.parent().unwrap_or(&music_root).join("ugc-zips"))
    } else {
        None
    };

    let (resolved_key, key_label) = resolve_criware_key(&req.criware_mode, &req.hca_key);
    fs::create_dir_all(&music_root).map_err(|e| format!("Cannot create music output root: {e}"))?;
    if let Some(ref zr) = zip_root {
        fs::create_dir_all(zr).map_err(|e| format!("Cannot create zip output root: {e}"))?;
    }

    let mut report = ConvertReport {
        music_root: music_root.display().to_string(),
        zip_root: zip_root.as_ref().map(|p| p.display().to_string()),
        group_by: req.group_by.clone(),
        key_label: key_label.clone(),
        total: songs.len(),
        converted: 0,
        skipped: 0,
        failed: 0,
        verified: 0,
        cancelled: false,
        elapsed_ms: 0,
        items: Vec::new(),
        warnings: Vec::new(),
        errors: Vec::new(),
    };

    let mut seen_ids = HashSet::<String>::new();
    let mut work_items: Vec<(usize, &OptionSongEntry, String, String, String)> = Vec::with_capacity(songs.len());
    let mut unique_group_folders = HashSet::<String>::new();

    for (idx, song) in songs.iter().enumerate() {
        if !seen_ids.insert(song.music_id.clone()) {
            report.skipped += 1;
            let msg = format!("Skipped duplicate musicID {} ({})", song.music_id, song.key);
            report.warnings.push(msg.clone());
            on_log(ConvertLogEvent {
                level: "warn".to_string(),
                message: msg,
            });
            continue;
        }
        let group_folder = compute_group_folder(song, &req.group_by);
        let song_folder = compute_song_folder(song, &req.song_dir_style);
        let relative_dir = format!("music/{group_folder}/{song_folder}");
        unique_group_folders.insert(group_folder.clone());
        work_items.push((idx, song, group_folder, song_folder, relative_dir));
    }

    for group_folder in &unique_group_folders {
        let _ = fs::create_dir_all(music_root.join(group_folder));
        if let Some(ref zr) = zip_root {
            let _ = fs::create_dir_all(zr.join(group_folder));
        }
    }

    let worker_count = default_batch_workers().min(work_items.len().max(1));
    let hca_threads = if worker_count <= 1 {
        std::thread::available_parallelism()
            .map(|n| n.get().min(8))
            .unwrap_or(4)
    } else {
        1
    };

    let audio_desc = if req.audio_format.eq_ignore_ascii_case("mp3") {
        format!("mp3@{}kbps", req.mp3_bitrate)
    } else {
        req.audio_format.clone()
    };
    on_log(ConvertLogEvent {
        level: "info".to_string(),
        message: format!(
            "Output root: {} (groupBy={}, jacket={}, audio={}, key={}, workers={})",
            music_root.display(),
            req.group_by,
            req.jacket_format,
            audio_desc,
            key_label,
            worker_count
        ),
    });

    if !work_items.is_empty() {
        on_progress(ConvertProgressEvent {
            index: report.skipped,
            total: songs.len(),
            converted: report.converted,
            failed: report.failed,
            skipped: report.skipped,
            verified: None,
            done: false,
            current_music_id: Some(work_items[0].1.music_id.clone()),
            current_title: Some(format!("并行转换中（{worker_count} 线程）...")),
            current_relative_dir: Some(work_items[0].4.clone()),
        });
    }

    struct SongWorkOutput {
        orig_idx: usize,
        music_id: String,
        title: String,
        relative_dir: String,
        result: Result<ConvertedSongItem, String>,
    }

    let convert_one = |orig_idx: usize,
                       song: &OptionSongEntry,
                       group_folder: &str,
                       song_folder: &str,
                       relative_dir: &str|
     -> Option<SongWorkOutput> {
        if cancelled.load(Ordering::Relaxed) {
            return None;
        }
        let target_dir = music_root.join(group_folder).join(song_folder);
        let song_res = (|| -> Result<ConvertedSongItem, String> {
            if target_dir.exists() && !req.overwrite {
                let not_empty = fs::read_dir(&target_dir)
                    .map(|mut it| it.next().is_some())
                    .unwrap_or(false);
                if not_empty {
                    return Err(format!(
                        "Target directory not empty (enable overwrite): {}",
                        target_dir.display()
                    ));
                }
            }

            let (mut charts, mut target_jacket_name, target_bgm_name, mut warnings) =
                generate_song_charts(
                    song,
                    &req.group_by,
                    genre_policy_of(req.genre_policy.as_deref(), req.sync_genre_header),
                    &req.jacket_format,
                    &req.audio_format,
                )?;
            if charts.is_empty() {
                return Err("No valid charts generated".to_string());
            }

            // 1. Audio decode (+ optional WAV -> MP3 via LAME)
            let mut audio_bytes: Option<Vec<u8>> = None;
            let mut written_audio_name: Option<String> = None;
            if !req.audio_format.eq_ignore_ascii_case("skip") {
                if let Some(ref audio_src) = song.audio {
                    match decode_acb_to_wav_with_threads(&audio_src.acb, resolved_key, hca_threads) {
                        Ok(wav) => {
                            if cancelled.load(Ordering::Relaxed) {
                                return Err("Cancelled".to_string());
                            }
                            if req.audio_format.eq_ignore_ascii_case("mp3") {
                                match encode_wav_to_mp3(&wav, req.mp3_bitrate) {
                                    Ok(mp3) => {
                                        audio_bytes = Some(mp3);
                                        written_audio_name = Some(target_bgm_name.clone());
                                    }
                                    Err(e) => {
                                        warnings.push(format!(
                                            "MP3 encode failed for musicID {} ({e}); falling back to WAV",
                                            song.music_id
                                        ));
                                        for c in &mut charts {
                                            c.text = ugc::replace_ugc_header(&c.text, "BGM", "audio.wav");
                                        }
                                        audio_bytes = Some(wav);
                                        written_audio_name = Some("audio.wav".to_string());
                                    }
                                }
                            } else {
                                audio_bytes = Some(wav);
                                written_audio_name = Some("audio.wav".to_string());
                            }
                        }
                        Err(e) => warnings.push(format!(
                            "Audio decode failed for musicID {}: {e}",
                            song.music_id
                        )),
                    }
                } else {
                    warnings.push(format!(
                        "Audio cue not found for musicID {} (cueId={})",
                        song.music_id, song.cue_id
                    ));
                }
            }

            // 2. Jacket copy or DDS -> PNG conversion
            let mut jacket_bytes: Option<Vec<u8>> = None;
            let mut written_jacket_name: Option<String> = None;
            if let Some(ref jpath) = song.jacket_path {
                if let Ok(raw) = fs::read(jpath) {
                    if req.jacket_format.eq_ignore_ascii_case("png") {
                        match jacket_bytes_to_png(&raw, &song.jacket) {
                            Ok(png) => {
                                jacket_bytes = Some(png);
                                written_jacket_name = Some(target_jacket_name.clone());
                            }
                            Err(e) => {
                                warnings.push(format!(
                                    "DDS->PNG failed for {}: {e}; keeping original file",
                                    song.jacket
                                ));
                                target_jacket_name = song.jacket.clone();
                                for c in &mut charts {
                                    c.text = ugc::replace_ugc_header(&c.text, "JACKET", &target_jacket_name);
                                }
                                jacket_bytes = Some(raw);
                                written_jacket_name = Some(target_jacket_name.clone());
                            }
                        }
                    } else {
                        jacket_bytes = Some(raw);
                        written_jacket_name = Some(target_jacket_name.clone());
                    }
                }
            }

            // 3. Write files to music/<版本或分类>/music<id>/
            fs::create_dir_all(&target_dir).map_err(|e| format!("Cannot create song dir: {e}"))?;
            let mut zip_entries: Vec<(String, Vec<u8>)> = Vec::new();
            for c in &charts {
                let b = c.text.as_bytes().to_vec();
                fs::write(target_dir.join(&c.file_name), &b)
                    .map_err(|e| format!("Write {} failed: {e}", c.file_name))?;
                if req.export_zip {
                    zip_entries.push((format!("{song_folder}/{}", c.file_name), b));
                }
            }
            if let (Some(bytes), Some(ref name)) = (audio_bytes, &written_audio_name) {
                fs::write(target_dir.join(name), &bytes)
                    .map_err(|e| format!("Write {name} failed: {e}"))?;
                if req.export_zip {
                    zip_entries.push((format!("{song_folder}/{name}"), bytes));
                }
            }
            if let (Some(bytes), Some(ref name)) = (jacket_bytes, &written_jacket_name) {
                fs::write(target_dir.join(name), &bytes)
                    .map_err(|e| format!("Write {name} failed: {e}"))?;
                if req.export_zip {
                    zip_entries.push((format!("{song_folder}/{name}"), bytes));
                }
            }

            let mut zip_path_out: Option<String> = None;
            if let Some(ref zr) = zip_root {
                if written_audio_name.is_some() {
                    let zp = zr.join(group_folder).join(format!("{song_folder}.zip"));
                    write_zip(&zp, &zip_entries)?;
                    zip_path_out = Some(zp.display().to_string());
                } else {
                    warnings.push(format!(
                        "Skipped ZIP for musicID {} (audio file required by UgcLibrary)",
                        song.music_id
                    ));
                }
            }

            let mut diffs: Vec<i32> = charts.iter().map(|c| c.difficulty).collect();
            diffs.sort();

            let (category, chart_version) = generated_grouping(&charts, group_folder);
            Ok(ConvertedSongItem {
                music_id: song.music_id.clone(),
                normalized_music_id: normalize_music_id(&song.music_id),
                title: song.title.clone(),
                category: category.to_string(),
                chart_version: chart_version.to_string(),
                version_group: chart_version_group(chart_version).to_string(),
                group_folder: group_folder.to_string(),
                song_folder: song_folder.to_string(),
                relative_dir: relative_dir.to_string(),
                output_dir: target_dir.display().to_string(),
                zip_path: zip_path_out,
                difficulties: diffs,
                chart_count: charts.len(),
                audio_file: written_audio_name,
                jacket_file: written_jacket_name,
                verified: false,
                scanned_music_id: None,
                warnings,
            })
        })();

        if cancelled.load(Ordering::Relaxed) && matches!(&song_res, Err(e) if e == "Cancelled") {
            return None;
        }

        Some(SongWorkOutput {
            orig_idx,
            music_id: song.music_id.clone(),
            title: song.title.clone(),
            relative_dir: relative_dir.to_string(),
            result: song_res,
        })
    };

    let mut indexed_items: Vec<(usize, ConvertedSongItem)> = Vec::with_capacity(work_items.len());
    let (tx, rx) = mpsc::channel::<SongWorkOutput>();

    std::thread::scope(|scope| {
        let items_ref = &work_items;
        let convert_ref = &convert_one;
        scope.spawn(move || {
            let pool = rayon::ThreadPoolBuilder::new()
                .num_threads(worker_count)
                .build();
            match pool {
                Ok(pool) => {
                    pool.install(|| {
                        items_ref.par_iter().for_each_with(
                            tx,
                            |sender, (orig_idx, song, group_folder, song_folder, relative_dir)| {
                                if let Some(out) = convert_ref(
                                    *orig_idx,
                                    song,
                                    group_folder,
                                    song_folder,
                                    relative_dir,
                                ) {
                                    let _ = sender.send(out);
                                }
                            },
                        );
                    });
                }
                Err(_) => {
                    for (orig_idx, song, group_folder, song_folder, relative_dir) in items_ref {
                        if let Some(out) = convert_ref(
                            *orig_idx,
                            song,
                            group_folder,
                            song_folder,
                            relative_dir,
                        ) {
                            let _ = tx.send(out);
                        }
                    }
                }
            }
        });

        for out in rx {
            match out.result {
                Ok(item) => {
                    report.converted += 1;
                    for w in &item.warnings {
                        report.warnings.push(w.clone());
                    }
                    let audio_tag = item.audio_file.as_deref().unwrap_or("no-audio");
                    let jacket_tag = item.jacket_file.as_deref().unwrap_or("no-jacket");
                    on_log(ConvertLogEvent {
                        level: "ok".to_string(),
                        message: format!(
                            "[musicID={}] {} -> {} ({} charts, {}, {}) · Category={} · ChartVersion={}",
                            item.music_id,
                            item.title,
                            item.relative_dir,
                            item.chart_count,
                            audio_tag,
                            jacket_tag,
                            item.category,
                            item.version_group
                        ),
                    });
                    indexed_items.push((out.orig_idx, item));
                }
                Err(err) => {
                    report.failed += 1;
                    let msg = format!("[musicID={}] {} failed: {err}", out.music_id, out.title);
                    report.errors.push(msg.clone());
                    on_log(ConvertLogEvent {
                        level: "error".to_string(),
                        message: msg,
                    });
                }
            }

            let processed = report.converted + report.failed + report.skipped;
            on_progress(ConvertProgressEvent {
                index: processed,
                total: songs.len(),
                converted: report.converted,
                failed: report.failed,
                skipped: report.skipped,
                verified: None,
                done: false,
                current_music_id: Some(out.music_id),
                current_title: Some(out.title),
                current_relative_dir: Some(out.relative_dir),
            });
        }
    });

    indexed_items.sort_by_key(|(idx, _)| *idx);
    report.items = indexed_items.into_iter().map(|(_, item)| item).collect();

    if cancelled.load(Ordering::Relaxed) {
        report.cancelled = true;
        on_log(ConvertLogEvent {
            level: "warn".to_string(),
            message: "Conversion cancelled by user.".to_string(),
        });
    }

    // Post-conversion OriginalMusicScan musicID parity verification
    if req.verify && !report.items.is_empty() {
        on_log(ConvertLogEvent {
            level: "info".to_string(),
            message: format!(
                "Verifying musicID, Category and ChartVersion via OriginalMusicScan on {}...",
                music_root.display()
            ),
        });
        let scanned = scan_ugc_music_root(&music_root);
        let by_id: HashMap<String, _> = scanned.into_iter().map(|f| (f.id.clone(), f)).collect();
        for item in &mut report.items {
            if let Some(folder) = by_id.get(&item.music_id) {
                let mut diffs: Vec<i32> = folder.charts.keys().copied().collect();
                diffs.sort();
                item.scanned_music_id = Some(folder.id.clone());
                let category = resolve_category(&folder.genre, folder.has_authored_genre, &folder.chart_version, &folder.folder_genre);
                if folder.id == item.music_id
                    && normalize_music_id(&folder.id) == item.normalized_music_id
                    && diffs == item.difficulties
                    && folder.dir == format!("{}/{}", item.group_folder, item.song_folder)
                    && category == item.category
                    && folder.chart_version == item.chart_version
                    && chart_version_group(&folder.chart_version) == item.version_group
                {
                    item.verified = true;
                    report.verified += 1;
                } else {
                    let msg = format!(
                        "Verification mismatch for musicID '{}': scanned='{}', diffs={diffs:?} vs {:?}, folder='{}', Category='{category}' (expected '{}'), ChartVersion='{}' (expected '{}')",
                        item.music_id, folder.id, item.difficulties, folder.dir, item.category, folder.chart_version, item.chart_version
                    );
                    report.errors.push(msg.clone());
                    on_log(ConvertLogEvent {
                        level: "error".to_string(),
                        message: msg,
                    });
                }
            } else {
                let msg = format!(
                    "Verification failed: musicID '{}' not found in {}",
                    item.music_id,
                    music_root.display()
                );
                report.errors.push(msg.clone());
                on_log(ConvertLogEvent {
                    level: "error".to_string(),
                    message: msg,
                });
            }
        }
        on_log(ConvertLogEvent {
            level: if report.verified == report.items.len() {
                "ok".to_string()
            } else {
                "error".to_string()
            },
            message: format!(
                "musicID, Category and ChartVersion verification: {}/{} songs matched exactly.",
                report.verified,
                report.items.len()
            ),
        });
    }

    report.elapsed_ms = start.elapsed().as_millis();
    on_progress(ConvertProgressEvent {
        index: songs.len(),
        total: songs.len(),
        converted: report.converted,
        failed: report.failed,
        skipped: report.skipped,
        verified: Some(report.verified),
        done: true,
        current_music_id: None,
        current_title: None,
        current_relative_dir: None,
    });

    Ok(report)
}
