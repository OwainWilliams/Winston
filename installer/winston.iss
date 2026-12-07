; Builds Winston-Setup.exe. Expects the app to be assembled in dist\app first
; (see .github/workflows/build.yml). Installs per user, so no admin prompt.
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{8C1F4E0B-6F0E-4B7B-9C55-2D6B7A1E57A1}
AppName=Winston
AppVersion={#AppVersion}
AppPublisher=Owain Williams
AppPublisherURL=https://github.com/OwainWilliams/Winston
VersionInfoVersion={#AppVersion}
VersionInfoDescription=Winston personal dashboard installer
DefaultDirName={localappdata}\Programs\Winston
DefaultGroupName=Winston
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\dist
OutputBaseFilename=Winston-Setup
SetupIconFile=..\hub\winston.ico
UninstallDisplayIcon={app}\winston.ico
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Tasks]
Name: "startup"; Description: "Start Winston when I sign in to Windows"
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Files]
Source: "..\dist\app\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion
Source: "..\hub\winston.ico"; DestDir: "{app}"; Flags: ignoreversion
; The bundled add-ons go in the user's add-ons folder and are refreshed on every
; install. Files an add-on saved for itself (a key, history) are left alone, as
; are add-ons that did not come with Winston.
Source: "..\addons\*"; DestDir: "{userappdata}\Winston\addons"; Flags: recursesubdirs ignoreversion uninsneveruninstall

[InstallDelete]
; Disk space was replaced by the System add-on.
Type: filesandordirs; Name: "{userappdata}\Winston\addons\disk-space"

[Icons]
Name: "{group}\Winston"; Filename: "{app}\winston.exe"; IconFilename: "{app}\winston.ico"
Name: "{userdesktop}\Winston"; Filename: "{app}\winston.exe"; IconFilename: "{app}\winston.ico"; Tasks: desktopicon
Name: "{userstartup}\Winston"; Filename: "{app}\winston.exe"; Parameters: "-background"; IconFilename: "{app}\winston.ico"; Tasks: startup

[Run]
Filename: "{app}\winston.exe"; Description: "Start Winston"; Flags: nowait postinstall skipifsilent
; After an update from inside Winston (a silent install), start it again quietly:
; the window the update was started from is still open and reconnects.
Filename: "{app}\winston.exe"; Parameters: "-background"; Flags: nowait; Check: WizardSilent

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/f /t /im winston.exe"; Flags: runhidden; RunOnceId: "StopWinston"

[Code]
// Stop a running copy before upgrading, so its files can be replaced.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/f /t /im winston.exe', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Result := '';
end;
