// Exact Rust port of Hitomiri.Core.OptionMusicBackend discovery & metadata resolution.

use crate::media::read_acb_preview_range;
use crate::ugc::{map_difficulty, star_level};
use quick_xml::events::Event as XmlEvent;
use quick_xml::Reader;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct OptionAudioSource {
    pub acb: PathBuf,
    pub awb: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct OptionChartEntry {
    pub file_name: String,
    pub ugc_file_name: String,
    pub path: PathBuf,
    pub is_raw_ugc: bool,
    pub official_difficulty: u8,
    pub difficulty: u8,
    pub level: String,
    pub display_level: String,
    pub constant: f64,
    pub designer: String,
    pub default_bpm: f64,
}

#[derive(Debug, Clone)]
pub struct OptionSongEntry {
    pub key: String,
    pub pack: String,
    pub directory: PathBuf,
    pub data_name: String,
    pub id: i32,
    pub music_id: String,
    pub title: String,
    pub sort: String,
    pub artist: String,
    pub genre: String,
    pub jacket: String,
    pub jacket_path: Option<PathBuf>,
    pub release_date: String,
    pub release_tag_id: i32,
    pub release_fallback: String,
    pub release_tag: String,
    pub star_difficulty: u8,
    pub world_end_attribute: String,
    pub cue_id: i32,
    pub cue_name: String,
    pub audio: Option<OptionAudioSource>,
    pub preview_start: f64,
    pub preview_stop: f64,
    pub shadowed_by: Option<String>,
    pub charts: Vec<OptionChartEntry>,
}

#[derive(Debug, Clone)]
pub struct OptionCatalog {
    pub songs: Vec<OptionSongEntry>,
    pub packs: Vec<String>,
    pub versions: Vec<String>,
    pub genres: Vec<String>,
    pub release_tag_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiChartSummary {
    pub file_name: String,
    pub ugc_file_name: String,
    pub difficulty: u8,
    pub official_difficulty: u8,
    pub level: String,
    pub constant: f64,
    pub designer: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSongSummary {
    pub key: String,
    pub pack: String,
    pub data_name: String,
    pub id: i32,
    pub music_id: String,
    pub title: String,
    pub sort: String,
    pub artist: String,
    pub genre: String,
    pub version: String,
    pub release_tag_id: i32,
    pub release_date: String,
    pub preview_start: f64,
    pub preview_stop: f64,
    pub has_audio: bool,
    pub has_jacket: bool,
    pub jacket_name: String,
    pub shadowed_by: Option<String>,
    pub charts: Vec<UiChartSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiScanResult {
    pub total_songs: usize,
    pub unique_music_ids: usize,
    pub audio_ready_count: usize,
    pub packs: Vec<String>,
    pub versions: Vec<String>,
    pub genres: Vec<String>,
    pub release_tag_count: usize,
    pub songs: Vec<UiSongSummary>,
}

impl OptionCatalog {
    pub fn to_ui(&self) -> UiScanResult {
        let unique: HashSet<&str> = self.songs.iter().map(|s| s.music_id.as_str()).collect();
        let audio_ready = self.songs.iter().filter(|s| s.audio.is_some()).count();
        UiScanResult {
            total_songs: self.songs.len(),
            unique_music_ids: unique.len(),
            audio_ready_count: audio_ready,
            packs: self.packs.clone(),
            versions: self.versions.clone(),
            genres: self.genres.clone(),
            release_tag_count: self.release_tag_count,
            songs: self
                .songs
                .iter()
                .map(|s| UiSongSummary {
                    key: s.key.clone(),
                    pack: s.pack.clone(),
                    data_name: s.data_name.clone(),
                    id: s.id,
                    music_id: s.music_id.clone(),
                    title: s.title.clone(),
                    sort: s.sort.clone(),
                    artist: s.artist.clone(),
                    genre: if s.genre.is_empty() { "UNKNOWN".to_string() } else { s.genre.clone() },
                    version: if !s.release_tag.is_empty() {
                        s.release_tag.clone()
                    } else if !s.release_fallback.is_empty() {
                        s.release_fallback.clone()
                    } else {
                        "UNKNOWN".to_string()
                    },
                    release_tag_id: s.release_tag_id,
                    release_date: s.release_date.clone(),
                    preview_start: s.preview_start,
                    preview_stop: s.preview_stop,
                    has_audio: s.audio.is_some(),
                    has_jacket: s.jacket_path.is_some(),
                    jacket_name: s.jacket.clone(),
                    shadowed_by: s.shadowed_by.clone(),
                    charts: s
                        .charts
                        .iter()
                        .map(|c| UiChartSummary {
                            file_name: c.file_name.clone(),
                            ugc_file_name: c.ugc_file_name.clone(),
                            difficulty: c.difficulty,
                            official_difficulty: c.official_difficulty,
                            level: if c.display_level.is_empty() {
                                c.level.clone()
                            } else {
                                c.display_level.clone()
                            },
                            constant: c.constant,
                            designer: c.designer.clone(),
                        })
                        .collect(),
                })
                .collect(),
        }
    }
}

fn is_safe_relative(value: &str) -> bool {
    if value.is_empty() || value.starts_with('/') || value.starts_with('\\') || value.contains(':') {
        return false;
    }
    !value.replace('\\', "/").split('/').any(|p| p == "..")
}

fn list_subdirs(dir: &Path) -> Vec<PathBuf> {
    if !dir.is_dir() {
        return Vec::new();
    }
    let mut out: Vec<PathBuf> = fs::read_dir(dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().map_or(false, |t| t.is_dir()))
        .map(|e| e.path())
        .collect();
    out.sort();
    out
}

fn format_level(value: i32, fraction: i32) -> String {
    if fraction >= 50 {
        format!("{value}+")
    } else {
        value.to_string()
    }
}

fn change_ext(name: &str, ext: &str) -> String {
    let slash = name.rfind(['/', '\\']).map(|i| i as isize).unwrap_or(-1);
    let dot = name.rfind('.').map(|i| i as isize).unwrap_or(-1);
    if dot > slash {
        format!("{}{ext}", &name[..dot as usize])
    } else {
        format!("{name}{ext}")
    }
}

#[derive(Default)]
struct RawFumen {
    enable: bool,
    type_id: u8,
    file_path: String,
    level: i32,
    level_decimal: i32,
    designer: String,
    default_bpm: f64,
}

pub fn parse_music_xml(pack_name: &str, song_dir: &Path) -> Result<OptionSongEntry, String> {
    let xml_path = song_dir.join("Music.xml");
    let raw = fs::read_to_string(&xml_path).map_err(|e| format!("Cannot read Music.xml: {e}"))?;
    let content = raw.trim_start_matches('\u{FEFF}');
    let mut reader = Reader::from_str(content);
    let mut stack: Vec<String> = Vec::new();
    let mut data_name = String::new();
    let mut id_opt: Option<i32> = None;
    let mut title = String::new();
    let mut sort = String::new();
    let mut artist = String::new();
    let mut genre = String::new();
    let mut jacket = String::new();
    let mut release_date = String::new();
    let mut release_tag_id: i32 = -1;
    let mut release_fallback = String::new();
    let mut star_difficulty: u8 = 0;
    let mut world_end_attribute = String::new();
    let mut cue_id: i32 = -1;
    let mut cue_name = String::new();
    let mut fumens: Vec<RawFumen> = Vec::new();
    let mut current_fumen: Option<RawFumen> = None;

    let mut text_buf = String::new();

    loop {
        match reader.read_event() {
            Ok(XmlEvent::Start(e)) => {
                let name = e.name().into_inner().to_string();
                text_buf.clear();
                if name == "MusicFumenData" {
                    current_fumen = Some(RawFumen {
                        type_id: 3,
                        ..Default::default()
                    });
                }
                stack.push(name);
            }
            Ok(XmlEvent::Text(e)) => {
                text_buf.push_str(e.as_ref());
            }
            Ok(XmlEvent::CData(e)) => {
                text_buf.push_str(e.as_ref());
            }
            Ok(XmlEvent::GeneralRef(e)) => {
                append_xml_ref(&mut text_buf, &e);
            }
            Ok(XmlEvent::End(e)) => {
                let name = e.name().into_inner();
                let val = text_buf.trim();
                if !val.is_empty() {
                    let path_len = stack.len();
                    let cur = stack.last().map(|s| s.as_str()).unwrap_or("");
                    let parent = if path_len >= 2 { stack[path_len - 2].as_str() } else { "" };

                    if let Some(ref mut f) = current_fumen {
                        match (parent, cur) {
                            ("MusicFumenData", "enable") => f.enable = val.eq_ignore_ascii_case("true"),
                            ("type", "id") => f.type_id = val.parse::<u8>().unwrap_or(3),
                            ("file", "path") => f.file_path = val.to_string(),
                            ("MusicFumenData", "level") => f.level = val.parse::<i32>().unwrap_or(0),
                            ("MusicFumenData", "levelDecimal") => {
                                f.level_decimal = val.parse::<i32>().unwrap_or(0)
                            }
                            ("MusicFumenData", "notesDesigner") => f.designer = val.to_string(),
                            ("MusicFumenData", "defaultBpm") => f.default_bpm = val.parse::<f64>().unwrap_or(0.0),
                            _ => {}
                        }
                    } else {
                        match (parent, cur) {
                            ("MusicData", "dataName") => data_name = val.to_string(),
                            ("name", "id") if stack.iter().all(|t| t != "genreNames") => {
                                id_opt = val.parse::<i32>().ok();
                            }
                            ("name", "str") if stack.iter().all(|t| t != "genreNames") => {
                                title = val.to_string();
                            }
                            ("MusicData", "sortName") => sort = val.to_string(),
                            ("artistName", "str") => artist = val.to_string(),
                            ("jaketFile", "path") => jacket = val.to_string(),
                            ("MusicData", "releaseDate") => release_date = val.to_string(),
                            ("releaseTagName", "id") => release_tag_id = val.parse::<i32>().unwrap_or(-1),
                            ("releaseTagName", "str") => release_fallback = val.to_string(),
                            ("MusicData", "starDifType") => star_difficulty = val.parse::<u8>().unwrap_or(0),
                            ("worldsEndTagName", "str") => world_end_attribute = val.to_string(),
                            ("cueFileName", "id") => cue_id = val.parse::<i32>().unwrap_or(-1),
                            ("cueFileName", "str") => cue_name = val.to_string(),
                            (_, "str") if genre.is_empty() && stack.iter().any(|t| t == "genreNames") => {
                                genre = val.to_string();
                            }
                            _ => {}
                        }
                    }
                }
                text_buf.clear();
                if name == "MusicFumenData" {
                    if let Some(f) = current_fumen.take() {
                        fumens.push(f);
                    }
                }
                stack.pop();
            }
            Ok(XmlEvent::Eof) => break,
            Err(e) => return Err(format!("XML parse error in {}: {e}", xml_path.display())),
            _ => {}
        }
    }

    let id = id_opt.ok_or_else(|| format!("Music.xml missing numeric name.id: {}", xml_path.display()))?;
    if data_name.is_empty() {
        data_name = song_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("song")
            .to_string();
    }
    if sort.is_empty() {
        sort = title.clone();
    }

    let mut charts = Vec::new();
    let mut seen_generated = HashSet::<String>::new();
    for f in fumens {
        if !f.enable || !is_safe_relative(&f.file_path) {
            continue;
        }
        let full = song_dir.join(&f.file_path);
        if !full.is_file() {
            continue;
        }
        let is_raw_ugc = f.file_path.to_ascii_lowercase().ends_with(".ugc");
        let ugc_name = change_ext(&f.file_path, ".ugc");
        if !is_raw_ugc && !seen_generated.insert(ugc_name.clone()) {
            continue;
        }
        let mapped_diff = map_difficulty(f.type_id);
        let display_level = if f.type_id == 5 {
            star_level(star_difficulty).to_string()
        } else {
            format_level(f.level, f.level_decimal)
        };
        charts.push(OptionChartEntry {
            file_name: f.file_path,
            ugc_file_name: ugc_name,
            path: full,
            is_raw_ugc,
            official_difficulty: f.type_id,
            difficulty: mapped_diff,
            level: if f.type_id == 5 {
                f.level.to_string()
            } else {
                format_level(f.level, f.level_decimal)
            },
            display_level,
            constant: if f.type_id == 5 {
                0.0
            } else {
                f.level as f64 + f.level_decimal as f64 / 100.0
            },
            designer: f.designer,
            default_bpm: f.default_bpm,
        });
    }

    let jacket_path = if is_safe_relative(&jacket) && song_dir.join(&jacket).is_file() {
        Some(song_dir.join(&jacket))
    } else {
        None
    };

    Ok(OptionSongEntry {
        key: format!("{pack_name}/{data_name}"),
        pack: pack_name.to_string(),
        directory: song_dir.to_path_buf(),
        data_name,
        id,
        music_id: id.to_string(),
        title,
        sort,
        artist,
        genre,
        jacket,
        jacket_path,
        release_date,
        release_tag_id,
        release_fallback,
        release_tag: String::new(),
        star_difficulty,
        world_end_attribute,
        cue_id,
        cue_name,
        audio: None,
        preview_start: 0.0,
        preview_stop: 0.0,
        shadowed_by: None,
        charts,
    })
}

fn append_xml_ref(buf: &mut String, reference: &quick_xml::events::BytesRef<'_>) {
    if let Ok(Some(ch)) = reference.resolve_char_ref() {
        buf.push(ch);
        return;
    }
    let name: &str = reference.as_ref();
    match name {
        "amp" => buf.push('&'),
        "lt" => buf.push('<'),
        "gt" => buf.push('>'),
        "quot" => buf.push('"'),
        "apos" => buf.push('\''),
        other => {
            buf.push('&');
            buf.push_str(other);
            buf.push(';');
        }
    }
}

fn parse_release_tag_xml(xml_path: &Path) -> Option<(i32, String)> {
    let raw = fs::read_to_string(xml_path).ok()?;
    let mut reader = Reader::from_str(raw.trim_start_matches('\u{FEFF}'));
    let mut stack: Vec<String> = Vec::new();
    let mut text_buf = String::new();
    let mut id_opt: Option<i32> = None;
    let mut title = String::new();
    loop {
        match reader.read_event() {
            Ok(XmlEvent::Start(e)) => {
                text_buf.clear();
                stack.push(e.name().into_inner().to_string());
            }
            Ok(XmlEvent::Text(e)) => text_buf.push_str(e.as_ref()),
            Ok(XmlEvent::CData(e)) => text_buf.push_str(e.as_ref()),
            Ok(XmlEvent::GeneralRef(e)) => append_xml_ref(&mut text_buf, &e),
            Ok(XmlEvent::End(_)) => {
                let val = text_buf.trim();
                if !val.is_empty() {
                    let cur = stack.last().map(|s| s.as_str()).unwrap_or("");
                    let parent = if stack.len() >= 2 { stack[stack.len() - 2].as_str() } else { "" };
                    if parent == "name" && cur == "id" {
                        id_opt = val.parse::<i32>().ok();
                    } else if cur == "titleName" {
                        title = val.to_string();
                    }
                }
                text_buf.clear();
                stack.pop();
            }
            Ok(XmlEvent::Eof) => break,
            Err(_) => return None,
            _ => {}
        }
    }
    let id = id_opt?;
    if title.is_empty() { None } else { Some((id, title)) }
}

fn find_audio_in_pack(pack_root: &Path, cue_id: i32, cue_name: &str) -> Option<OptionAudioSource> {
    if cue_id < 0 {
        return None;
    }
    let cue_root = pack_root.join("cueFile");
    if !cue_root.is_dir() {
        return None;
    }
    let suffix = format!("{cue_id:06}");
    let expected = cue_root.join(format!("cueFile{suffix}"));
    let dir = if expected.is_dir() {
        expected
    } else {
        list_subdirs(&cue_root)
            .into_iter()
            .find(|p| p.file_name().and_then(|n| n.to_str()).map_or(false, |s| s.ends_with(&suffix)))?
    };

    let mut acb = if !cue_name.is_empty() {
        let p = dir.join(format!("{cue_name}.acb"));
        if p.is_file() { Some(p) } else { None }
    } else {
        None
    };
    if acb.is_none() {
        let mut cands: Vec<PathBuf> = fs::read_dir(&dir)
            .ok()?
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.is_file()
                    && p.extension()
                        .and_then(|e| e.to_str())
                        .map_or(false, |e| e.eq_ignore_ascii_case("acb"))
            })
            .collect();
        cands.sort();
        acb = cands.into_iter().next();
    }
    let acb_path = acb?;
    let awb_candidate = acb_path.with_extension("awb");
    Some(OptionAudioSource {
        acb: acb_path,
        awb: if awb_candidate.is_file() { Some(awb_candidate) } else { None },
    })
}

fn looks_like_option_root(dir: &Path) -> bool {
    list_subdirs(dir)
        .into_iter()
        .any(|sub| sub.join("music").is_dir() || sub.join("cueFile").is_dir() || sub.join("releaseTag").is_dir())
}

struct PackDesc {
    name: String,
    root: Option<PathBuf>,
    direct_song_dir: Option<PathBuf>,
    cue_only: bool,
}

pub fn scan_option_catalog(
    input_paths: &[String],
    extra_cue_paths: &[String],
) -> Result<OptionCatalog, String> {
    let mut root_groups: Vec<Vec<PackDesc>> = Vec::new();
    let mut restricted: HashSet<String> = HashSet::new();
    let mut has_restriction = false;

    for raw in input_paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let full = PathBuf::from(trimmed);
        if !full.is_dir() {
            return Err(format!("Option directory not found: {}", full.display()));
        }
        if full.join("Music.xml").is_file() {
            has_restriction = true;
            let song_name = full.file_name().unwrap_or_default().to_string_lossy().into_owned();
            let music_parent = full.parent();
            let pack_parent = music_parent.and_then(|p| p.parent());
            let opt_root = pack_parent.and_then(|p| p.parent());
            if let (Some(mp), Some(pp)) = (music_parent, pack_parent) {
                if mp.file_name().and_then(|n| n.to_str()).map_or(false, |n| n.eq_ignore_ascii_case("music")) {
                    let pack_name = pp.file_name().unwrap_or_default().to_string_lossy().into_owned();
                    restricted.insert(format!("{pack_name}/{song_name}"));
                    if let Some(or) = opt_root.filter(|p| looks_like_option_root(p)) {
                        root_groups.push(
                            list_subdirs(or)
                                .into_iter()
                                .map(|p| PackDesc {
                                    name: p.file_name().unwrap_or_default().to_string_lossy().into_owned(),
                                    root: Some(p),
                                    direct_song_dir: None,
                                    cue_only: false,
                                })
                                .collect(),
                        );
                    } else {
                        root_groups.push(vec![PackDesc {
                            name: pack_name,
                            root: Some(pp.to_path_buf()),
                            direct_song_dir: None,
                            cue_only: false,
                        }]);
                    }
                    continue;
                }
            }
            restricted.insert(format!("OPTION/{song_name}"));
            root_groups.push(vec![PackDesc {
                name: "OPTION".to_string(),
                root: None,
                direct_song_dir: Some(full),
                cue_only: false,
            }]);
        } else if full.join("music").is_dir() {
            root_groups.push(vec![PackDesc {
                name: full.file_name().unwrap_or_default().to_string_lossy().into_owned(),
                root: Some(full),
                direct_song_dir: None,
                cue_only: false,
            }]);
        } else {
            root_groups.push(
                list_subdirs(&full)
                    .into_iter()
                    .map(|p| PackDesc {
                        name: p.file_name().unwrap_or_default().to_string_lossy().into_owned(),
                        root: Some(p),
                        direct_song_dir: None,
                        cue_only: false,
                    })
                    .collect(),
            );
        }
    }

    for raw in extra_cue_paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let full = PathBuf::from(trimmed);
        if !full.is_dir() {
            return Err(format!("Extra cue/releaseTag directory not found: {}", full.display()));
        }
        if full.join("cueFile").is_dir() || full.join("releaseTag").is_dir() {
            root_groups.push(vec![PackDesc {
                name: full.file_name().unwrap_or_default().to_string_lossy().into_owned(),
                root: Some(full),
                direct_song_dir: None,
                cue_only: true,
            }]);
        } else {
            root_groups.push(
                list_subdirs(&full)
                    .into_iter()
                    .map(|p| PackDesc {
                        name: p.file_name().unwrap_or_default().to_string_lossy().into_owned(),
                        root: Some(p),
                        direct_song_dir: None,
                        cue_only: true,
                    })
                    .collect(),
            );
        }
    }

    let all_pack_roots: Vec<PathBuf> = root_groups
        .iter()
        .flatten()
        .filter_map(|p| p.root.clone())
        .collect();

    let mut seen_packs = HashSet::<String>::new();
    let mut packs: Vec<(String, Option<PathBuf>, Vec<OptionSongEntry>)> = Vec::new();

    for group in &root_groups {
        let mut group_packs: Vec<(String, Option<PathBuf>, Vec<OptionSongEntry>)> = Vec::new();
        for desc in group {
            if desc.cue_only {
                continue;
            }
            let song_dirs = if let Some(ref d) = desc.direct_song_dir {
                vec![d.clone()]
            } else if let Some(ref r) = desc.root {
                list_subdirs(&r.join("music"))
            } else {
                Vec::new()
            };
            let mut songs = Vec::new();
            for dir in song_dirs {
                if !dir.join("Music.xml").is_file() {
                    continue;
                }
                if has_restriction {
                    let sname = dir.file_name().unwrap_or_default().to_string_lossy();
                    if !restricted.contains(&format!("{}/{sname}", desc.name)) {
                        continue;
                    }
                }
                if let Ok(mut song) = parse_music_xml(&desc.name, &dir) {
                    if song.charts.is_empty() {
                        continue;
                    }
                    if let Some(ref r) = desc.root {
                        song.audio = find_audio_in_pack(r, song.cue_id, &song.cue_name);
                    }
                    songs.push(song);
                }
            }
            if !songs.is_empty() {
                group_packs.push((desc.name.clone(), desc.root.clone(), songs));
            }
        }

        // Same-root cue resolution before merging packs.
        for (_, pack_root, songs) in &mut group_packs {
            for song in songs {
                if song.audio.is_none() && song.cue_id >= 0 {
                    for cand in group {
                        let Some(ref cand_root) = cand.root else { continue };
                        if pack_root.as_ref() == Some(cand_root) {
                            continue;
                        }
                        song.audio = find_audio_in_pack(cand_root, song.cue_id, &song.cue_name);
                        if song.audio.is_some() {
                            break;
                        }
                    }
                }
            }
        }

        for p in group_packs {
            if seen_packs.insert(p.0.clone()) {
                packs.push(p);
            }
        }
    }

    // Collect ReleaseTag.xml version titles across all roots.
    let mut release_titles = HashMap::<i32, String>::new();
    for pack_root in &all_pack_roots {
        for tag_dir in list_subdirs(&pack_root.join("releaseTag")) {
            let xml_path = tag_dir.join("ReleaseTag.xml");
            if xml_path.is_file() {
                if let Some((id, title)) = parse_release_tag_xml(&xml_path) {
                    release_titles.entry(id).or_insert(title);
                }
            }
        }
    }

    let mut preview_cache = HashMap::<PathBuf, (f64, f64)>::new();
    let mut seen_music_ids = HashMap::<String, String>::new();
    let mut songs_out = Vec::new();
    let mut pack_names = Vec::new();

    for (pack_name, pack_root, songs) in packs {
        pack_names.push(pack_name);
        for mut song in songs {
            song.release_tag = release_titles
                .get(&song.release_tag_id)
                .map(|title| title.trim())
                .filter(|title| !title.is_empty())
                .unwrap_or_else(|| song.release_fallback.trim())
                .to_string();
            if song.audio.is_none() && song.cue_id >= 0 {
                for cand_root in &all_pack_roots {
                    if pack_root.as_ref() == Some(cand_root) {
                        continue;
                    }
                    song.audio = find_audio_in_pack(cand_root, song.cue_id, &song.cue_name);
                    if song.audio.is_some() {
                        break;
                    }
                }
            }
            if let Some(ref audio) = song.audio {
                let range = *preview_cache
                    .entry(audio.acb.clone())
                    .or_insert_with(|| read_acb_preview_range(&audio.acb));
                song.preview_start = range.0;
                song.preview_stop = range.1;
            }
            if let Some(owner) = seen_music_ids.get(&song.music_id) {
                song.shadowed_by = Some(owner.clone());
            } else {
                seen_music_ids.insert(song.music_id.clone(), song.key.clone());
            }
            songs_out.push(song);
        }
    }

    let mut ver_map = BTreeMap::<(i32, String), ()>::new();
    let mut genre_set = BTreeSet::<String>::new();
    for s in &songs_out {
        let ver = if !s.release_tag.is_empty() {
            s.release_tag.clone()
        } else if !s.release_fallback.is_empty() {
            s.release_fallback.clone()
        } else {
            "UNKNOWN".to_string()
        };
        ver_map.insert((s.release_tag_id, ver), ());
        genre_set.insert(if s.genre.is_empty() { "UNKNOWN".to_string() } else { s.genre.clone() });
    }
    let mut versions = Vec::new();
    let mut seen_ver = HashSet::new();
    for (_, v) in ver_map.keys() {
        if seen_ver.insert(v.clone()) {
            versions.push(v.clone());
        }
    }

    Ok(OptionCatalog {
        songs: songs_out,
        packs: pack_names,
        versions,
        genres: genre_set.into_iter().collect(),
        release_tag_count: release_titles.len(),
    })
}
