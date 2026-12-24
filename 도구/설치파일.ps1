# 코단스 — 설치 파일 만들기: 빌드 → 배포\CodHans_<번호>_x64-setup.exe (2026-12-05, C 갈래 2026-12-07, 깃허브 릴리스 2026-12-10)
# -Publish : 배포\에 만들어 둔(시험을 마친) 설치 파일을 그대로 공개 저장소(hansbridge/codhans) 깃허브 릴리스에 올린다. 설치된 코단스가 latest.json을 보고 새 판을 받는다.
#            안드로이드 새 판 확인도 최신 릴리스의 android.json을 보므로, 앞 릴리스의 apk와 android.json을 이어 붙인다.
#            공개 소스(공개내보내기.mjs)를 먼저 push한 뒤에 쓴다. 릴리스 태그가 그때의 공개 소스 main 끝에 걸린다.
# -Notes   : 릴리스에 적을 바뀐 점(마크다운 파일 경로). -Publish와 함께 쓴다.
# -Bridge  : 0.91 전 판(한스에디터 C, 3.0.x)이 보던 옛 업데이트 주소에 「넘어가는 판」을 건다. 그 판들이 이 설치 파일을 받아 코단스로 바뀐다.
# -Install : 만든 설치 파일로 이 PC에 바로 설치한다(조용히, 사용자 폴더에).
# 서명 열쇠는 레포 밖 %USERPROFILE%\.tauri\hanseditor-b.key 에 있다. 잃으면 설치된 코단스가 업데이트를 못 받는다.
param([switch]$Publish, [switch]$Bridge, [switch]$Install, [string]$Notes)

$repo = 'hansbridge/codhans'
$root = Split-Path $PSScriptRoot -Parent
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
$keyFile = "$env:USERPROFILE\.tauri\hanseditor-b.key"
if (-not (Test-Path $keyFile)) { throw "서명 열쇠가 없습니다: $keyFile" }
$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content $keyFile -Raw
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ''

# 올리기(-Publish·-Bridge)는 다시 빌드하지 않는다. 시험한 파일과 올린 파일이 같아야 하고, 다시 빌드하면 서명도 바뀐다
$build = $Install -or -not ($Publish -or $Bridge)
if ($build) {
  # 빌드 도구는 진행 안내를 오류 출력으로 내보내므로, cmd로 감싸 PowerShell이 오류로 오인하지 않게 한다.
  Push-Location $root
  cmd /c "npx tauri build --bundles nsis 2>&1"
  $buildExit = $LASTEXITCODE
  Pop-Location
  if ($buildExit -ne 0) { throw '빌드 실패' }
}

$ErrorActionPreference = 'Stop'

$ver = (Get-Content "$root\src-tauri\tauri.conf.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version
$parts = $ver.Split('.')
$label = if ([int]$parts[2]) { "C.$ver" } else { "C.$($parts[0]).$($parts[1])" }
# 깃허브 릴리스는 한글 파일 이름을 바꿔 버리므로 영문 이름을 쓴다
$file = "CodHans_${ver}_x64-setup.exe"
$out = "$root\배포\$file"
$download = "https://github.com/$repo/releases/download/v$ver/$file"
if ($build) {
  $src = Get-ChildItem "$root\src-tauri\target\release\bundle\nsis\*_$ver*-setup.exe" |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1
  New-Item -ItemType Directory -Force "$root\배포" | Out-Null
  Copy-Item $src.FullName $out -Force
  Copy-Item "$($src.FullName).sig" "$out.sig" -Force
  "완료: $out ($label, {0:N1}MB)" -f ((Get-Item $out).Length / 1MB)
  $signature = (Get-Content "$($src.FullName).sig" -Raw).Trim()
} elseif ($Publish) {
  $signature = (Get-Content "$out.sig" -Raw).Trim()
} else {
  # 이미 올린 판의 서명을 그대로 쓴다
  $published = curl.exe -sL "https://github.com/$repo/releases/download/v$ver/latest.json" | ConvertFrom-Json
  $signature = $published.platforms.'windows-x86_64'.signature
  if (-not $signature) { throw "v$ver 릴리스에 latest.json이 없습니다" }
}

function Write-Latest($version, $path) {
  $latest = [ordered]@{
    version   = $version
    notes     = "코단스 $label"
    pub_date  = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    platforms = @{ 'windows-x86_64' = @{ signature = $signature; url = $download } }
  }
  [IO.File]::WriteAllText($path, ($latest | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
}

if ($Publish) {
  # 설치된 코단스는 릴리스의 latest.json 이름 그대로를 찾는다 — 올릴 파일 이름 자체를 latest.json으로
  $dir = Join-Path $env:TEMP 'codhans-release'
  New-Item -ItemType Directory -Force $dir | Out-Null
  $json = Join-Path $dir 'latest.json'
  Write-Latest $ver $json
  $body = "설치는 $file 를 받아 실행합니다. 처음 실행할 때 윈도우 경고가 뜨면 「추가 정보 → 실행」을 누릅니다."
  if ($Notes) { $body = (Get-Content $Notes -Raw -Encoding UTF8).Trim() + "`n`n" + $body }
  $notesFile = Join-Path $env:TEMP 'codhans-notes.md'
  [IO.File]::WriteAllText($notesFile, $body, [Text.UTF8Encoding]::new($false))

  $android = Join-Path $dir 'android'
  if (Test-Path $android) { Remove-Item $android -Recurse -Force }
  cmd /c "gh release download --repo $repo --pattern *.apk --pattern android.json --dir `"$android`" 2>&1"
  if ($LASTEXITCODE -ne 0) { throw '앞 릴리스의 안드로이드 파일을 받지 못했습니다' }
  $carried = (Get-ChildItem $android | ForEach-Object { "`"$($_.FullName)`"" }) -join ' '

  cmd /c "gh release create v$ver `"$out`" `"$json`" $carried --repo $repo --title `"$label`" --notes-file `"$notesFile`" 2>&1"
  if ($LASTEXITCODE -ne 0) { throw '깃허브 릴리스 올리기 실패' }
  "올림: https://github.com/$repo/releases/tag/v$ver"
}

if ($Bridge) {
  # 옛 판은 3.0.x라서 이보다 높은 번호여야 받아 간다. 받는 파일은 깃허브 릴리스의 같은 설치 파일이다
  $json = Join-Path $env:TEMP 'codhans-bridge.json'
  Write-Latest '3.0.99' $json
  Push-Location "$root\server"
  cmd /c "npx wrangler r2 object put hans-agents/update/c/latest.json --file=`"$json`" --content-type=application/json --remote 2>&1"
  $bridgeExit = $LASTEXITCODE
  Pop-Location
  if ($bridgeExit -ne 0) { throw '넘어가는 판 올리기 실패' }
  "넘어가는 판을 걸었어요: 옛 판 → $download"
}

if ($Install) {
  Start-Process $out -ArgumentList '/S' -Wait
  "설치됨: $env:LOCALAPPDATA\코단스"
}
