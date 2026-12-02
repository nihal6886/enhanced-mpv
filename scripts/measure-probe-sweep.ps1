param(
  [Parameter(Mandatory=$true)][string]$Url,
  [int]$Runs = 25,
  [string]$Mpv = "$env:LOCALAPPDATA\Programs\mpv\mpv.exe"
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Mpv)) { throw "mpv not found: $Mpv" }
$cases = @(
  @{ Name = 'default'; Probe = ''; Analyze = '' },
  @{ Name = 'current'; Probe = '131072'; Analyze = '0.25' }
)
foreach ($case in $cases) {
  $values = [System.Collections.Generic.List[double]]::new()
  for ($i = 0; $i -lt $Runs; $i++) {
    $pipe = "\\.\pipe\empv-sweep-$PID-$i"
    $player = Start-Process -FilePath $Mpv -ArgumentList @(
      '--no-config', '--vo=null', '--ao=null', '--hwdec=no', '--idle=yes',
      '--force-window=no', "--input-ipc-server=$pipe"
    ) -WindowStyle Hidden -PassThru
    try {
      Start-Sleep -Milliseconds 120
      $measureArgs = @("--ipc=$pipe", "--url=$Url", '--duration=5', '--first-frame-only')
      if ($case.Probe) { $measureArgs += "--probesize=$($case.Probe)" }
      if ($case.Analyze) { $measureArgs += "--analyzeduration=$($case.Analyze)" }
      $events = & node (Join-Path $PSScriptRoot 'mpv-measure.js') @measureArgs | ForEach-Object { try { $_ | ConvertFrom-Json } catch { $null } }
      $frame = $events | Where-Object { $_.type -eq 'property-change' -and $_.name -eq 'video-out-params' } | Select-Object -First 1
      if ($frame) { $values.Add([double]$frame.t_ms) }
    } finally {
      Stop-Process -Id $player.Id -Force -ErrorAction SilentlyContinue
    }
  }
  if ($values.Count -eq 0) { throw "No video-out-params observations for $($case.Name)" }
  $sorted = @($values | Sort-Object)
  $median = $sorted[[math]::Floor($sorted.Count / 2)]
  $p95 = $sorted[[math]::Ceiling($sorted.Count * 0.95) - 1]
  [pscustomobject]@{ Name=$case.Name; Runs=$values.Count; MedianMs=[math]::Round($median,2); P95Ms=[math]::Round($p95,2) } | ConvertTo-Json -Compress
}
