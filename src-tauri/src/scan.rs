// HITOMIRI UGC header scanning and song grouping.

use std::collections::HashMap;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Default)]
pub struct UgcHeader {
    pub id: String,
    pub genre: String,
    pub chart_version: String,
    pub jacket: String,
    pub wave: String,
    pub difficulty: i32,
    pub title: String,
    pub level: String,
    pub preview: [f64; 2],
}

#[derive(Debug, Clone)]
pub struct ScannedMusicFolder {
    pub id: String,
    pub normalized_id: String,
    pub genre: String,
    pub chart_version: String,
    pub dir: String,
    pub folder_genre: String,
    pub has_authored_genre: bool,
    pub jacket: String,
    pub wave: String,
    pub charts: HashMap<i32, UgcHeader>,
}

pub fn normalize_music_id(value: &str) -> String {
    let id = value.trim();
    if let Some(pos) = id.rfind(':') {
        let tail = &id[pos + 1..];
        if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) {
            return tail.to_string();
        }
    }
    id.to_string()
}

fn js_space(c: char) -> bool {
    c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{0085}')
}

pub fn js_trim(value: &str) -> &str {
    value.trim_matches(js_space)
}

pub fn resolve_category<'a>(
    genre: &'a str,
    has_authored_genre: bool,
    chart_version: &str,
    folder: &'a str,
) -> &'a str {
    if (has_authored_genre && !chart_version.is_empty()) || folder.is_empty() {
        genre
    } else {
        folder
    }
}

pub fn chart_version_group(version: &str) -> &str {
    match js_trim(version) {
        "" => "HITOMIRI",
        version => version,
    }
}

pub fn group_headers<'a>(
    mut header: impl FnMut(i32) -> Option<&'a UgcHeader>,
    folder_genre: &'a str,
) -> (&'a str, bool, &'a str) {
    let (mut genre, mut has_authored_genre, mut chart_version) = (folder_genre, false, "");
    for diff in 0..6 {
        if let Some(z) = header(diff) {
            if !js_trim(&z.genre).is_empty() {
                genre = js_trim(&z.genre);
                has_authored_genre = true;
            }
            if !js_trim(&z.chart_version).is_empty() {
                chart_version = js_trim(&z.chart_version);
            }
        }
    }
    (genre, has_authored_genre, chart_version)
}

pub fn read_ugc_header(text: &str) -> UgcHeader {
    let mut z = UgcHeader {
        level: "1".to_string(),
        ..Default::default()
    };
    for raw in text.replace("\r\n", "\n").split('\n') {
        let n = raw.trim_end_matches(js_space);
        if !n.starts_with('@') {
            continue;
        }
        let parts: Vec<&str> = n[1..].split('\t').collect();
        if parts[0] == "ENDHEAD" {
            break;
        }
        if parts.len() < 2 {
            continue;
        }
        match parts[0] {
            "GENRE" => z.genre = parts[1].to_string(),
            "CHARTVER" => z.chart_version = parts[1].to_string(),
            "DIFF" => z.difficulty = parts[1].trim().parse::<i32>().unwrap_or(0),
            "WEATTR" => z.difficulty = 4,
            "TITLE" => z.title = parts[1].to_string(),
            "LEVEL" => {
                if parts[1]
                    .trim_start()
                    .trim_start_matches('+')
                    .split(|c: char| !c.is_ascii_digit())
                    .next()
                    .and_then(|s| s.parse::<i32>().ok())
                    .is_some_and(|level| level > 0)
                {
                    z.level = parts[1].to_string();
                }
            }
            "BGMPRV" if parts.len() >= 3 => {
                z.preview = [
                    parts[1].parse::<f64>().unwrap_or(0.0),
                    parts[2].parse::<f64>().unwrap_or(0.0),
                ];
            }
            "SONGID" => z.id = parts[1].to_string(),
            "BGM" => z.wave = parts[1].to_string(),
            "JACKET" => z.jacket = parts[1].to_string(),
            _ => {}
        }
    }
    z
}

pub fn scan_ugc_music_root(music_root: &Path) -> Vec<ScannedMusicFolder> {
    if !music_root.is_dir() {
        return Vec::new();
    }
    let mut candidates = Vec::<(String, String)>::new();
    let Ok(cats) = fs::read_dir(music_root) else {
        return Vec::new();
    };
    let mut cat_names: Vec<String> = cats
        .flatten()
        .filter(|e| e.file_type().map_or(false, |t| t.is_dir()))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    cat_names.sort();

    for cat in cat_names {
        let cat_path = music_root.join(&cat);
        if cat_path.join(".umgrignore").is_file() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&cat_path) else {
            continue;
        };
        let mut dirs: Vec<String> = entries
            .flatten()
            .filter(|e| e.file_type().map_or(false, |t| t.is_dir()))
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        dirs.sort();
        for dir in dirs {
            candidates.push((cat.clone(), dir));
        }
    }

    let mut by_id = HashMap::<String, ScannedMusicFolder>::new();
    let mut keys = Vec::<String>::new();

    for (cat, dir) in candidates {
        let rel = format!("{cat}/{dir}");
        let abs = music_root.join(&cat).join(&dir);
        let Ok(files) = fs::read_dir(&abs) else {
            continue;
        };
        for entry in files.flatten() {
            if !entry.file_type().map_or(false, |t| t.is_file()) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".ugc") || name.find(".ugc") != Some(name.len() - 4) {
                continue;
            }
            let Ok(text) = fs::read_to_string(entry.path()) else {
                continue;
            };
            let header = read_ugc_header(&text);
            if !by_id.contains_key(&header.id) {
                keys.push(header.id.clone());
                by_id.insert(
                    header.id.clone(),
                    ScannedMusicFolder {
                        normalized_id: normalize_music_id(&header.id),
                        id: header.id.clone(),
                        genre: String::new(),
                        dir: String::new(),
                        folder_genre: String::new(),
                        chart_version: String::new(),
                        has_authored_genre: false,
                        jacket: String::new(),
                        wave: String::new(),
                        charts: HashMap::new(),
                    },
                );
            }
            let folder = by_id.get_mut(&header.id).unwrap();
            if folder.dir.is_empty() || folder.dir == rel {
                folder.charts.insert(header.difficulty, header);
                folder.dir = rel.clone();
                folder.folder_genre = cat.clone();
            }
        }
    }

    let mut result = Vec::with_capacity(keys.len());
    for id in keys {
        if let Some(mut folder) = by_id.remove(&id) {
            let (genre, authored, version) =
                group_headers(|diff| folder.charts.get(&diff), &folder.folder_genre);
            folder.genre = genre.to_string();
            folder.has_authored_genre = authored;
            folder.chart_version = version.to_string();
            for diff in 0..6 {
                if let Some(z) = folder.charts.get(&diff) {
                    if !z.jacket.is_empty() {
                        folder.jacket = z.jacket.clone();
                    }
                    if !z.wave.is_empty() {
                        folder.wave = z.wave.clone();
                    }
                }
            }
            result.push(folder);
        }
    }
    result.sort_by(|a, b| a.id.cmp(&b.id));
    result
}
