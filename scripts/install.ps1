param()
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path -LiteralPath $root)) { throw 'Repository root is missing.' }
Push-Location -LiteralPath $root
try {
  & npm.cmd ci
  if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
  & npm.cmd run build:native
  if ($LASTEXITCODE -ne 0) { throw 'Native helper build failed.' }
  & (Join-Path $PSScriptRoot 'setup-host.ps1') -Register
} finally { Pop-Location }
''
'Native host installed for this Windows user. No extension ID copying is needed.'
'In Edge, open edge://extensions, enable Developer mode, and select Load unpacked.'
"Choose: $(Join-Path $root 'extension')"
'If already loaded, reload the extension. The broker must be running for browser work.'
