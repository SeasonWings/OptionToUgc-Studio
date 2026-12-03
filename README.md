# OptionToUgc Studio (Tauri 2 Desktop App)

Visual desktop studio built with **Tauri 2 (Rust + HTML5/CSS3/JS)** for converting Chunithm **Option** song packages (`Music.xml` + `*.c2s` + `cueFile/*.acb|.awb` + `.dds` jackets) into **UMIGURI / HITOMIRI UGC** song packages with guaranteed **`musicID` parity**, plus built-in **Jacket → PNG** and **WAV → MP3 (LAME)** conversion.

Requires **no .NET runtime** and **no Node.js** at runtime (uses the built-in Windows WebView2 runtime).

## Quick Start

- Double-click **`OptionToUgc-Studio.exe`** (or **`start.bat`**).
- The app automatically detects `..\option` if present; you can also pick any Option root, pack folder (`A000`, `A241`, ...), or single song folder with native Windows folder dialogs.

## Features

### 1. Option → UGC Converter (`Option → UGC 转换`)
- **Output Directory Format**:
  - **By Genre (`按分类`)**: `<output>/music/<分类>/music<id>/`
  - **By Version (`按版本`)**: `<output>/music/<版本>/music<id>/` (uses `ReleaseTag.xml` `<titleName>`, e.g. `CHUNITHM LUMINOUS PLUS`)
- **Guaranteed `musicID` Parity**:
  - Emits `@SONGID\t<id>` using the exact integer `<name><id>` parsed from `Music.xml` (matching HITOMIRI `OptionMusicBackend` + `OptionUgc.Emit`).
  - The desktop and Web converters rescan the output to verify the decimal song ID, difficulty set, directory, resolved category, and chart version.
- **HITOMIRI grouping**:
  - Writes the trimmed `ReleaseTag.xml` title to `@CHARTVER`, using the `Music.xml` release tag name when the title is unavailable. HITOMIRI groups empty versions under `HITOMIRI`.
  - The default `original` policy writes the Option genre. `folder` omits `@GENRE` so HITOMIRI uses the category directory. `group` writes the export group name into `@GENRE`. The default works with either directory layout because HITOMIRI uses an authored genre when both `@GENRE` and `@CHARTVER` are present.
  - The preview and conversion log show the category and version group. Older clients can still send `syncGenreHeader: true` for `group` or `false` for `original`.
- **Standard UGC v8**:
  - Uses musical bars with 480 ticks per beat. Mid-bar meter changes shorten the preceding bar while absolute note, tempo, and scroll positions remain on the original C2S grid.
  - Uses v8 private-use coordinate digits, hidden slide continuations, standard AirCrush axes and intervals, native Ex heads, and native Air attachment. Zero-length ground chains retain their head judgment.
- **Jacket Conversion (`曲绘转 PNG`)**:
  - Decodes Chunithm `.dds` jackets (uncompressed & BC1/BC2/BC3/BC4/BC5/BC7 via `image_dds`) to `.png` and updates `@JACKET` automatically, or preserves original `.dds`.
- **Audio Conversion (`WAV 转 MP3`)**:
  - Decodes CRIWARE `ACB/AWB/HCA` (with `SDHD` / `SDGS` / `SDHJ` presets or custom 64-bit HCA key) via `cridecoder` and encodes directly to **MP3** using multi-core `rayon` + LAME (`mp3lame-encoder`, selectable 320 / 256 / 192 / 128 kbps) while updating `@BGM\taudio.mp3`, or outputs lossless `audio.wav`.
  - At 256–320 kbps, disables LAME's polyphase lowpass filter to preserve full high-frequency bandwidth (up to Nyquist 22.05/24 kHz), feeds 24/32-bit int and 32-bit float WAV via native IEEE float PCM, eliminates leading blank CBR VBR-tag silence, and flushes cleanly without tail truncation.
- **Extras**:
  - Live `.ugc` header/body preview and in-app HCA audio audition drawer.
  - Optional per-song `.zip` archive export.

### 2. Standalone Media Toolbox (`媒体工具箱`)
- Multi-core batch conversion for any folder (recursively or flat) of:
  - **Jackets → PNG** (`.dds`, `.jpg`, `.jpeg`, `.bmp`, `.webp` → `.png`)
  - **WAV → MP3** (8/16/24/32-bit PCM & 32-bit float WAV → MP3 via LAME at 320 / 256 / 192 / 128 kbps)
- Optional automatic `@JACKET` / `@BGM` header synchronization in sibling `.ugc` files without touching `@SONGID`.
- Optional in-place source file cleanup after successful conversion.

## Build & Test from Source

```powershell
# Run Rust unit & integration tests (Option->UGC + PNG + MP3 + musicID parity + Batch Media)
npm run tauri:test

# Build optimized standalone Tauri desktop executable
npm run tauri:build
Copy-Item -Force src-tauri\target\release\option-to-ugc-studio.exe OptionToUgc-Studio.exe

# Optional: run pure-Node Web fallback tests
npm test
```

## GitHub Actions (Windows Build & Release)

- Every push to `main` and every pull request runs Node & Rust tests and uploads the built `OptionToUgc-Studio.exe` + portable `.zip` as a workflow artifact.
- Pushing a version tag (e.g. `git tag v1.0.0 && git push origin v1.0.0`) automatically publishes a GitHub Release with `OptionToUgc-Studio.exe`, `OptionToUgc-Studio-windows-x64.zip`, and `SHA256SUMS.txt`.

## License

Released under the [MIT License](LICENSE).


## Verify against the HITOMIRI parser

The corpus check compiles the pinned `98c8dd36` parser and scanner directly from Git, validates every `.c2s` in the Option root, then compares the Rust and Node UGC bytes. It uses temporary output and removes it after the run. Supply the local HITOMIRI Git checkout and Unity's Roslyn compiler. This check uses .NET 8 or later.

```powershell
./test/check-hitomiri.ps1 -ReferenceRepo <hitomiri-checkout> -OptionRoot <option-root> -Csc <unity-editor>/Data/DotNetSdkRoslyn/csc.dll
```

HITOMIRI can absorb an authored EX tap that exactly overlaps a Hold or Slide head into that long note under `EXLONG`. The corpus check accounts for that native behavior and checks for additional scoring EX taps.
