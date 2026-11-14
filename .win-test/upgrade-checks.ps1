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
  [ValidateSet('CleanSlate', 'ServiceAccount', 'DataDirAcl', 'DaemonDirAcl', 'BeforeUninstall', 'UninstallBackup', 'RunJob', 'AllowFolder', 'ServiceDiag', 'RunSicherung')]
  [string] $Check,
  [string] $ServiceKey = 'syncvault.exe',
  [string] $DataDir = (Join-Path $env:ProgramData 'SyncVault'),
  [string] $DaemonDir = 'C:\Program Files\SyncVault\resources\daemon',
  # ServiceAccount: which account is expected. An update keeps LocalSystem
  # (owner decision 2026-10-03); 'service reconfigure' switches to Virtual.
  # RunSicherung: the account the service runs as in this phase.
  [ValidateSet('LocalSystem', 'Virtual')]
  [string] $Expect = 'Virtual',
  # RunJob: the syncvault.cmd shim, the job's name and its source/dest.
  [string] $Cli = 'C:\Program Files\SyncVault\syncvault.cmd',
  [string] $JobName = '',
  [string] $JobSrc = '',
  [string] $JobDst = '',
  # AllowFolder: the folder added to the service's allowlist.
  # RunSicherung: the allowlisted root its source + destination live below.
  [string] $Folder = '',
  # RunSicherung: the 7-Zip the installer ships (lists the archive).
  [string] $SevenZip = 'C:\Program Files\SyncVault\resources\7za.exe'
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

# --- RunSicherung (0.10.4) --------------------------------------------------
# A packed Sicherung (source -> backup 7z -> retention) created and started
# through the REST API, the way the app does it. Every assertion is one
# PASS/FAIL line; nothing in here may abort the gate, so each REST call has
# its own try/catch and the whole check ends with a RUNSICHERUNG_DONE line
# that upgrade-test.bat looks for (no line = the check never finished = FAIL).

# 127.0.0.1, never localhost (CLAUDE.md H-1): Windows resolves localhost to
# ::1 first, where any unprivileged process may listen.
$SvBase = 'http://127.0.0.1:7432'
$script:SvHeaders = $null
$script:sicPass = 0
$script:sicFail = 0

function SicPass([string] $msg) { $script:sicPass++; Pass "[$Expect] $msg" }
function SicFail([string] $msg) { $script:sicFail++; Fail "[$Expect] $msg" }

# Message of a failed Invoke-RestMethod, plus the response body the service
# sent (error + code), cut short.
function Get-HttpError($err) {
  $msg = [string]$err.Exception.Message
  if ($null -ne $err.ErrorDetails -and $err.ErrorDetails.Message) {
    $detail = [string]$err.ErrorDetails.Message
    if ($detail.Length -gt 300) { $detail = $detail.Substring(0, 300) }
    $msg = "$msg $detail"
  }
  $msg
}

function Invoke-Sv([string] $Method, [string] $Path, $Body = $null) {
  $params = @{
    Method          = $Method
    Uri             = $SvBase + $Path
    Headers         = $script:SvHeaders
    TimeoutSec      = 30
    UseBasicParsing = $true
  }
  if ($null -ne $Body) {
    $params.ContentType = 'application/json'
    $params.Body = $Body
  }
  Invoke-RestMethod @params
}

# Reuse the client token AllowFolder got from `service pair` while its
# hand-over file is still there and the service accepts it; otherwise pair
# again exactly like AllowFolder does. Sets $script:SvHeaders.
function Connect-SvClient {
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $pairFile = Join-Path $env:ProgramData "SyncVault-pairing\$sid.json"
  if (Test-Path -LiteralPath $pairFile) {
    try {
      $headers = @{ Authorization = 'Bearer ' + (Get-Content -LiteralPath $pairFile -Raw | ConvertFrom-Json).token }
      Invoke-RestMethod -Uri ($SvBase + '/api/settings/allowed-roots') -Headers $headers -TimeoutSec 20 -UseBasicParsing | Out-Null
      $script:SvHeaders = $headers
      '    client token: reused from the pairing hand-over file'
      return
    } catch { "    stored client token not usable ($($_.Exception.Message)) - pairing again" }
  }
  # Native stderr under 2>&1 is a terminating error with 'Stop' in 5.1.
  $eap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $Cli service pair --user-sid $sid 2>&1 | ForEach-Object { "    | $_" } }
  finally { $ErrorActionPreference = $eap }
  if (-not (Test-Path -LiteralPath $pairFile)) { return }
  $script:SvHeaders = @{ Authorization = 'Bearer ' + (Get-Content -LiteralPath $pairFile -Raw | ConvertFrom-Json).token }
  '    client token: freshly paired'
}

