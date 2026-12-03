// Exact Rust port of Hitomiri.Core.OptionC2s (open-umiguri main f44ce98 src-tauri/src/option/c2s.rs).

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect {
    Up = 0,
    Down = 1,
    Center = 2,
    Left = 3,
    Right = 4,
    RotateLeft = 5,
    RotateRight = 6,
    InOut = 7,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Color {
    Default = 0,
    Pink = 1,
    Green = 2,
    Lime = 3,
    Red = 4,
    Black = 5,
    Violet = 6,
    Blue = 7,
    DodgerBlue = 8,
    Aqua = 9,
    Cyan = 10,
    Yellow = 11,
    Orange = 12,
    Gray = 13,
    Purple = 14,
    None = 15,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Tap,
    Damage,
    Flick,
    ExTap,
    Hold,
    Slide,
    Air,
    AirHold,
    AirSlide,
    AirCrash,
    Region,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventKind {
    Bpm,
    Meter,
    Scroll,
    Speed,
}

#[derive(Debug, Clone)]
pub struct Event {
    pub kind: EventKind,
    pub tick: i64,
    pub length: i64,
    pub value: f64,
    pub numerator: i32,
    pub denominator: i32,
    pub timeline: i32,
}

#[derive(Debug, Clone)]
pub struct Note {
    pub kind: Kind,
    pub tick: i64,
    pub end_tick: i64,
    pub density: i64,
    pub length: i64,
    pub lane: i32,
    pub width: i32,
    pub end_lane: i32,
    pub end_width: i32,
    pub timeline: i32,
    pub height: f64,
    pub end_height: f64,
    pub control: bool,
    pub no_line: bool,
    pub ex: Option<Effect>,
    pub color: Color,
    pub direction: &'static str,
    pub parent_id: String,
    pub axis: &'static str,
    pub parent: Option<usize>,
}

impl Note {
    pub fn has_parent(&self) -> bool {
        matches!(self.kind, Kind::Air | Kind::AirHold | Kind::AirSlide)
    }

    pub fn has_end(&self) -> bool {
        matches!(
            self.kind,
            Kind::Hold | Kind::Slide | Kind::AirHold | Kind::AirSlide | Kind::AirCrash
        )
    }

    pub fn has_height(&self) -> bool {
        matches!(self.kind, Kind::AirSlide | Kind::AirCrash)
    }

    pub fn id(&self) -> &'static str {
        match self.kind {
            Kind::Tap => "TAP",
            Kind::Damage => "MNE",
            Kind::Flick => "FLK",
            Kind::ExTap => "CHR",
            Kind::Hold => "HLD",
            Kind::Slide => "SLD",
            Kind::Air => "AIR",
            Kind::AirHold => if self.control { "AHX" } else { "AHD" },
            Kind::AirSlide => if self.control { "ASC" } else { "ASD" },
            Kind::AirCrash => "ALD",
            Kind::Region => "SLA",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Document {
    pub version: String,
    pub music_id: String,
    pub designer: String,
    pub difficulty: i32,
    pub meter_denominator: i32,
    pub meter_numerator: i32,
    pub resolution: i32,
    pub level: f64,
    pub main_bpm: f64,
    pub prog_judge_bpm: f64,
    pub prog_judge_aer: f64,
    pub click_cutoff: i64,
    pub clicks: Vec<i64>,
    pub events: Vec<Event>,
    pub notes: Vec<Note>,
}

impl Default for Document {
    fn default() -> Self {
        Self {
            version: String::new(),
            music_id: String::new(),
            designer: String::new(),
            difficulty: 0,
            meter_denominator: 4,
            meter_numerator: 4,
            resolution: 384,
            level: 0.0,
            main_bpm: 0.0,
            prog_judge_bpm: 240.0,
            prog_judge_aer: 0.999,
            click_cutoff: 0,
            clicks: Vec::new(),
            events: Vec::new(),
            notes: Vec::new(),
        }
    }
}

pub fn effect_code(effect: Effect) -> char {
    b"UDCWARLI"[effect as usize] as char
}

pub fn air_color(color: Color) -> char {
    b"NIGMRKVBDACYOHPZ"[color as usize] as char
}

pub fn crash_color(color: Color) -> char {
    b"0B541DA986732CYZ"[color as usize] as char
}

pub fn decode_bytes(bytes: &[u8]) -> Result<String, String> {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return Ok(s.trim_start_matches('\u{FEFF}').to_string());
    }
    let (cow, _, had_errors) = encoding_rs::SHIFT_JIS.decode(bytes);
    if had_errors {
        return Err("chart is neither UTF-8 nor Shift-JIS".to_string());
    }
    Ok(cow.trim_start_matches('\u{FEFF}').to_string())
}

fn tok<'a>(t: &'a [&'a str], i: usize) -> Option<&'a str> {
    t.get(i).copied().filter(|s| !s.is_empty())
}

fn parse_int(t: &[&str], i: usize) -> i32 {
    let s = tok(t, i).unwrap_or("").trim_start();
    let mut end = 0;
    for (idx, ch) in s.char_indices() {
        if ch.is_ascii_digit() || (idx == 0 && (ch == '+' || ch == '-')) {
            end = idx + ch.len_utf8();
        } else {
            break;
        }
    }
    s[..end].parse::<i32>().unwrap_or(0)
}

fn parse_float(t: &[&str], i: usize) -> f64 {
    let s = tok(t, i).unwrap_or("").trim_start();
    for end in (1..=s.len()).rev() {
        if !s.is_char_boundary(end) {
            continue;
        }
        if let Ok(n) = s[..end].parse::<f64>() {
            return if n.is_nan() || n.is_infinite() { 0.0 } else { n };
        }
    }
    0.0
}

fn node_tick(t: &[&str]) -> i64 {
    (parse_int(t, 1) as i64 * 384 + parse_int(t, 2) as i64) * 5
}

fn scale_tick(value: i32, resolution: i32) -> i64 {
    ((value as f64) * 1920.0 / (resolution as f64)).round() as i64
}

fn clamp_width(n: i32) -> i32 {
    n.clamp(1, 16)
}

fn convert_height(n: f64) -> f64 {
    (((n * 10.0 + 0.5) as i32) as f64 / 10.0 - 1.0) * 20.0
}

fn read_effect(t: &[&str], i: usize) -> Option<Effect> {
    match tok(t, i) {
        Some("UP") => Some(Effect::Up),
        Some("DW") => Some(Effect::Down),
        Some("CE") => Some(Effect::Center),
        Some("LC") => Some(Effect::Left),
        Some("RC") => Some(Effect::Right),
        Some("LS") => Some(Effect::RotateLeft),
        Some("RS") => Some(Effect::RotateRight),
        Some("BS") => Some(Effect::InOut),
        _ => None,
    }
}

fn read_color(t: &[&str], i: usize) -> Color {
    match tok(t, i) {
        Some("NON") => Color::None,
        Some("PNK") => Color::Pink,
        Some("GRN") => Color::Green,
        Some("LIM") => Color::Lime,
        Some("RED") => Color::Red,
        Some("BLK") => Color::Black,
        Some("VLT") => Color::Violet,
        Some("BLU") => Color::Blue,
        Some("DGR") => Color::DodgerBlue,
        Some("AQA") => Color::Aqua,
        Some("CYN") => Color::Cyan,
        Some("YEL") => Color::Yellow,
        Some("ORN") => Color::Orange,
        Some("GRY") => Color::Gray,
        Some("PPL") => Color::Purple,
        _ => Color::Default,
    }
}

fn read_air_color(t: &[&str], i: usize) -> Color {
    match tok(t, i) {
        Some("GRN") => Color::Green,
        Some("PNK") => Color::Pink,
        _ => Color::Default,
    }
}

fn read_parent(t: &[&str]) -> String {
    const VALID: &[&str] = &[
        "TAP", "HLD", "SLD", "AIR", "AHD", "FLK", "CHR", "MNE", "ASC", "ASD", "AHX", "ALD", "ASO",
        "HHD", "HHX",
    ];
    match tok(t, 5) {
        Some(v) if VALID.contains(&v) => v.to_string(),
        _ => "TAP".to_string(),
    }
}

fn read_note(id: &str, t: &[&str], chart: &Document) -> Option<Note> {
    let mut n = Note {
        kind: Kind::Tap,
        tick: node_tick(t),
        end_tick: 0,
        density: 0,
        length: 0,
        lane: parse_int(t, 3),
        width: clamp_width(parse_int(t, 4)),
        end_lane: 0,
        end_width: 0,
        timeline: 0,
        height: 0.0,
        end_height: 0.0,
        control: false,
        no_line: false,
        ex: None,
        color: Color::Default,
        direction: "UC",
        parent_id: "TAP".to_string(),
        axis: "DEF",
        parent: None,
    };

    match id {
        "TAP" => n.kind = Kind::Tap,
        "MNE" => n.kind = Kind::Damage,
        "FLK" => n.kind = Kind::Flick,
        "CHR" => {
            n.kind = Kind::ExTap;
            n.ex = Some(read_effect(t, 5).unwrap_or(Effect::Up));
        }
        "HLD" | "HXD" => {
            n.kind = Kind::Hold;
            n.end_tick = n.tick + scale_tick(parse_int(t, 5), chart.resolution);
            if id == "HXD" {
                n.ex = Some(read_effect(t, 6).unwrap_or(Effect::Up));
            }
        }
        "SLA" => {
            n.kind = Kind::Region;
            n.length = scale_tick(parse_int(t, 5), chart.resolution);
            n.timeline = parse_int(t, 6);
        }
        "SLC" | "SLD" | "SXC" | "SXD" => {
            n.kind = Kind::Slide;
            n.end_tick = n.tick + scale_tick(parse_int(t, 5), chart.resolution);
            n.end_lane = parse_int(t, 6);
            n.end_width = clamp_width(parse_int(t, 7));
            n.no_line = tok(t, 8) == Some("NCL");
            n.control = id.ends_with('C');
            if id.starts_with("SX") {
                n.ex = Some(read_effect(t, 9).unwrap_or(Effect::Up));
            }
        }
        "AIR" | "AUL" | "AUR" | "ADW" | "ADL" | "ADR" => {
            n.kind = Kind::Air;
            n.parent_id = read_parent(t);
            n.color = read_air_color(t, 6);
            n.direction = match id {
                "AUL" => "UL",
                "AUR" => "UR",
                "ADW" => "DC",
                "ADL" => "DL",
                "ADR" => "DR",
                _ => "UC",
            };
        }
        "AHD" | "AHX" => {
            n.kind = Kind::AirHold;
            n.parent_id = read_parent(t);
            n.end_tick = n.tick + scale_tick(parse_int(t, 6), chart.resolution);
            n.control = id == "AHX";
            n.color = read_air_color(t, 7);
        }
        "ASC" | "ASD" => {
            n.kind = Kind::AirSlide;
            n.parent_id = read_parent(t);
            n.end_tick = n.tick + scale_tick(parse_int(t, 7), chart.resolution);
            n.end_lane = parse_int(t, 8);
            n.end_width = clamp_width(parse_int(t, 9));
            n.height = convert_height(parse_float(t, 6));
            n.end_height = convert_height(parse_float(t, 10));
            n.control = id == "ASC";
            n.color = read_air_color(t, 11);
        }
        "ALD" => {
            n.kind = Kind::AirCrash;
            n.density = scale_tick(parse_int(t, 5), chart.resolution);
            n.height = convert_height(parse_float(t, 6));
            n.end_tick = n.tick + scale_tick(parse_int(t, 7), chart.resolution);
            n.end_lane = parse_int(t, 8);
            n.end_width = clamp_width(parse_int(t, 9));
            n.end_height = convert_height(parse_float(t, 10));
            n.color = read_color(t, 11);
            n.axis = match tok(t, 12) {
                Some("AxisY") => "AxisY",
                Some("AxisZ") => "AxisZ",
                Some("Trace") => "Trace",
                _ => "DEF",
            };
        }
        _ => return None,
    }
    Some(n)
}

fn pass_of(id: &str) -> u8 {
    match id {
        "VERSION" | "MUSIC" | "DIFFICULT" | "LEVEL" | "CREATOR" | "BPM_DEF" | "MET_DEF"
        | "RESOLUTION" | "CLK_DEF" | "PROGJUDGE_BPM" | "PROGJUDGE_AER" => 0,
        "BPM" | "MET" | "CLK" | "SLP" | "SFL" | "DCM" | "STP" => 1,
        _ => 2,
    }
}

fn parent_matches(n: &Note, id: &str) -> bool {
    match id {
        "SLD" => n.kind == Kind::Slide,
        "HLD" => n.kind == Kind::Hold,
        "AHD" => n.kind == Kind::AirHold,
        _ => n.id() == id,
    }
}

fn note_end(n: &Note) -> (i64, i32, i32) {
    if matches!(n.kind, Kind::Hold | Kind::AirHold) {
        (n.end_tick, n.lane, n.width)
    } else {
        (n.end_tick, n.end_lane, n.end_width)
    }
}

fn attach_point(n: &Note, target: &Note) -> bool {
    if n.kind == Kind::AirHold && n.end_tick == target.tick && n.width == target.width {
        return true;
    }
    let (et, el, ew) = note_end(n);
    if n.has_height() && target.has_height() {
        return et == target.tick
            && el == target.lane
            && ew == target.width
            && (n.end_height - target.height).abs() < 1e-6;
    }
    if n.has_end() && et == target.tick && el == target.lane && ew == target.width {
        return true;
    }
    n.tick == target.tick && n.lane == target.lane && n.width == target.width
}

fn resolve_pairs(notes: &mut [Note]) {
    let mut used = HashSet::<usize>::new();
    let mut slide_extended = HashSet::<usize>::new();
    let mut active_slides = HashMap::<(i64, i32, i32, bool), VecDeque<usize>>::new();

    for i in 0..notes.len() {
        if notes[i].kind == Kind::Slide {
            let start = (notes[i].tick, notes[i].lane, notes[i].width, notes[i].no_line);
            if let Some(q) = active_slides.get_mut(&start) {
                if let Some(prev) = q.pop_front() {
                    slide_extended.insert(prev);
                }
                if q.is_empty() {
                    active_slides.remove(&start);
                }
            }
            let end_key = (
                notes[i].end_tick,
                notes[i].end_lane,
                notes[i].end_width,
                notes[i].no_line,
            );
            active_slides.entry(end_key).or_default().push_back(i);
            continue;
        }
        if !notes[i].has_parent() {
            continue;
        }

        let mut best: Option<usize> = None;
        let mut best_key = (true, i64::MAX);
        for j in 0..i {
            if !parent_matches(&notes[j], &notes[i].parent_id) {
                continue;
            }
            if notes[j].kind == Kind::Slide && slide_extended.contains(&j) {
                continue;
            }
            if !attach_point(&notes[j], &notes[i]) {
                continue;
            }
            let j_tick = if notes[j].has_end() {
                notes[j].end_tick
            } else {
                notes[j].tick
            };
            let key = (used.contains(&j), (j_tick - notes[i].tick).abs());
            if best.is_none() || key < best_key {
                best = Some(j);
                best_key = key;
            }
        }
        if let Some(p) = best {
            used.insert(p);
            notes[i].parent = Some(p);
        }
    }
}

fn recompute_bpm(c: &mut Document) {
    let mut bpms: Vec<&Event> = c
        .events
        .iter()
        .filter(|e| e.kind == EventKind::Bpm && e.value > 0.0)
        .collect();
    bpms.sort_by_key(|e| e.tick);
    let end = c
        .notes
        .iter()
        .filter(|n| n.kind != Kind::Region)
        .map(|n| if n.has_end() { n.end_tick } else { n.tick })
        .max()
        .unwrap_or(0);
    let mut durations = BTreeMap::<i64, f64>::new();
    for i in 0..bpms.len() {
        let bpm = bpms[i];
        let key = (bpm.value * 1000.0 + 0.5) as i64;
        let next = if i + 1 < bpms.len() {
            bpms[i + 1].tick
        } else {
            end
        };
        *durations.entry(key).or_insert(0.0) += ((next - bpm.tick) as f64) * 60.0 / (480.0 * bpm.value);
    }
    let mut longest = f64::NEG_INFINITY;
    for (key, dur) in durations {
        if dur > longest {
            c.main_bpm = key as f64 / 1000.0;
            longest = dur;
        }
    }
}

pub fn parse_bytes(bytes: &[u8]) -> Result<Document, String> {
    let text = decode_bytes(bytes)?;
    parse(&text)
}

pub fn parse(text: &str) -> Result<Document, String> {
    let mut c = Document::default();
    let normalized = text.trim_start_matches('\u{FEFF}').replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();

    for pass in 0..3u8 {
        for &raw in &lines {
            if raw.is_empty() || raw.starts_with("//") {
                continue;
            }
            let t: Vec<&str> = raw.split('\t').collect();
            let id = t[0];
            if pass_of(id) != pass {
                continue;
            }
            match id {
                "VERSION" => c.version = tok(&t, 1).unwrap_or("").to_string(),
                "MUSIC" => c.music_id = tok(&t, 1).unwrap_or("").to_string(),
                "DIFFICULT" => c.difficulty = parse_int(&t, 1),
                "LEVEL" => c.level = parse_float(&t, 1),
                "CREATOR" => c.designer = tok(&t, 1).unwrap_or("").to_string(),
                "BPM_DEF" => c.main_bpm = parse_float(&t, 2),
                "MET_DEF" => {
                    c.meter_denominator = parse_int(&t, 1);
                    c.meter_numerator = parse_int(&t, 2);
                }
                "RESOLUTION" => {}
                "CLK_DEF" => c.click_cutoff = scale_tick(parse_int(&t, 1), 384),
                "CLK" => c.clicks.push(node_tick(&t)),
                "PROGJUDGE_BPM" => {
                    let pbpm = parse_float(&t, 1);
                    if pbpm > 0.0 {
                        c.prog_judge_bpm = pbpm;
                    }
                }
                "PROGJUDGE_AER" => c.prog_judge_aer = parse_float(&t, 1),
                "BPM" => c.events.push(Event {
                    kind: EventKind::Bpm,
                    tick: node_tick(&t),
                    length: 0,
                    value: parse_float(&t, 3),
                    numerator: 0,
                    denominator: 0,
                    timeline: 0,
                }),
                "MET" => c.events.push(Event {
                    kind: EventKind::Meter,
                    tick: node_tick(&t),
                    length: 0,
                    value: 0.0,
                    denominator: parse_int(&t, 3),
                    numerator: parse_int(&t, 4),
                    timeline: 0,
                }),
                "SLP" | "SFL" | "DCM" => c.events.push(Event {
                    kind: if id == "DCM" { EventKind::Speed } else { EventKind::Scroll },
                    tick: node_tick(&t),
                    length: scale_tick(parse_int(&t, 3), c.resolution),
                    value: parse_float(&t, 4),
                    numerator: 0,
                    denominator: 0,
                    timeline: if id == "SLP" { parse_int(&t, 5) } else { 0 },
                }),
                "STP" => c.events.push(Event {
                    kind: EventKind::Scroll,
                    tick: node_tick(&t),
                    length: scale_tick(parse_int(&t, 3), c.resolution),
                    value: 0.0,
                    numerator: 0,
                    denominator: 0,
                    timeline: 0,
                }),
                "ASO" | "HHD" | "HHX" => {
                    return Err(format!(
                        "{id} is recognized by C2S 2.50 but is not implemented by the player"
                    ));
                }
                _ => {
                    if let Some(note) = read_note(id, &t, &c) {
                        c.notes.push(note);
                    }
                }
            }
        }
    }

    resolve_pairs(&mut c.notes);
    let mut remap: Vec<Option<usize>> = vec![None; c.notes.len()];
    let mut accepted = Vec::with_capacity(c.notes.len());
    for i in 0..c.notes.len() {
        let mut note = c.notes[i].clone();
        if note.has_parent() {
            note.parent = note.parent.and_then(|p| remap[p]);
            if note.parent.is_none() {
                continue;
            }
        }
        remap[i] = Some(accepted.len());
        accepted.push(note);
    }
    c.notes = accepted;
    c.events.sort_by_key(|e| e.tick);
    recompute_bpm(&mut c);
    Ok(c)
}
