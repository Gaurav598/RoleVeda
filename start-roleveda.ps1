# RoleVeda — Windows 11 Launcher
# Strictly local (127.0.0.1). Zero background services, zero cloud fallback.
param(
  [int]$Port = 3847,
  [switch]$NoOpen,
  [switch]$Doctor
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "Node.js (>=22.19.0 or >=24) is required and was not found in PATH."
  exit 1
}

if ($Doctor) {
  node scripts/doctor.mjs
  exit $LASTEXITCODE
}

$argsList = @("scripts/dashboard-server.mjs", "--port", "$Port")
if ($NoOpen) { $argsList += "--no-open" }

Write-Host "Starting RoleVeda strictly on http://127.0.0.1:$Port ..." -ForegroundColor Cyan
& node @argsList
exit $LASTEXITCODE
