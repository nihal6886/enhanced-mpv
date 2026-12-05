# Enhanced MPV installer - Windows
# Runs from a checkout (.\scripts\install.ps1) or piped straight from the web
# (irm .../scripts/install.ps1 | iex). When piped there is no local checkout, so
# the source archive is fetched to a temp folder first.
# 
# The Chromium unpacked extension ID is derived automatically from the path of
# the installed browser-extension folder (no manual lookup). -ExtensionId (or
# ENHANCED_MPV_EXTENSION_ID) is only an override for a published store build.
param(
  [switch]$Uninstall,
  [string]$ExtensionId = $env:ENHANCED_MPV_EXTENSION_ID,
  [switch]$SkipDeps,
  [switch]$WithFfmpeg,
  [switch]$Yes,
  [switch]$Force,
  [switch]$DevTools,
  [switch]$OpenOnboarding,
  [string]$Repo = $(if ($env:ENHANCED_MPV_REPO) { $env:ENHANCED_MPV_REPO } else { "nihal6886/enhanced-mpv" }),
  [string]$Branch = $(if ($env:ENHANCED_MPV_BRANCH) { $env:ENHANCED_MPV_BRANCH } else { "main" })
)

$ErrorActionPreference = "Stop"
# The progress bar makes Invoke-WebRequest many times slower; disabling it lets
# the ModernZ and helper-script downloads run at full speed.
$ProgressPreference = "SilentlyContinue"
# Force TLS 1.2 so downloads work on machines whose default is SSL3/TLS1.0.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Download a URL to a file with up to 3 attempts and a 2-second backoff, so
# slow routes to githubusercontent never abort the installer.
function Download-FileWithRetry($Url, $Dest) {
  $lastErr = $null
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 90 -Uri $Url -OutFile $Dest | Out-Null
      return $true
    } catch {
      $lastErr = $_
      if ($attempt -lt 3) { Start-Sleep -Seconds 2 }
    }
  }
  Write-Warning "Download failed after 3 retries: $Url ($($lastErr.Exception.Message))"
  return $false
}

# Resolve the repo root, allowing for both script-file and iex execution.
$Root = $null
$ScriptFile = $MyInvocation.MyCommand.Path
$candidates = @(
  $(if ($ScriptFile) { Split-Path -Parent (Split-Path -Parent $ScriptFile) }),
  $(if ($PSScriptRoot) { Split-Path -Parent $PSScriptRoot })
)
foreach ($c in $candidates) {
  if ($c -and (Test-Path (Join-Path $c "native-host\index.js"))) { $Root = (Resolve-Path $c).Path; break }
}
if (-not $Root) {
  Write-Host "No local checkout found - downloading $Repo ($Branch)..."
  $zip = Join-Path $env:TEMP ("enhanced-mpv-" + [guid]::NewGuid().ToString() + ".zip")
  $src = Join-Path $env:TEMP ("enhanced-mpv-src-" + [guid]::NewGuid().ToString())
  $url = "https://codeload.github.com/$Repo/zip/refs/heads/$Branch"
  if (-not (Download-FileWithRetry $url $zip)) {
    throw "Could not bootstrap the Enhanced MPV source from $url"
  }
  New-Item -ItemType Directory -Force -Path $src | Out-Null
  Expand-Archive -Path $zip -DestinationPath $src -Force
  $Root = (Get-ChildItem $src -Directory | Select-Object -First 1).FullName
  if (-not (Test-Path (Join-Path $Root "native-host\index.js"))) {
    throw "Could not bootstrap the Enhanced MPV source from $url"
  }
}

$HostName = "com.enhanced.mpv.host"
$MpvDir = Join-Path $env:APPDATA "mpv"
$UserCfg = Join-Path $env:USERPROFILE ".enhanced-mpv"
$BundledMpvConfig = Join-Path $Root "mpv-config"
if (-not (Test-Path $BundledMpvConfig -PathType Container)) {
  $BundledMpvConfig = Join-Path $Root "mpv"
}
$BundledHostExe = Join-Path $Root "host\enhanced-mpv-host.exe"
$InstalledMpvFiles = Join-Path $UserCfg "installed-mpv-files.txt"
$BackupDir = Join-Path $UserCfg "backups"
$LaunchLog = Join-Path $UserCfg "last-launch.log"
$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$IdPattern = '^[a-p]{32}$'
# UTF-8 without BOM keeps mpv/ModernZ config and Native Messaging JSON clean.
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Test-Cmd($name) {
  return [bool](Get-Command $name -ErrorAction SilentlyContinue)
}

