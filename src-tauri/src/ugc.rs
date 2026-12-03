// Convert C2S to HITOMIRI-compatible UGC v8.

use crate::c2s::{self, Document, Effect, Event, EventKind, Kind, Note};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

#[derive(Debug, Clone)]
pub struct UgcSongMeta {
    pub id: i32,
    pub release_tag_id: i32,
    pub star_difficulty: u8,
    pub title: String,
    pub sort: String,
    pub artist: String,
    pub genre: String,
    pub jacket: String,
    pub bgm_file: String,
    pub release_date: String,
    pub release_tag: String,
    pub chart_version: String,
    pub world_end_attribute: String,
    pub preview_start: f64,
    pub preview_stop: f64,
}

#[derive(Debug, Clone)]
pub struct UgcChartMeta {
    pub official_difficulty: u8,
    pub level: String,
    pub constant: f64,
    pub designer: String,
    pub default_bpm: f64,
}

struct Chain {
    root: usize,
    kind: Kind,
    segments: Vec<usize>,
}

struct Timelines {
    regions: Vec<Note>,
    current: i32,
}

impl Timelines {
    fn new(c: &Document) -> Self {
        let ids: HashSet<i32> = c
            .events
            .iter()
            .filter(|e| e.kind == EventKind::Scroll && e.timeline > 0)
            .map(|e| e.timeline)
            .collect();
        let regions = c
            .notes
            .iter()
            .filter(|n| n.kind == Kind::Region && n.timeline > 0 && ids.contains(&n.timeline))
            .cloned()
            .collect();
        Self {
            regions,
            current: 0,
        }
    }

    fn select(&mut self, out: &mut String, tick: i64, lane: i32, width: i32) {
        let mut next = 0;
        for r in &self.regions {
            if r.timeline > next
                && tick * 2 + 5 >= r.tick * 2
                && tick * 2 + 5 < (r.tick + r.length) * 2
                && lane >= r.lane
                && lane + width <= r.lane + r.width
            {
                next = r.timeline;
            }
        }
        if next != self.current {
            line(out, &format!("@USETIL\t{next}"));
            self.current = next;
        }
    }

    fn select_note(&mut self, out: &mut String, n: &Note) {
        self.select(out, n.tick, n.lane, n.width);
    }
}

fn line(out: &mut String, text: &str) {
    out.push_str(text);
    out.push('\n');
}

fn f5(x: f64) -> String {
    // JavaScript's toFixed serializes both signs of zero as 0.
    let value = if x == 0.0 { 0.0 } else { x };
    format!("{value:.5}")
}

fn digit(value: i32) -> Result<char, String> {
    let code = match value {
        0..=9 => b'0' as i32 + value,
        10..=35 => b'A' as i32 + value - 10,
        -256..=-1 => 0xE000 - value - 1,
        36..=291 => 0xE100 + value - 36,
        -2048..=-257 => 0xE200 - value - 257,
        292..=4387 => 0xE900 + value - 292,
        _ => {
            return Err(format!(
                "Coordinate outside UGC v8 PrivateDigit range: {value}"
            ))
        }
    };
    Ok(char::from_u32(code as u32).unwrap())
}

fn fmt_height(value: f64) -> Result<String, String> {
    let raw = value.round() as i32;
    Ok(format!(
        "{}{}",
        digit(raw.div_euclid(36))?,
        digit(raw.rem_euclid(36))?
    ))
}

struct BarSection {
    tick: i64,
    measure: i64,
    size: i64,
}

// C2S positions are absolute ticks on a fixed grid. MET resets the guide
// sequence at its own tick. A partial guide span becomes a short UGC bar.
struct Bars {
    sections: Vec<BarSection>,
    clicks: BTreeSet<i64>,
}

