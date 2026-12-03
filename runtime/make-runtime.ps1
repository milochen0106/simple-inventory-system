# 複製目前的 node.exe 到 runtime/node.exe，供可攜式啟動使用。
# 需要 Node.js v22+（因為用到 node:sqlite）。

$ErrorActionPreference = 'Stop'

$nodeSource = (Get-Command node).Source
$nodeVersion = (node --version).replace('v', '').split('.')[0]

if ([int]$nodeVersion -lt 22) {
  Write-Error "node.js 版本過低（$(node --version)），需要 v22 或以上才能使用 node:sqlite。"
  exit 1
}

$runtimeDir = Join-Path (Get-Location) 'runtime'
if (!(Test-Path $runtimeDir)) {
  New-Item -ItemType Directory -Path $runtimeDir | Out-Null
}

$dest = Join-Path $runtimeDir 'node.exe'
Copy-Item $nodeSource $dest -Force

Write-Host "已複製 $nodeSource 到 $dest"
Write-Host "大小：$([math]::Round((Get-Item $dest).Length / 1MB, 2)) MB"
