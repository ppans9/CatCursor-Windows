@echo off
setlocal
cd /d "%~dp0\.."
if not exist tests\native\build mkdir tests\native\build
if not defined VCToolsInstallDir (
  for /f "usebackq tokens=*" %%i in (`"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do call "%%i\VC\Auxiliary\Build\vcvars64.bat"
)
cl /nologo /O2 /std:c++17 /utf-8 /MT /DUNICODE /D_UNICODE /I"src" /I"src\rig" /Fo"tests\native\build\export_gait_envelopes.obj" /Fe"tests\native\build\export_gait_envelopes.exe" tools\rig\export_gait_envelopes.cpp src\third_party\miniz_tinfl.c /link /SUBSYSTEM:CONSOLE /OPT:REF /OPT:ICF user32.lib gdi32.lib ole32.lib d2d1.lib windowscodecs.lib shcore.lib advapi32.lib xaudio2.lib
if errorlevel 1 exit /b 1
tests\native\build\export_gait_envelopes.exe src\rig\gait_envelope_gen.h