impl Bars {
    fn new(chart: &Document, out: &mut String) -> Self {
        let mut meters = BTreeMap::from([(0, (chart.meter_numerator, chart.meter_denominator))]);
        for event in &chart.events {
            if event.kind == EventKind::Meter {
                meters.insert(event.tick, (event.numerator, event.denominator));
            }
        }
        let entries: Vec<_> = meters.into_iter().collect();
        let mut sections = Vec::new();
        let mut clicks: BTreeSet<_> = chart.clicks.iter().copied().collect();
        let mut measure = 0;
        let mut add = |tick, size, count, numerator: i64, denominator| {
            sections.push(BarSection {
                tick,
                measure,
                size,
            });
            // Non-binary bar lengths can round just below an integer before
            // HITOMIRI floors the measure start. Bias only those ratios upward.
            let value = if size % 15 == 0 {
                numerator.to_string()
            } else {
                format!("{numerator}.{numerator:013}")
            };
            line(out, &format!("@BEAT\t{measure}\t{value}\t{denominator}"));
            measure += count;
        };
        for (i, &(tick, (numerator, denominator))) in entries.iter().enumerate() {
            let end = entries.get(i + 1).map(|entry| entry.0);
            let (numerator, denominator) = (i64::from(numerator), i64::from(denominator));
            if tick * 2 + 5 < chart.click_cutoff * 2 {
                clicks.insert(tick);
            }
            let size = if denominator > 0 {
                384 * numerator / denominator * 5
            } else {
                0
            };
            if size <= 0 {
                add(tick, 0, 0, 0, 4);
                break;
            }
            let beat = 384 / denominator * 5;
            if beat > 0 {
                let mut click = tick + beat;
                while end.is_none_or(|end| click < end) && click * 2 + 5 < chart.click_cutoff * 2 {
                    clicks.insert(click);
                    click += beat;
                }
            }
            let count = end.map_or(1, |end| (end - tick) / size);
            if count > 0 {
                let exact = numerator * 1920 == size * denominator;
                let (n, d) = if exact {
                    (numerator, denominator)
                } else {
                    (size, 1920)
                };
                add(tick, size, count, n, d);
            }
            if let Some(end) = end {
                let remainder = (end - tick) % size;
                if remainder > 0 {
                    add(end - remainder, remainder, 1, remainder, 1920);
                }
            }
        }
        Self { sections, clicks }
    }

    fn position(&self, tick: i64) -> String {
        let section = self
            .sections
            .iter()
            .rev()
            .find(|bar| bar.tick <= tick)
            .unwrap();
        let offset = tick - section.tick;
        let advance = if section.size == 0 {
            0
        } else {
            offset / section.size
        };
        format!(
            "{}'{}",
            section.measure + advance,
            offset - advance * section.size
        )
    }
}

pub fn map_difficulty(original: u8) -> u8 {
    match original {
        4 => 5,
        5 => 4,
        other => other,
    }
}

pub fn star_level(raw: u8) -> &'static str {
    match raw {
        1 => "1",
        3 => "2",
        5 => "3",
        7 => "4",
        9 => "5",
        _ => "",
    }
}

fn emit_duration<F>(out: &mut String, values: &[&Event], format: F)
where
    F: Fn(i64, f64) -> String,
{
    let mut sorted: Vec<&Event> = values.to_vec();
    sorted.sort_by_key(|e| (e.tick, e.length));
    let mut transitions: Vec<(i64, f64)> = Vec::with_capacity(sorted.len() * 2);
    for (i, e) in sorted.iter().enumerate() {
        let end = e.tick + e.length;
        transitions.push((e.tick, e.value));
        let mut restored = 1.0;
        let mut best_key: Option<(i64, usize)> = None;
        for (j, item) in sorted.iter().enumerate() {
            if j == i {
                continue;
            }
            if item.tick <= end && item.tick + item.length > end {
                let key = (item.tick, j);
                if best_key.map_or(true, |bk| key > bk) {
                    best_key = Some(key);
                    restored = item.value;
                }
            }
        }
        transitions.push((end, restored));
    }
    transitions.sort_by_key(|p| p.0);
    for (tick, speed) in transitions {
        line(out, &format(tick, speed));
    }
}

