<#
.SYNOPSIS
  Registers the com.agentlebots.claude_ingest native messaging host for
  Chromium-based browsers (Chrome, Opera, Comet, Brave, Edge, Chromium).

.PARAMETER ExtensionId
  The unpacked extension ID from chrome://extensions (Developer mode -> the ID
  shown under "Obsidian Web Clipper"). Required so the browser allows your
  extension to talk to this host.

.EXAMPLE
  ./install-windows.ps1 -ExtensionId abcdefghijklmnopabcdefghijklmnop
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ExtensionId
)

$ErrorActionPreference = 'Stop'
$HostName = 'com.agentlebots.claude_ingest'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BatPath = Join-Path $ScriptDir 'host.bat'
$ManifestPath = Join-Path $ScriptDir "$HostName.json"

if (-not (Test-Path $BatPath)) { throw "host.bat not found at $BatPath" }

# Ensure node-pty (the terminal backend) is installed.
if (-not (Test-Path (Join-Path $ScriptDir 'node_modules\node-pty'))) {
  Write-Host "Installing host dependencies (node-pty)..."
  Push-Location $ScriptDir
  try { npm install --no-audit --no-fund } finally { Pop-Location }
}
$ptyOk = $false
try { & node -e "require('node-pty');process.exit(0)" 2>$null; $ptyOk = ($LASTEXITCODE -eq 0) } catch {}
if ($ptyOk) { Write-Host "node-pty: OK" } else { Write-Warning "node-pty did not load. The terminal popup needs it. Try: cd native-host; npm install" }

# Build the manifest with absolute paths and the real extension origin.
$manifest = [ordered]@{
  name            = $HostName
  description     = 'Obsidian Clipper -> Claude ingest bridge'
  path            = $BatPath
  type            = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$json = $manifest | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($ManifestPath, $json)
Write-Host "Wrote manifest: $ManifestPath"

# Register under each Chromium browser's NativeMessagingHosts key (HKCU).
$browsers = @(
  'Software\Google\Chrome',
  'Software\Chromium',
  'Software\BraveSoftware\Brave-Browser',
  'Software\Microsoft\Edge',
  'Software\Opera Software\Opera Stable',
  'Software\Perplexity\Comet'
)

foreach ($b in $browsers) {
  $key = "HKCU:\$b\NativeMessagingHosts\$HostName"
  try {
    New-Item -Path $key -Force | Out-Null
    Set-ItemProperty -Path $key -Name '(Default)' -Value $ManifestPath
    Write-Host "Registered: HKCU:\$b\NativeMessagingHosts\$HostName"
  } catch {
    Write-Host "Skipped $b ($($_.Exception.Message))"
  }
}

# Sanity checks.
$node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $node) {
  Write-Warning "node was not found on PATH. The host needs Node.js to run."
} else {
  Write-Host "node: $($node.Source)"
}
$claude = (Get-Command claude -ErrorAction SilentlyContinue)
if (-not $claude) {
  Write-Warning "claude was not found on PATH. Set claudeCommand in config.json to the full path if needed."
} else {
  Write-Host "claude: $($claude.Source)"
}

Write-Host ""
Write-Host "Done. Reload the extension in your browser, then clip a page into the vault's raw/ folder."
