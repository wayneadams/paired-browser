param(
  [switch]$Register,
  [switch]$Unregister,
  [string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$hostName = 'com.wayneadams.paired_browser'
$key = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName"
if ($Register -and $Unregister) { throw 'Choose Register or Unregister, not both.' }
if ($Unregister) {
  if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key }
  'Native host registration removed. No browser tabs or extension files were touched.'
  exit
}
$extensionManifestPath = Join-Path $root 'extension\manifest.json'
$extensionManifest = [System.IO.File]::ReadAllText($extensionManifestPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
if (-not $extensionManifest.key) { throw 'The extension manifest must contain its stable public key.' }
try { $publicKey = [Convert]::FromBase64String($extensionManifest.key) } catch { throw 'The extension manifest public key is not valid base64.' }
if ($publicKey.Length -lt 32) { throw 'The extension manifest public key is incomplete.' }
$sha = [System.Security.Cryptography.SHA256]::Create()
try { $hash = $sha.ComputeHash($publicKey) } finally { $sha.Dispose() }
$idChars = New-Object System.Text.StringBuilder
for ($i = 0; $i -lt 16; $i++) {
  [void]$idChars.Append([char](97 + ($hash[$i] -shr 4)))
  [void]$idChars.Append([char](97 + ($hash[$i] -band 15)))
}
$ExtensionId = $idChars.ToString()
$exe = Join-Path $root 'native\bin\Release\net9.0-windows\PairedBrowser.Native.exe'
if (-not (Test-Path -LiteralPath $exe)) { throw 'Build the native helper first: npm run build:native' }
$output = if ($OutputDirectory) { [System.IO.Path]::GetFullPath($OutputDirectory) } else { Join-Path $root 'artifacts' }
if (-not (Test-Path -LiteralPath $root)) { throw 'Repository root is missing.' }
if (-not (Test-Path -LiteralPath (Split-Path -Parent $output))) { throw 'The native manifest output parent directory is missing.' }
if (-not (Test-Path -LiteralPath $output)) { [void](New-Item -ItemType Directory -Path $output) }
$manifestPath = Join-Path $output 'native-host.json'
$manifest = [ordered]@{ name = $hostName; description = 'Workspace-paired Edge browser bridge'; path = $exe; type = 'stdio'; allowed_origins = @("chrome-extension://$ExtensionId/") }
[System.IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
"Manifest generated: $manifestPath"
"Extension identity derived automatically: $ExtensionId"
if ($Register) {
  if (-not (Test-Path -LiteralPath $key)) { [void](New-Item -Path $key -Force) }
  Set-Item -LiteralPath $key -Value $manifestPath
  'Registered native host for this Windows user only. Reload the unpacked Edge extension.'
} else {
  'No registry change made. Run this script again with -Register to install explicitly.'
}