fn build_chains(notes: &[Note]) -> Vec<Chain> {
    let mut result: Vec<Chain> = Vec::new();
    let mut active: HashMap<(i64, i32, i32, bool), Vec<usize>> = HashMap::new();
    // A source AIR can claim one of two coincident slide ends. Leave that
    // branch terminal so UGC can attach the AIR without a carrier note.
    let air_parents: HashSet<_> = notes
        .iter()
        .filter_map(|note| note.parent)
        .filter(|&idx| notes[idx].kind == Kind::Slide)
        .collect();

    for (index, n) in notes.iter().enumerate() {
        if n.kind != Kind::Slide {
            continue;
        }
        let start = (n.tick, n.lane, n.width, n.no_line);
        let end = (n.end_tick, n.end_lane, n.end_width, n.no_line);
        let mut chain_idx = None;
        if let Some(pending) = active.get_mut(&start) {
            if !pending.is_empty() {
                let mut best = 0;
                for k in 1..pending.len() {
                    if result[pending[k]].root < result[pending[best]].root {
                        best = k;
                    }
                }
                chain_idx = Some(pending.remove(best));
                if pending.is_empty() {
                    active.remove(&start);
                }
            }
        }
        let cid = match chain_idx {
            Some(c) => c,
            None => {
                result.push(Chain {
                    root: index,
                    kind: n.kind,
                    segments: Vec::new(),
                });
                result.len() - 1
            }
        };
        result[cid].segments.push(index);
        if !air_parents.contains(&index) {
            active.entry(end).or_default().push(cid);
        }
    }

    for kind in [Kind::AirSlide, Kind::AirHold] {
        let mut children: HashMap<usize, Vec<usize>> = HashMap::new();
        for (i, n) in notes.iter().enumerate() {
            if n.kind == kind {
                if let Some(p) = n.parent {
                    if notes[p].kind == kind {
                        children.entry(p).or_default().push(i);
                    }
                }
            }
        }
        let mut visited = HashSet::<usize>::new();
        let add_chain = |start: usize, visited: &mut HashSet<usize>, result: &mut Vec<Chain>| {
            let mut chain = Chain {
                root: start,
                kind,
                segments: Vec::new(),
            };
            let mut current = start;
            while visited.insert(current) {
                chain.segments.push(current);
                let Some(list) = children.get(&current) else {
                    break;
                };
                let Some(&next) = list.iter().find(|idx| !visited.contains(idx)) else {
                    break;
                };
                current = next;
            }
            result.push(chain);
        };

        for (i, n) in notes.iter().enumerate() {
            if n.kind == kind
                && !visited.contains(&i)
                && n.parent.map_or(true, |p| notes[p].kind != kind)
            {
                add_chain(i, &mut visited, &mut result);
            }
        }
        for (i, n) in notes.iter().enumerate() {
            if n.kind == kind && !visited.contains(&i) {
                add_chain(i, &mut visited, &mut result);
            }
        }
    }

    let mut crash: HashMap<(i64, i32, i32, u64, char, &'static str, i64), VecDeque<usize>> =
        HashMap::new();
    for (index, n) in notes.iter().enumerate() {
        if n.kind != Kind::AirCrash {
            continue;
        }
        let cc = c2s::crash_color(n.color);
        let start = (
            n.tick,
            n.lane,
            n.width,
            n.height.to_bits(),
            cc,
            n.axis,
            n.density,
        );
        let end = (
            n.end_tick,
            n.end_lane,
            n.end_width,
            n.end_height.to_bits(),
            cc,
            n.axis,
            n.density,
        );
        let mut chain_idx = None;
        if let Some(q) = crash.get_mut(&start) {
            chain_idx = q.pop_front();
            if q.is_empty() {
                crash.remove(&start);
            }
        }
        let cid = match chain_idx {
            Some(c) => c,
            None => {
                result.push(Chain {
                    root: index,
                    kind: n.kind,
                    segments: Vec::new(),
                });
                result.len() - 1
            }
        };
        result[cid].segments.push(index);
        crash.entry(end).or_default().push_back(cid);
    }

    result
}

struct Point<'a> {
    note: &'a Note,
    end_lane: i32,
    end_width: i32,
}

