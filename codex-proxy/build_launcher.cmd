@echo off
rem Build the ~4.5 KB silent launcher with the .NET Framework built-in csc.exe.
rem No PyInstaller, no extra dependencies required.
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe
"%CSC%" /nologo /target:winexe /optimize+ /out:codex-proxy.exe launcher.cs
