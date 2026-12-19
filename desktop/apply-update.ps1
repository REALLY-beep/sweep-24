# SWEEP (24) portable update helper.
# Runs outside the application folder:
#   Prepare - safely extracts a verified release ZIP into a staging folder next to the app;
#   Switch  - waits for the old process to exit, swaps folders, waits for the new version's
#             startup confirmation and rolls everything back (including database backups) on failure.
# The script is intentionally ASCII-only so Windows PowerShell 5.1 reads it correctly without a BOM.

param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('Prepare', 'Switch')]
  [string]$Action,
  [Parameter(Mandatory = $true)]
  [string]$Manifest
)

$ErrorActionPreference = 'Stop'

# The updater may inherit the application's current directory (often the install folder).
# A process whose current directory is inside the install folder prevents renaming it,
# so move the helper's working directory outside the install path before switching.
# The manifest lives in the updates folder next to the log/result files (outside the app),
# so its own directory is a safe working directory and never depends on %TEMP% overrides.
# Note: PowerShell Set-Location does not change the Win32 current directory; only
# Directory.SetCurrentDirectory releases the folder lock.
# Resolve the manifest path first so a relative -Manifest keeps working.
$manifestFull = $Manifest
try {
  $manifestFull = [System.IO.Path]::GetFullPath($Manifest)
} catch {
  # keep the original value; the file check below reports the real error
}
$safeWorkDir = ''
try {
  $safeWorkDir = [System.IO.Path]::GetDirectoryName($manifestFull)
} catch {
  $safeWorkDir = ''
}
if ([string]::IsNullOrWhiteSpace($safeWorkDir) -or -not [System.IO.Directory]::Exists($safeWorkDir)) {
  try {
    $safeWorkDir = [System.IO.Path]::GetTempPath()
  } catch {
    $safeWorkDir = ''
  }
}
if (-not [string]::IsNullOrWhiteSpace($safeWorkDir)) {
  try {
    [System.IO.Directory]::SetCurrentDirectory($safeWorkDir)
  } catch {
    # best effort: the spawner also passes a safe working directory
  }
}
$Manifest = $manifestFull

$script:Id = ''
$script:LogPath = ''
$script:ResultFile = ''
$script:InstallDir = ''
$script:StagingDir = ''
$script:BackupDir = ''
$script:DbBackupDir = ''
$script:UserData = ''
$script:ExeName = 'SWEEP-24.exe'
$script:ConfirmFile = ''
$script:DbFiles = @()

function Write-Log([string]$Message) {
  if (-not $script:LogPath) { return }
  try {
    $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ'), $Message
    Add-Content -LiteralPath $script:LogPath -Value $line -Encoding UTF8
  } catch {
    # logging must never break the update
  }
}

function Write-JsonFile([string]$Path, $Object) {
  $json = $Object | ConvertTo-Json -Depth 6
  $tmp = $Path + '.tmp'
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($tmp, $json, $enc)
  if ([System.IO.File]::Exists($Path)) {
    [System.IO.File]::Delete($Path)
  }
  [System.IO.File]::Move($tmp, $Path)
}

function Write-Result([string]$Stage, [bool]$Ok, [string]$ErrorMessage, $Extra) {
  $obj = [ordered]@{
    id        = $script:Id
    stage     = $Stage
    ok        = $Ok
    error     = $ErrorMessage
    updatedAt = (Get-Date).ToUniversalTime().ToString('o')
  }
  if ($Extra -ne $null) {
    foreach ($key in $Extra.Keys) {
      $obj[$key] = $Extra[$key]
    }
  }
  try {
    Write-JsonFile $script:ResultFile $obj
  } catch {
    Write-Log ('Could not write result file: ' + $_.Exception.Message)
  }
  if ($Ok) {
    Write-Log ('STAGE ' + $Stage)
  } else {
    Write-Log ('STAGE ' + $Stage + ' ERROR: ' + $ErrorMessage)
  }
}

function Read-Manifest {
  if (-not [System.IO.File]::Exists($Manifest)) { throw 'Manifest file not found' }
  $raw = [System.IO.File]::ReadAllText($Manifest, [System.Text.Encoding]::UTF8)
  $m = $raw | ConvertFrom-Json
  $script:Id = [string]$m.id
  $script:LogPath = [string]$m.logPath
  $script:ResultFile = [string]$m.resultFile
  $script:DbFiles = @()
  if ($m.dbFiles -ne $null) {
    foreach ($f in @($m.dbFiles)) { $script:DbFiles += [string]$f }
  }
  return $m
}

