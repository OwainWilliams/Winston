@echo off
rem Starts Winston: the Go hub, the Ruby dashboard, then opens your browser.
rem Add "demo" to try it with a pretend house:  start.bat demo
cd /d "%~dp0"

if not exist hub\hub.exe (
  echo Building the hub...
  pushd hub
  go build -o hub.exe . || (echo Could not build. Is Go installed? & popd & pause & exit /b 1)
  popd
)

pushd dashboard
call bundle check >nul 2>&1 || call bundle install || (echo Could not install gems. Is Ruby installed? & popd & pause & exit /b 1)
popd

set HUBARGS=
if /i "%1"=="demo" set HUBARGS=-demo

start "Winston hub" /min hub\hub.exe %HUBARGS%
start "Winston dashboard" /min /d dashboard cmd /c bundle exec ruby app.rb

timeout /t 4 >nul
start http://localhost:7373
