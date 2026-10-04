# Assertions for upgrade-test.bat. Every check prints its evidence and ends in
# exactly one line "  PASS <check>: ..." or "  FAIL <check>: ...", so the
# result file can be judged by grepping instead of by reading icacls output.
#
# Lives in a .ps1 (copy it into ./share next to upgrade-test.bat, like
# run-step.ps1) because the checks need quotes, braces and pipes that cmd
# would re-parse inside a one-line `powershell -Command "..."`.
#
# SIDs, never account names: names are localized (Administratoren,
# Systeme, ...), SIDs are the same on every install.
param(
  [Parameter(Mandatory)]
  [ValidateSet('CleanSlate', 'ServiceAccount', 'DataDirAcl', 'DaemonDirAcl', 'BeforeUninstall', 'UninstallBackup', 'RunJob', 'AllowFolder', 'ServiceDiag')]
  [string] $Check,
  [string] $ServiceKey = 'syncvault.exe',
  [string] $DataDir = (Join-Path $env:ProgramData 'SyncVault'),
  [string] $DaemonDir = 'C:\Program Files\SyncVault\resources\daemon',
  # ServiceAccount: which account is expected. An update keeps LocalSystem
  # (owner decision 2026-10-03); 'service reconfigure' switches to Virtual.
  [ValidateSet('LocalSystem', 'Virtual')]
  [string] $Expect = 'Virtual',
  # RunJob: the syncvault.cmd shim, the job's name and its source/dest.
  [string] $Cli = 'C:\Program Files\SyncVault\syncvault.cmd',
  [string] $JobName = '',
  [string] $JobSrc = '',
  [string] $JobDst = '',
  # AllowFolder: the folder added to the service's allowlist.
  [string] $Folder = ''
)
$ErrorActionPreference = 'Stop'

$SYSTEM = 'S-1-5-18'
$ADMINS = 'S-1-5-32-544'

# The per-service SID of NT SERVICE\<key>, computed exactly like
# packages/service/src/windows-acl.ts serviceSid(): S-1-5-80 followed by the
# SHA-1 of the UPPER-CASED name in UTF-16LE, read as five little-endian
# 32-bit words. Computed, not looked up, so it works before the service exists.
function Get-ServiceSid([string] $name) {
  $bytes = [System.Text.Encoding]::Unicode.GetBytes($name.ToUpperInvariant())
  $sha = [System.Security.Cryptography.SHA1]::Create()
  $hash = $sha.ComputeHash($bytes)
  $words = 0..4 | ForEach-Object { [System.BitConverter]::ToUInt32($hash, $_ * 4) }
  'S-1-5-80-' + ($words -join '-')
}

function Pass([string] $msg) { "  PASS ${Check}: $msg" }
function Fail([string] $msg) { "  FAIL ${Check}: $msg" }

# Owner, protection flag and every ACE of $path, as SIDs. Returns $null when
# the path is missing.
function Get-AclFacts([string] $path) {
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  $acl = Get-Acl -LiteralPath $path
  $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
  [pscustomobject]@{
    Owner     = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    Protected = $acl.AreAccessRulesProtected
    Aces      = @($rules | ForEach-Object {
        [pscustomobject]@{
          Sid       = $_.IdentityReference.Value
          Type      = [string]$_.AccessControlType
          Rights    = [string]$_.FileSystemRights
          Mask      = [int]$_.FileSystemRights
          Inherited = $_.IsInherited
        }
      })
  }
}

function Write-AclFacts([string] $label, $facts) {
  "    $label owner=$($facts.Owner) protected=$($facts.Protected)"
  foreach ($a in $facts.Aces) { "      ace $($a.Sid) $($a.Type) $($a.Rights) inherited=$($a.Inherited)" }
}

# Problems with $facts against "only these SIDs, all Allow"; empty = fine.
function Test-OnlySids($facts, [string[]] $allowed) {
  $problems = @()
  foreach ($a in $facts.Aces) {
    if ($allowed -notcontains $a.Sid) { $problems += "foreign ACE $($a.Sid)" }
    if ($a.Type -ne 'Allow') { $problems += "non-Allow ACE $($a.Sid) $($a.Type)" }
  }
  $problems
}