function Invoke-Prepare {
  $m = Read-Manifest
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem

  $zipPath = [string]$m.zipPath
  $stagingDir = [string]$m.stagingDir
  $maxEntries = [int]$m.maxEntries
  $maxTotalBytes = [long]$m.maxTotalBytes

  if (-not [System.IO.File]::Exists($zipPath)) { throw 'Update ZIP not found' }
  if ([string]::IsNullOrWhiteSpace($stagingDir)) { throw 'Staging directory is not specified' }
  $stagingFull = [System.IO.Path]::GetFullPath($stagingDir).TrimEnd('\')
  if ([System.IO.Directory]::Exists($stagingFull)) {
    Remove-Item -LiteralPath $stagingFull -Recurse -Force
  }
  [void][System.IO.Directory]::CreateDirectory($stagingFull)
  $prefix = $stagingFull + '\'

  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $count = 0
  [long]$total = 0
  $zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    foreach ($entry in $zip.Entries) {
      $name = [string]$entry.FullName
      if ([string]::IsNullOrEmpty($name)) { throw 'Empty entry name in ZIP' }
      $norm = $name.Replace('\', '/')
      $isDir = $norm.EndsWith('/')
      $trim = $norm.TrimEnd('/')
      if ([string]::IsNullOrWhiteSpace($trim)) { throw ('Invalid entry name in ZIP: ' + $name) }
      if ($trim.StartsWith('/')) { throw ('Absolute path in ZIP: ' + $name) }
      if ($trim -match '^[A-Za-z]:') { throw ('Drive-qualified path in ZIP: ' + $name) }
      if ($trim.Contains(':')) { throw ('Colon is not allowed in ZIP entry: ' + $name) }
      if ($trim.Contains([char]0)) { throw ('NUL is not allowed in ZIP entry: ' + $name) }
      $segments = $trim.Split('/')
      foreach ($seg in $segments) {
        if ($seg -eq '' -or $seg -eq '.' -or $seg -eq '..') { throw ('Unsafe path segment in ZIP: ' + $name) }
        if ($seg.EndsWith('.') -or $seg.EndsWith(' ')) { throw ('Unsafe trailing dot or space in ZIP: ' + $name) }
        $base = ($seg -split '\.')[0].ToUpperInvariant()
        if ($base -match '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$') { throw ('Reserved Windows name in ZIP: ' + $name) }
      }
      if (-not $seen.Add($trim)) { throw ('Duplicate path in ZIP: ' + $name) }
      $count++
      if ($count -gt $maxEntries) { throw 'ZIP contains too many entries' }

      # Reject Unix symlink entries (mode S_IFLNK = 0xA000 in the upper 16 bits of external attributes).
      $extAttr = [uint32]([BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$entry.ExternalAttributes), 0))
      $unixMode = ($extAttr -shr 16) -band 0xF000
      if ($unixMode -eq 0xA000) { throw ('Symlink entry is not allowed: ' + $name) }

      $target = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($stagingFull, $trim.Replace('/', '\')))
      if (-not $target.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw ('Entry path escapes staging directory: ' + $name)
      }
      if ($isDir) {
        [void][System.IO.Directory]::CreateDirectory($target)
        continue
      }
      [long]$len = [long]$entry.Length
      $total += $len
      if ($total -gt $maxTotalBytes) { throw 'ZIP content exceeds the unpacked size limit' }
      $parent = [System.IO.Path]::GetDirectoryName($target)
      if ($parent -and -not [System.IO.Directory]::Exists($parent)) {
        [void][System.IO.Directory]::CreateDirectory($parent)
      }
      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
    }
  } finally {
    $zip.Dispose()
  }
  Write-Result 'prepared' $true '' @{ entries = $count; bytes = $total }
}

function Test-ProcessAlive([int]$ProcessId) {
  try {
    $p = Get-Process -Id $ProcessId -ErrorAction Stop
    return (-not $p.HasExited)
  } catch {
    return $false
  }
}

function Wait-OldProcessExit([int]$ProcessId, [int]$TimeoutSec) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    if (-not (Test-ProcessAlive $ProcessId)) { return $true }
    Start-Sleep -Milliseconds 250
  }
  return (-not (Test-ProcessAlive $ProcessId))
}

