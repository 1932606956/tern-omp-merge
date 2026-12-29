[CmdletBinding()]
param(
    [string]$TargetDir = (Join-Path $HOME ".gemini\config\plugins\tern-omp-merge"),
    [string]$BunPath = "",
    [switch]$DryRun,
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Resolve-BunExecutable {
    param([string]$Override)
    if ($Override -and $Override.Trim()) {
        return $Override.Trim()
    }
    $homeBun = Join-Path $HOME ".bun\bin\bun.exe"
    if (Test-Path -LiteralPath $homeBun) {
        return $homeBun
    }
    $exeCmd = Get-Command bun.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($exeCmd -and $exeCmd.Source -and (Test-Path -LiteralPath $exeCmd.Source)) {
        return $exeCmd.Source
    }
    $anyCmd = Get-Command bun -ErrorAction SilentlyContinue
    if ($anyCmd -and $anyCmd.Source) {
        if ($anyCmd.Source -match '\.exe$') {
            return $anyCmd.Source
        }
        try {
            $probed = (& $anyCmd.Source --no-env-file -e "console.log(process.execPath)" 2>$null | Select-Object -First 1)
            if ($probed) {
                $probed = $probed.Trim()
                if ($probed -match '\.exe$' -and (Test-Path -LiteralPath $probed)) {
                    return $probed
                }
            }
        } catch {}
    }
    return "bun"
}

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
$SourcePluginDir = Join-Path $RepoRoot "agy-plugin"
$McpServerScript = Join-Path $RepoRoot "omp-extension\mcp-server.ts"

if ($Uninstall) {
    if (-not (Test-Path -LiteralPath $TargetDir)) {
        Write-Output "AGY plugin not installed at: $TargetDir"
        exit 0
    }
    $marker = Join-Path $TargetDir "plugin.json"
    if (-not (Test-Path -LiteralPath $marker)) {
        throw "Refusing to remove '$TargetDir': missing plugin.json marker."
    }
    if ($DryRun) {
        Write-Output "[DryRun] Would remove AGY plugin directory: $TargetDir"
        exit 0
    }
    Remove-Item -LiteralPath $TargetDir -Recurse -Force
    Write-Output "Uninstalled AGY plugin from: $TargetDir"
    exit 0
}

if (-not (Test-Path -LiteralPath (Join-Path $SourcePluginDir "plugin.json"))) {
    throw "Source plugin manifest not found: $(Join-Path $SourcePluginDir 'plugin.json')"
}
if (-not (Test-Path -LiteralPath $McpServerScript)) {
    throw "MCP server entrypoint not found: $McpServerScript"
}

$ResolvedBun = Resolve-BunExecutable -Override $BunPath

$FilesToCopy = @(
    "plugin.json",
    "rules\AGENTS.md",
    "skills\tern-merge-queue\SKILL.md",
    "skills\tern-todo-board\SKILL.md"
)

$McpConfigObject = [ordered]@{
    mcpServers = [ordered]@{
        "tern-omp-merge" = [ordered]@{
            command = $ResolvedBun
            args    = @(
                "--no-env-file",
                "--no-install",
                $McpServerScript
            )
        }
    }
}
$McpConfigJson = ($McpConfigObject | ConvertTo-Json -Depth 6) + "`n"

if ($DryRun) {
    Write-Output "[DryRun] TargetDir: $TargetDir"
    Write-Output "[DryRun] BunCommand: $ResolvedBun"
    Write-Output "[DryRun] McpServer: $McpServerScript"
    foreach ($rel in $FilesToCopy) {
        Write-Output "[DryRun] Would copy: $(Join-Path $SourcePluginDir $rel) -> $(Join-Path $TargetDir $rel)"
    }
    Write-Output "[DryRun] Would write mcp_config.json:"
    Write-Output $McpConfigJson
    exit 0
}

if (-not (Test-Path -LiteralPath $TargetDir)) {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}

foreach ($rel in $FilesToCopy) {
    $src = Join-Path $SourcePluginDir $rel
    $dst = Join-Path $TargetDir $rel
    if (-not (Test-Path -LiteralPath $src)) {
        throw "Missing plugin file: $src"
    }
    $dstParent = Split-Path -Parent $dst
    if ($dstParent -and -not (Test-Path -LiteralPath $dstParent)) {
        New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
    }
    Copy-Item -LiteralPath $src -Destination $dst -Force
}

Write-Utf8NoBom -Path (Join-Path $TargetDir "mcp_config.json") -Content $McpConfigJson

Write-Output "Installed AGY plugin 'tern-omp-merge' to: $TargetDir"
Write-Output "  Bun:        $ResolvedBun"
Write-Output "  MCP Server: $McpServerScript"
Write-Output "Next steps:"
Write-Output "  1. Start or reload an agy session and run /mcp to verify 'tern-omp-merge' tools are connected."
Write-Output "  2. In Tern, open a native ACP tab (tern acp --typed=agy) and bind the worktree on tab 4 (Ctrl+Alt+Shift+Q -> 4 -> b)."
