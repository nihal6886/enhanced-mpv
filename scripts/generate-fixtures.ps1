param([string]$Output = (Join-Path $PSScriptRoot '..\docs\fixtures'))
$ErrorActionPreference = 'Stop'
$ffmpeg = (Get-Command ffmpeg -ErrorAction Stop).Source
$dir = [System.IO.Path]::GetFullPath($Output)
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$videoInput = @('-f','lavfi','-i','testsrc2=size=640x360:rate=30:duration=12')
$videoEncode = @('-pix_fmt','yuv420p','-c:v','libx264','-preset','ultrafast','-g','30')
& $ffmpeg -y @videoInput @videoEncode -an -movflags +faststart (Join-Path $dir 'progressive.mp4')
if ($LASTEXITCODE) { throw 'ffmpeg progressive fixture failed' }
& $ffmpeg -y @videoInput -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=12' @videoEncode -c:a aac -shortest -f hls -hls_time 2 -hls_list_size 0 -hls_segment_filename (Join-Path $dir 'muxed_%03d.ts') (Join-Path $dir 'muxed.m3u8')
if ($LASTEXITCODE) { throw 'ffmpeg muxed HLS fixture failed' }
$v = Join-Path $dir 'split-video'; $a = Join-Path $dir 'split-audio'; $o = Join-Path $dir 'offset-audio'
New-Item -ItemType Directory -Force -Path $v,$a,$o | Out-Null
& $ffmpeg -y @videoInput @videoEncode -an -f hls -hls_time 2 -hls_list_size 0 -hls_segment_filename (Join-Path $v 'v_%03d.ts') (Join-Path $v 'video.m3u8')
if ($LASTEXITCODE) { throw 'ffmpeg split video fixture failed' }
& $ffmpeg -y -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=12' -c:a aac -f hls -hls_time 2 -hls_list_size 0 -hls_segment_filename (Join-Path $a 'a_%03d.ts') (Join-Path $a 'audio.m3u8')
if ($LASTEXITCODE) { throw 'ffmpeg split audio fixture failed' }
& $ffmpeg -y -itsoffset 5.86 -f lavfi -i 'sine=frequency=660:sample_rate=48000:duration=12' -c:a aac -f hls -hls_time 2 -hls_list_size 0 -hls_segment_filename (Join-Path $o 'a_%03d.ts') (Join-Path $o 'audio.m3u8')
if ($LASTEXITCODE) { throw 'ffmpeg offset audio fixture failed' }
Write-Output "Fixtures created in $dir. Split fixtures require pairing video.m3u8 and audio.m3u8; offset audio starts 5.86 seconds late."