function Move-DirectoryWithRetry([string]$From, [string]$To, [int]$TimeoutSec) {
  if (-not [System.IO.Directory]::Exists($From)) { throw ('Source directory does not exist: ' + $From) }
  if ([System.IO.Directory]::Exists($To) -or [System.IO.File]::Exists($To)) { throw ('Destination already exists: ' + $To) }
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $last = ''
  while ($true) {
    try {
      [System.IO.Directory]::Move($From, $To)
      return
    } catch {
      $last = $_.Exception.Message
      if ((Get-Date) -ge $deadline) { throw ('Could not move directory after retries: ' + $last) }
      Start-Sleep -Milliseconds 400
    }
  }
}

function Restore-DbBackup {
  if (-not $script:DbBackupDir) { return }
  if (-not [System.IO.Directory]::Exists($script:DbBackupDir)) { return }
  if (-not $script:UserData) { return }
  foreach ($name in $script:DbFiles) {
    $baseName = [string]$name
    if ([string]::IsNullOrWhiteSpace($baseName)) { continue }
    $mainSrc = Join-Path $script:DbBackupDir $baseName
    if (-not [System.IO.File]::Exists($mainSrc)) { continue }
    $mainDst = Join-Path $script:UserData $baseName
    # Remove WAL/SHM left by the new version first; otherwise SQLite would replay it onto the restored database.
    foreach ($suffix in @('', '-wal', '-shm')) {
      $dst = Join-Path $script:UserData ($baseName + $suffix)
      if ([System.IO.File]::Exists($dst)) {
        Remove-Item -LiteralPath $dst -Force -ErrorAction SilentlyContinue
      }
    }
    [System.IO.File]::Copy($mainSrc, $mainDst, $true)
    Write-Log ('Restored database backup file: ' + $baseName)
  }
}

function Invoke-Rollback([string]$Reason) {
  Write-Log ('Rolling back: ' + $Reason)
  if ($script:NewProc -ne $null) {
    try {
      if (-not $script:NewProc.HasExited) {
        Stop-Process -Id $script:NewProc.Id -Force -ErrorAction SilentlyContinue
        [void]$script:NewProc.WaitForExit(15000)
      }
    } catch {
      Write-Log ('Could not stop new process: ' + $_.Exception.Message)
    }
  }
  if ($script:SwitchStage -eq 'launched' -or $script:SwitchStage -eq 'switched') {
    if ([System.IO.Directory]::Exists($script:InstallDir) -and [System.IO.Directory]::Exists($script:BackupDir)) {
      if ([System.IO.Directory]::Exists($script:StagingDir)) {
        Remove-Item -LiteralPath $script:StagingDir -Recurse -Force -ErrorAction SilentlyContinue
      }
      Move-DirectoryWithRetry $script:InstallDir $script:StagingDir 30
      Move-DirectoryWithRetry $script:BackupDir $script:InstallDir 30
    }
  } elseif ($script:SwitchStage -eq 'backed-up') {
    if (-not [System.IO.Directory]::Exists($script:InstallDir) -and [System.IO.Directory]::Exists($script:BackupDir)) {
      Move-DirectoryWithRetry $script:BackupDir $script:InstallDir 30
    }
  }
  try {
    Restore-DbBackup
  } catch {
    Write-Log ('Database restore failed: ' + $_.Exception.Message)
  }
}

