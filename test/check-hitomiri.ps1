param (
    [Parameter(Mandatory)][string]$ReferenceRepo,
    [Parameter(Mandatory)][string]$OptionRoot,
    [Parameter(Mandatory)][string]$Csc,
    [string]$Revision = '98c8dd368dfac050bdb1cc2f2c082511bdc4af11'
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$runtime = dotnet --list-runtimes | ForEach-Object {
    if ($_ -match '^Microsoft\.NETCore\.App (\d+\.\d+\.\d+) \[(.+)\]$') {
        [pscustomobject]@{ Version = [version]$Matches[1]; Directory = Join-Path $Matches[2] $Matches[1] }
    }
} | Where-Object { $_.Version.Major -ge 8 } | Sort-Object Version | Select-Object -First 1
if (!$runtime) { throw 'The validator needs .NET 8 or later.' }

$optionTempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$optionCheckRoot = [IO.Path]::GetFullPath((Join-Path $optionTempRoot ('option-ugc-check-' + [Guid]::NewGuid())))
if (![string]::Equals([IO.Path]::GetDirectoryName($optionCheckRoot), $optionTempRoot.TrimEnd('\', '/'), [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The validation destination must be inside the temporary directory.'
}
New-Item -Path $optionCheckRoot -ItemType Directory | Out-Null
try {
    $sourceNames = @(
        'UgcParser', 'UgcFormat', 'UgcParser.Extensions', 'Chart', 'FieldMeasureBoundary',
        'FieldProjection', 'SlideGeometry', 'TempoMap', 'OriginalMusicScan', 'MusicSorting',
        'OriginalTable', 'OriginalFileBridge', 'OriginalJson', 'OriginalWin32Path', 'NativeScriptNumber', 'OriginalArchive', 'OriginalArchive.Build', 'OriginalFileClient',
        'OriginalLayeredFileBackend', 'OriginalLayeredPaths', 'OriginalArchiveDirectories',
        'OriginalNativeResourcePath', 'OriginalFileMetadata'
    )
    $sources = foreach ($name in $sourceNames) {
        $dest = Join-Path $optionCheckRoot "$name.cs"
        git -C $ReferenceRepo show "$($Revision):Unity/Assets/HITOMIRI/Core/$name.cs" | Set-Content -LiteralPath $dest -Encoding utf8
        $dest
    }
    $references = foreach ($file in Get-ChildItem -LiteralPath $runtime.Directory -Filter '*.dll') {
        try { $null = [Reflection.AssemblyName]::GetAssemblyName($file.FullName) }
        catch [BadImageFormatException] { continue }
        "/reference:$($file.FullName)"
    }
    $dll = Join-Path $optionCheckRoot 'Validate.dll'
    dotnet --roll-forward Major $Csc /nologo /noconfig /nostdlib "/out:$dll" $references $sources (Join-Path $PSScriptRoot 'CheckHitomiri.cs')
    $config = @{ runtimeOptions = @{ framework = @{ name = 'Microsoft.NETCore.App'; version = $runtime.Version.ToString() } } }
    $config | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $optionCheckRoot 'Validate.runtimeconfig.json') -Encoding utf8
    node (Join-Path $PSScriptRoot 'export-corpus.mjs') $OptionRoot $optionCheckRoot
    dotnet $dll $optionCheckRoot

    $previous = $env:OPTION_UGC_TEST_CORPUS
    $previousOption = $env:OPTION_UGC_TEST_OPTION_ROOT
    try {
        $env:OPTION_UGC_TEST_OPTION_ROOT = $OptionRoot
        $env:OPTION_UGC_TEST_CORPUS = $optionCheckRoot
        cargo test --manifest-path (Join-Path $PSScriptRoot '../src-tauri/Cargo.toml') rust_and_node_match_the_corpus -- --nocapture
    } finally {
        $env:OPTION_UGC_TEST_CORPUS = $previous
        $env:OPTION_UGC_TEST_OPTION_ROOT = $previousOption
    }
} finally {
    Remove-Item -LiteralPath $optionCheckRoot -Recurse -Force
}
