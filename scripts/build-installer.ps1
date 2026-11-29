#Requires -Version 5.1
<#
.SYNOPSIS
  Enhanced MPV - self-contained Windows release packager.

.DESCRIPTION
  Stages a complete offline payload in dist\EnhancedMPV\:
    enhanced-mpv.exe (pre-stamped with rcedit), native-host\, mpv-config\,
    browser-extension\, yt-dlp.exe, node.exe, rcedit-x64.exe and scripts\.
  Verifies the staged payload with native-host\doctor.js in an isolated temp
  config, then compiles EnhancedMPV-Setup.exe with ISCC.exe when available.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\build-installer.ps1
#>
param(
  [string]$MpvSource,
  [string]$YtDlpSource,
  [string]$NodeSource,
  [string]$RceditSource,
  [switch]$SkipDoctor,
  [switch]$SkipCompile
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$Root = Split-Path -Parent $PSScriptRoot
$Dist = Join-Path $Root "dist"
$Stage = Join-Path $Dist "EnhancedMPV"
$Iss = Join-Path $Root "installer\enhanced-mpv.iss"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Step($Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Ensure-Dir($Path) { New-Item -ItemType Directory -Force -Path $Path | Out-Null }
function Reset-Dir($Path) { if (Test-Path $Path) { Remove-Item -LiteralPath $Path -Recurse -Force }; Ensure-Dir $Path }

function Copy-Tree($Source, $Destination, [string[]]$ExcludeNames = @()) {
  if (-not (Test-Path $Source -PathType Container)) { throw "Required source tree missing: $Source" }
  Ensure-Dir $Destination
  Get-ChildItem -LiteralPath $Source -Force | Where-Object {
    $_.Name -notin $ExcludeNames -and $_.Extension -ne ".pem"
  } | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $Destination -Recurse -Force }
}

function Resolve-Source([string]$Explicit, [string[]]$Names, [string[]]$Paths, [string]$Label) {
  if ($Explicit) {
    if (-not (Test-Path $Explicit -PathType Leaf)) { throw "$Label not found: $Explicit" }
    return (Resolve-Path -LiteralPath $Explicit).Path
  }
  foreach ($candidate in $Paths) {
    if ($candidate -and (Test-Path $candidate -PathType Leaf)) { return (Resolve-Path -LiteralPath $candidate).Path }
  }
  foreach ($name in $Names) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.CommandType -eq "Application") { return $cmd.Source }
  }
  throw "$Label was not found. Pass it explicitly (for example -$Label ...)."
}

$rceditUrl = "https://github.com/electron/rcedit/releases/download/v2.0.0/rcedit-x64.exe"
$localAppData = $env:LOCALAPPDATA
$mpv = Resolve-Source $MpvSource @("mpv.exe", "mpv") @(
  $env:MPV_PATH,
  (Join-Path $localAppData "EnhancedMPV\enhanced-mpv.exe"),
  (Join-Path $localAppData "Programs\EnhancedMPV\enhanced-mpv.exe"),
  (Join-Path $localAppData "Programs\mpv\mpv.exe"),
  "${env:ProgramFiles}\mpv\mpv.exe"
) "MpvSource"
$ytdlp = Resolve-Source $YtDlpSource @("yt-dlp.exe", "yt-dlp") @(
  (Join-Path $localAppData "Programs\EnhancedMPV\yt-dlp.exe"),
  (Join-Path $localAppData "Programs\mpv\yt-dlp.exe")
) "YtDlpSource"
$node = Resolve-Source $NodeSource @("node.exe") @(
  (Join-Path $Root "node.exe"),
  (Join-Path $Root "bin\node.exe"),
  "${env:ProgramFiles}\nodejs\node.exe"
) "NodeSource"

$rcedit = $null
foreach ($candidate in @(
    $RceditSource,
    (Join-Path $Root "rcedit-x64.exe"),
    (Join-Path $localAppData "EnhancedMPV\rcedit-x64.exe"),
    (Join-Path $localAppData "Programs\EnhancedMPV\rcedit-x64.exe")
  )) {
  if ($candidate -and (Test-Path $candidate -PathType Leaf)) { $rcedit = $candidate; break }
}

Write-Step "Resetting $Stage"
Reset-Dir $Stage

Write-Step "Staging native host, mpv config, extension, scripts and assets"
Copy-Tree (Join-Path $Root "native-host") (Join-Path $Stage "native-host")
Copy-Tree (Join-Path $Root "mpv-config") (Join-Path $Stage "mpv-config")
Copy-Tree (Join-Path $Root "browser-extension") (Join-Path $Stage "browser-extension")
Copy-Tree (Join-Path $Root "scripts") (Join-Path $Stage "scripts")
Copy-Tree (Join-Path $Root "assets") (Join-Path $Stage "assets")

