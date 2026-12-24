# 코단스 — 오피스 문서를 PDF로: 설치된 워드·엑셀·파워포인트·한글을 창 없이 띄워 바꾼다. office.rs가 띄우고 한 줄에 하나씩 일을 준다.
# 원본은 열지 않고 사본을 읽기 전용으로 연다. 사용자가 열어 둔 문서와 프로그램은 닫지 않는다 (2026-12-24)
param([IO.TextReader]$Requests)

$ErrorActionPreference = 'Stop'
# 워드는 켜는 데 오래 걸려 5분 동안 살려 둔다
$KeepWordMs = 5 * 60 * 1000
# 암호가 걸린 문서에서 암호 창이 떠 멈추지 않게 틀린 암호를 미리 준다. 엑셀은 15자까지만 받는다
$NoPassword = 'codhans'
# 함수 안에서 고칠 수 있게 상자에 담는다
$Kept = @{ Word = $null; Started = @(); Leaving = @(); PowerPoint = 0 }

function Send-Line($Value) {
  [Console]::Out.WriteLine(($Value | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}

function Remove-Com($Object) {
  if ($null -ne $Object) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($Object) }
}

# 새로 뜬 것 가운데 자동화로 켜진 것(-Embedding)만 우리 것이다. 그사이 사용자가 켠 프로그램은 뺀다.
# 번호를 알려 주면 멈췄을 때 office.rs가 그것만 끈다. Handle을 읽어 두면 끝난 뒤에도 같은 번호가 다른 프로그램에 가지 않는다
function Start-Office($ProgId, $ProcessName) {
  if ($null -eq [Type]::GetTypeFromProgID($ProgId)) { throw 'missing' }
  $before = @(Get-Process $ProcessName -ErrorAction SilentlyContinue | ForEach-Object Id)
  $app = New-Object -ComObject $ProgId
  $new = @(Get-Process $ProcessName -ErrorAction SilentlyContinue | Where-Object { $before -notcontains $_.Id })
  $Kept.Started = @($new | Where-Object {
      $line = (Get-CimInstance Win32_Process -Filter "ProcessId=$($_.Id)" -Property CommandLine).CommandLine
      $_.Handle -and $line -match '[-/]Embedding'
    })
  Send-Line @{ started = @($Kept.Started | ForEach-Object Id) }
  return $app
}

# 엑셀은 끄라고 한 뒤에도 3초쯤 더 걸리고, 암호로 막힌 문서를 열었으면 남기도 한다.
# 결과를 먼저 알린 다음에 기다리고, 끝내 남으면 방금 우리가 띄운 것만 끈다. 창이 보이면 사용자가 쓰는 것이다
function Stop-Leaving {
  if (-not $Kept.Leaving.Count) { return }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
  foreach ($left in $Kept.Leaving) {
    if ($left.WaitForExit(8000)) { continue }
    $left.Refresh()
    if ($left.MainWindowHandle -eq 0) { $left.Kill() }
  }
  $Kept.Leaving = @()
}

# 숨은 워드에 사용자가 연 문서가 들어올 수 있다. 그러면 그 워드는 사용자 것으로 넘기고 손대지 않는다
function Test-WordOurs {
  try { return -not $Kept.Word.Visible -and $Kept.Word.Documents.Count -eq 0 } catch { return $false }
}

function Close-Word {
  if ($null -eq $Kept.Word) { return }
  if (Test-WordOurs) {
    $Kept.Word.Quit([ref]0)
  } else {
    try {
      $Kept.Word.DisplayAlerts = -1
      $Kept.Word.AutomationSecurity = 2
      $Kept.Word.Visible = $true
    } catch { }
  }
  Remove-Com $Kept.Word
  $Kept.Word = $null
}

# 경로는 꼭 순수한 글자([string])로 준다. PowerShell이 감싼 글자를 그대로 넘기면 워드가 PDF를 만들다 멈춘다
function Convert-Word([string]$Source, [string]$Target) {
  if ($null -ne $Kept.Word -and -not (Test-WordOurs)) { Close-Word }
  if ($null -eq $Kept.Word) {
    $Kept.Word = Start-Office 'Word.Application' 'WINWORD'
    $Kept.Word.Visible = $false
    $Kept.Word.DisplayAlerts = 0
    $Kept.Word.AutomationSecurity = 3
  }
  $none = [Type]::Missing
  $document = $Kept.Word.Documents.Open(
    $Source, $false, $true, $false, $NoPassword, $NoPassword, $false, $NoPassword, $NoPassword,
    0, $none, $false, $false, $none, $true)
  try {
    # 17 PDF, 0 인쇄 품질, 7 변경 내용·메모까지 워드가 인쇄하는 대로
    $document.ExportAsFixedFormat($Target, 17, $false, 0, 0, 1, 1, 7)
  } finally {
    $document.Close([ref]0)
    Remove-Com $document
  }
}

function Convert-Excel([string]$Source, [string]$Target) {
  $app = Start-Office 'Excel.Application' 'EXCEL'
  try {
    $app.Visible = $false
    $app.DisplayAlerts = $false
    $app.AutomationSecurity = 3
    $app.EnableEvents = $false
    $ignored = $app.IgnoreRemoteRequests
    $app.IgnoreRemoteRequests = $true
    $none = [Type]::Missing
    $books = $app.Workbooks
    $book = $books.Open(
      $Source, 0, $true, $none, $NoPassword, $NoPassword, $true, $none, $none, $false, $false, $none, $false)
    try {
      $book.ExportAsFixedFormat(0, $Target, 0, $true, $false)
    } finally {
      $book.Close($false)
      Remove-Com $book
    }
  } finally {
    # 이 값은 엑셀 설정에 남으므로 끄기 전에 되돌린다
    $app.IgnoreRemoteRequests = [bool]$ignored
    $app.Quit()
    Remove-Com $books
    Remove-Com $app
    $Kept.Leaving = $Kept.Started
  }
}

# 파워포인트는 프로그램이 하나만 떠서 사용자가 쓰던 창을 함께 쓴다. 우리가 띄운 것이고 열린 문서가 없을 때만 끈다
function Convert-PowerPoint([string]$Source, [string]$Target) {
  $app = Start-Office 'PowerPoint.Application' 'POWERPNT'
  if ($Kept.Started.Count) { $Kept.PowerPoint = $Kept.Started[0].Id }
  $ours = @(Get-Process POWERPNT -ErrorAction SilentlyContinue | Where-Object Id -eq $Kept.PowerPoint).Count -gt 0
  $security = $app.AutomationSecurity
  try {
    $app.AutomationSecurity = 3
    $show = $app.Presentations.Open("$Source::$NoPassword::", -1, 0, 0)
    try {
      $show.SaveCopyAs($Target, 32)
    } finally {
      $show.Saved = -1
      $show.Close()
      Remove-Com $show
    }
  } finally {
    $app.AutomationSecurity = $security
    if ($ours -and $app.Presentations.Count -eq 0) { $app.Quit() }
    Remove-Com $app
  }
}

# 한글은 자동화로 파일을 열 때마다 접근 허용을 묻는 창을 띄운다. 이 PC에 보안 모듈이 등록되어 있으면 묻지 않는다.
# 허용은 사용자가 직접 누르고, 화면(인쇄 창)은 그 창이 떴다는 것을 알려 준다
function Convert-Hangul([string]$Source, [string]$Target) {
  $app = Start-Office 'HWPFrame.HwpObject' 'Hwp'
  try {
    $modules = Get-Item 'HKCU:\Software\HNC\HwpAutomation\Modules' -ErrorAction SilentlyContinue
    foreach ($name in @($modules.Property)) {
      if ($name) { [void]$app.RegisterModule('FilePathCheckDLL', $name) }
    }
    $options = 'forceopen:true;suspendpassword:true;versionwarning:false'
    if (-not $app.Open($Source, '', $options)) { throw 'refused' }
    if (-not $app.SaveAs($Target, 'PDF', '')) { throw 'refused' }
  } finally {
    # 1: 저장하지 않고 문서를 닫는다
    try { $app.Clear(1) } catch { }
    $app.Quit()
    Remove-Com $app
    $Kept.Leaving = $Kept.Started
  }
}

# 사용자가 그 문서를 열어 둔 채여도 읽을 수 있게 나눠 쓰기로 연다. 문서 속 「파일 이름」 표시가 그대로 찍히게 이름을 지킨다
function Copy-Source($Source, $Folder) {
  $copy = Join-Path $Folder ([IO.Path]::GetFileName($Source))
  $from = New-Object IO.FileStream $Source, 'Open', 'Read', 'ReadWrite, Delete'
  try {
    $to = [IO.File]::Create($copy)
    try { $from.CopyTo($to) } finally { $to.Dispose() }
  } finally {
    $from.Dispose()
  }
  return $copy
}

function Convert-One($Request) {
  $folder = Join-Path ([IO.Path]::GetTempPath()) ('codhans-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($folder)
  try {
    $copy = Copy-Source $Request.source $folder
    $made = Join-Path $folder 'out.pdf'
    switch ($Request.app) {
      'word' { Convert-Word $copy $made }
      'excel' { Convert-Excel $copy $made }
      'powerpoint' { Convert-PowerPoint $copy $made }
      'hangul' { Convert-Hangul $copy $made }
    }
    if (-not [IO.File]::Exists($made)) { throw 'refused' }
    [IO.File]::Copy($made, $Request.target, $true)
  } finally {
    try { [IO.Directory]::Delete($folder, $true) } catch { }
  }
}

$next = $Requests.ReadLineAsync()
while ($true) {
  if (-not $next.Wait($KeepWordMs)) { break }
  if ($null -eq $next.Result) { break }
  $request = $next.Result | ConvertFrom-Json
  try {
    Convert-One $request
    Send-Line @{ done = $true }
  } catch {
    $reason = $_.Exception.GetBaseException().Message
    if ($reason -match '암호|password') { $reason = 'password' }
    Send-Line @{ done = $false; error = $reason }
  }
  Stop-Leaving
  $next = $Requests.ReadLineAsync()
}
Close-Word
