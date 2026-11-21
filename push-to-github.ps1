# 初始化 git 仓库、提交并推送到 GitHub（在工程根目录执行）
#   powershell -ExecutionPolicy Bypass -File .\push-to-github.ps1 -Owner zhangsev -Repo neteco-qa-web -Visibility public
param(
  [string]$Owner = "zhangsev",
  [string]$Repo = "neteco-qa-web",
  [ValidateSet("private", "public")] [string]$Visibility = "public",
  [string]$Message = "SPMS 技术问答前端：默认/经典界面（另有隐藏的前卫风格）、模拟接口、部署文件"
)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw "未找到 git，请先安装 Git for Windows。" }

if (-not (Test-Path .git)) {
  git init -b main | Out-Null
  Write-Host "已初始化 git 仓库（main 分支）"
}

git add -A
$pending = git status --porcelain
if ($pending) {
  git commit -m $Message | Out-Null
  Write-Host "已提交：$(git rev-parse --short HEAD)"
} else {
  Write-Host "没有需要提交的改动"
}

$url = "https://github.com/$Owner/$Repo.git"
$hasGh = [bool](Get-Command gh -ErrorAction SilentlyContinue)
$remoteExists = $false
try { git ls-remote $url 2>$null | Out-Null; $remoteExists = ($LASTEXITCODE -eq 0) } catch { $remoteExists = $false }

if (-not $remoteExists) {
  if ($hasGh) {
    gh auth status 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) {
      gh repo create "$Owner/$Repo" "--$Visibility" --description "SPMS 内网技术问答网页（前端）" | Out-Null
      Write-Host "已创建 $Visibility 仓库：$Owner/$Repo"
    } else {
      throw "gh 未登录。请先执行 gh auth login，或在 https://github.com/new 新建空仓库 $Repo（选 $Visibility）后重新运行本脚本。"
    }
  } else {
    throw "远程仓库 $url 不存在。请先在 https://github.com/new 新建空仓库 $Repo（选 $Visibility，不要勾选 README），再重新运行本脚本。"
  }
}

if (git remote | Select-String -SimpleMatch "origin") { git remote set-url origin $url } else { git remote add origin $url }
git push -u origin main
Write-Host "完成：https://github.com/$Owner/$Repo"
