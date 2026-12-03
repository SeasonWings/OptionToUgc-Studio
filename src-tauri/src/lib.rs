pub mod c2s;
pub mod catalog;
pub mod converter;
pub mod media;
pub mod scan;
pub mod ugc;

use base64::Engine;
use catalog::{OptionCatalog, OptionSongEntry, UiScanResult};
use converter::{
    compute_group_folder, compute_song_folder, convert_songs, generate_song_charts, generated_grouping, genre_policy_of,
    resolve_music_root, ConvertRequest, UgcPreviewChart, UgcPreviewResponse,
};
use media::{
    decode_acb_to_wav, jacket_bytes_to_png, resolve_criware_key, run_batch_media_convert,
    BatchMediaRequest,
};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

struct AppState {
    catalog: Mutex<Option<OptionCatalog>>,
    song_index: Mutex<HashMap<String, OptionSongEntry>>,
    jacket_cache: Mutex<HashMap<String, String>>,
    cancel_flag: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            catalog: Mutex::new(None),
            song_index: Mutex::new(HashMap::new()),
            jacket_cache: Mutex::new(HashMap::new()),
            cancel_flag: Arc::new(AtomicBool::new(false)),
            running: Arc::new(AtomicBool::new(false)),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnvResponse {
    runtime: &'static str,
    platform: &'static str,
    suggested_option_dir: String,
    suggested_output_dir: String,
    criware_modes: Vec<&'static str>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MediaProgressEvent {
    index: usize,
    total: usize,
    current_file: String,
}

fn find_suggested_paths() -> (String, String) {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..5 {
            if let Some(p) = cur {
                candidates.push(p.join("option"));
                if let Some(parent) = p.parent() {
                    candidates.push(parent.join("option"));
                }
                cur = p.parent();
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("option"));
        if let Some(p) = cwd.parent() {
            candidates.push(p.join("option"));
        }
    }
    let opt_dir = candidates
        .into_iter()
        .find(|p| p.is_dir())
        .map(|p| p.display().to_string())
        .unwrap_or_default();

    let out_dir = std::env::current_dir()
        .map(|p| p.join("output").display().to_string())
        .unwrap_or_else(|_| "output".to_string());

    (opt_dir, out_dir)
}

#[tauri::command]
fn get_env() -> EnvResponse {
    let (suggested_option_dir, suggested_output_dir) = find_suggested_paths();
    EnvResponse {
        runtime: "tauri",
        platform: std::env::consts::OS,
        suggested_option_dir,
        suggested_output_dir,
        criware_modes: vec!["SDHD", "SDGS", "SDHJ"],
    }
}

#[tauri::command]
async fn pick_folder(app: AppHandle, title: Option<String>, initial_dir: Option<String>) -> Result<Option<String>, String> {
    let mut builder = app.dialog().file();
    if let Some(t) = title.filter(|s| !s.trim().is_empty()) {
        builder = builder.set_title(t);
    }
    if let Some(init) = initial_dir.filter(|s| !s.trim().is_empty()) {
        let p = PathBuf::from(&init);
        if p.is_dir() {
            builder = builder.set_directory(p);
        }
    }
    let picked = tauri::async_runtime::spawn_blocking(move || builder.blocking_pick_folder())
        .await
        .map_err(|e| e.to_string())?;
    Ok(picked.and_then(|fp| fp.into_path().ok()).map(|p| p.display().to_string()))
}

#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    let target = PathBuf::from(path.trim());
    if !target.exists() {
        return Err(format!("Directory does not exist: {}", target.display()));
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("Failed to open Explorer: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
async fn scan_option(
    state: State<'_, AppState>,
    inputs: Vec<String>,
    extra_cue_roots: Vec<String>,
) -> Result<UiScanResult, String> {
    let cat = tauri::async_runtime::spawn_blocking(move || {
        catalog::scan_option_catalog(&inputs, &extra_cue_roots)
    })
    .await
    .map_err(|e| e.to_string())??;

    let ui = cat.to_ui();
    let index: HashMap<String, OptionSongEntry> = cat
        .songs
        .iter()
        .map(|s| (s.key.clone(), s.clone()))
        .collect();

    *state.catalog.lock().unwrap() = Some(cat);
    *state.song_index.lock().unwrap() = index;
    state.jacket_cache.lock().unwrap().clear();
    Ok(ui)
}

#[tauri::command]
async fn get_jacket_data_url(state: State<'_, AppState>, key: String) -> Result<Option<String>, String> {
    if let Some(cached) = state.jacket_cache.lock().unwrap().get(&key).cloned() {
        return Ok(Some(cached));
    }
    let song = state.song_index.lock().unwrap().get(&key).cloned();
    let Some(song) = song else {
        return Ok(None);
    };
    let Some(jpath) = song.jacket_path else {
        return Ok(None);
    };
    let jname = song.jacket.clone();

    let encoded = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let raw = fs::read(&jpath).map_err(|e| e.to_string())?;
        let png = jacket_bytes_to_png(&raw, &jname)?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
        Ok(format!("data:image/png;base64,{b64}"))
    })
    .await
    .map_err(|e| e.to_string())??;

    let mut cache = state.jacket_cache.lock().unwrap();
    if cache.len() > 256 {
        cache.clear();
    }
    cache.insert(key, encoded.clone());
    Ok(Some(encoded))
}

#[tauri::command]
async fn get_audio_data_url(
    state: State<'_, AppState>,
    key: String,
    criware_mode: String,
    hca_key: String,
) -> Result<String, String> {
    let song = state
        .song_index
        .lock()
        .unwrap()
        .get(&key)
        .cloned()
        .ok_or_else(|| "Song not found".to_string())?;
    let audio = song
        .audio
        .ok_or_else(|| "该曲目未找到对应的 ACB/AWB 音频文件".to_string())?;

    let (resolved_key, _) = resolve_criware_key(&criware_mode, &hca_key);
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let wav = decode_acb_to_wav(&audio.acb, resolved_key)?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&wav);
        Ok(format!("data:audio/wav;base64,{b64}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn preview_ugc(
    state: State<'_, AppState>,
    key: String,
    group_by: String,
    song_dir_style: String,
    genre_policy: Option<String>,
    sync_genre_header: Option<bool>,
    jacket_format: String,
    audio_format: String,
) -> Result<UgcPreviewResponse, String> {
    let song = state
        .song_index
        .lock()
        .unwrap()
        .get(&key)
        .cloned()
        .ok_or_else(|| "Song not found".to_string())?;

    tauri::async_runtime::spawn_blocking(move || -> Result<UgcPreviewResponse, String> {
        let group_folder = compute_group_folder(&song, &group_by);
        let song_folder = compute_song_folder(&song, &song_dir_style);
        let (charts, _, _, _) = generate_song_charts(
            &song,
            &group_by,
            genre_policy_of(genre_policy.as_deref(), sync_genre_header),
            &jacket_format,
            &audio_format,
        )?;
        let (category, chart_version) = generated_grouping(&charts, &group_folder);
        let category = category.to_string();
        let version_group = scan::chart_version_group(chart_version).to_string();
        Ok(UgcPreviewResponse {
            music_id: song.music_id,
            relative_dir: format!("music/{group_folder}/{song_folder}"),
            charts: charts
                .into_iter()
                .map(|c| {
                    let all_lines: Vec<&str> = c.text.split('\n').collect();
                    let total_lines = all_lines.len();
                    let preview_text = all_lines.into_iter().take(80).collect::<Vec<_>>().join("\n");
                    UgcPreviewChart {
                        file_name: c.file_name,
                        difficulty: c.difficulty,
                        level: c.header.level,
                        song_id: c.header.id,
                        genre: c.header.genre,
                        chart_version: c.header.chart_version,
                        category: category.clone(),
                        version_group: version_group.clone(),
                        bgm: c.header.wave,
                        jacket: c.header.jacket,
                        preview_text,
                        total_lines,
                    }
                })
                .collect(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn start_convert(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ConvertRequest,
) -> Result<String, String> {
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("已有转换任务正在进行，请等待完成或先中止".to_string());
    }
    state.cancel_flag.store(false, Ordering::SeqCst);

    let selected: Vec<OptionSongEntry> = {
        let idx = state.song_index.lock().unwrap();
        if request.song_keys.is_empty() {
            let cat = state.catalog.lock().unwrap();
            cat.as_ref()
                .map(|c| c.songs.iter().filter(|s| s.shadowed_by.is_none()).cloned().collect())
                .unwrap_or_default()
        } else {
            request
                .song_keys
                .iter()
                .filter_map(|k| idx.get(k).cloned())
                .collect()
        }
    };

    if selected.is_empty() {
        state.running.store(false, Ordering::SeqCst);
        return Err("未选择任何可转换曲目，请先扫描并勾选曲目".to_string());
    }

    let resolved_root = resolve_music_root(&request.output_root).display().to_string();
    let cancel_flag = state.cancel_flag.clone();
    let running_flag = state.running.clone();
    let app_handle = app.clone();

    std::thread::spawn(move || {
        let res = convert_songs(
            &selected,
            &request,
            &cancel_flag,
            |prog| {
                let _ = app_handle.emit("convert-progress", &prog);
            },
            |log| {
                let _ = app_handle.emit("convert-log", &log);
            },
        );
        running_flag.store(false, Ordering::SeqCst);
        match res {
            Ok(report) => {
                let _ = app_handle.emit("convert-done", &report);
            }
            Err(err) => {
                let _ = app_handle.emit("convert-error", serde_json::json!({ "error": err }));
            }
        }
    });

    Ok(resolved_root)
}

#[tauri::command]
fn cancel_convert(state: State<'_, AppState>) -> Result<(), String> {
    state.cancel_flag.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
async fn run_batch_media(
    app: AppHandle,
    request: BatchMediaRequest,
) -> Result<media::BatchMediaReport, String> {
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        run_batch_media_convert(&request, |index, total, current_file| {
            let _ = app_handle.emit(
                "media-progress",
                MediaProgressEvent {
                    index,
                    total,
                    current_file: current_file.to_string(),
                },
            );
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            get_env,
            pick_folder,
            open_folder,
            scan_option,
            get_jacket_data_url,
            get_audio_data_url,
            preview_ugc,
            start_convert,
            cancel_convert,
            run_batch_media,
        ])
        .setup(|app| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_title("Option → UGC Studio (Tauri)");
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running OptionToUgc Studio");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn ugc_metadata_gates_authored_genre_on_chart_version() {
        for (genre, version, category, version_group) in [
            ("", "", "Folder", "HITOMIRI"),
            (" Authored ", "", "Folder", "HITOMIRI"),
            ("", " AIR ", "Folder", "AIR"),
            (" Authored ", " AIR ", "Authored", "AIR"),
        ] {
            let header = scan::read_ugc_header(&format!(
                "@SONGID\t42\n@GENRE\t{genre}\n@CHARTVER\t{version}\n@ENDHEAD\n@CHARTVER\tignored\n"
            ));
            let (genre, authored, raw_version) = scan::group_headers(|d| (d == 3).then_some(&header), "Folder");
            assert_eq!(authored, !header.genre.trim().is_empty());
            assert_eq!(scan::resolve_category(genre, authored, raw_version, "Folder"), category);
            assert_eq!(scan::chart_version_group(raw_version), version_group);
            assert_eq!(header.id, "42");
        }
        assert_eq!(genre_policy_of(None, Some(true)), "group");
        assert_eq!(genre_policy_of(None, Some(false)), "original");
        assert_eq!(genre_policy_of(Some("folder"), Some(true)), "folder");
    }

    #[test]
    fn rust_and_node_match_the_corpus() {
        let Some(node_output) = std::env::var_os("OPTION_UGC_TEST_CORPUS") else { return };
        let node_output = PathBuf::from(node_output);
        let option = std::env::var("OPTION_UGC_TEST_OPTION_ROOT").unwrap();
        let catalog = catalog::scan_option_catalog(&[option], &[]).unwrap();
        let mut count = 0;
        let mut differences = Vec::new();
        for song in &catalog.songs {
            let group = compute_group_folder(song, "version");
            let dir = node_output.join("music").join(&group).join(compute_song_folder(song, "musicId"));
            let (charts, _, _, _) = generate_song_charts(song, "version", "original", "dds", "wav").unwrap();
            assert_eq!(charts.len(), song.charts.len());
            for chart in charts {
                let js = fs::read_to_string(dir.join(&chart.file_name)).unwrap();
                if js != chart.text {
                    let line = js.lines().zip(chart.text.lines()).position(|(a, b)| a != b);
                    differences.push(format!("{} {} first difference at {:?}: {:?} vs {:?}",
                        song.music_id, chart.file_name, line.map(|n| n + 1),
                        line.and_then(|n| js.lines().nth(n)), line.and_then(|n| chart.text.lines().nth(n))));
                }
                count += 1;
            }
        }
        let expected: serde_json::Value = serde_json::from_str(&fs::read_to_string(node_output.join("manifest.json")).unwrap()).unwrap();
        let expected = expected.as_array().unwrap().iter().map(|song| song["charts"].as_array().unwrap().len()).sum::<usize>();
        assert_eq!(count, expected);
        assert!(differences.is_empty(), "{} of {count} charts differ:\n{}", differences.len(),
            differences.iter().take(10).cloned().collect::<Vec<_>>().join("\n"));
        println!("Rust and Node produced byte-identical UGC for all {count} charts");
    }

    #[test]
    fn synthetic_option_entities_leading_zero_and_media_encoders() {
        let tmp = std::env::temp_dir().join(format!("opt-tauri-synth-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let song_dir = tmp.join("opt").join("A001").join("music").join("music0042");
        let rel_dir = tmp.join("opt").join("A001").join("releaseTag").join("releaseTag0005");
        fs::create_dir_all(&song_dir).unwrap();
        fs::create_dir_all(&rel_dir).unwrap();

        fs::write(
            rel_dir.join("ReleaseTag.xml"),
            r#"<?xml version="1.0" encoding="utf-8"?>
<ReleaseTagData>
  <name><id>5</id><str>v1.05</str></name>
  <titleName>CHUNITHM &amp; PLUS&#33;</titleName>
</ReleaseTagData>"#,
        )
        .unwrap();

        fs::write(
            song_dir.join("Music.xml"),
            r#"<?xml version="1.0" encoding="utf-8"?>
<MusicData>
  <dataName>music0042</dataName>
  <name><id>0042</id><str>Rock &amp; Roll &lt;EX&gt;</str></name>
  <sortName>ROCK</sortName>
  <artistName><id>1</id><str>DJ &quot;Alpha&quot; &apos;Beta&apos;</str></artistName>
  <genreNames><list><StringID><id>0</id><str>ORIGINAL</str></StringID></list></genreNames>
  <jaketFile><path>CHU_UI_Jacket_0042_00.dds</path></jaketFile>
  <releaseTagName><id>5</id><str>v1.05</str></releaseTagName>
  <releaseDate>20250101</releaseDate>
  <starDifType>0</starDifType>
  <cueFileName><id>-1</id><str></str></cueFileName>
  <fumens>
    <MusicFumenData>
      <type><id>3</id><str>Master</str></type>
      <enable>true</enable>
      <file><path>0042_03.c2s</path></file>
      <level>13</level>
      <levelDecimal>70</levelDecimal>
      <notesDesigner>Test Charter</notesDesigner>
      <defaultBpm>180</defaultBpm>
    </MusicFumenData>
  </fumens>
</MusicData>"#,
        )
        .unwrap();

        fs::write(
            song_dir.join("0042_03.c2s"),
            "VERSION\t1.00.00\t1.15.00\nBPM_DEF\t180.0\t180.0\t180.0\t180.0\nMET_DEF\t4\t4\nRESOLUTION\t384\nBPM\t0\t0\t180.0\nTAP\t1\t0\t4\t4\n",
        )
        .unwrap();

        // Build minimal valid 2x2 uncompressed BGRA DDS jacket (128-byte header + 16 bytes pixels)
        let mut dds = vec![0u8; 128 + 16];
        dds[0..4].copy_from_slice(b"DDS ");
        dds[4..8].copy_from_slice(&124u32.to_le_bytes()); // header size
        dds[8..12].copy_from_slice(&0x1007u32.to_le_bytes()); // flags
        dds[12..16].copy_from_slice(&2u32.to_le_bytes()); // height
        dds[16..20].copy_from_slice(&2u32.to_le_bytes()); // width
        dds[76..80].copy_from_slice(&32u32.to_le_bytes()); // ddspf size
        dds[80..84].copy_from_slice(&0x41u32.to_le_bytes()); // DDPF_RGB | DDPF_ALPHAPIXELS
        dds[88..92].copy_from_slice(&32u32.to_le_bytes()); // rgb bit count
        dds[92..96].copy_from_slice(&0x00FF0000u32.to_le_bytes()); // R mask
        dds[96..100].copy_from_slice(&0x0000FF00u32.to_le_bytes()); // G mask
        dds[100..104].copy_from_slice(&0x000000FFu32.to_le_bytes()); // B mask
        dds[104..108].copy_from_slice(&0xFF000000u32.to_le_bytes()); // A mask
        for px in dds[128..].chunks_exact_mut(4) {
            px.copy_from_slice(&[255, 128, 64, 255]);
        }
        fs::write(song_dir.join("CHU_UI_Jacket_0042_00.dds"), &dds).unwrap();

        let cat = catalog::scan_option_catalog(&[tmp.join("opt").display().to_string()], &[])
            .expect("scan synthetic option");
        assert_eq!(cat.songs.len(), 1);
        let song = &cat.songs[0];
        assert_eq!(song.id, 42);
        assert_eq!(song.music_id, "42");
        assert_eq!(song.title, "Rock & Roll <EX>");
        assert_eq!(song.artist, "DJ \"Alpha\" 'Beta'");
        assert_eq!(song.release_tag, "CHUNITHM & PLUS!");

        // Convert by genre -> music/ORIGINAL/music42 with DDS -> PNG
        let cancel = AtomicBool::new(false);
        let out_genre = tmp.join("out_genre");
        let rep_g = convert_songs(
            std::slice::from_ref(song),
            &ConvertRequest {
                song_keys: vec![song.key.clone()],
                output_root: out_genre.display().to_string(),
                group_by: "genre".to_string(),
                song_dir_style: "musicId".to_string(),
                genre_policy: None,
                sync_genre_header: Some(false),
                jacket_format: "png".to_string(),
                audio_format: "skip".to_string(),
                mp3_bitrate: 192,
                criware_mode: "SDHD".to_string(),
                hca_key: String::new(),
                export_zip: false,
                overwrite: true,
                verify: true,
            },
            &cancel,
            |_| {},
            |_| {},
        )
        .expect("convert genre");
        assert_eq!(rep_g.verified, 1);
        assert_eq!(rep_g.items[0].relative_dir, "music/ORIGINAL/music42");
        assert_eq!(rep_g.items[0].scanned_music_id.as_deref(), Some("42"));
        let png_bytes = fs::read(PathBuf::from(&rep_g.items[0].output_dir).join("CHU_UI_Jacket_0042_00.png")).unwrap();
        assert_eq!(&png_bytes[0..4], &[137, 80, 78, 71]);

        // Convert by version -> music/CHUNITHM & PLUS!/music42
        let out_ver = tmp.join("out_ver");
        let rep_v = convert_songs(
            std::slice::from_ref(song),
            &ConvertRequest {
                song_keys: vec![song.key.clone()],
                output_root: out_ver.display().to_string(),
                group_by: "version".to_string(),
                song_dir_style: "musicId".to_string(),
                genre_policy: None,
                sync_genre_header: Some(true),
                jacket_format: "png".to_string(),
                audio_format: "skip".to_string(),
                mp3_bitrate: 192,
                criware_mode: "SDHD".to_string(),
                hca_key: String::new(),
                export_zip: false,
                overwrite: true,
                verify: true,
            },
            &cancel,
            |_| {},
            |_| {},
        )
        .expect("convert version");
        assert_eq!(rep_v.verified, 1);
        assert_eq!(rep_v.items[0].relative_dir, "music/CHUNITHM & PLUS!/music42");
        assert_eq!(rep_v.items[0].scanned_music_id.as_deref(), Some("42"));

        // Verify direct WAV -> MP3 LAME encoding with a 0.25s stereo 44.1 kHz sine wave
        let sample_rate: u32 = 44100;
        let frames = (sample_rate / 4) as usize;
        let data_size = (frames * 4) as u32;
        let mut wav = Vec::with_capacity(44 + data_size as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_size).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&2u16.to_le_bytes()); // stereo
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&(sample_rate * 4).to_le_bytes());
        wav.extend_from_slice(&4u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_size.to_le_bytes());
        for i in 0..frames {
            let s = ((i as f64 * 440.0 * 2.0 * std::f64::consts::PI / sample_rate as f64).sin() * 12000.0) as i16;
            wav.extend_from_slice(&s.to_le_bytes());
            wav.extend_from_slice(&s.to_le_bytes());
        }
        let mp3 = media::encode_wav_to_mp3(&wav, 320).expect("encode 16-bit wav to 320kbps mp3");
        assert!(mp3.len() > 8000);
        assert_eq!(mp3[0], 0xFF);
        assert_eq!(mp3[1] & 0xE0, 0xE0);
        // Bitrate index 14 (0xE0) => 320 kbps MPEG1 Layer III, and no blank VBR/Info frame at offset 0.
        assert_eq!(mp3[2] & 0xF0, 0xE0);
        assert!(!mp3[..128].windows(4).any(|w| w == b"Xing" || w == b"Info"));
        assert!(mp3[36..128].iter().any(|&b| b != 0), "Frame 0 must contain audio data, not an empty VBR placeholder");

        // Also verify 24-bit PCM & 32-bit IEEE float WAV paths (native f32 LAME input)
        let mut wav24 = Vec::with_capacity(44 + frames * 6);
        wav24.extend_from_slice(b"RIFF");
        wav24.extend_from_slice(&(36 + (frames * 6) as u32).to_le_bytes());
        wav24.extend_from_slice(b"WAVEfmt ");
        wav24.extend_from_slice(&16u32.to_le_bytes());
        wav24.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav24.extend_from_slice(&2u16.to_le_bytes());
        wav24.extend_from_slice(&sample_rate.to_le_bytes());
        wav24.extend_from_slice(&(sample_rate * 6).to_le_bytes());
        wav24.extend_from_slice(&6u16.to_le_bytes());
        wav24.extend_from_slice(&24u16.to_le_bytes());
        wav24.extend_from_slice(b"data");
        wav24.extend_from_slice(&((frames * 6) as u32).to_le_bytes());
        for i in 0..frames {
            let v = ((i as f64 * 440.0 * 2.0 * std::f64::consts::PI / sample_rate as f64).sin() * 4_000_000.0) as i32;
            let b = v.to_le_bytes();
            wav24.extend_from_slice(&b[0..3]);
            wav24.extend_from_slice(&b[0..3]);
        }
        let mp3_24 = media::encode_wav_to_mp3(&wav24, 320).expect("encode 24-bit wav to mp3");
        assert!(mp3_24.len() > 8000 && mp3_24[0] == 0xFF && (mp3_24[2] & 0xF0) == 0xE0);

        let mut wav32f = Vec::with_capacity(44 + frames * 8);
        wav32f.extend_from_slice(b"RIFF");
        wav32f.extend_from_slice(&(36 + (frames * 8) as u32).to_le_bytes());
        wav32f.extend_from_slice(b"WAVEfmt ");
        wav32f.extend_from_slice(&16u32.to_le_bytes());
        wav32f.extend_from_slice(&3u16.to_le_bytes()); // IEEE float
        wav32f.extend_from_slice(&2u16.to_le_bytes());
        wav32f.extend_from_slice(&sample_rate.to_le_bytes());
        wav32f.extend_from_slice(&(sample_rate * 8).to_le_bytes());
        wav32f.extend_from_slice(&8u16.to_le_bytes());
        wav32f.extend_from_slice(&32u16.to_le_bytes());
        wav32f.extend_from_slice(b"data");
        wav32f.extend_from_slice(&((frames * 8) as u32).to_le_bytes());
        for i in 0..frames {
            let s = ((i as f64 * 440.0 * 2.0 * std::f64::consts::PI / sample_rate as f64).sin() * 0.5) as f32;
            wav32f.extend_from_slice(&s.to_le_bytes());
            wav32f.extend_from_slice(&s.to_le_bytes());
        }
        let mp3_32f = media::encode_wav_to_mp3(&wav32f, 256).expect("encode 32-bit float wav to mp3");
        assert!(mp3_32f.len() > 6000 && mp3_32f[0] == 0xFF && (mp3_32f[2] & 0xF0) == 0xD0);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn real_option_converts_with_png_mp3_and_exact_music_id_parity() {
        let real_option = std::env::var_os("OPTION_UGC_TEST_OPTION_ROOT")
            .map(PathBuf::from)
            .or_else(|| {
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .parent()
                    .and_then(|p| p.parent())
                    .map(|p| p.join("option"))
            });
        let Some(real_option) = real_option.filter(|p| p.is_dir()) else {
            return;
        };
        let cat = catalog::scan_option_catalog(&[real_option.display().to_string()], &[])
            .expect("scan real option");
        assert!(!cat.songs.is_empty());
        assert!(!cat.versions.is_empty());

        let sample = cat
            .songs
            .iter()
            .find(|s| s.audio.is_some() && s.jacket_path.is_some() && s.shadowed_by.is_none())
            .expect("find real song with audio and jacket")
            .clone();

        let tmp = std::env::temp_dir().join(format!("opt-tauri-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        // 1. Convert by VERSION with DDS->PNG and WAV->MP3 (320 kbps)!
        let out_ver = tmp.join("out_ver");
        let cancel = AtomicBool::new(false);
        let req = ConvertRequest {
            song_keys: vec![sample.key.clone()],
            output_root: out_ver.display().to_string(),
            group_by: "version".to_string(),
            song_dir_style: "musicId".to_string(),
            genre_policy: None,
                sync_genre_header: Some(true),
            jacket_format: "png".to_string(),
            audio_format: "mp3".to_string(),
            mp3_bitrate: 320,
            criware_mode: "SDHD".to_string(),
            hca_key: String::new(),
            export_zip: true,
            overwrite: true,
            verify: true,
        };
        let rep = convert_songs(&[sample.clone()], &req, &cancel, |_| {}, |_| {})
            .expect("convert_songs by version");
        assert!(rep.errors.is_empty(), "errors: {:?}", rep.errors);
        assert_eq!(rep.converted, 1);
        assert_eq!(rep.verified, 1);

        let item = &rep.items[0];
        assert_eq!(item.music_id, sample.music_id);
        assert_eq!(item.scanned_music_id.as_deref(), Some(sample.music_id.as_str()));
        assert_eq!(item.song_folder, format!("music{}", sample.id));
        assert_eq!(item.audio_file.as_deref(), Some("audio.mp3"));
        assert!(item.jacket_file.as_deref().unwrap_or("").ends_with(".png"));

        let song_dir = PathBuf::from(&item.output_dir);
        let mp3 = fs::read(song_dir.join("audio.mp3")).expect("read audio.mp3");
        assert!(mp3.len() > 20_000, "MP3 should be non-trivial size");
        // Verify MP3 frame sync (0xFF 0xFB / 0xFF 0xF3 / 0xFF 0xE0+) or ID3 tag
        assert!(
            mp3.starts_with(b"ID3") || (mp3[0] == 0xFF && (mp3[1] & 0xE0) == 0xE0),
            "MP3 must start with valid MPEG frame sync or ID3 header"
        );

        let png_path = song_dir.join(item.jacket_file.as_ref().unwrap());
        let png = fs::read(&png_path).expect("read png jacket");
        assert_eq!(&png[0..4], &[137, 80, 78, 71]);

        let first_ugc = fs::read_to_string(song_dir.join(&sample.charts[0].ugc_file_name)).unwrap();
        let hdr = scan::read_ugc_header(&first_ugc);
        assert_eq!(hdr.id, sample.music_id);
        assert_eq!(hdr.wave, "audio.mp3");
        assert!(hdr.jacket.ends_with(".png"));
        assert_eq!(hdr.genre, item.group_folder);

        // 2. Also test standalone Batch Media Converter (DDS -> PNG + WAV -> MP3 + UGC header update)!
        let out_wav = tmp.join("out_wav_dds");
        let req_raw = ConvertRequest {
            song_keys: vec![sample.key.clone()],
            output_root: out_wav.display().to_string(),
            group_by: "genre".to_string(),
            song_dir_style: "musicId".to_string(),
            genre_policy: None,
                sync_genre_header: Some(false),
            jacket_format: "dds".to_string(),
            audio_format: "wav".to_string(),
            mp3_bitrate: 320,
            criware_mode: "SDHD".to_string(),
            hca_key: String::new(),
            export_zip: false,
            overwrite: true,
            verify: true,
        };
        let rep_raw = convert_songs(&[sample.clone()], &req_raw, &cancel, |_| {}, |_| {})
            .expect("convert_songs raw wav+dds");
        assert_eq!(rep_raw.verified, 1);

        let batch = run_batch_media_convert(
            &BatchMediaRequest {
                input_dir: out_wav.join("music").display().to_string(),
                output_dir: String::new(),
                convert_jackets_to_png: true,
                convert_wav_to_mp3: true,
                mp3_bitrate: 256,
                recursive: true,
                update_ugc_headers: true,
                delete_source: true,
                overwrite: true,
            },
            |_, _, _| {},
        )
        .expect("batch media convert");
        assert_eq!(batch.failed, 0);
        assert_eq!(batch.png_converted, 1);
        assert_eq!(batch.mp3_converted, 1);
        assert!(batch.ugc_updated >= 1);

        // Confirm OriginalMusicScan STILL reads the exact same musicID after batch media conversion!
        let rescanned = scan::scan_ugc_music_root(&out_wav.join("music"));
        assert_eq!(rescanned.len(), 1);
        assert_eq!(rescanned[0].id, sample.music_id);
        assert_eq!(rescanned[0].wave, "audio.mp3");
        assert!(rescanned[0].jacket.ends_with(".png"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
