using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using Hitomiri.Core;

static class CheckHitomiri
{
    static int Main(string[] args)
    {
        var root = args[0];
        string Host(string path) => Path.Combine(root, path.Trim('/'));
        OriginalDirectoryEntry[] List(string path) =>
            Directory.Exists(Host(path)) ? Directory.EnumerateFileSystemEntries(Host(path))
                .Select(file => new OriginalDirectoryEntry {
                    Name = Path.GetFileName(file), IsDirectory = Directory.Exists(file)
                }).ToArray() : null;
        string Read(string path) => File.ReadAllText(Host(path));

        using var doc = JsonDocument.Parse(File.ReadAllText(Host("manifest.json")));
        var songs = doc.RootElement.EnumerateArray().ToArray();
        var scanned = OriginalMusicScan.Scan(List, Read).ToDictionary(song => song.Id);
        int count = 0, parseErrors = 0, metadataErrors = 0, timingErrors = 0, noteErrors = 0, absorbedEx = 0;
        foreach (var song in songs)
        {
            var id = song.GetProperty("id").GetString();
            var category = song.GetProperty("category").GetString();
            var version = song.GetProperty("version").GetString();
            var charts = song.GetProperty("charts").EnumerateArray().ToArray();
            // Same gate as OriginalMusicLibrary.ResolveCategory in Runtime.
            if (!scanned.TryGetValue(id, out var folder) || !folder.HasAuthoredGenre || folder.ChartVersion == "" ||
                folder.Genre != category || MusicSorting.ChartVersionGroup(folder.ChartVersion) != version ||
                folder.Charts.Count != charts.Length)
            {
                Console.Error.WriteLine("Song grouping mismatch: " + id);
                metadataErrors++;
            }

            foreach (var expected in charts)
            {
                var file = expected.GetProperty("file").GetString();
                var text = Read(file);
                var header = OriginalMusicScan.ReadHeader(text, false);
                if (header.Id != id || header.Genre != category || header.ChartVersion != version ||
                    header.Difficulty != expected.GetProperty("difficulty").GetInt32())
                {
                    Console.Error.WriteLine("Header mismatch: " + file);
                    metadataErrors++;
                }
                try
                {
                    var chart = UgcParser.Parse(text);
                    var boundaryTicks = expected.GetProperty("boundaries").EnumerateArray().Select(t => t.GetDouble()).ToArray();
                    var lastTick = chart.Notes.Select(n => n.Segments.Count == 0 ? n.Tick : n.Segments.Last().Tick).DefaultIfEmpty(0).Max();
                    var actualBoundaries = chart.Boundaries.Select(b => b.Tick).ToArray();
                    var tempos = expected.GetProperty("tempos").EnumerateArray().Select(t => (t[0].GetDouble(), t[1].GetDouble()));
                    // A file may have no BPM at zero. The modern format then inserts MAINBPM there.
                    var actualTempos = chart.Tempos.Select(t => (t.Tick, Math.Round(t.Value, 5)));
                    if (tempos.All(t => t.Item1 > 0)) actualTempos = actualTempos.Skip(1);
                    if (!actualBoundaries.SequenceEqual(boundaryTicks.Where(t => t <= lastTick)) ||
                        !actualTempos.SequenceEqual(tempos.Select(t => (t.Item1, Math.Round(t.Item2, 5)))))
                    {
                        if (timingErrors < 12)
                        {
                            var want = boundaryTicks.Where(t => t <= lastTick).ToArray();
                            var mismatch = actualBoundaries.Zip(want).FirstOrDefault(pair => pair.First != pair.Second);
                            var bpmMismatch = actualTempos.Zip(tempos).FirstOrDefault(pair => pair.First != pair.Second);
                            Console.Error.WriteLine($"Timing mismatch: {file}, end={lastTick}, boundaries {actualBoundaries.Length}/{want.Length}, first={mismatch}, tempo {actualTempos.Count()}/{tempos.Count()}, first={bpmMismatch}, BEAT={string.Join(";", text.Split('\n').Where(l => l.StartsWith("@BEAT")).Take(8))}");
                        }
                        timingErrors++;
                    }
                    var taps = expected.GetProperty("taps").EnumerateArray().Select(t => (t[0].GetDouble(), t[1].GetDouble(), t[2].GetDouble()));
                    var actualTaps = chart.Notes.Where(n => n.Kind == NoteKind.Tap).Select(n => (n.Tick, n.Lane, n.Width));
                    var air = chart.Notes.Where(n => n.Kind >= NoteKind.AirUp && n.Kind <= NoteKind.AirDownRight)
                        .Select(n => (n.Tick, n.Lane, n.Width)).ToArray();
                    var airHeads = expected.GetProperty("airHeads").EnumerateArray()
                        .Select(t => (t[0].GetDouble(), t[1].GetDouble(), t[2].GetDouble())).ToArray();
                    var expectedEx = expected.GetProperty("exSingles").EnumerateArray()
                        .Select(t => (t[0].GetDouble(), t[1].GetDouble(), t[2].GetDouble()))
                        .GroupBy(key => key).ToDictionary(group => group.Key, group => group.Count());
                    var actualEx = chart.Notes.Where(n => n.Kind == NoteKind.ExTap || n.Kind >= NoteKind.ExTapCenter && n.Kind <= NoteKind.ExTapInOut)
                        .GroupBy(n => (n.Tick, n.Lane, n.Width)).ToDictionary(group => group.Key, group => group.Count());
                    var longEx = chart.Notes.Where(n => n.ExHead && (n.Kind == NoteKind.Hold || n.Kind == NoteKind.Slide))
                        .Select(n => (n.Tick, n.Lane, n.Width)).ToHashSet();
                    // Exact authored EX taps can become long heads under native EXLONG.
                    // Every surviving stand-alone EX judgment needs a source note.
                    var extra = actualEx.Where(pair => pair.Value > expectedEx.GetValueOrDefault(pair.Key)).ToArray();
                    var missing = expectedEx.Where(pair => pair.Value > actualEx.GetValueOrDefault(pair.Key)).ToArray();
                    absorbedEx += missing.Where(pair => longEx.Contains(pair.Key))
                        .Sum(pair => pair.Value - actualEx.GetValueOrDefault(pair.Key));
                    if (!taps.OrderBy(t => t).SequenceEqual(actualTaps.OrderBy(t => t)) || chart.Warnings.Count > 0 ||
                        !air.OrderBy(t => t).SequenceEqual(airHeads.OrderBy(t => t)) ||
                        extra.Length > 0 || missing.Any(pair => !longEx.Contains(pair.Key)))
                    {
                        if (noteErrors < 18) Console.Error.WriteLine($"Note mismatch: {file}, air {air.Length}/{airHeads.Length}, first missing AIR={airHeads.Except(air).FirstOrDefault()}, extra EX positions={extra.Length}, first extra={extra.FirstOrDefault()}, first tap diff={taps.Except(actualTaps).FirstOrDefault()}, warnings={string.Join(";", chart.Warnings)}");
                        noteErrors++;
                    }
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine(file + ": " + ex.Message);
                    parseErrors++;
                }
                count++;
            }
        }
        Console.WriteLine($"HITOMIRI checked {count} charts across {songs.Length} songs: {parseErrors} parse errors, {metadataErrors} metadata mismatches, {timingErrors} timing mismatches, {noteErrors} note mismatches.");
        Console.WriteLine($"Native EXLONG absorbed {absorbedEx} authored stand-alone EX taps into coincident long heads.");
        return scanned.Count != songs.Length || parseErrors + metadataErrors + timingErrors + noteErrors != 0 ? 1 : 0;
    }
}