# Non-ASCII characters as \uXXXX, so the result file stays ASCII.
function ConvertTo-AsciiSafe([string] $s) {
  ($s.ToCharArray() | ForEach-Object { if ([int]$_ -lt 128) { [string]$_ } else { '\u{0:X4}' -f [int]$_ } }) -join ''
}

# `7za l` with -sccUTF-8, read back as UTF-8: the console default is the OEM
# code page, which would mangle the umlauts this check is looking for.
function Get-SevenZipListing([string] $archivePath) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $SevenZip
  $psi.Arguments = 'l -sccUTF-8 "' + $archivePath + '"'
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $p = [System.Diagnostics.Process]::Start($psi)
  $text = $p.StandardOutput.ReadToEnd()
  if (-not $p.WaitForExit(60000)) {
    try { $p.Kill() } catch { }
    return [pscustomobject]@{ Exit = -1; Text = $text }
  }
  [pscustomobject]@{ Exit = $p.ExitCode; Text = $text }
}

# The nearest ancestor of $path whose DACL is protected, with its facts.
function Get-ProtectedAncestor([string] $path) {
  $p = Split-Path -Parent $path
  while ($p) {
    $facts = Get-AclFacts $p
    if ($null -ne $facts -and $facts.Protected) { return [pscustomobject]@{ Path = $p; Facts = $facts } }
    $parent = Split-Path -Parent $p
    if ($parent -eq $p) { break }
    $p = $parent
  }
  $null
}

