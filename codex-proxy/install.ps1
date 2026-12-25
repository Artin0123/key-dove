# codex-proxy 安裝／編譯腳本（取代 build_launcher.cmd），依執行位置自動切換模式：
#   1) 在任何資料夾一行安裝（產出 .\codex-proxy\codex-proxy.exe 與 codex-proxy.zip，不開啟視窗）：
#      irm https://raw.githubusercontent.com/Artin0123/key-dove/master/codex-proxy/install.ps1 | iex
#      重複執行即為更新；既有 config.json / cache.json 不會被覆蓋。
#   2) 在 codex-proxy\ 內重新編譯（改了 .py / launcher.cs / .svg 後；偵測到 launcher.cs 就不下載）：
#      .\install.ps1
#      （編碼：必須為 UTF-8 無 BOM；irm | iex 執行時含 BOM 會使第一行註解失效報錯）
# 需求：Windows 10 1803+（內建 tar.exe 與 .NET Framework csc.exe）；執行程式需 PATH 中的 Python（python.exe）。

$prevProgress = $ProgressPreference
$prevEAP = $ErrorActionPreference
$tmp = $null
$iconExe = $null
try {
    $ProgressPreference = 'SilentlyContinue' # PS 5 的進度條會嚴重拖慢 Invoke-WebRequest
    $ErrorActionPreference = 'Stop'

    # 模式判定：目前路徑（或腳本所在資料夾）找得到 launcher.cs → 本機開發模式（原地編譯，免下載）；
    # 否則遠端安裝模式：下載到暫存區，僅產出 codex-proxy.exe + codex-proxy.zip 到 .\codex-proxy\。
    $here = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
    $isLocal = Test-Path (Join-Path $here 'launcher.cs')
    if ($isLocal) {
        $src  = $here
        $dest = $here
    }
    else {
        $dest = Join-Path $here 'codex-proxy'
        if (-not (Get-Command tar -ErrorAction SilentlyContinue)) { throw '找不到內建 tar.exe（需 Windows 10 1803 以上）' }

        # 單次請求下載整包 repo tarball、只解出 codex-proxy/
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
    }

    # .NET Framework csc.exe：先編譯 svg2ico.cs 轉出 .ico，再編譯無黑窗啟動器 codex-proxy.exe
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
    if (-not (Test-Path $csc)) { throw '找不到 .NET Framework csc.exe，無法編譯 codex-proxy.exe' }

    $ico = if ($isLocal) { Join-Path $dest 'codex-proxy.ico' } else { Join-Path $tmp 'codex-proxy.ico' }
    $iconExe = Join-Path ([IO.Path]::GetTempPath()) ("codex-proxy-icogen-" + [guid]::NewGuid().ToString('N') + ".exe")
    & $csc /nologo /utf8output /codepage:65001 /target:exe /optimize+ /r:System.dll /r:System.Drawing.dll /r:System.Xml.dll "/out:$iconExe" (Join-Path $src 'svg2ico.cs')
    if ($LASTEXITCODE -ne 0) { throw 'csc.exe 編譯 svg2ico.cs 失敗' }

    & $iconExe (Join-Path $src 'codex-proxy.svg') $ico
    if ($LASTEXITCODE -ne 0) { throw 'svg2ico.exe 執行失敗，無法生成 codex-proxy.ico' }

    $exe = Join-Path $dest 'codex-proxy.exe'
    & $csc /nologo /target:winexe /optimize+ "/win32icon:$ico" "/out:$exe" (Join-Path $src 'launcher.cs')
    if ($LASTEXITCODE -ne 0) { throw 'csc.exe 編譯 codex-proxy.exe 失敗' }

    if (-not $isLocal) {
        Add-Type -AssemblyName System.IO.Compression
        $zipPath = Join-Path $dest 'codex-proxy.zip'
        if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
        $fs = [IO.File]::Open($zipPath, [IO.FileMode]::Create)
        try {
            $za = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create, $false)
            try {
                foreach ($py in (Get-ChildItem $src -Filter '*.py' -File)) {
                    $e = $za.CreateEntry($py.Name, [System.IO.Compression.CompressionLevel]::Optimal)
                    $s = $e.Open()
                    try {
                        $b = [IO.File]::ReadAllBytes($py.FullName)
                        $s.Write($b, 0, $b.Length)
                    } finally { $s.Dispose() }
                }
                $me = $za.CreateEntry('__main__.py', [System.IO.Compression.CompressionLevel]::Optimal)
                $ms = $me.Open()
                try {
                    $mb = [Text.Encoding]::UTF8.GetBytes("import main`nraise SystemExit(main.main())`n")
                    $ms.Write($mb, 0, $mb.Length)
                } finally { $ms.Dispose() }
            } finally { $za.Dispose() }
        } finally { $fs.Dispose() }
    }

    Write-Host "完成：$exe（雙擊即可啟動）"
}
finally {
    if ($iconExe -and (Test-Path $iconExe)) { Remove-Item $iconExe -Force -ErrorAction SilentlyContinue }
    if ($tmp -and (Test-Path $tmp)) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    $ProgressPreference = $prevProgress
    $ErrorActionPreference = $prevEAP
}
