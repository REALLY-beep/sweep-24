; SWEEP (24) - Windows x64 installer (Inno Setup 6).
; Built by scripts/package-installer.mjs (npm run desktop:installer) from the
; already packaged portable folder release\SWEEP-24-win32-x64.
;
; Keep this file ASCII-only: Inno Setup reads scripts without a UTF-8 BOM as ANSI.
; Localized UI strings come from the standard Inno Setup language files.
;
; Important for the built-in updater (desktop/updater.cjs):
; - Inno's uninstaller files live OUTSIDE {app}, so the installed folder stays a
;   clean copy of the portable build (hasUserExtras() must not see them).
; - The installed folder lives under %LOCALAPPDATA%\Programs, which is writable by
;   the current user, so soft auto-update can swap the program folder in place.
; - %APPDATA%\SWEEP 24 (databases, searches, favourites, .env, logs) is never touched.

#ifndef AppVersion
  #error AppVersion must be defined: ISCC /DAppVersion=<x.y.z> scripts\installer.iss
#endif

[Setup]
AppId={{4E153419-0389-4FEB-83A2-9DBC059997E1}
AppName=SWEEP (24)
AppVersion={#AppVersion}
AppVerName=SWEEP (24) {#AppVersion}
AppPublisher=REALLY-beep (Den)
AppPublisherURL=https://github.com/REALLY-beep/sweep-24
AppSupportURL=https://github.com/REALLY-beep/sweep-24/issues
AppUpdatesURL=https://github.com/REALLY-beep/sweep-24/releases
AppCopyright=Copyright (C) 2026 REALLY-beep (Den)
DefaultDirName={localappdata}\Programs\SWEEP 24
DefaultGroupName=SWEEP (24)
DisableProgramGroupPage=yes
DisableWelcomePage=no
AllowNoIcons=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir=..\release
OutputBaseFilename=SWEEP-24-Setup-{#AppVersion}
SetupIconFile=..\desktop\icon.ico
UninstallDisplayIcon={app}\SWEEP-24.exe
UninstallDisplayName=SWEEP (24)
; Per-user installer: uninstaller files must not pollute {app} (see header).
UninstallFilesDir={localappdata}\SWEEP 24 Installer
LicenseFile=..\LICENSE
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
CloseApplications=yes
RestartApplications=no
SetupLogging=yes
VersionInfoVersion={#AppVersion}
VersionInfoTextVersion={#AppVersion}
VersionInfoProductVersion={#AppVersion}
VersionInfoProductTextVersion={#AppVersion}
VersionInfoCompany=REALLY-beep (Den)
VersionInfoDescription=SWEEP (24) Setup
VersionInfoProductName=SWEEP (24)
VersionInfoOriginalFileName=SWEEP-24-Setup-{#AppVersion}.exe

[Languages]
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "..\release\SWEEP-24-win32-x64\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\SWEEP (24)\SWEEP (24)"; Filename: "{app}\SWEEP-24.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\SWEEP (24)"; Filename: "{app}\SWEEP-24.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\SWEEP-24.exe"; WorkingDir: "{app}"; Description: "{cm:LaunchProgram,SWEEP (24)}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; The updater replaces files inside {app} with newer builds, so remove whole
; runtime folders that may contain files added/changed by auto-update.
Type: filesandordirs; Name: "{app}\resources"
Type: filesandordirs; Name: "{app}\locales"
Type: dirifempty; Name: "{app}"
; Remove the now-empty per-user uninstaller folder (outside {app}).
Type: dirifempty; Name: "{localappdata}\SWEEP 24 Installer"
