# Build NAS deployment package (tar.gz, Linux-friendly paths)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$stamp = Get-Date -Format "yyyyMMdd-HHmm"
$outDir = Join-Path $root "deploy"
$stage = Join-Path $env:TEMP ("ssq-nas-" + $stamp)
$tar = Join-Path $outDir ("ssq-nas-" + $stamp + ".tar.gz")
New-Item -ItemType Directory -Force -Path $stage | Out-Null

$rootFiles = @("server.mjs", "index.html", "Dockerfile", "docker-compose.yml", ".dockerignore", "README.md")
foreach ($f in $rootFiles) {
  $src = Join-Path $root $f
  if (Test-Path $src) { Copy-Item $src $stage -Force }
}

foreach ($d in @("assets", "scripts", "reports", "docs", "data")) {
  $src = Join-Path $root $d
  if (Test-Path $src) {
    $dst = Join-Path $stage $d
    New-Item -ItemType Directory -Force -Path $dst | Out-Null
    Get-ChildItem -Path $src -Recurse -File | ForEach-Object {
      $rel = $_.FullName.Substring($src.Length).TrimStart('\')
      $target = Join-Path $dst $rel
      $td = Split-Path -Parent $target
      if (-not (Test-Path $td)) { New-Item -ItemType Directory -Force -Path $td | Out-Null }
      Copy-Item $_.FullName $target -Force
    }
  }
}

Remove-Item -Recurse -Force (Join-Path $stage "docs\screenshots") -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force (Join-Path $stage "data\.backup") -ErrorAction SilentlyContinue
Get-ChildItem (Join-Path $stage "scripts") -Filter "_*.*" -File -ErrorAction SilentlyContinue | Remove-Item -Force
Get-ChildItem (Join-Path $stage "deploy") -File -ErrorAction SilentlyContinue | Remove-Item -Force

Copy-Item (Join-Path $root "deploy\README-NAS.md") (Join-Path $stage "NAS-DEPLOY.md") -Force
Copy-Item (Join-Path $root "deploy\run.sh") (Join-Path $stage "run.sh") -Force

if (Test-Path $tar) { Remove-Item $tar -Force }
$tarExe = Join-Path $env:SystemRoot "System32\tar.exe"
if (-not (Test-Path $tarExe)) { throw "tar.exe not found" }
& $tarExe -czf $tar -C $stage .
if ($LASTEXITCODE -ne 0) { throw "tar failed with exit code $LASTEXITCODE" }
$info = Get-Item $tar
$files = (Get-ChildItem -Recurse -File $stage).Count
Write-Host ("TAR: " + $tar)
Write-Host ("FILES: " + $files + " | SIZE: " + [math]::Round($info.Length / 1MB, 2) + " MB")
Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
