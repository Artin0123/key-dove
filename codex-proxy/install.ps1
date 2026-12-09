# codex-proxy 一鍵安裝：於執行的目前路徑產生 codex-proxy\（全部檔案＋自動生成 codex-proxy.ico＋編譯 codex-proxy.exe）後直接啟動。
#   irm https://raw.githubusercontent.com/Artin0123/key-dove/master/codex-proxy/install.ps1 | iex
# 重複執行即為更新；已存在的 config.json 不會被覆蓋（不入庫，不會隨 tarball 下載）。
# 需求：Windows 10 1803+（內建 tar.exe 與 .NET Framework csc.exe）＋ PATH 中的 Python（python 或 py）。
# 自動化測試可先 $env:CODEX_PROXY_NO_LAUNCH = '1'，只安裝不啟動。

$prevProgress = $ProgressPreference
$prevEAP = $ErrorActionPreference
$tmp = $null
try {
    $ProgressPreference = 'SilentlyContinue' # PS 5 的進度條會嚴重拖慢 Invoke-WebRequest
    $ErrorActionPreference = 'Stop'

    $dest = Join-Path (Get-Location).Path 'codex-proxy'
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

    # Python：生成 ico 用，程式本身也以 Python 執行
    $pyCmd = 'python'; $pyArgs = @()
    if (-not (Get-Command $pyCmd -ErrorAction SilentlyContinue)) {
        if (Get-Command py -ErrorAction SilentlyContinue) { $pyCmd = 'py'; $pyArgs = @('-3') }
        else { throw '找不到 Python；請安裝並勾選「Add python.exe to PATH」：https://www.python.org/downloads/' }
    }
    & $pyCmd @pyArgs (Join-Path $dest 'build_icon.py')
    if ($LASTEXITCODE -ne 0) { throw 'build_icon.py 執行失敗，無法生成 codex-proxy.ico' }

    # 與 build_launcher.cmd 相同的參數：.NET Framework csc.exe 編譯無黑窗啟動器
    $exe = Join-Path $dest 'codex-proxy.exe'
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
    if (Test-Path $csc) {
        & $csc /nologo /target:winexe /optimize+ "/win32icon:$(Join-Path $dest 'codex-proxy.ico')" "/out:$exe" (Join-Path $dest 'launcher.cs')
        if ($LASTEXITCODE -ne 0) { throw 'csc.exe 編譯 codex-proxy.exe 失敗' }
    }

    Write-Host "已安裝到 $dest（之後直接雙擊 codex-proxy.exe 即可；再次執行此命令即為更新）"
    if ($env:CODEX_PROXY_NO_LAUNCH) { return }
    if (Test-Path $exe) { Start-Process -FilePath $exe -WorkingDirectory $dest }
    elseif (Get-Command pythonw -ErrorAction SilentlyContinue) { Start-Process pythonw -ArgumentList 'main.py' -WorkingDirectory $dest }
    else { Start-Process py -ArgumentList '-3', 'main.py' -WorkingDirectory $dest }
}
finally {
    if ($tmp -and (Test-Path $tmp)) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    $ProgressPreference = $prevProgress
    $ErrorActionPreference = $prevEAP
}
