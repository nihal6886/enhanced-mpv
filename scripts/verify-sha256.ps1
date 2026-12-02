param(
  [Parameter(Mandatory = $true)][string]$Path,
  [Parameter(Mandatory = $true)][string]$Sums
)

$ErrorActionPreference = "Stop"
$file = Get-Item -LiteralPath $Path
$leaf = $file.Name
$line = Get-Content -LiteralPath $Sums | Where-Object { $_ -match "^[0-9a-fA-F]{64}\s+\*?$([regex]::Escape($leaf))$" } | Select-Object -First 1
if (-not $line) { throw "No SHA256 entry for $leaf in $Sums" }
$expected = ($line -split "\s+")[0].ToLowerInvariant()
$actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "SHA256 mismatch for $leaf`nExpected: $expected`nActual:   $actual" }
Write-Host "SHA256 verified: $leaf ($actual)"