$svcSid = Get-ServiceSid $ServiceKey
$desktops = @([Environment]::GetFolderPath('Desktop'), (Join-Path $env:PUBLIC 'Desktop'))

switch ($Check) {
  'CleanSlate' {
    # Backups left by an earlier boot would make the uninstall checks below
    # count a folder this run never created.
    Get-ChildItem -LiteralPath $env:ProgramData -Directory -Filter 'SyncVault-Uninstall-Backup-*' -ErrorAction SilentlyContinue |
      ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force; "    removed $($_.FullName)" }
    foreach ($d in $desktops) {
      Get-ChildItem -LiteralPath $d -Directory -Filter 'SyncVault-Backup-*' -ErrorAction SilentlyContinue |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force; "    removed $($_.FullName)" }
    }
    Pass 'no leftover uninstall backups'
  }

  'ServiceAccount' {
    $svc = Get-CimInstance Win32_Service -Filter "Name='$ServiceKey'" -ErrorAction SilentlyContinue
    if ($null -eq $svc) { Fail "service '$ServiceKey' is not registered"; break }
    $expected = if ($Expect -eq 'Virtual') { "NT SERVICE\$ServiceKey" } else { 'LocalSystem' }
    "    StartName=$($svc.StartName) State=$($svc.State)"
    if ($svc.StartName -ieq $expected) { Pass "runs as $expected" }
    else { Fail "runs as '$($svc.StartName)', expected '$expected'" }
  }

  'ServiceDiag' {
    # Evidence only, never PASS/FAIL: why the SCM could not start the service.
    $xml = Join-Path $DaemonDir 'syncvault.xml'
    "    --- $xml ---"
    if (Test-Path -LiteralPath $xml) { Get-Content -LiteralPath $xml | ForEach-Object { "    | $_" } }
    foreach ($dir in @($DaemonDir, (Join-Path $DataDir 'logs\winsw'))) {
      "    --- logs in $dir ---"
      Get-ChildItem -LiteralPath $dir -Filter '*.log' -ErrorAction SilentlyContinue | ForEach-Object {
        "    == $($_.Name) ($($_.Length) bytes, $($_.LastWriteTime))"
        Get-Content -LiteralPath $_.FullName -Tail 25 | ForEach-Object { "    | $_" }
      }
    }
    "    --- System log: Service Control Manager ---"
    Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Service Control Manager'; StartTime = (Get-Date).AddMinutes(-20) } -MaxEvents 15 -ErrorAction SilentlyContinue |
      ForEach-Object { "    | $($_.TimeCreated.ToString('HH:mm:ss')) $($_.Id) $($_.Message -replace '\s+', ' ')" }
    "    --- Application log: errors ---"
    Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Level = 2; StartTime = (Get-Date).AddMinutes(-20) } -MaxEvents 10 -ErrorAction SilentlyContinue |
      ForEach-Object {
        $msg = $_.Message -replace '\s+', ' '
        "    | $($_.TimeCreated.ToString('HH:mm:ss')) $($_.ProviderName) $($_.Id) $($msg.Substring(0, [Math]::Min(600, $msg.Length)))"
      }
  }

  'AllowFolder' {
    # The way the app does it: a client token from the elevated
    # `service pair` (handed over in the admin-only pairing folder), then
    # PUT the FULL allowlist plus the job folder. In service mode the
    # defaults resolve against the service profile, so a job folder outside
    # it is refused by FilePathPolicy until someone grants it.
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $pairOut = & $Cli service pair --user-sid $sid 2>&1
    $pairOut | ForEach-Object { "    | $_" }
    $pairFile = Join-Path $env:ProgramData "SyncVault-pairing\$sid.json"
    if (-not (Test-Path -LiteralPath $pairFile)) { Fail "service pair wrote no $pairFile"; break }
    $token = (Get-Content -LiteralPath $pairFile -Raw | ConvertFrom-Json).token
    $headers = @{ Authorization = "Bearer $token" }
    $base = 'http://localhost:7432/api/settings/allowed-roots'
    try {
      $roots = @((Invoke-RestMethod -Uri $base -Headers $headers -TimeoutSec 20).data)
      "    allowlist before: $($roots -join ', ')"
      $body = @{ roots = @($roots + $Folder) } | ConvertTo-Json -Compress
      Invoke-RestMethod -Method Put -Uri $base -Headers $headers -ContentType 'application/json' -Body $body -TimeoutSec 20 | Out-Null
      $after = @((Invoke-RestMethod -Uri $base -Headers $headers -TimeoutSec 20).data)
      "    allowlist after: $($after -join ', ')"
      if ($after -contains $Folder) { Pass "$Folder is on the service allowlist (client token from service pair)" }
      else { Fail "$Folder missing from the allowlist after PUT" }
    } catch { Fail "allowlist API: $($_.Exception.Message)" }
  }

  'RunJob' {
    # The real-sync proof under the virtual account: a file put into the
    # job's source must land in its destination after `syncvault run`.
    $marker = "vm-proof-$([guid]::NewGuid().ToString('N')).txt"
    Set-Content -LiteralPath (Join-Path $JobSrc $marker) -Value 'proof' -Encoding ASCII
    $export = Join-Path $env:TEMP 'sv-export.json'
    & $Cli export --output $export *> $null
    if (-not (Test-Path -LiteralPath $export)) { Fail 'syncvault export produced nothing'; break }
    $job = (Get-Content -LiteralPath $export -Raw | ConvertFrom-Json) | Where-Object { $_.name -eq $JobName } | Select-Object -First 1
    if ($null -eq $job) { Fail "job '$JobName' not found in the export"; break }
    & $Cli run $job.id 2>&1 | ForEach-Object { "    | $_" }
    $target = Join-Path $JobDst $marker
    for ($i = 0; $i -lt 30 -and -not (Test-Path -LiteralPath $target); $i++) { Start-Sleep -Seconds 2 }
    if (Test-Path -LiteralPath $target) { Pass "the job copied $marker into the destination" }
    else {
      # Evidence: what the service recorded for the run.
      & $Cli logs --job $job.id 2>&1 | Select-Object -Last 15 | ForEach-Object { "    | $_" }
      Fail "$marker did not arrive in $JobDst within 60 s"
    }
  }

  'DataDirAcl' {
    "    service SID ($ServiceKey) = $svcSid"
    $dir = Get-AclFacts $DataDir
    if ($null -eq $dir) { Fail "$DataDir is missing"; break }
    Write-AclFacts $DataDir $dir
    $problems = @()
    if (-not $dir.Protected) { $problems += 'data dir inherits ACEs (not protected)' }
    if (@($SYSTEM, $ADMINS) -notcontains $dir.Owner) { $problems += "owner $($dir.Owner) is not SYSTEM/Administrators" }
    # Under LocalSystem (update path, owner decision 2026-10-03) the service
    # SID is optional; under the virtual account it is required.
    $problems += @(Test-OnlySids $dir @($SYSTEM, $ADMINS, $svcSid))
    if ($Expect -eq 'Virtual' -and -not ($dir.Aces | Where-Object { $_.Sid -eq $svcSid })) { $problems += 'service SID has no ACE on the data dir' }

    # The database itself: 0.10.0 left it with an EMPTY DACL (SQLITE_CANTOPEN
    # on the next start). It must carry the service SID, and nothing foreign.
    $dbPath = Join-Path $DataDir 'syncvault.db'
    $db = Get-AclFacts $dbPath
    if ($null -eq $db) { $problems += 'syncvault.db is missing' }
    else {
      Write-AclFacts 'syncvault.db' $db
      $problems += @(Test-OnlySids $db @($SYSTEM, $ADMINS, $svcSid))
      if ($Expect -eq 'Virtual' -and -not ($db.Aces | Where-Object { $_.Sid -eq $svcSid })) { $problems += 'service SID has no ACE on syncvault.db' }
      # An EMPTY DACL is the 0.10.0 bug, whichever account runs the service.
      if (@($db.Aces).Count -eq 0) { $problems += 'syncvault.db has an empty DACL' }
    }
    if ($problems.Count -eq 0) { Pass "protected, owned by SYSTEM/Administrators, ACEs only SYSTEM + Administrators + service SID (expect $Expect)" }
    else { Fail ($problems -join '; ') }
  }

  'DaemonDirAcl' {
    # The winsw wrapper + its XML decide what the service runs. If the
    # service account could write there, it could rewrite its own command
    # line. Logs moved to $DataDir\logs\winsw for exactly that reason.
    # Write-ish bits: WriteData 0x2, AppendData 0x4, WriteEA 0x10,
    # DeleteChild 0x40, WriteAttributes 0x100, Delete 0x10000,
    # WRITE_DAC 0x40000, WRITE_OWNER 0x80000, GENERIC_ALL 0x10000000,
    # GENERIC_WRITE 0x40000000.
    $writeMask = 0x2 -bor 0x4 -bor 0x10 -bor 0x40 -bor 0x100 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x10000000 -bor 0x40000000
    "    service SID ($ServiceKey) = $svcSid"
    $problems = @()
    foreach ($p in @($DaemonDir, (Join-Path $DaemonDir 'syncvault.exe'), (Join-Path $DaemonDir 'syncvault.xml'))) {
      $facts = Get-AclFacts $p
      if ($null -eq $facts) { $problems += "$p is missing"; continue }
      Write-AclFacts $p $facts
      foreach ($a in $facts.Aces) {
        if ($a.Sid -eq $svcSid -and $a.Type -eq 'Allow' -and ($a.Mask -band $writeMask) -ne 0) {
          $problems += "service SID may write $p ($($a.Rights))"
        }
      }
    }
    if ($problems.Count -eq 0) { Pass 'service account has no write ACE on resources\daemon' }
    else { Fail ($problems -join '; ') }
  }

  'BeforeUninstall' {
    # The uninstaller copies a PER-USER app DB (%APPDATA%\SyncVault) to the
    # Desktop by design. The GUI the installer auto-launched may have created
    # one; remove it so a Desktop copy below can only be the SERVICE DB - the
    # SEC-22 leak this test guards against.
    $userDir = Join-Path $env:APPDATA 'SyncVault'
    if (Test-Path -LiteralPath $userDir) { Remove-Item -LiteralPath $userDir -Recurse -Force; "    removed $userDir" }
    if (Test-Path -LiteralPath (Join-Path $DataDir 'syncvault.db')) { Pass 'service DB present, per-user DB absent' }
    else { Fail "no service DB at $DataDir - the uninstall backup cannot be tested" }
  }

  'UninstallBackup' {
    $problems = @()
    $backups = @(Get-ChildItem -LiteralPath $env:ProgramData -Directory -Filter 'SyncVault-Uninstall-Backup-*' -ErrorAction SilentlyContinue)
    if ($backups.Count -eq 0) { $problems += "no SyncVault-Uninstall-Backup-* folder in $env:ProgramData" }
    foreach ($b in $backups) {
      $facts = Get-AclFacts $b.FullName
      Write-AclFacts $b.FullName $facts
      if (-not (Test-Path -LiteralPath (Join-Path $b.FullName 'syncvault.db'))) { $problems += "$($b.Name) holds no syncvault.db" }
      if (-not $facts.Protected) { $problems += "$($b.Name) inherits ACEs (readable beyond admins)" }
      $problems += @(Test-OnlySids $facts @($SYSTEM, $ADMINS))
    }
    # Only the SERVICE database (ProgramData) must never land on a Desktop:
    # the installer's per-user backup of %APPDATA%\SyncVault may sit there
    # (it is the user's own data). A service copy is recognisable by its
    # 'programdata' sub-folder.
    foreach ($d in $desktops) {
      $folders = @(Get-ChildItem -LiteralPath $d -Directory -Filter 'SyncVault-Backup-*' -ErrorAction SilentlyContinue)
      foreach ($f in $folders) {
        $svc = Join-Path $f.FullName 'programdata'
        if (Test-Path -LiteralPath $svc) { $problems += "service DB copy on the Desktop: $svc" }
        else { "    per-user backup on the Desktop (allowed): $($f.FullName)" }
      }
    }
    if ($problems.Count -eq 0) { Pass 'admin-only DB backup in ProgramData, nothing on the Desktop' }
    else { Fail ($problems -join '; ') }
  }
}