function Invoke-RunSicherungSteps {
  # -- client token + allowlist (the same pattern as AllowFolder) ----------
  Connect-SvClient
  if ($null -eq $script:SvHeaders) { SicFail 'no client token: service pair wrote no hand-over file'; return }
  try {
    $roots = @((Invoke-Sv 'Get' '/api/settings/allowed-roots').data)
    if ($roots -notcontains $Folder) {
      # PUT replaces the whole list: send the full list plus the folder.
      $body = @{ roots = @($roots + $Folder) } | ConvertTo-Json -Compress
      Invoke-Sv 'Put' '/api/settings/allowed-roots' $body | Out-Null
      $roots = @((Invoke-Sv 'Get' '/api/settings/allowed-roots').data)
    }
    "    allowlist: $($roots -join ', ')"
    if ($roots -notcontains $Folder) { SicFail "$Folder is not on the service allowlist"; return }
  } catch { SicFail "allowlist API: $(Get-HttpError $_)"; return }

  # -- source (umlaut name + ~5 MB random) and destination below $Folder ---
  # Below the allowlisted, admin-only $Folder: in the virtual-account phase
  # the folders inherit the grant 'service reconfigure' put on it.
  # [string]: plain strings, so ConvertTo-Json writes them as JSON strings.
  $base = [string](Join-Path $Folder ('sicherung-' + $Expect.ToLowerInvariant()))
  $src = [string](Join-Path $base 'src')
  $dst = [string](Join-Path $base 'dst')
  if (Test-Path -LiteralPath $base) { Remove-Item -LiteralPath $base -Recurse -Force }
  [void][System.IO.Directory]::CreateDirectory((Join-Path $src 'sub'))
  [void][System.IO.Directory]::CreateDirectory($dst)
  # "Groesse-Uebersicht.txt" with real umlauts, built from code points: this
  # file stays ASCII (Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI).
  $umlaut = 'Gr' + [char]0x00F6 + [char]0x00DF + 'e-' + [char]0x00DC + 'bersicht.txt'
  $ascii = [System.Text.Encoding]::ASCII
  [System.IO.File]::WriteAllText((Join-Path $src $umlaut), 'umlaut file name', $ascii)
  [System.IO.File]::WriteAllText((Join-Path $src 'readme.txt'), 'SyncVault upgrade gate', $ascii)
  [System.IO.File]::WriteAllText((Join-Path $src 'sub\nested.txt'), 'nested', $ascii)
  # Incompressible, so 7-Zip runs long enough to emit -bsp1 progress frames.
  $bytes = New-Object byte[] (5MB)
  (New-Object System.Random).NextBytes($bytes)
  [System.IO.File]::WriteAllBytes((Join-Path $src 'random-5mb.bin'), $bytes)
  "    source ${src} holds $(@(Get-ChildItem -LiteralPath $src -Recurse -File).Count) files, destination ${dst}"

  # -- the Sicherung: source -> backup (7z) -> retention (keep 2) -----------
  # Same shape as createBackupWorkflowViaApi (e2e real-sync-helper.ts). Step
  # configs are .strict(): no extra keys, or the POST is a 400.
  $wfName = 'SvUpgradeSicherung-' + $Expect
  $workflow = @{
    name        = $wfName
    description = ''
    steps       = @(
      @{ id = 'source-1'; type = 'source'; config = @{ path = $src }; retryCount = 0; retryDelayMs = 5000 },
      @{ id = 'backup-1'; type = 'backup'; config = @{ destDir = $dst; nameTemplate = 'svupgrade_%YYYY%MM%DD_%HH%mm%ss'; packed = $true; format = '7z' }; retryCount = 0; retryDelayMs = 0 },
      @{ id = 'retention-1'; type = 'retention'; config = @{ destDir = $dst; keepCount = 2 }; retryCount = 0; retryDelayMs = 0 }
    )
    edges       = @(
      @{ id = 'e-s1'; from = 'source-1'; to = 'backup-1'; condition = 'always' },
      @{ id = 'e-backup'; from = 'backup-1'; to = 'retention-1'; condition = 'on-success' }
    )
    triggers    = @(@{ type = 'manual' })
    enabled     = $true
  }
  # -Depth: the 5.1 default of 2 would flatten every step config to a string.
  try { $wfId = [string](Invoke-Sv 'Post' '/api/workflows' ($workflow | ConvertTo-Json -Depth 10 -Compress)).data.id }
  catch { SicFail "POST /api/workflows: $(Get-HttpError $_)"; return }
  "    workflow $wfName = $wfId"
  try { $runId = [string](Invoke-Sv 'Post' ('/api/workflows/' + $wfId + '/run') '{}').data.runId }
  catch { SicFail "POST /api/workflows/:id/run: $(Get-HttpError $_)"; return }
  "    run started: $runId"

  # -- wait for the run to end (GET /api/workflows/:id/runs) ----------------
  $terminal = @('success', 'warning', 'error', 'cancelled', 'skipped')
  $deadline = (Get-Date).AddSeconds(180)
  $row = $null
  $pollError = ''
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 3
    try {
      $rows = @((Invoke-Sv 'Get' ('/api/workflows/' + $wfId + '/runs?limit=20')).data)
      $row = @($rows | Where-Object { $_.id -eq $runId }) | Select-Object -First 1
      # No id match: the newest row (the service lists newest first).
      if ($null -eq $row) { $row = $rows | Select-Object -First 1 }
    } catch { $pollError = Get-HttpError $_ }
    if ($null -ne $row -and $terminal -contains [string]$row.status) { break }
  }
  if ($null -ne $row) {
    "    run row: id=$($row.id) kind=$($row.kind) status=$($row.status) filesCopied=$($row.filesCopied) bytesTotal=$($row.bytesTotal)"
  }
  if ($null -eq $row) { SicFail "no run row for the Sicherung within 180 s $pollError" }
  elseif ($terminal -notcontains [string]$row.status) { SicFail "run $($row.id) still '$($row.status)' after 180 s" }
  elseif ([string]$row.status -eq 'success') { SicPass "run $($row.id) ended 'success'" }
  else { SicFail "run $($row.id) ended '$($row.status)': $(ConvertTo-AsciiSafe ([string]$row.errorMessage))" }

  # -- a workflow run has a runs row: kind 'workflow', owner = workflow id --
  try {
    $listed = @((Invoke-Sv 'Get' '/api/runs?limit=50').data) | Where-Object { $_.id -eq $runId } | Select-Object -First 1
    $kindHere = if ($null -ne $row) { [string]$row.kind } else { 'no row' }
    $kindAll = if ($null -ne $listed) { [string]$listed.kind } else { 'not listed' }
    $owner = if ($null -ne $listed) { [string]$listed.jobId } else { '' }
    if ($kindHere -eq 'workflow' -and $kindAll -eq 'workflow' -and $owner -eq $wfId) {
      SicPass 'run listed as kind workflow by GET /api/runs and GET /api/workflows/:id/runs'
    } else {
      SicFail "run kind '$kindHere' in /api/workflows/:id/runs, '$kindAll' in /api/runs, owner '$owner' (expected workflow, workflow, $wfId)"
    }
  } catch { SicFail "GET /api/runs: $(Get-HttpError $_)" }

  # -- exactly one .7z at the destination ------------------------------------
  "    --- destination $dst ---"
  $entries = @(Get-ChildItem -LiteralPath $dst -Force -ErrorAction SilentlyContinue)
  foreach ($e in $entries) { "    | $(ConvertTo-AsciiSafe $e.Name) $($e.Length)" }
  $archives = @($entries | Where-Object { -not $_.PSIsContainer -and $_.Name -like '*.7z' })
  $archive = $null
  if ($archives.Count -eq 1) {
    $archive = $archives[0]
    SicPass "exactly one .7z in the destination ($($archive.Name), $($archive.Length) bytes)"
  } else {
    SicFail "$($archives.Count) .7z files in the destination, expected exactly 1"
    if ($archives.Count -gt 0) { $archive = $archives | Sort-Object LastWriteTime -Descending | Select-Object -First 1 }
  }

  # -- the ledger's sha256 is the hash of the file on disk ---------------------
  try {
    $ledger = @((Invoke-Sv 'Get' ('/api/workflows/' + $wfId + '/backups')).data)
    $newest = $ledger | Select-Object -First 1
    if ($null -eq $newest) { SicFail 'GET /api/workflows/:id/backups lists no backup' }
    elseif ($null -eq $archive) { SicFail "ledger sha256 $($newest.sha256) but no archive on disk to hash" }
    else {
      $diskHash = (Get-FileHash -LiteralPath $archive.FullName -Algorithm SHA256).Hash
      "    ledger: path=$($newest.path) runId=$($newest.runId) sha256=$($newest.sha256)"
      "    disk:   $($archive.FullName) sha256=$diskHash"
      if ([string]::IsNullOrEmpty([string]$newest.sha256)) { SicFail 'the newest ledger entry carries no sha256' }
      elseif ([string]$newest.sha256 -ieq $diskHash) { SicPass 'ledger sha256 of the newest backup equals Get-FileHash of the archive' }
      else { SicFail "ledger sha256 $($newest.sha256) differs from Get-FileHash $diskHash" }
    }
  } catch { SicFail "GET /api/workflows/:id/backups: $(Get-HttpError $_)" }

  # -- the umlaut name survived (7-Zip list file is UTF-8, -scsUTF-8) --------
  $umlautShown = ConvertTo-AsciiSafe $umlaut
  if ($null -eq $archive) { SicFail "no archive to list for $umlautShown" }
  elseif (-not (Test-Path -LiteralPath $SevenZip)) { SicFail "the bundled 7-Zip is missing at $SevenZip" }
  else {
    try {
      $listing = Get-SevenZipListing $archive.FullName
      if ($listing.Exit -ne 0) { SicFail "7za l exited $($listing.Exit)" }
      elseif ($listing.Text.Contains($umlaut)) { SicPass "the archive lists $umlautShown" }
      else {
        ($listing.Text -split "`r?`n") | Where-Object { $_ -match '\.(txt|bin)\s*$' } | ForEach-Object { "    7za | $(ConvertTo-AsciiSafe $_)" }
        SicFail "$umlautShown is missing from the 7za listing (or its name is mangled)"
      }
    } catch { SicFail "7za l: $($_.Exception.Message)" }
  }

  # -- the work folder: no per-run leftover, SyncVault's own folder locked ---
  # Layout (packages/core/src/workflow/operations/backup-staging.ts):
  # <effective work folder>\SyncVault\SyncVault-<random> per run.
  $staging = $null
  try { $staging = (Invoke-Sv 'Get' '/api/settings/backup-staging').data }
  catch { "    GET /api/settings/backup-staging failed: $(Get-HttpError $_)" }
  $workRoot = if ($null -ne $staging -and $staging.effective) { [string]$staging.effective } else { Join-Path $DataDir 'staging' }
  if ($null -ne $staging) { "    work folder: effective=$($staging.effective) default=$($staging.defaultPath) stored=$($staging.stored)" }
  $own = Join-Path $workRoot 'SyncVault'
  $leftovers = @(Get-ChildItem -LiteralPath $own -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'SyncVault-*' })
  if ($leftovers.Count -eq 0) { SicPass "no private per-run folder left in $own" }
  else { SicFail "$($leftovers.Count) per-run folder(s) left in ${own}: $(($leftovers | ForEach-Object { $_.Name }) -join ', ')" }

  $allowed = @($SYSTEM, $ADMINS)
  if ($Expect -eq 'Virtual') { $allowed += $svcSid }
  $facts = Get-AclFacts $own
  if ($null -eq $facts) { SicFail "SyncVault's own work folder $own does not exist" }
  else {
    "    --- icacls $own ---"
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & icacls.exe $own 2>&1 | ForEach-Object { "    | $_" } } finally { $ErrorActionPreference = $eap }
    Write-AclFacts $own $facts
    # Judged by SID (names are localized). Users, Authenticated Users and
    # Everyone are all "foreign" here.
    $problems = @(Test-OnlySids $facts $allowed)
    if ($allowed -notcontains $facts.Owner) { $problems += "owner $($facts.Owner) is not the service account, SYSTEM or Administrators" }
    if ($Expect -eq 'Virtual' -and -not ($facts.Aces | Where-Object { $_.Sid -eq $svcSid })) { $problems += 'service SID has no ACE (the virtual account could not use it)' }
    # restrictWindowsAcl re-permissions nothing that is private already: below
    # the locked data dir the folder INHERITS exactly SYSTEM, Administrators
    # (+ the service SID) and keeps inheritance on. Then the protection must
    # sit on an ancestor that itself carries only those SIDs.
    if ($facts.Protected) { $inherit = 'inheritance disabled' }
    else {
      $anc = Get-ProtectedAncestor $own
      if ($null -eq $anc) { $problems += 'inheritance enabled and no protected ancestor'; $inherit = '' }
      else {
        Write-AclFacts "protected ancestor $($anc.Path)" $anc.Facts
        $problems += @(Test-OnlySids $anc.Facts $allowed | ForEach-Object { "ancestor $($anc.Path): $_" })
        if (@($SYSTEM, $ADMINS) -notcontains $anc.Facts.Owner) { $problems += "ancestor $($anc.Path) is owned by $($anc.Facts.Owner)" }
        $inherit = "inheritance enabled, inherited only from the protected $($anc.Path)"
      }
    }
    if ($problems.Count -eq 0) { SicPass "$own carries only $($allowed -join ', '); $inherit" }
    else { SicFail ($problems -join '; ') }
  }

  # -- the run log says the archive was copied and read back -----------------
  try {
    $detail = (Invoke-Sv 'Get' ('/api/runs/' + $runId + '?limit=200')).data
    $logs = @($detail.logs)
    $copyLines = @($logs | Where-Object { [string]$_.message -like '*Copying the archive to the destination*' })
    $verifyLines = @($logs | Where-Object { [string]$_.message -like '*Verifying the archive on the destination*' })
    foreach ($l in @($copyLines + $verifyLines)) { "    log [$($l.level)] $(ConvertTo-AsciiSafe ([string]$l.message))" }
    if ($copyLines.Count -gt 0 -and $verifyLines.Count -gt 0) {
      SicPass 'run log names the copy to the destination and its read-back verification'
    } else {
      $logs | Select-Object -Last 15 | ForEach-Object { "    log [$($_.level)] $(ConvertTo-AsciiSafe ([string]$_.message))" }
      SicFail "run log has $($copyLines.Count) copy and $($verifyLines.Count) verify line(s), expected both"
    }
  } catch { SicFail "GET /api/runs/:id: $(Get-HttpError $_)" }
}