# Native vanilla mpv is required; mpv.net is intentionally excluded.
function Resolve-Mpv {
  # A self-contained release ships its pre-stamped player in the app folder.
  $bundledMpv = Join-Path $Root "enhanced-mpv.exe"
  if (Test-Path $bundledMpv) { return $bundledMpv }
  # Prioritize the installed EnhancedMPV build with our custom icon (new then legacy path).
  $enhancedMpv = Join-Path $env:LOCALAPPDATA "EnhancedMPV\enhanced-mpv.exe"
  if (Test-Path $enhancedMpv) { return $enhancedMpv }
  $legacyMpv = Join-Path $env:LOCALAPPDATA "Programs\EnhancedMPV\enhanced-mpv.exe"
  if (Test-Path $legacyMpv) { return $legacyMpv }

  foreach ($name in @("mpv.exe", "mpv.com", "mpv")) {
    $c = Get-Command $name -ErrorAction SilentlyContinue
    if ($c -and $c.CommandType -eq "Application" -and
        [System.IO.Path]::GetFileNameWithoutExtension($c.Source) -ieq "mpv" -and
        $c.Source -notmatch "(?i)[\\/]mpv\.net[\\/]") {
      return $c.Source
    }
  }
  $guesses = @(
    (Join-Path $env:LOCALAPPDATA "Programs\mpv\mpv.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\mpv\mpv.com"),
    (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\mpv.exe"),
    (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\mpv.com"),
    "C:\Program Files\mpv\mpv.exe",
    "C:\Program Files (x86)\mpv\mpv.exe",
    "C:\mpv\mpv.exe",
    "C:\mpv\mpv.com"
  )
  foreach ($p in $guesses) {
    if ($p -and (Test-Path $p)) { return $p }
  }
  $packages = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
  foreach ($package in @(Get-ChildItem $packages -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match "(?i)^shinchiro\.mpv_" })) {
    foreach ($exe in @("mpv.exe", "mpv.com")) {
      $candidate = Get-ChildItem $package.FullName -Filter $exe -File -Recurse -ErrorAction SilentlyContinue |
        Select-Object -First 1
      if ($candidate) { return $candidate.FullName }
    }
  }
  return $null
}

# Pin the exact resolved mpv binary into thumbfast.conf and force network=no so
# local files get instant hover previews while remote .m3u8 / YouTube streams
# never spawn a background mpv subprocess ("cannot create mpv subprocess").
function Set-ThumbfastPath($Dir, $Bin) {
  $conf = Join-Path $Dir "script-opts\thumbfast.conf"
  if (-not (Test-Path $conf)) { return }
  $value = if ($Bin) { $Bin } else { "" }
  $lines = Get-Content $conf | ForEach-Object {
    if ($_ -match '^\s*mpv_path=') { "mpv_path=$value" }
    elseif ($_ -match '^\s*network=') { "network=no" }
    else { $_ }
  }
  [System.IO.File]::WriteAllLines($conf, [string[]]$lines, $Utf8NoBom)
  Write-Host "thumbfast: mpv_path=$value (network=no) in $conf"
}

# Notify Explorer and Start Menu to drop cached dark/stale icons and reload
# the freshly stamped .ico/.exe icon immediately.
function Invoke-ShellIconRefresh {
  $ie4uinit = "C:\Windows\System32\ie4uinit.exe"
  if (Test-Path $ie4uinit) {
    try { & $ie4uinit -show 2>$null } catch { }
  }
  try {
    if (-not ("EnhancedMpv.ShellIconNotify" -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace EnhancedMpv {
  public static class ShellIconNotify {
    [DllImport("shell32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);
  }
}
'@ -ErrorAction Stop | Out-Null
    }
    [EnhancedMpv.ShellIconNotify]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)
  } catch { }
}

# Create (or refresh) the Start Menu shortcut with the custom Enhanced MPV icon
# so the player can also be launched straight from Windows Search.
function New-StartMenuShortcut($Bin, $Icon) {
  if (-not $Bin) { return }
  $programs = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
  New-Item -ItemType Directory -Force -Path $programs | Out-Null
  $linkPath = Join-Path $programs "Enhanced MPV.lnk"
  try {
    $shell = New-Object -ComObject WScript.Shell
    $lnk = $shell.CreateShortcut($linkPath)
    $lnk.TargetPath = $Bin
    $lnk.WorkingDirectory = Split-Path -Parent $Bin
    if ($Icon -and (Test-Path $Icon)) {
      $lnk.IconLocation = "$Icon,0"
    } else {
      $lnk.IconLocation = "$Bin,0"
    }
    $lnk.Description = "Enhanced MPV"
    $lnk.Save()
    Invoke-ShellIconRefresh
    Write-Host "Start Menu shortcut: $linkPath"
  } catch {
    Write-Warning "Could not create the Start Menu shortcut: $($_.Exception.Message)"
  }
}

# Native OS Yes/No confirmation. Fails closed to "No" when no dialog is possible.
function Confirm-Native($message, $title = "Enhanced MPV") {
  try {
    Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
    $r = [System.Windows.Forms.MessageBox]::Show($message, $title,
      [System.Windows.Forms.MessageBoxButtons]::YesNo,
      [System.Windows.Forms.MessageBoxIcon]::Warning)
    return ($r -eq [System.Windows.Forms.DialogResult]::Yes)
  } catch {
    if ([Console]::IsInputRedirected) { return $false }
    $answer = Read-Host "$title - $message [y/N]"
    return ($answer -match '^(?i)y(es)?$')
  }
}

function Refresh-Path {
  # winget/MSI installs update the registry PATH, not the live session - reload it.
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = (@($machine, $user) | Where-Object { $_ }) -join ";"
}

function Install-Winget($id, $name) {
  if ($name -eq "mpv") {
    if (Resolve-Mpv) { return }
    $candidateIds = @("mpv.mpv", "zhongfly.mpv")
  } else {
    if (Test-Cmd $name) { return }
    $candidateIds = @($id)
  }
  if (Test-Cmd "winget") {
    $ok = $false
    foreach ($candidateId in $candidateIds) {
      Write-Host "Installing $candidateId via winget..."
      winget install -e --id $candidateId --accept-package-agreements --accept-source-agreements 2>$null
      if ($LASTEXITCODE -eq 0) { $ok = $true; break }
    }
    if (-not $ok -and $name -eq "mpv") {
      Write-Warning "winget failed for mpv; trying direct GitHub download..."
      Install-MpvDirect
    } elseif (-not $ok) {
      Write-Warning "winget failed to install $name."
    }
  } else {
    if ($name -eq "mpv") {
      Write-Host "winget not found; trying direct GitHub download for mpv..."
      Install-MpvDirect
    } else {
      Write-Host "Install $name manually (winget not found)."
    }
  }
}

function Install-MpvDirect {
  $MpvDir = Join-Path $env:LOCALAPPDATA "Programs\mpv"
  New-Item -ItemType Directory -Force -Path $MpvDir | Out-Null
  $tmp = Join-Path $env:TEMP ("empv-mpv-" + [guid]::NewGuid().ToString())
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  try {
    $api = Join-Path $tmp "release.json"
    if (-not (Download-FileWithRetry "https://api.github.com/repos/shinchiro/mpv-winbuild-cmake/releases/latest" $api)) {
      Write-Warning "Could not fetch shinchiro/mpv-winbuild-cmake release metadata."
      return
    }
    $json = Get-Content $api -Raw | ConvertFrom-Json -ErrorAction SilentlyContinue
    if (-not $json -or -not $json.assets) {
      Write-Warning "No release assets found for shinchiro/mpv-winbuild-cmake."
      return
    }
    $asset = $json.assets | Where-Object { $_.name -match "mpv-x86_64" -and ($_.name -like "*.zip" -or $_.name -like "*.7z") } | Select-Object -First 1
    if (-not $asset) {
      Write-Warning "No mpv-x86_64 .zip/.7z asset found in shinchiro/mpv-winbuild-cmake."
      return
    }
    $pkg = Join-Path $tmp ("mpv-pkg" + [System.IO.Path]::GetExtension($asset.name))
    if (-not (Download-FileWithRetry $asset.browser_download_url $pkg)) {
      Write-Warning "Direct mpv download failed."
      return
    }
    if ($pkg -like "*.zip") {
      Expand-Archive -Path $pkg -DestinationPath (Join-Path $tmp "out") -Force
      $outDir = Join-Path $tmp "out"
      $srcRoot = if (Test-Path (Join-Path $outDir "mpv.exe")) { $outDir }
      elseif ($mpvSub = Get-ChildItem $outDir -Directory | Where-Object { Test-Path (Join-Path $_.FullName "mpv.exe") } | Select-Object -First 1) { $mpvSub.FullName }
      else { $outDir }
      Copy-Item -Path (Join-Path $srcRoot "*") -Destination $MpvDir -Recurse -Force
    } else {
      $seven = Get-Command "7z" -ErrorAction SilentlyContinue
      if (-not $seven) {
        Write-Host "7z not on PATH; trying to install 7zip.7zip via winget..."
        winget install -e --id 7zip.7zip --accept-package-agreements --accept-source-agreements 2>$null | Out-Null
        $seven = Get-Command "7z" -ErrorAction SilentlyContinue
        if (-not $seven) {
          foreach ($cand in @(
            "${env:ProgramFiles}\7-Zip\7z.exe",
            "${env:ProgramFiles(x86)}\7-Zip\7z.exe",
            "C:\Program Files\7-Zip\7z.exe",
            "C:\Program Files (x86)\7-Zip\7z.exe"
          )) {
            if (Test-Path $cand) { $seven = Get-Item $cand; break }
          }
        }
      }
      if (-not $seven) {
        Write-Host "7z still not available; downloading 7za.exe standalone..."
        $7zaUrl = "https://www.7-zip.org/a/7za2409.zip"
        $7zaZip = Join-Path $tmp "7za.zip"
        if (-not (Download-FileWithRetry $7zaUrl $7zaZip)) {
          Write-Warning "Could not download 7za standalone; cannot extract .7z."
          return
        }
        Expand-Archive -Path $7zaZip -DestinationPath (Join-Path $tmp "7za") -Force
        $7zaExe = Get-ChildItem (Join-Path $tmp "7za") -Filter "7za.exe" -Recurse | Select-Object -First 1
        if (-not $7zaExe) {
          Write-Warning "7za.exe not found in standalone package; cannot extract .7z."
          return
        }
        & $7zaExe.FullName x $pkg -o"$(Join-Path $tmp "out")" -y | Out-Null
      } else {
        & $seven x $pkg -o"$(Join-Path $tmp "out")" -y | Out-Null
      }
      $outDir = Join-Path $tmp "out"
      $srcRoot = if (Test-Path (Join-Path $outDir "mpv.exe")) { $outDir }
      elseif ($mpvSub = Get-ChildItem $outDir -Directory | Where-Object { Test-Path (Join-Path $_.FullName "mpv.exe") } | Select-Object -First 1) { $mpvSub.FullName }
      else { $outDir }
      Copy-Item -Path (Join-Path $srcRoot "*") -Destination $MpvDir -Recurse -Force
    }
    Refresh-Path
    Write-Host "Installed mpv directly to $MpvDir"
  } finally {
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

function Backup-File($path) {
  if (-not (Test-Path $path)) { return }
  $destDir = Join-Path $BackupDir $Stamp
  $relative = $path.Substring($MpvDir.Length).TrimStart([char[]]@('\', '/'))
  $backupPath = Join-Path $destDir $relative
  New-Item -ItemType Directory -Force -Path (Split-Path $backupPath -Parent) | Out-Null
  Copy-Item -LiteralPath $path -Destination $backupPath -Force
}

function Download-Zip($url, $dest) {
  $tmp = Join-Path $env:TEMP ("empv-" + [guid]::NewGuid().ToString())
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  $zip = Join-Path $tmp "a.zip"
  if (-not (Download-FileWithRetry $url $zip)) {
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    return
  }
  Expand-Archive -Path $zip -DestinationPath (Join-Path $tmp "out") -Force
  $inner = Get-ChildItem (Join-Path $tmp "out") | Select-Object -First 1
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  if ($inner -and $inner.PSIsContainer) {
    Copy-Item -Path (Join-Path $inner.FullName "*") -Destination $dest -Recurse -Force
  } else {
    Copy-Item -Path (Join-Path $tmp "out\*") -Destination $dest -Recurse -Force
  }
  Remove-Item $tmp -Recurse -Force
}

function Get-NativeHostRegistryKeys([string]$hostName = $HostName) {
  return @{
    Chromium = @(
      "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName",
      "HKCU:\Software\Chromium\NativeMessagingHosts\$hostName",
      "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName",
      "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$hostName"
    )
    Firefox = "HKCU:\Software\Mozilla\NativeMessagingHosts\$hostName"
  }
}

function Get-NativeHostManifestPaths([string]$baseDir, [string]$hostName = $HostName) {
  return @{
    Chrome = Join-Path $baseDir "$hostName.chrome.json"
    Firefox = Join-Path $baseDir "$hostName.firefox.json"
  }
}

function Set-RegistryDefaultValue([string]$key, [string]$value) {
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name "(default)" -Value $value
  Write-Host "Registry: $key"
}

# Chromium derives an unpacked extension's ID from SHA-256 of the UTF-16LE
# absolute directory path: first 16 bytes, each nibble mapped 0-15 -> a-p.
function Get-UnpackedExtensionId([string]$extensionDir) {
  if (-not $extensionDir) { return $null }
  try {
    $full = (Resolve-Path -LiteralPath $extensionDir -ErrorAction Stop).Path
  } catch {
    return $null
  }
  $full = $full.TrimEnd([char[]]@('\', '/'))
  $bytes = [System.Text.Encoding]::Unicode.GetBytes($full)
  $hash = [System.Security.Cryptography.SHA256]::Create().ComputeHash($bytes)
  $alphabet = "abcdefghijklmnop"
  $sb = New-Object System.Text.StringBuilder
  for ($i = 0; $i -lt 16; $i++) {
    [void]$sb.Append($alphabet[($hash[$i] -shr 4)])
    [void]$sb.Append($alphabet[($hash[$i] -band 15)])
  }
  return $sb.ToString()
}

# Published store IDs already listed in the bundled manifest are always kept.
function Get-PublishedExtensionIds([string]$templatePath) {
  if (-not (Test-Path $templatePath -PathType Leaf)) { return @() }
  try {
    $template = Get-Content $templatePath -Raw | ConvertFrom-Json
    return @(@($template.allowed_origins) | ForEach-Object {
      if ($_ -match '^chrome-extension://([a-p]{32})/$') { $Matches[1] }
    } | Where-Object { $_ } | Select-Object -Unique)
  } catch {
    return @()
  }
}

function Get-BundledNodeExe([string]$appRoot, [string]$hostDir) {
  foreach ($candidate in @(
      (Join-Path $hostDir "node.exe"),
      (Join-Path $appRoot "bin\node.exe"),
      (Join-Path $appRoot "node.exe"),
      (Join-Path $env:LOCALAPPDATA "EnhancedMPV\node.exe")
    )) {
    if ($candidate -and (Test-Path $candidate -PathType Leaf)) { return $candidate }
  }
  return $null
}

# Single launcher for every browser: bundled node.exe when shipped, otherwise
# system node, with a compiled host as a last resort. Stdio is passed through.
function New-HostCmd([string]$hostDir, [string]$indexJs, [string]$bundledNode, [string]$bundledHostExe) {
  $lines = @(
    "@echo off",
    "setlocal",
    "set `"EMPV_NODE=$bundledNode`"",
    "if defined EMPV_NODE goto :have_node",
    "for /f `"delims=`" %%N in ('where node 2^>nul') do (",
    "  set `"EMPV_NODE=%%~fN`"",
    "  goto :have_node",
    ")"
  )
  if ($bundledHostExe) {
    $lines += @(
      "if exist `"$bundledHostExe`" (",
      "  `"$bundledHostExe`" %*",
      "  exit /b %ERRORLEVEL%",
      ")"
    )
  }
  $lines += @(
    "echo Enhanced MPV host: node.exe was not found 1>&2",
    "exit /b 1",
    ":have_node",
    "`"%EMPV_NODE%`" `"$indexJs`" %*",
    "exit /b %ERRORLEVEL%"
  )
  $hostCmd = Join-Path $hostDir "host.cmd"
  [System.IO.File]::WriteAllText($hostCmd, (($lines -join "`r`n") + "`r`n"), $Utf8NoBom)
  return $hostCmd
}

# Compile a zero-window Win32 native host launcher that forwards stdin/stdout
# directly to node.exe without spawning cmd.exe, falling back to host.cmd if
# Add-Type is unavailable.
function New-HostExe([string]$hostDir, [string]$indexJs, [string]$bundledNode, [string]$bundledHostExe) {
  if (-not (Get-Command Add-Type -ErrorAction SilentlyContinue)) { return $null }
  $nodePath = if ($bundledNode -and (Test-Path $bundledNode -PathType Leaf)) {
    $bundledNode
  } else {
    $nodeCmd = Get-Command "node.exe" -ErrorAction SilentlyContinue
    if (-not $nodeCmd) { $nodeCmd = Get-Command "node" -ErrorAction SilentlyContinue }
    if ($nodeCmd) { $nodeCmd.Source } else { "" }
  }
  $hostExe = Join-Path $hostDir "enhanced-mpv-host.exe"
  $tmpExe = Join-Path $env:TEMP ("empv-host-" + [guid]::NewGuid().ToString() + ".exe")
  $esc = { param([string]$s) if (-not $s) { "" } else { $s.Replace('\', '\\').Replace('"', '\"') } }
  $cs = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

public static class EnhancedMpvHostLauncher {
  private static readonly string BakedNode = "__NODE_PATH__";
  private static readonly string IndexJs = "__INDEX_JS__";
  private static readonly string BundledHost = "__BUNDLED_HOST__";

  private static string QuoteArg(string arg) {
    if (string.IsNullOrEmpty(arg)) return "\"\"";
    if (arg.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return arg;
    var sb = new StringBuilder("\"");
    int bs = 0;
    foreach (char c in arg) {
      if (c == '\\') {
        bs++;
      } else if (c == '"') {
        sb.Append('\\', bs * 2 + 1).Append('"');
        bs = 0;
      } else {
        if (bs > 0) { sb.Append('\\', bs); bs = 0; }
        sb.Append(c);
      }
    }
    if (bs > 0) sb.Append('\\', bs * 2);
    return sb.Append('"').ToString();
  }

  private static string FindNodeOnPath() {
    string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
    foreach (string dir in pathEnv.Split(Path.PathSeparator)) {
      if (string.IsNullOrEmpty(dir)) continue;
      try {
        string candidate = Path.Combine(dir.Trim(), "node.exe");
        if (File.Exists(candidate)) return candidate;
      } catch { }
    }
    return null;
  }

  private static void Pump(Stream src, Stream dst, bool closeDst) {
    try {
      byte[] buf = new byte[8192];
      int n;
      while ((n = src.Read(buf, 0, buf.Length)) > 0) {
        dst.Write(buf, 0, n);
        dst.Flush();
      }
    } catch {
    } finally {
      if (closeDst) {
        try { dst.Close(); } catch { }
      }
    }
  }

  public static int Main(string[] args) {
    string fileName = null;
    var sb = new StringBuilder();
    if (!string.IsNullOrEmpty(BakedNode) && File.Exists(BakedNode)) {
      fileName = BakedNode;
    } else {
      fileName = FindNodeOnPath();
    }
    if (!string.IsNullOrEmpty(fileName)) {
      sb.Append(QuoteArg(IndexJs));
    } else if (!string.IsNullOrEmpty(BundledHost) && File.Exists(BundledHost)) {
      fileName = BundledHost;
    } else {
      Console.Error.WriteLine("Enhanced MPV host: node.exe was not found");
      return 1;
    }
    foreach (string a in args) {
      if (sb.Length > 0) sb.Append(' ');
      sb.Append(QuoteArg(a));
    }
    var psi = new ProcessStartInfo {
      FileName = fileName,
      Arguments = sb.ToString(),
      UseShellExecute = false,
      CreateNoWindow = true,
      RedirectStandardInput = true,
      RedirectStandardOutput = true,
      RedirectStandardError = true
    };
    using (var proc = Process.Start(psi)) {
      var tIn = new Thread(() => Pump(Console.OpenStandardInput(), proc.StandardInput.BaseStream, true)) { IsBackground = true };
      var tOut = new Thread(() => Pump(proc.StandardOutput.BaseStream, Console.OpenStandardOutput(), false)) { IsBackground = true };
      var tErr = new Thread(() => Pump(proc.StandardError.BaseStream, Console.OpenStandardError(), false)) { IsBackground = true };
      tIn.Start();
      tOut.Start();
      tErr.Start();
      proc.WaitForExit();
      tOut.Join(1000);
      tErr.Join(1000);
      return proc.ExitCode;
    }
  }
}
'@
  $cs = $cs.Replace("__NODE_PATH__", (& $esc $nodePath))
  $cs = $cs.Replace("__INDEX_JS__", (& $esc $indexJs))
  $cs = $cs.Replace("__BUNDLED_HOST__", (& $esc $bundledHostExe))
  try {
    Add-Type -TypeDefinition $cs -OutputAssembly $tmpExe -OutputType WindowsApplication -ErrorAction Stop | Out-Null
    if (Test-Path $hostExe) {
      Set-ItemProperty -LiteralPath $hostExe -Name IsReadOnly -Value $false -ErrorAction SilentlyContinue
    }
    Move-Item -LiteralPath $tmpExe -Destination $hostExe -Force
    return $hostExe
  } catch {
    return $null
  } finally {
    if (Test-Path $tmpExe) { Remove-Item -LiteralPath $tmpExe -Force -ErrorAction SilentlyContinue }
  }
}

function New-ChromeManifestJson([string]$hostPath, [string[]]$extensionIds) {
  $origins = @()
  foreach ($id in $extensionIds) {
    if ($id -and $id -match $IdPattern) {
      $origin = "chrome-extension://$id/"
      if ($origins -notcontains $origin) { $origins += $origin }
    }
  }
  if (-not $origins) { throw "No valid Chromium extension IDs to allow." }
  $manifest = [ordered]@{
    name            = $HostName
    description     = "Enhanced MPV Native Messaging Host"
    path            = $hostPath
    type            = "stdio"
    allowed_origins = @($origins)
  }
  return ($manifest | ConvertTo-Json -Depth 5)
}

function Register-NativeHost([string]$chromeJsonPath, [string]$firefoxJsonPath) {
  $regKeys = Get-NativeHostRegistryKeys $HostName
  if ($chromeJsonPath) {
    foreach ($k in $regKeys.Chromium) {
      Set-RegistryDefaultValue $k $chromeJsonPath
    }
  }
  if ($firefoxJsonPath) {
    Set-RegistryDefaultValue $regKeys.Firefox $firefoxJsonPath
  }
}

function Unregister-NativeHost {
  $regKeys = Get-NativeHostRegistryKeys $HostName
  $keys = @($regKeys.Chromium) + @($regKeys.Firefox)
  foreach ($k in $keys) {
    if (Test-Path $k) { Remove-Item $k -Recurse -Force }
  }
}

function Get-MpvProcesses {
  return @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.Name -match '(?i)^(mpv|mpv\.com|enhanced-mpv)\.(exe|com)$' -or
    $_.ExecutablePath -match '(?i)\\enhanced-mpv\.exe$'
  })
}

function Stop-InstalledAppProcesses {
  try {
    $matches = Get-MpvProcesses
    foreach ($proc in $matches) {
      Write-Host "Stopping running player process: $($proc.Name) (PID $($proc.ProcessId))"
      Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    do {
      Start-Sleep -Milliseconds 200
      $matches = Get-MpvProcesses
    } while ($matches -and [DateTime]::UtcNow -lt $deadline)
    if ($matches) { throw "mpv/enhanced-mpv processes did not exit before installation continued." }
  } catch { Write-Warning "Could not stop running mpv processes: $($_.Exception.Message)" }
}

# Card O5-3b: the unpacked yt-dlp_win.zip build starts faster than the winget
# exe wrapper and is what resolveYtDlpBinary() prefers. Download the latest
# release asset, verify it against the release's SHA2-256SUMS, and keep any
# existing install when the download or hash is bad.
function Install-UnpackedYtDlp {
  $dir = Join-Path $env:LOCALAPPDATA "EnhancedMPV\yt-dlp"
  $zip = Join-Path $env:TEMP "yt-dlp_win.zip"
  $sums = Join-Path $env:TEMP "yt-dlp_SHA2-256SUMS"
  $staging = Join-Path $env:TEMP ("enhanced-mpv-ytdlp-" + [guid]::NewGuid().ToString("N"))
  try {
    $headers = @{ "User-Agent" = "enhanced-mpv-installer" }
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest" -UseBasicParsing -Headers $headers -TimeoutSec 60
    $asset = $release.assets | Where-Object { $_.name -eq "yt-dlp_win.zip" } | Select-Object -First 1
    $sumsAsset = $release.assets | Where-Object { $_.name -eq "SHA2-256SUMS" } | Select-Object -First 1
    if (-not $asset -or -not $sumsAsset) { throw "release is missing yt-dlp_win.zip or SHA2-256SUMS" }
    Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zip -UseBasicParsing -TimeoutSec 180
    Invoke-WebRequest -Uri $sumsAsset.browser_download_url -OutFile $sums -UseBasicParsing -TimeoutSec 60
    $expected = $null
    foreach ($line in Get-Content -LiteralPath $sums) {
      if ($line -match '^([0-9a-fA-F]{64})\s+\*?yt-dlp_win\.zip$') { $expected = $matches[1].ToLower(); break }
    }
    if (-not $expected) { throw "SHA2-256SUMS has no entry for yt-dlp_win.zip" }
    $actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLower()
    if ($actual -ne $expected) { throw "checksum mismatch (expected $expected, got $actual)" }
    New-Item -ItemType Directory -Force -Path $staging | Out-Null
    Expand-Archive -LiteralPath $zip -DestinationPath $staging -Force
    $exe = Join-Path $staging "yt-dlp.exe"
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "archive has no yt-dlp.exe" }
    # yt-dlp_win.zip is a PyInstaller onedir build: yt-dlp.exe needs the
    # _internal folder beside it, so swap in the whole verified tree.
    if (-not (Test-Path -LiteralPath (Join-Path $staging "_internal") -PathType Container)) {
      throw "archive has no _internal folder"
    }
    if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
    New-Item -ItemType Directory -Force -Path (Split-Path $dir -Parent) | Out-Null
    Move-Item -LiteralPath $staging -Destination $dir -Force
    $staging = $null
    Write-Host "Installed unpacked yt-dlp: $(Join-Path $dir 'yt-dlp.exe')"
    Write-Host "Update with: run this installer again (it keeps the winget yt-dlp as a fallback)."
  } catch {
    Write-Warning "Unpacked yt-dlp not installed: $($_.Exception.Message). The winget yt-dlp remains in use."
  } finally {
    foreach ($path in @($zip, $sums)) { if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue } }
    if ($staging -and (Test-Path -LiteralPath $staging)) { Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

if ($Uninstall) {
  Stop-InstalledAppProcesses
  Unregister-NativeHost
  $original = Get-ChildItem $BackupDir -Directory -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -First 1
  if (Test-Path $InstalledMpvFiles) {
    foreach ($relative in Get-Content $InstalledMpvFiles) {
      if (-not $relative) { continue }
      $target = Join-Path $MpvDir $relative
      $backup = if ($original) { Join-Path $original.FullName $relative } else { "" }
      if ($backup -and (Test-Path $backup -PathType Leaf)) {
        New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent) | Out-Null
        Copy-Item -LiteralPath $backup -Destination $target -Force
      } elseif (Test-Path $target -PathType Leaf) {
        Remove-Item -LiteralPath $target -Force
      }
    }
    Remove-Item $InstalledMpvFiles -Force
  }
  foreach ($enhancedExe in @(
      (Join-Path $env:LOCALAPPDATA "EnhancedMPV\enhanced-mpv.exe"),
      (Join-Path $env:LOCALAPPDATA "Programs\EnhancedMPV\enhanced-mpv.exe")
    )) {
    if (Test-Path $enhancedExe) { Remove-Item $enhancedExe -Force -ErrorAction SilentlyContinue }
  }
  $localMpvIco = Join-Path $env:LOCALAPPDATA "Programs\mpv\enhanced-mpv.ico"
  if (Test-Path $localMpvIco) { Remove-Item $localMpvIco -Force -ErrorAction SilentlyContinue }
  $unpackedYtDlp = Join-Path $env:LOCALAPPDATA "EnhancedMPV\yt-dlp"
  if (Test-Path $unpackedYtDlp) {
    Remove-Item $unpackedYtDlp -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "Removed the unpacked yt-dlp build."
  }
  $shortcut = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Enhanced MPV.lnk"
  if (Test-Path $shortcut) { Remove-Item $shortcut -Force -ErrorAction SilentlyContinue }
  $nmDir = Join-Path $UserCfg "native-messaging"
  if (Test-Path $nmDir) { Remove-Item $nmDir -Recurse -Force -ErrorAction SilentlyContinue }
  if ($original) { Write-Host "Restored mpv files from $($original.FullName)" }
  Write-Host "Uninstalled native host registration."
  exit 0
}

New-Item -ItemType Directory -Force -Path $MpvDir, (Join-Path $MpvDir "scripts"), (Join-Path $MpvDir "scripts\script-modules"), (Join-Path $MpvDir "script-opts"), (Join-Path $MpvDir "shaders"), $UserCfg, $BackupDir | Out-Null

# Release file locks before any config copy or binary stamping.
Stop-InstalledAppProcesses

# Delete any stale last-launch.log so cookies/headers from prior runs are never retained.
if (Test-Path $LaunchLog) { Remove-Item $LaunchLog -Force -ErrorAction SilentlyContinue }

if (-not $SkipDeps) {
  # Native mpv bundles FFmpeg internally; only mpv, Node.js and yt-dlp are
  # mandatory for regular playback.
  if (-not (Resolve-Mpv)) {
    Install-Winget "mpv.mpv" "mpv"
    Refresh-Path
  }
  Install-Winget "OpenJS.NodeJS.LTS" "node"
  Install-Winget "yt-dlp.yt-dlp" "yt-dlp"
  Install-UnpackedYtDlp
  # Optional: only needed for download/merge/remux features, not for playing.
  if ($WithFfmpeg) {
    Install-Winget "Gyan.FFmpeg.Essentials" "ffmpeg"
    Refresh-Path
  }
}

Refresh-Path
$MpvBin = Resolve-Mpv
# Fallback: direct check at the known install location (Install-MpvDirect uses this path)
if (-not $MpvBin) {
  $directMpv = Join-Path $env:LOCALAPPDATA "Programs\mpv\mpv.exe"
  if (Test-Path $directMpv) { $MpvBin = $directMpv }
  else {
    $directMpvCom = Join-Path $env:LOCALAPPDATA "Programs\mpv\mpv.com"
    if (Test-Path $directMpvCom) { $MpvBin = $directMpvCom }
  }
}
if ($MpvBin) {
  Write-Host "Found mpv: $MpvBin"
} else {
  Write-Warning "Native mpv.exe/mpv.com was not found. Install mpv.mpv via winget or rerun the installer."
}
if (-not (Test-Cmd "node") -and -not (Test-Path $BundledHostExe -PathType Leaf) -and
    -not (Get-BundledNodeExe $Root (Join-Path $UserCfg "native-messaging"))) {
  throw "Node.js (system or bundled) or the bundled Enhanced MPV host is required."
}
if ($WithFfmpeg -and -not (Test-Cmd "ffmpeg")) {
  Write-Warning "ffmpeg is still missing after installing Gyan.FFmpeg.Essentials."
}

if (-not (Test-Path $BundledMpvConfig -PathType Container)) {
  throw "Bundled mpv-config tree is required for an offline UI install: $BundledMpvConfig"
}
$IconGenNode = $null
if (Test-Cmd "node") {
  $IconGenNode = (Get-Command "node" -ErrorAction SilentlyContinue).Source
} else {
  $IconGenNode = Get-BundledNodeExe $Root (Join-Path $UserCfg "native-messaging")
}
$RepoIco = Join-Path $Root "assets\enhanced-mpv.ico"
$IconScript = Join-Path $Root "scripts\generate-icons.js"
$TokensJson = Join-Path $Root "design-tokens.json"
$IcoStale = (-not (Test-Path $RepoIco -PathType Leaf)) -or
  ((Test-Path $IconScript) -and ((Get-Item $RepoIco).LastWriteTimeUtc -lt (Get-Item $IconScript).LastWriteTimeUtc)) -or
  ((Test-Path $TokensJson) -and ((Get-Item $RepoIco).LastWriteTimeUtc -lt (Get-Item $TokensJson).LastWriteTimeUtc))
if ($IconGenNode) {
  if ($IcoStale) { Write-Host "Regenerating stale enhanced-mpv.ico and extension icons..." }
  else { Write-Host "Generating browser-extension icons..." }
  & $IconGenNode $IconScript
}
# The setup guide points its tab favicon at icon32.png beside itself. A checkout
# keeps the guide in installer\onboarding and the installed app in
# {app}\onboarding; neither folder has an icons\ directory of its own, so the
# generated icon is placed next to the page in both layouts.
$GuideIcon = Join-Path $Root "browser-extension\icons\icon32.png"
if (Test-Path $GuideIcon -PathType Leaf) {
  foreach ($guideDir in @((Join-Path $Root "installer\onboarding"), (Join-Path $Root "onboarding"))) {
    if (-not (Test-Path $guideDir -PathType Container)) { continue }
    Copy-Item -LiteralPath $GuideIcon -Destination (Join-Path $guideDir "icon32.png") -Force
  }
}
$managedFiles = @(Get-ChildItem $BundledMpvConfig -File -Recurse | ForEach-Object {
  $_.FullName.Substring($BundledMpvConfig.Length + 1)
}) + @("enhanced-mpv.ico", "script-opts\ytdl_hook.conf")
foreach ($relative in $managedFiles | Select-Object -Unique) {
  Backup-File (Join-Path $MpvDir $relative)
}
[System.IO.File]::WriteAllLines($InstalledMpvFiles, [string[]]($managedFiles | Select-Object -Unique), $Utf8NoBom)
Get-ChildItem $BundledMpvConfig -File -Recurse | ForEach-Object {
  $relative = $_.FullName.Substring($BundledMpvConfig.Length + 1)
  $target = Join-Path $MpvDir $relative
  New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent) | Out-Null
  Copy-Item -LiteralPath $_.FullName -Destination $target -Force
}

# Sticker overlay assets (raw BGRA) -> %APPDATA%\mpv\assets\
$assetsSource = Join-Path $BundledMpvConfig "assets"
$assetsTarget = Join-Path $MpvDir "assets"
if (Test-Path $assetsSource -PathType Container) {
  New-Item -ItemType Directory -Force -Path $assetsTarget | Out-Null
  Copy-Item -Path (Join-Path $assetsSource "*") -Destination $assetsTarget -Recurse -Force
} else {
  Write-Warning "mpv-config/assets missing - run: node scripts/build-sticker-assets.js"
}

# Custom player icon used by window-icon.lua and the Start Menu shortcut.
$MpvIco = Join-Path $MpvDir "enhanced-mpv.ico"
Copy-Item (Join-Path $Root "assets\enhanced-mpv.ico") $MpvIco -Force

# Also copy to local mpv dir for window-icon.lua
$LocalMpvDir = Join-Path $env:LOCALAPPDATA "Programs\mpv"
New-Item -ItemType Directory -Force -Path $LocalMpvDir | Out-Null
$LocalMpvIco = Join-Path $LocalMpvDir "enhanced-mpv.ico"
Copy-Item (Join-Path $Root "assets\enhanced-mpv.ico") $LocalMpvIco -Force
Write-Host "Copied enhanced-mpv.ico to $LocalMpvDir"

# Install a stamped player copy. rcedit only ever edits a temp copy, so the
# upstream mpv.exe is never mutated and a locked destination cannot block it.
function Stamp-EnhancedMpvIcon {
  param([string]$SourceMpvExe)

  $EnhancedMpvDir = Join-Path $env:LOCALAPPDATA "EnhancedMPV"
  New-Item -ItemType Directory -Force -Path $EnhancedMpvDir | Out-Null
  $EnhancedMpvExe = Join-Path $EnhancedMpvDir "enhanced-mpv.exe"

  # Always prefer stamping from an upstream vanilla mpv binary when present so
  # old embedded icon resources are replaced cleanly; otherwise fall back to $MpvBin.
  $bundledReleaseMpv = Join-Path $Root "enhanced-mpv.exe"
  if (-not $SourceMpvExe -and (Test-Path $bundledReleaseMpv -PathType Leaf)) {
    $SourceMpvExe = $bundledReleaseMpv
  }
  if (-not $SourceMpvExe) {
    $upstreamCandidates = @(
      (Join-Path $env:LOCALAPPDATA "Programs\mpv\mpv.exe"),
      (Join-Path $env:LOCALAPPDATA "Programs\mpv\mpv.com"),
      "C:\Program Files\mpv\mpv.exe",
      "C:\mpv\mpv.exe"
    )
    foreach ($cmdName in @("mpv.exe", "mpv.com")) {
      $cmdObj = Get-Command $cmdName -ErrorAction SilentlyContinue
      if ($cmdObj -and $cmdObj.Source -notmatch "(?i)EnhancedMPV") {
        $upstreamCandidates += $cmdObj.Source
      }
    }
    $wingetPkgs = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
    foreach ($pkg in @(Get-ChildItem $wingetPkgs -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match "(?i)^shinchiro\.mpv_" })) {
      $found = Get-ChildItem $pkg.FullName -Filter "mpv.exe" -File -Recurse -ErrorAction SilentlyContinue |
        Select-Object -First 1
      if ($found) { $upstreamCandidates += $found.FullName }
    }
    foreach ($upstream in $upstreamCandidates) {
      if ($upstream -and (Test-Path $upstream -PathType Leaf)) { $SourceMpvExe = $upstream; break }
    }
  }
  if (-not $SourceMpvExe) { $SourceMpvExe = $MpvBin }
  if (-not $SourceMpvExe -or -not (Test-Path $SourceMpvExe -PathType Leaf)) {
    Write-Warning "No mpv binary found; enhanced-mpv.exe was not installed."
    return $null
  }

  $rceditCache = Join-Path $EnhancedMpvDir "rcedit-x64.exe"
  $rceditCandidates = @(
    $rceditCache,
    (Join-Path $Root "rcedit-x64.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\EnhancedMPV\rcedit-x64.exe")
  )
  $rcedit = $rceditCandidates | Where-Object { Test-Path $_ -PathType Leaf } | Select-Object -First 1
  if (-not $rcedit) {
    $rceditUrl = "https://github.com/electron/rcedit/releases/download/v2.0.0/rcedit-x64.exe"
    $rceditTmp = Join-Path $env:TEMP "rcedit-x64.exe"
    Write-Host "Downloading rcedit..."
    if (Download-FileWithRetry $rceditUrl $rceditTmp) {
      New-Item -ItemType Directory -Force -Path $EnhancedMpvDir | Out-Null
      Move-Item -LiteralPath $rceditTmp -Destination $rceditCache -Force
      $rcedit = $rceditCache
    } else {
      Write-Warning "Could not download rcedit; the player will be copied without a stamped icon."
    }
  }

  $iconPath = Join-Path $Root "assets\enhanced-mpv.ico"
  $tmpCopy = Join-Path $env:TEMP ("empv-stamp-" + [guid]::NewGuid().ToString() + ".exe")
  try {
    Copy-Item -LiteralPath $SourceMpvExe -Destination $tmpCopy -Force
    Set-ItemProperty -LiteralPath $tmpCopy -Name IsReadOnly -Value $false -ErrorAction SilentlyContinue
    if ($rcedit -and (Test-Path $iconPath)) {
      & $rcedit $tmpCopy --set-icon $iconPath | Out-Null
      if ($LASTEXITCODE -ne 0) {
        Write-Warning "rcedit failed (exit code $LASTEXITCODE); the player will be copied without a stamped icon."
        return $null
      }
    }
    if (Test-Path $EnhancedMpvExe) {
      Set-ItemProperty -LiteralPath $EnhancedMpvExe -Name IsReadOnly -Value $false -ErrorAction SilentlyContinue
    }
    Move-Item -LiteralPath $tmpCopy -Destination $EnhancedMpvExe -Force
    Write-Host "Installed stamped player: $EnhancedMpvExe"
    Invoke-ShellIconRefresh
    return $EnhancedMpvExe
  } finally {
    if (Test-Path $tmpCopy) { Remove-Item -LiteralPath $tmpCopy -Force -ErrorAction SilentlyContinue }
  }
}
$StampedMpvExe = Stamp-EnhancedMpvIcon

# Pin the resolved mpv binary into thumbfast and disable remote thumbnails so
# local files get instant previews while remote streams never spawn a subprocess.
Set-ThumbfastPath $MpvDir $MpvBin

# Ensure ytdl_hook.conf points to yt-dlp.exe so ytdl_hook finds it immediately.
function Set-YtdlHookPath($Dir, $Bin) {
  $hookDir = Join-Path $Dir "script-opts"
  New-Item -ItemType Directory -Force -Path $hookDir | Out-Null
  $hookFile = Join-Path $hookDir "ytdl_hook.conf"
  # Card O5-3b: prefer the unpacked build the installer just provisioned; the
  # winget exe wrapper is only the fallback.
  $unpackedYtDlpExe = Join-Path $env:LOCALAPPDATA "EnhancedMPV\yt-dlp\yt-dlp.exe"
  if (Test-Path -LiteralPath $unpackedYtDlpExe -PathType Leaf) {
    $ytDlpPath = $unpackedYtDlpExe
  } else {
    $ytDlpExe = Get-Command yt-dlp -ErrorAction SilentlyContinue
    if (-not $ytDlpExe) {
      $ytDlpExe = Get-Command "yt-dlp.exe" -ErrorAction SilentlyContinue
    }
    if (-not $ytDlpExe) { return }
    $ytDlpPath = $ytDlpExe.Source
  }
  if ($ytDlpPath) {
    [System.IO.File]::WriteAllText($hookFile, "ytdl_path=$ytDlpPath", $Utf8NoBom)
    Write-Host "ytdl_hook: ytdl_path=$ytDlpPath in $hookFile"
  } else {
    Write-Warning "yt-dlp not found on PATH; ytdl_hook.conf not created."
  }
}
Set-YtdlHookPath $MpvDir $MpvBin

# Windows IPC uses a named pipe (not a Unix socket); rewrite the copied mpv.conf.
$MpvConf = Join-Path $MpvDir "mpv.conf"
if (Test-Path $MpvConf) {
  $patched = Get-Content $MpvConf | ForEach-Object {
    if ($_ -match '^\s*input-ipc-server=') { 'input-ipc-server=\\.\pipe\enhanced-mpv-socket' } else { $_ }
  }
  # Apply dev-diag profile if -DevTools switch was passed
  if ($DevTools) {
    $patched += @("", "[dev-diag]")
    Write-Host "DevTools mode enabled: applied [dev-diag] profile (verbose demux/ffmpeg/ytdl logging)"
  }
  [System.IO.File]::WriteAllLines($MpvConf, [string[]]$patched, $Utf8NoBom)
}

# Start Menu shortcut so Enhanced MPV can be launched straight from Windows Search.
$ShortcutBin = if ($StampedMpvExe -and (Test-Path $StampedMpvExe -PathType Leaf)) { $StampedMpvExe } else { $MpvBin }
New-StartMenuShortcut $ShortcutBin $MpvIco

if (-not (Test-Path (Join-Path $UserCfg "config.json"))) {
  Copy-Item (Join-Path $Root "native-host\default-config.json") (Join-Path $UserCfg "config.json")
}

# Record a sha256 per installed script/script-opts file so doctor.js can tell a
# current install from a stale one. Failure must never break playback.
if (Get-Command node -ErrorAction SilentlyContinue) {
  try {
    node (Join-Path $Root "scripts\install-manifest.js") $MpvDir | Out-Null
  } catch {
    Write-Warning "Could not write the installed-file manifest: $_"
  }
}

# Zero config: derive the unpacked ID from the installed extension folder and
# add it to the published store IDs. -ExtensionId is an extra origin, never a
# replacement for the deterministic local one.
if ($ExtensionId) {
  $ExtensionId = $ExtensionId.Trim().ToLower()
  if ($ExtensionId -notmatch $IdPattern) {
    throw "Invalid extension ID '$ExtensionId'. Expected 32 characters, each in a-p."
  }
}
$ExtensionDir = Join-Path $Root "browser-extension"
$LocalExtensionId = Get-UnpackedExtensionId $ExtensionDir
if ($LocalExtensionId) {
  Write-Host "Derived unpacked extension ID from the installed folder: $LocalExtensionId"
}
$ExtensionIds = @()
if ($LocalExtensionId) { $ExtensionIds += $LocalExtensionId }
if ($ExtensionId -and $ExtensionIds -notcontains $ExtensionId) { $ExtensionIds += $ExtensionId }
foreach ($publishedId in Get-PublishedExtensionIds (Join-Path $Root "native-host\manifests\chrome.json")) {
  if ($ExtensionIds -notcontains $publishedId) { $ExtensionIds += $publishedId }
}
if (-not $ExtensionIds) {
  throw "No Chromium extension IDs could be derived from the installed extension folder."
}

$NmDir = Join-Path $UserCfg "native-messaging"
New-Item -ItemType Directory -Force -Path $NmDir | Out-Null
$IndexJs = Join-Path $Root "native-host\index.js"
if (-not (Test-Path $IndexJs -PathType Leaf)) { throw "Native host entry point is missing: $IndexJs" }
$BundledNode = Get-BundledNodeExe $Root $NmDir
$HostCmd = New-HostCmd $NmDir $IndexJs $BundledNode $BundledHostExe
$HostExe = New-HostExe $NmDir $IndexJs $BundledNode $BundledHostExe
if ($BundledNode) { Write-Host "Host launcher uses bundled node: $BundledNode" }
else { Write-Host "Host launcher uses node from PATH." }
$HostPath = if ($HostExe) {
  Write-Host "Using zero-window native host launcher: $HostExe"
  $HostExe
} else {
  Write-Warning "Add-Type unavailable or failed; falling back to $HostCmd"
  $HostCmd
}
$HostEsc = $HostPath.Replace("\", "\\")

$manifests = Get-NativeHostManifestPaths $NmDir $HostName
$ChromeManifest = $manifests.Chrome
# ConvertTo-Json escapes the path itself; the raw path is needed here.
[System.IO.File]::WriteAllText($ChromeManifest, (New-ChromeManifestJson $HostPath $ExtensionIds), $Utf8NoBom)
$FfTemplate = Get-Content (Join-Path $Root "native-host\manifests\firefox.json") -Raw
$FfJson = $FfTemplate.Replace("HOST_PATH", $HostEsc)
$FfManifest = $manifests.Firefox
[System.IO.File]::WriteAllText($FfManifest, $FfJson, $Utf8NoBom)
Register-NativeHost -chromeJsonPath $ChromeManifest -firefoxJsonPath $FfManifest
Write-Host "Registered Native Messaging host for Chrome, Brave, Edge, Chromium and Firefox."

Write-Host ""
Write-Host "Done."
Write-Host "1. Chrome/Edge/Brave: load unpacked from $ExtensionDir (its ID is already allowed)."
Write-Host "2. Health check: node `"$Root\native-host\doctor.js`""
Write-Host "3. Re-run the installer anytime with: powershell -ExecutionPolicy Bypass -File `"$Root\scripts\install.ps1`""
if ($OpenOnboarding) {
  $onboardingCandidates = @(
    (Join-Path $Root "onboarding\index.html"),
    (Join-Path $Root "installer\onboarding\index.html")
  )
  $onboarding = $onboardingCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if ($onboarding) { Start-Process -FilePath $onboarding }
}
