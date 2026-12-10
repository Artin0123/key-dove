# codex-proxy 安裝／編譯腳本（取代 build_launcher.cmd），依執行位置自動切換模式：
#   1) 在任何資料夾一行安裝（下載到 .\codex-proxy\ → 生成 codex-proxy.ico → 編譯 codex-proxy.exe，不開啟視窗）：
#      irm https://raw.githubusercontent.com/Artin0123/key-dove/master/codex-proxy/install.ps1 | iex
#      重複執行即為更新；既有 config.json 不在 repo 中，不會被覆蓋。
#   2) 在 codex-proxy\ 內重新編譯（改了 .py / launcher.cs / .svg 後；偵測到 launcher.cs 就不下載）：
#      .\install.ps1
#      （本檔採 UTF-8 with BOM，Windows PowerShell 5.1 與 PowerShell 7 皆可直接執行）
# 需求：Windows 10 1803+（內建 tar.exe 與 .NET Framework csc.exe）；執行程式需 PATH 中的 Python（python.exe）。

$prevProgress = $ProgressPreference
$prevEAP = $ErrorActionPreference
$tmp = $null
$iconExe = $null
try {
    $ProgressPreference = 'SilentlyContinue' # PS 5 的進度條會嚴重拖慢 Invoke-WebRequest
    $ErrorActionPreference = 'Stop'

    # 模式判定：目前路徑（或腳本所在資料夾）找得到 launcher.cs → 只編譯（本機重建，免下載）；
    # 否則下載到目前路徑下的 codex-proxy\。兩者共用同一段建置邏輯。
    $here = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
    if (Test-Path (Join-Path $here 'launcher.cs')) {
        $dest = $here
    }
    else {
        $dest = Join-Path $here 'codex-proxy'
        if (-not (Get-Command tar -ErrorAction SilentlyContinue)) { throw '找不到內建 tar.exe（需 Windows 10 1803 以上）' }

        # 單次請求下載整包 repo tarball、只解出 codex-proxy/：比逐檔 raw 下載快，且日後新增檔案自動跟著走，免維護清單
        $tmp = Join-Path ([IO.Path]::GetTempPath()) ("codex-proxy-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $tmp | Out-Null
        $tb = Join-Path $tmp 'repo.tgz'
        Invoke-WebRequest -UseBasicParsing 'https://codeload.github.com/Artin0123/key-dove/tar.gz/refs/heads/master' -OutFile $tb
        tar -xzf $tb -C $tmp '*codex-proxy*'
        $src = Get-ChildItem -Path $tmp -Directory |
            ForEach-Object { Join-Path $_.FullName 'codex-proxy' } |
            Where-Object { Test-Path $_ } | Select-Object -First 1
        if (-not $src) { throw 'tarball 中找不到 codex-proxy/' }
        New-Item -ItemType Directory -Path $dest -Force | Out-Null
        Copy-Item -Path (Join-Path $src '*') -Destination $dest -Force
    }

    # .NET Framework csc.exe：先編譯 svg2ico.cs 轉出 codex-proxy.ico，再編譯無黑窗啟動器 codex-proxy.exe
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
    if (-not (Test-Path $csc)) { throw '找不到 .NET Framework csc.exe，無法編譯 codex-proxy.exe' }

    $ico = Join-Path $dest 'codex-proxy.ico'
    $iconExe = Join-Path ([IO.Path]::GetTempPath()) ("codex-proxy-icogen-" + [guid]::NewGuid().ToString('N') + ".exe")
    & $csc /nologo /utf8output /codepage:65001 /target:exe /optimize+ /r:System.dll /r:System.Drawing.dll /r:System.Xml.dll "/out:$iconExe" (Join-Path $dest 'svg2ico.cs')
    if ($LASTEXITCODE -ne 0) { throw 'csc.exe 編譯 svg2ico.cs 失敗' }

    & $iconExe (Join-Path $dest 'codex-proxy.svg') $ico
    if ($LASTEXITCODE -ne 0) { throw 'svg2ico.exe 執行失敗，無法生成 codex-proxy.ico' }

    $exe = Join-Path $dest 'codex-proxy.exe'
    & $csc /nologo /target:winexe /optimize+ "/win32icon:$ico" "/out:$exe" (Join-Path $dest 'launcher.cs')
    if ($LASTEXITCODE -ne 0) { throw 'csc.exe 編譯 codex-proxy.exe 失敗' }

    Write-Host "完成：$exe（雙擊即可啟動）"
}
finally {
    if ($iconExe -and (Test-Path $iconExe)) { Remove-Item $iconExe -Force -ErrorAction SilentlyContinue }
    if ($tmp -and (Test-Path $tmp)) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    $ProgressPreference = $prevProgress
    $ErrorActionPreference = $prevEAP
}