function Invoke-RunSicherung {
  try { Invoke-RunSicherungSteps }
  catch { SicFail "unexpected error: $(ConvertTo-AsciiSafe ([string]$_.Exception.Message))" }
  finally { "    RUNSICHERUNG_DONE=$Expect pass=$($script:sicPass) fail=$($script:sicFail)" }
}

$svcSid = Get-ServiceSid $ServiceKey
$desktops = @([Environment]::GetFolderPath('Desktop'), (Join-Path $env:PUBLIC 'Desktop'))

switch ($Check) {
  'CleanSlate' {
    # Backups left by an earlier boot would make the uninstall checks below
    # count a folder this run never created.
    Get-ChildItem -LiteralPath $env:ProgramData -Directory -Filter 'SyncVault-Uninstall-Backup-*' -ErrorAction SilentlyContinue |
      ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force; "    removed $($_.FullName)" }
    $root = Join-Path $env:ProgramData 'SyncVault-backup'
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force; "    removed $root" }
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
    #
    # -Expect LocalSystem (review 2026-11-12 #1): a service still on
    # LocalSystem refuses to pair (exit 7, no hand-over file) - a paired user
    # would hold SYSTEM rights. That refusal is the check.
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $pairFile = Join-Path $env:ProgramData "SyncVault-pairing\$sid.json"
    if (Test-Path -LiteralPath $pairFile) { Remove-Item -LiteralPath $pairFile -Force }
    # Native stderr under 2>&1 is a terminating error with 'Stop' in 5.1.
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $pairOut = & $Cli service pair --user-sid $sid 2>&1; $pairExit = $LASTEXITCODE }
    finally { $ErrorActionPreference = $eap }
    $pairOut | ForEach-Object { "    | $_" }
    if ($Expect -eq 'LocalSystem') {
      $refused = ($pairExit -eq 7) -and -not (Test-Path -LiteralPath $pairFile) -and (($pairOut | Out-String) -match 'pairing is refused')
      if ($refused) { Pass 'service pair refused under LocalSystem (exit 7, no hand-over file)' }
      else { Fail "service pair under LocalSystem: exit $pairExit, hand-over file present=$(Test-Path -LiteralPath $pairFile)" }
      break
    }
    if (-not (Test-Path -LiteralPath $pairFile)) { Fail "service pair wrote no $pairFile (exit $pairExit)"; break }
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
    # Since 0.11.0 the export is { formatVersion, jobs, workflows }; before, a bare array of jobs.
    $exported = Get-Content -LiteralPath $export -Raw | ConvertFrom-Json
    $jobs = if ($null -ne $exported.PSObject.Properties['jobs']) { @($exported.jobs) } else { @($exported) }
    $job = $jobs | Where-Object { $_.name -eq $JobName } | Select-Object -First 1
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

  'RunSicherung' {
    # 0.10.4: every Sicherung run has a runs row (kind workflow); a packed
    # backup is built in a private per-run folder below the work folder,
    # copied to the destination and verified by SHA-256 (ledger sha256);
    # 7-Zip gets a UTF-8 list file and reports progress (-bsp1).
    Invoke-RunSicherung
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
    # Review 2026-11-12 #115: every database the uninstaller copies goes to
    # %ProgramData%\SyncVault-backup, scrubbed. The legacy per-user folder is
    # removed so the service copy is the one the checks below judge; the
    # copy must hold the service's auth_token row before the uninstall, or
    # "the backup holds no auth_token" proves nothing.
    $userDir = Join-Path $env:APPDATA 'SyncVault'
    if (Test-Path -LiteralPath $userDir) { Remove-Item -LiteralPath $userDir -Recurse -Force; "    removed $userDir" }
    $db = Join-Path $DataDir 'syncvault.db'
    if (-not (Test-Path -LiteralPath $db)) { Fail "no service DB at $DataDir - the uninstall backup cannot be tested"; break }
    $hasToken = $false
    foreach ($f in @($db, "$db-wal")) {
      if ((Test-Path -LiteralPath $f) -and ([System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($f))).Contains('auth_token')) { $hasToken = $true }
    }
    if ($hasToken) { Pass 'service DB present and holds an auth_token row' }
    else { Fail 'the service DB holds no auth_token row - the scrub check below would prove nothing' }
  }

  'UninstallBackup' {
    $problems = @()
    $root = Join-Path $env:ProgramData 'SyncVault-backup'
    $folders = @()
    if (-not (Test-Path -LiteralPath $root)) { $problems += "no $root" }
    else {
      foreach ($dir in @(Get-Item -LiteralPath $root) + @(Get-ChildItem -LiteralPath $root -Directory)) {
        $facts = Get-AclFacts $dir.FullName
        Write-AclFacts $dir.FullName $facts
        if (-not $facts.Protected) { $problems += "$($dir.FullName) inherits ACEs (readable beyond admins)" }
        if ($facts.Owner -ne $ADMINS -and $facts.Owner -ne $SYSTEM) { $problems += "$($dir.FullName) is owned by $($facts.Owner)" }
        $problems += @(Test-OnlySids $facts @($SYSTEM, $ADMINS))
      }
      $folders = @(Get-ChildItem -LiteralPath $root -Directory)
      if ($folders.Count -ne 1) { $problems += "expected one timestamp folder in $root, found $($folders.Count)" }
    }
    foreach ($b in $folders) {
      # The service copy: a restorable snapshot folder with its manifest.
      $snap = @(Get-ChildItem -LiteralPath (Join-Path $b.FullName 'service') -Directory -ErrorAction SilentlyContinue)
      if ($snap.Count -ne 1 -or -not (Test-Path -LiteralPath (Join-Path $snap[0].FullName 'syncvault.db')) -or -not (Test-Path -LiteralPath (Join-Path $snap[0].FullName 'manifest.json'))) {
        $problems += "$($b.Name)\service holds no snapshot (syncvault.db + manifest.json)"
      }
      # Nothing unscrubbed: no raw copy or staging folder left, and no file
      # below holds a credential row (the scrub deletes them and VACUUMs).
      foreach ($left in @(Get-ChildItem -LiteralPath $b.FullName -Force -Directory | Where-Object { $_.Name -like '.*' })) {
        $problems += "left behind: $($left.FullName)"
      }
      foreach ($f in @(Get-ChildItem -LiteralPath $b.FullName -Recurse -File -Force)) {
        $text = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($f.FullName))
        foreach ($key in @('auth_token', 'auth_clients', 'smtp_pass')) {
          if ($text.Contains($key)) { $problems += "$($f.FullName) still holds $key" }
        }
        $facts = Get-AclFacts $f.FullName
        $problems += @(Test-OnlySids $facts @($SYSTEM, $ADMINS) | ForEach-Object { "$($f.Name): $_" })
      }
    }
    # Nothing goes to a Desktop any more (CleanSlate removed older folders).
    foreach ($d in $desktops) {
      foreach ($f in @(Get-ChildItem -LiteralPath $d -Directory -Filter 'SyncVault-Backup-*' -ErrorAction SilentlyContinue)) {
        $problems += "database copy on the Desktop: $($f.FullName)"
      }
    }
    if ($problems.Count -eq 0) { Pass 'scrubbed admin-only DB backup in ProgramData\SyncVault-backup, nothing on the Desktop' }
    else { Fail ($problems -join '; ') }
  }
}
