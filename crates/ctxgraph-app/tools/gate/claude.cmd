@echo off
rem Stand-in for Claude Code in the step-4 gate (no Python), like tools/gate/claude:
rem --version, agents --json (none open), -p (the summarizer, answers in the tag format).
if "%~1"=="--version" goto version
if "%~1"=="agents" goto agents
:scan
if "%~1"=="" goto other
if "%~1"=="-p" goto summary
shift
goto scan
:version
echo 2.1.0 ^(Claude Code^)
exit /b 0
:agents
echo []
exit /b 0
:summary
findstr "^" >nul
echo ^<summary^>Alpha settled the session design: httpOnly refresh cookie, 15 minute access token ^(gate-marker-42^).^</summary^>
exit /b 0
:other
echo stand-in claude
exit /b 0