Write-Step "Stamping player icon into a temp copy"
$icon = Join-Path $Stage "assets\enhanced-mpv.ico"
if (-not (Test-Path $icon -PathType Leaf)) { throw "Player icon is missing: $icon" }
if (-not $rcedit) {
  $rcedit = Join-Path $Stage "rcedit-x64.exe"
  Write-Host "rcedit not found locally; downloading it..."
  Invoke-WebRequest -UseBasicParsing -TimeoutSec 90 -Uri $rceditUrl -OutFile $rcedit | Out-Null
}
$tmpPlayer = Join-Path $env:TEMP ("empv-release-" + [guid]::NewGuid().ToString() + ".exe")
try {
  Copy-Item -LiteralPath $mpv -Destination $tmpPlayer -Force
  Set-ItemProperty -LiteralPath $tmpPlayer -Name IsReadOnly -Value $false -ErrorAction SilentlyContinue
  & $rcedit $tmpPlayer --set-icon $icon
  if ($LASTEXITCODE -ne 0) { throw "rcedit failed with exit code $LASTEXITCODE" }
  Move-Item -LiteralPath $tmpPlayer -Destination (Join-Path $Stage "enhanced-mpv.exe") -Force
  Copy-Item -LiteralPath $rcedit -Destination (Join-Path $Stage "rcedit-x64.exe") -Force
} finally {
  if (Test-Path $tmpPlayer) { Remove-Item -LiteralPath $tmpPlayer -Force -ErrorAction SilentlyContinue }
}

Write-Step "Staging portable tools (node.exe, yt-dlp.exe)"
Copy-Item -LiteralPath $node -Destination (Join-Path $Stage "node.exe") -Force
Copy-Item -LiteralPath $ytdlp -Destination (Join-Path $Stage "yt-dlp.exe") -Force

if (-not $SkipDoctor) {
  Write-Step "Verifying the staged payload with native-host/doctor.js"
  $verify = Join-Path $env:TEMP ("empv-doctor-" + [guid]::NewGuid().ToString())
  $verifyAppData = Join-Path $verify "AppData\Roaming"
  $verifyLocal = Join-Path $verify "AppData\Local"
  Ensure-Dir (Join-Path $verifyAppData "mpv")
  Ensure-Dir (Join-Path $verifyLocal "EnhancedMPV")
  Copy-Item (Join-Path $Stage "mpv-config\*") (Join-Path $verifyAppData "mpv") -Recurse -Force
  Copy-Item -LiteralPath $icon -Destination (Join-Path $verifyAppData "mpv\enhanced-mpv.ico") -Force
  Copy-Item -LiteralPath (Join-Path $Stage "enhanced-mpv.exe") -Destination (Join-Path $verifyLocal "EnhancedMPV\enhanced-mpv.exe") -Force
  $saved = @{}
  foreach ($name in @("APPDATA", "LOCALAPPDATA", "PATH", "MPV_PATH")) {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name)
  }
  try {
    $env:APPDATA = $verifyAppData
    $env:LOCALAPPDATA = $verifyLocal
    $env:PATH = "$Stage;" + $env:PATH
    Remove-Item Env:MPV_PATH -ErrorAction SilentlyContinue
    & (Join-Path $Stage "node.exe") (Join-Path $Stage "native-host\doctor.js")
    if ($LASTEXITCODE -ne 0) { throw "doctor.js rejected the staged payload (exit $LASTEXITCODE)." }
  } finally {
    foreach ($name in $saved.Keys) {
      if ($null -eq $saved[$name]) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
      else { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    }
    Remove-Item -LiteralPath $verify -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if (-not $SkipCompile) {
  $iscc = Get-Command iscc.exe -ErrorAction SilentlyContinue
  if (-not $iscc) {
    $iscc = @(
      (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"),
      (Join-Path $env:ProgramFiles "Inno Setup 6\ISCC.exe"),
      (Join-Path $localAppData "Programs\Inno Setup 6\ISCC.exe")
    ) | Where-Object { $_ -and (Test-Path $_ -PathType Leaf) } | Select-Object -First 1
  }
  if ($iscc) {
    Write-Step "Compiling $Iss with ISCC"
    $isccPath = if ($iscc -is [string]) { $iscc } else { $iscc.Source }
    & $isccPath $Iss
    $setup = Join-Path $Dist "EnhancedMPV-Setup.exe"
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $setup -PathType Leaf)) {
      throw "Inno Setup compilation failed (ISCC exit $LASTEXITCODE)."
    }
    Write-Host "Built $setup"
  } else {
    Write-Warning "ISCC.exe is not installed; run it manually: iscc `"$Iss`""
  }
}

Write-Step "Release payload ready in $Stage"
Get-ChildItem -LiteralPath $Stage -File | ForEach-Object { "{0,10:N0}  {1}" -f $_.Length, $_.Name }