fn emit_chain(
    out: &mut String,
    root: &Note,
    chain: &Chain,
    bars: &Bars,
    timelines: &mut Timelines,
    segments: &[Point<'_>],
) -> Result<(), String> {
    timelines.select_note(out, root);
    let head = format!("#{}:", bars.position(root.tick));
    let lane = format!("{}{}", digit(root.lane)?, digit(root.width)?);
    let moving_hold = chain.kind == Kind::AirHold
        && segments
            .iter()
            .any(|p| p.end_lane != root.lane || p.end_width != root.width);
    let body = match chain.kind {
        Kind::Slide => format!("s{lane}"),
        Kind::AirSlide => format!(
            "S{lane}{}{}",
            fmt_height(root.height)?,
            c2s::air_color(root.color)
        ),
        Kind::AirHold if moving_hold => {
            format!("S{lane}{}{}", fmt_height(80.)?, c2s::air_color(root.color))
        }
        Kind::AirHold => format!("H{lane}{}", c2s::air_color(root.color)),
        Kind::AirCrash => {
            let height = fmt_height(root.height)?;
            let color = c2s::crash_color(root.color);
            if root.axis == "Trace" {
                format!("T{lane}{height}{color}")
            } else {
                let axis = match root.axis {
                    "AxisY" => 'Y',
                    "AxisZ" => 'Z',
                    _ => 'N',
                };
                let interval = if root.density >= i32::MAX as i64 {
                    "$".to_string()
                } else {
                    root.density.max(0).to_string()
                };
                format!("C{lane}{height}{color}{axis},{interval}")
            }
        }
        _ => unreachable!(),
    };
    line(out, &format!("{head}{body}"));

    for (i, point) in segments.iter().enumerate() {
        let n = point.note;
        timelines.select(out, n.end_tick, point.end_lane, point.end_width);
        let joint = match (chain.kind, n.control, n.no_line) {
            (Kind::AirCrash, _, _) => 'c',
            (Kind::Slide, true, true) => 'N',
            (Kind::Slide, false, true) => 'n',
            (Kind::AirHold, _, _) if moving_hold && i + 1 < segments.len() => 's',
            (_, true, _) => 'c',
            _ => 's',
        };
        let offset = n.end_tick - root.tick;
        if chain.kind == Kind::AirHold && !moving_hold {
            line(out, &format!("#{offset}>{joint}"));
        } else {
            let suffix = if matches!(chain.kind, Kind::AirSlide | Kind::AirCrash) {
                fmt_height(n.end_height)?
            } else if moving_hold {
                fmt_height(80.)?
            } else {
                String::new()
            };
            line(
                out,
                &format!(
                    "#{offset}>{joint}{}{}{suffix}",
                    digit(point.end_lane)?,
                    digit(point.end_width)?
                ),
            );
        }
    }
    Ok(())
}

fn emit_single(
    out: &mut String,
    n: &Note,
    bars: &Bars,
    timelines: &mut Timelines,
) -> Result<(), String> {
    timelines.select_note(out, n);
    let prefix = format!("#{}:", bars.position(n.tick));
    let lane = format!("{}{}", digit(n.lane)?, digit(n.width)?);
    match n.kind {
        Kind::Tap | Kind::Slide => {
            // A zero-length slide retains its ground judgment.
            if let Some(effect) = n.ex {
                line(out, &format!("{prefix}x{lane}{}", c2s::effect_code(effect)));
            } else {
                line(out, &format!("{prefix}t{lane}"));
            }
        }
        Kind::Damage => line(out, &format!("{prefix}d{lane}")),
        Kind::Flick => line(out, &format!("{prefix}f{lane}L")),
        Kind::ExTap => line(
            out,
            &format!(
                "{prefix}x{lane}{}",
                c2s::effect_code(n.ex.unwrap_or(Effect::Up))
            ),
        ),
        Kind::Hold => {
            if n.end_tick > n.tick {
                line(out, &format!("{prefix}h{lane}"));
                timelines.select(out, n.end_tick, n.lane, n.width);
                line(out, &format!("#{}>s", n.end_tick - n.tick));
            } else if let Some(effect) = n.ex {
                line(out, &format!("{prefix}x{lane}{}", c2s::effect_code(effect)));
            } else {
                line(out, &format!("{prefix}t{lane}"));
            }
        }
        Kind::Air | Kind::AirHold | Kind::AirSlide => line(
            out,
            &format!("{prefix}a{lane}{}{}", n.direction, c2s::air_color(n.color)),
        ),
        _ => unreachable!(),
    }
    Ok(())
}

pub fn emit(chart: &Document, song: &UgcSongMeta, info: &UgcChartMeta) -> Result<String, String> {
    let mut b = String::with_capacity(64 * 1024);
    let difficulty = map_difficulty(info.official_difficulty);
    let level = if info.official_difficulty == 5 {
        star_level(song.star_difficulty).to_string()
    } else {
        info.level.clone()
    };
    let designer = if info.designer.is_empty() {
        &chart.designer
    } else {
        &info.designer
    };
    let bpm = if chart.main_bpm > 0.0 {
        chart.main_bpm
    } else if info.default_bpm > 0.0 {
        info.default_bpm
    } else {
        120.0
    };

    line(&mut b, "@VER\t8");
    line(&mut b, "@EXVER\t2");
    line(&mut b, "'PenguinTools dialect: original");
    line(&mut b, "'PenguinTools editor: extended");
    line(&mut b, "'MGR_ORIGIN=ZERO_V1");
    line(&mut b, &format!("@TITLE\t{}", song.title));
    line(&mut b, &format!("@SORT\t{}", song.sort));
    line(&mut b, &format!("@ARTIST\t{}", song.artist));
    if !song.genre.trim().is_empty() {
        line(&mut b, &format!("@GENRE\t{}", song.genre.trim()));
    }
    line(&mut b, &format!("@CHARTVER\t{}", song.chart_version.trim()));
    line(&mut b, &format!("@DESIGN\t{designer}"));
    line(&mut b, &format!("@DIFF\t{difficulty}"));
    if difficulty == 4 && !song.world_end_attribute.is_empty() {
        line(&mut b, &format!("@WEATTR\t{}", song.world_end_attribute));
    }
    line(&mut b, &format!("@LEVEL\t{level}"));
    if info.constant > 0.0 {
        line(&mut b, &format!("@CONST\t{}", info.constant));
    }
    // Exact decimal integer SONGID matching OptionMusicBackend + OptionUgc.Emit.
    line(&mut b, &format!("@SONGID\t{}", song.id));
    line(&mut b, &format!("@RLDATE\t{}", song.release_date));
    if !song.release_tag.is_empty() {
        line(
            &mut b,
            &format!("@RELTAG\t{}\t{}", song.release_tag_id, song.release_tag),
        );
    }
    let bgm = if song.bgm_file.is_empty() {
        "audio.wav"
    } else {
        &song.bgm_file
    };
    line(&mut b, &format!("@BGM\t{bgm}"));
    line(&mut b, "@BGMOFS\t0.00000");
    line(
        &mut b,
        &format!(
            "@BGMPRV\t{}\t{}",
            f5(song.preview_start),
            f5(song.preview_stop)
        ),
    );
    line(&mut b, &format!("@JACKET\t{}", song.jacket));

    for v in [
        "@BGIMG\t",
        "@BGMODE\tPASSIVE\tFALSE",
        "@FLDCOL\t-1",
        "@FLDIMG\t",
        "@FLAG\tDIFFTTL\tFALSE",
        "@FLAG\tSOFFSET\tFALSE",
        "@FLAG\tCLICK\tFALSE",
        "@FLAG\tEXLONG\tTRUE",
        "@FLAG\tBGMWCMP\tFALSE",
        "@FLAG\tHIPRECISION\tTRUE",
        "@TICKS\t480",
    ] {
        line(&mut b, v);
    }
    line(&mut b, &format!("@MAINBPM\t{}", f5(bpm)));

    let bars = Bars::new(chart, &mut b);
    for e in &chart.events {
        if e.kind == EventKind::Bpm {
            line(
                &mut b,
                &format!("@BPM\t{}\t{}", bars.position(e.tick), f5(e.value)),
            );
        }
    }

    let speed_events: Vec<&Event> = chart
        .events
        .iter()
        .filter(|e| e.kind == EventKind::Speed)
        .collect();
    emit_duration(&mut b, &speed_events, |tick, speed| {
        format!("@SPDMOD\t{}\t{}", bars.position(tick), f5(speed))
    });

    let til_ids: BTreeSet<i32> = chart
        .events
        .iter()
        .filter(|e| e.kind == EventKind::Scroll)
        .map(|e| e.timeline.max(0))
        .collect();
    for id in til_ids {
        let sc: Vec<&Event> = chart
            .events
            .iter()
            .filter(|e| e.kind == EventKind::Scroll && e.timeline.max(0) == id)
            .collect();
        emit_duration(&mut b, &sc, |tick, speed| {
            format!("@TIL\t{id}\t{}\t{}", bars.position(tick), f5(speed))
        });
    }

    line(&mut b, "@MAINTIL\t0");
    line(&mut b, "@ENDHEAD");
    let mut timelines = Timelines::new(chart);
    let chains = build_chains(&chart.notes);
    let mut owners = vec![None; chart.notes.len()];
    let mut segments = Vec::new();
    for (ci, chain) in chains.iter().enumerate() {
        let mut previous = chart.notes[chain.root].tick;
        let mut points = Vec::new();
        for (i, &index) in chain.segments.iter().enumerate() {
            owners[index] = Some(ci);
            let note = &chart.notes[index];
            let next = chain.segments.get(i + 1).map_or(note, |&j| &chart.notes[j]);
            let (end_lane, end_width) = if chain.kind == Kind::AirHold {
                (next.lane, next.width)
            } else {
                (note.end_lane, note.end_width)
            };
            let point = Point {
                note,
                end_lane,
                end_width,
            };
            if note.end_tick > previous {
                points.push(point);
                previous = note.end_tick;
            } else if note.end_tick == previous {
                if let Some(last) = points.last_mut() {
                    *last = point;
                }
            }
        }
        segments.push(points);
    }

    // The parser derives AttachKind from the previous row and only attaches to
    // ground singles or to the final endpoint of a ground long note.
    let mut attached = HashMap::new();
    for (i, note) in chart
        .notes
        .iter()
        .enumerate()
        .filter(|(_, n)| n.has_parent())
    {
        let Some(parent_idx) = note.parent else {
            continue;
        };
        let parent = &chart.notes[parent_idx];
        if parent.has_parent() || owners[i].is_some_and(|ci| chains[ci].root != i) {
            continue;
        }
        let ground = owners[parent_idx];
        let parent_index = ground.map_or(parent_idx, |ci| chains[ci].root);
        let root = &chart.notes[parent_index];
        let (tick, lane, width) = if let Some(end) = ground.and_then(|ci| segments[ci].last()) {
            (end.note.end_tick, end.end_lane, end.end_width)
        } else {
            (
                if parent.kind == Kind::Hold {
                    parent.tick.max(parent.end_tick)
                } else {
                    root.tick
                },
                root.lane,
                root.width,
            )
        };
        if (note.tick, note.lane, note.width) == (tick, lane, width) {
            attached.entry(parent_index).or_insert(i);
        }
    }

    let mut order: Vec<_> = (0..chart.notes.len()).collect();
    order.sort_by_key(|&i| (chart.notes[i].tick, i));
    // One exact ExTap supplies every coincident long head in the native
    // parser. Its reverse-order Air lookup must see authored ExTaps first.
    let key_of = |n: &Note| (n.tick, n.lane, n.width);
    let air_ex_keys: HashSet<_> = attached
        .keys()
        .map(|&i| &chart.notes[i])
        .filter(|n| n.kind == Kind::ExTap)
        .map(key_of)
        .collect();
    let mut ex_heads = Vec::new();
    let mut seen = HashSet::new();
    for &i in &order {
        let n = &chart.notes[i];
        let is_long_head = n.kind == Kind::Hold && n.end_tick > n.tick
            || owners[i].is_some_and(|ci| {
                n.kind == Kind::Slide && chains[ci].root == i && !segments[ci].is_empty()
            });
        if let Some(effect) = n.ex.filter(|_| is_long_head && seen.insert(key_of(n))) {
            ex_heads.push((n, effect));
        }
    }
    let emit_ex_heads =
        |out: &mut String, timelines: &mut Timelines, early| -> Result<(), String> {
            for &(n, effect) in &ex_heads {
                if air_ex_keys.contains(&key_of(n)) != early {
                    continue;
                }
                timelines.select_note(out, n);
                line(
                    out,
                    &format!(
                        "#{}:x{}{}{}",
                        bars.position(n.tick),
                        digit(n.lane)?,
                        digit(n.width)?,
                        c2s::effect_code(effect)
                    ),
                );
            }
            Ok(())
        };
    emit_ex_heads(&mut b, &mut timelines, true)?;

    let mut emit = |i: usize| -> Result<(), String> {
        let n = &chart.notes[i];
        if let Some(ci) = owners[i].filter(|&ci| !segments[ci].is_empty()) {
            emit_chain(&mut b, n, &chains[ci], &bars, &mut timelines, &segments[ci])?;
        } else if n.kind != Kind::AirCrash {
            emit_single(&mut b, n, &bars, &mut timelines)?;
        }
        Ok(())
    };
    for i in order {
        let n = &chart.notes[i];
        if n.kind == Kind::Region
            || n.has_parent()
            || owners[i].is_some_and(|ci| chains[ci].root != i)
        {
            continue;
        }
        emit(i)?;
        if let Some(&child) = attached.get(&i) {
            emit(child)?;
        }
    }
    emit_ex_heads(&mut b, &mut timelines, false)?;
    for &tick in &bars.clicks {
        line(&mut b, &format!("#{}:c", bars.position(tick)));
    }
    Ok(b)
}

pub fn update_ugc_header(ugc_text: &str, directive: &str, new_value: Option<&str>) -> String {
    let key = format!("@{directive}");
    let prefix = format!("{key}\t");
    let mut lines: Vec<&str> = ugc_text.split('\n').collect();
    let end = lines
        .iter()
        .position(|l| l.trim_end() == "@ENDHEAD")
        .or_else(|| lines.iter().position(|l| l.starts_with('#')))
        .unwrap_or(lines.len());
    let mut body = lines.split_off(end);
    let index = lines.iter().position(|l| l.starts_with(&prefix) || l.trim_end() == key);
    lines.retain(|l| !l.starts_with(&prefix) && l.trim_end() != key);
    let updated = new_value.map(|value| format!("{prefix}{value}"));
    if let Some(value) = updated.as_deref() {
        lines.insert(index.unwrap_or(lines.len()), value);
    }
    lines.append(&mut body);
    lines.join("\n")
}

pub fn replace_ugc_header(ugc_text: &str, directive: &str, new_value: &str) -> String {
    update_ugc_header(ugc_text, directive, Some(new_value))
}
