@echo off
rem Generate codex-proxy.ico from codex-proxy.svg, then build the ~4.5 KB silent launcher.
rem No PyInstaller, no extra dependencies required.
python "%~dp0tools\build_icon.py"
if errorlevel 1 exit /b 1
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe
"%CSC%" /nologo /target:winexe /optimize+ /win32icon:"%~dp0codex-proxy.ico" /out:"%~dp0codex-proxy.exe" "%~dp0launcher.cs"
