@echo off
setlocal

set "SCRIPT_DIR=%~dp0"
set "PROMPT_FILE=%SCRIPT_DIR%CLAUDE.md"

if not exist "%PROMPT_FILE%" (
  echo error: %PROMPT_FILE% not found 1>&2
  exit /b 1
)
for %%F in ("%PROMPT_FILE%") do if %%~zF equ 0 (
  echo warning: %PROMPT_FILE% is empty; nothing will be appended 1>&2
)

rem See https://code.claude.com/docs/en/memory
set CLAUDE_CODE_DISABLE_AUTO_MEMORY=1

rem Explicit .exe: bare "claude" resolves to this .bat (cwd precedes PATH) and recurses
claude.exe --append-system-prompt-file "%PROMPT_FILE%" %*
exit /b %ERRORLEVEL%
