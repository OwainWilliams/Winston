@echo off
rem Makes Winston start whenever you sign in to Windows.
rem To undo, delete Winston.bat from the folder that opens with Win+R, shell:startup
set TARGET=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Winston.bat
(echo @echo off
 echo call "%~dp0start.bat"
) > "%TARGET%"
echo Winston will now start when you sign in.
pause
