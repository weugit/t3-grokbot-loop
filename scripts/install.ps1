param(
  [string]$WorkflowDir = $(if ($env:T3CODE_WORKFLOWS) { $env:T3CODE_WORKFLOWS } else { Join-Path $HOME ".t3\workflows" })
)

$ErrorActionPreference = "Stop"

New-Item -ItemType Directory -Force -Path $WorkflowDir | Out-Null

$SourceFile = Join-Path $PSScriptRoot "..\workflows\grokbot-loop.ts"
$TargetFile = Join-Path $WorkflowDir "grokbot-loop.ts"

Copy-Item -Path $SourceFile -Destination $TargetFile -Force

Write-Host "Installed workflow to: $TargetFile" -ForegroundColor Green
Write-Host ""
Write-Host "Next steps:" -ForegroundColor Cyan
Write-Host "1. Ensure 'Settings -> Labs -> Workflows' is enabled in T3 Code."
Write-Host "2. Register your Grok Bot webhook in T3 Workflow store (never commit secrets to Git):"
Write-Host '   t3 workflow store set grokbot/webhook/<bot-name> ''{"url":"https://...","authHeader":"Bearer <key>"}'''
Write-Host "3. Verify with: t3 workflow store list grokbot/webhook/"
