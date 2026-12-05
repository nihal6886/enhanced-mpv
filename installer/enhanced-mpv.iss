; ============================================================================
;  Enhanced MPV - self-contained release installer (Inno Setup 6)
;
;  Consumes dist\EnhancedMPV\ produced by scripts\build-installer.ps1.
;  The staged payload already contains the stamped player, native host, mpv
;  config, browser extension, yt-dlp.exe and a portable node.exe. install.ps1
;  runs once at the end to derive the extension ID and register Native
;  Messaging for Chrome, Brave, Edge, Chromium and Firefox (HKCU, no admin).
;
;  Compile:  iscc installer\enhanced-mpv.iss
; ============================================================================

#ifndef MyAppVersion
  #define MyAppVersion "1.5.0"
#endif
#define Stage "..\dist\EnhancedMPV"
#define HostName "com.enhanced.mpv.host"

[Setup]
AppId={{4C9A2E73-8F10-4D2C-9B6A-7E15D0C4F8B1}
AppName=Enhanced MPV
AppVersion={#MyAppVersion}
AppVerName=Enhanced MPV {#MyAppVersion}
AppPublisher=Enhanced MPV
AppPublisherURL=https://github.com/nihal6886/enhanced-mpv
DefaultDirName={localappdata}\Programs\Enhanced MPV
DefaultGroupName=Enhanced MPV
DisableProgramGroupPage=yes
DisableDirPage=no
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=EnhancedMPV-Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
SetupIconFile={#Stage}\assets\enhanced-mpv.ico
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
UninstallDisplayName=Enhanced MPV
UninstallDisplayIcon={app}\assets\enhanced-mpv.ico
CloseApplications=no
RestartApplications=no
SetupLogging=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "{#Stage}\enhanced-mpv.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\node.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\yt-dlp.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\rcedit-x64.exe"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist
Source: "{#Stage}\native-host\*"; DestDir: "{app}\native-host"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\mpv-config\*"; DestDir: "{app}\mpv-config"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\browser-extension\*"; DestDir: "{app}\browser-extension"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\scripts\*"; DestDir: "{app}\scripts"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\assets\*"; DestDir: "{app}\assets"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\Enhanced MPV\Enhanced MPV"; Filename: "{localappdata}\EnhancedMPV\enhanced-mpv.exe"; WorkingDir: "{app}"; IconFilename: "{app}\assets\enhanced-mpv.ico"; Comment: "Enhanced MPV player"
Name: "{userprograms}\Enhanced MPV\Uninstall Enhanced MPV"; Filename: "{uninstallexe}"

[Run]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\scripts\install.ps1"" -Yes -SkipDeps"; Description: "Configure Enhanced MPV (extension ID and native messaging)"; Flags: runhidden waituntilterminated

[UninstallRun]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\scripts\install.ps1"" -Uninstall -Yes"; Flags: runhidden waituntilterminated; RunOnceId: "EnhancedMPV.SelfContainedCleanup"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\browser-extension"
Type: filesandordirs; Name: "{app}\native-host"
Type: filesandordirs; Name: "{app}\mpv-config"