function Invoke-Switch {
  $script:SwitchStage = 'init'
  $script:NewProc = $null
  $m = Read-Manifest
  $script:InstallDir = [string]$m.installDir
  $script:StagingDir = [string]$m.stagingDir
  $script:BackupDir = [string]$m.backupDir
  $script:DbBackupDir = [string]$m.dbBackupDir
  $script:UserData = [string]$m.userData
  $script:ExeName = [string]$m.exeName
  $script:ConfirmFile = [string]$m.confirmFile
  $oldPid = [int]$m.pid
  $oldTimeout = [int]$m.oldProcessTimeoutSec
  $confirmTimeout = [int]$m.confirmTimeoutSec

  if (-not [System.IO.Directory]::Exists($script:InstallDir)) { throw 'Install directory not found' }
  if (-not [System.IO.Directory]::Exists($script:StagingDir)) { throw 'Staging directory not found' }
  if ([System.IO.Directory]::Exists($script:BackupDir)) { throw 'Backup directory already exists' }

  Write-Log ('Waiting for old SWEEP (24) process ' + $oldPid + ' to exit')
  if (-not (Wait-OldProcessExit $oldPid $oldTimeout)) {
    Write-Result 'old-process-alive' $false 'Previous SWEEP (24) process did not exit in time.'
    exit 1
  }
  Start-Sleep -Milliseconds 350

  try {
    Write-Result 'switching' $true ''
    Move-DirectoryWithRetry $script:InstallDir $script:BackupDir 25
    $script:SwitchStage = 'backed-up'
    Write-Result 'backed-up' $true ''

    Move-DirectoryWithRetry $script:StagingDir $script:InstallDir 25
    $script:SwitchStage = 'switched'
    Write-Result 'switched' $true ''

    if ([System.IO.File]::Exists($script:ConfirmFile)) {
      Remove-Item -LiteralPath $script:ConfirmFile -Force -ErrorAction SilentlyContinue
    }
    $exePath = Join-Path $script:InstallDir $script:ExeName
    $env:SWEEP_UPDATE_ID = $script:Id
    $script:NewProc = Start-Process -FilePath $exePath -WorkingDirectory $script:InstallDir -PassThru
    $script:SwitchStage = 'launched'
    Write-Result 'launched' $true '' @{ newPid = $script:NewProc.Id }

    $confirmed = $false
    $deadline = (Get-Date).AddSeconds($confirmTimeout)
    while ((Get-Date) -lt $deadline) {
      if ([System.IO.File]::Exists($script:ConfirmFile)) {
        try {
          $raw = [System.IO.File]::ReadAllText($script:ConfirmFile, [System.Text.Encoding]::UTF8)
          $c = $raw | ConvertFrom-Json
          if ([string]$c.id -eq $script:Id) { $confirmed = $true; break }
        } catch {
          # confirmation file may still be in flight
        }
      }
      if ($script:NewProc.HasExited) { break }
      Start-Sleep -Milliseconds 300
    }
    if (-not $confirmed -and [System.IO.File]::Exists($script:ConfirmFile)) {
      try {
        $raw = [System.IO.File]::ReadAllText($script:ConfirmFile, [System.Text.Encoding]::UTF8)
        $c = $raw | ConvertFrom-Json
        if ([string]$c.id -eq $script:Id) { $confirmed = $true }
      } catch { }
    }

    if ($confirmed) {
      $script:SwitchStage = 'confirmed'
      Write-Result 'confirmed' $true ''
      exit 0
    }

    Invoke-Rollback 'new version did not confirm startup'
    Remove-Item Env:SWEEP_UPDATE_ID -ErrorAction SilentlyContinue
    Write-Result 'rolled-back' $false 'New version did not confirm startup within the timeout.'
    try {
      $oldExe = Join-Path $script:InstallDir $script:ExeName
      if ([System.IO.File]::Exists($oldExe)) {
        Start-Process -FilePath $oldExe -WorkingDirectory $script:InstallDir | Out-Null
      }
    } catch {
      Write-Log ('Could not relaunch previous version: ' + $_.Exception.Message)
    }
    exit 2
  } catch {
    $message = $_.Exception.Message
    Write-Log ('Switch error: ' + $message)
    try {
      Invoke-Rollback $message
    } catch {
      Write-Log ('Rollback error: ' + $_.Exception.Message)
    }
    Remove-Item Env:SWEEP_UPDATE_ID -ErrorAction SilentlyContinue
    Write-Result 'rolled-back' $false $message
    try {
      $oldExe = Join-Path $script:InstallDir $script:ExeName
      if ([System.IO.File]::Exists($oldExe)) {
        Start-Process -FilePath $oldExe -WorkingDirectory $script:InstallDir | Out-Null
      }
    } catch {
      Write-Log ('Could not relaunch previous version: ' + $_.Exception.Message)
    }
    exit 2
  }
}

try {
  if ($Action -eq 'Prepare') {
    Invoke-Prepare
  } else {
    Invoke-Switch
  }
} catch {
  $msg = $_.Exception.Message
  try {
    if ($script:LogPath) { Write-Log ('FATAL: ' + $msg) }
    if ($script:ResultFile) { Write-Result 'failed' $false $msg }
  } catch { }
  exit 1
}
