// 코단스 — 쓸 수 있는 셸 목록, 셸별 실행 방식, 관리자 창 열기 (2026-12-04)
use portable_pty::CommandBuilder;
use serde::Serialize;
use std::os::windows::process::CommandExt;
use std::path::Path;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const PWSH: &str = r"C:\Program Files\PowerShell\7\pwsh.exe";
const GIT_BASH: &str = r"C:\Program Files\Git\bin\bash.exe";

// 프롬프트가 뜰 때마다 현재 폴더를 OSC 9;9 신호로 알려 탐색기와 경로 표시를 맞춘다.
// $OutputEncoding: PowerShell 5.1은 프로그램끼리 파이프(ipconfig | findstr)로 넘길 때 영문 전용으로 바꿔 한글을 ?로 깨뜨린다.
// sudo: 앱 안 터미널은 관리자 권한이 없다. 뒤에 붙은 명령만 관리자 PowerShell로 숨겨 돌리고(확인 창 한 번),
// 결과를 이 터미널에 옮겨 보여 준다. 권한 거부 오류가 나면 프롬프트가 이 방법을 알려 준다.
const PS_INIT: &str = r#"
$OutputEncoding = [Console]::OutputEncoding
$global:__hbPrompt = $function:prompt
$global:__hbLastError = $Error[0]
function global:prompt {
  $last = $Error[0]
  if ($last -and -not [object]::ReferenceEquals($last, $global:__hbLastError) -and
      "$last" -match '액세스가 거부|Access to the path|Access is denied|requires elevation') {
    Write-Host '관리자 권한 필요 — ↑ 키로 명령을 불러와 맨 앞에 sudo 를 입력하고 Enter · 확인 창에서 승인하면 이 터미널에서 실행됩니다' -ForegroundColor Yellow
  }
  $global:__hbLastError = $last
  $location = $executionContext.SessionState.Path.CurrentLocation.ProviderPath
  "$([char]27)]9;9;$location$([char]7)" + (& $global:__hbPrompt)
}
function global:sudo {
  $line = $MyInvocation.Line.Substring($MyInvocation.OffsetInLine - 1) -replace '^sudo\s*', ''
  if (-not $line.Trim()) {
    Write-Host '사용법: sudo 명령 — 관리자 권한으로 실행하고 결과를 이 터미널에 표시합니다. 입력을 요구하는 명령은 지원하지 않습니다' -ForegroundColor Yellow
    return
  }
  $log = Join-Path $env:TEMP "hb-sudo-$PID-$(Get-Random).log"
  $here = (Get-Location).ProviderPath.Replace("'", "''")
  # 65001로 돌린 배치 파일의 출력은 관리자 쪽에서도 UTF-8로 받아야 한글이 안 깨진다
  $encoding = if ($line -match 'chcp 65001') { '[Console]::OutputEncoding = [Text.Encoding]::UTF8' } else { '' }
  # $line을 따로 한 줄에 둔다 — --%(뒤를 그대로 넘김)가 같은 줄의 닫는 괄호까지 먹지 않게
  $body = "$encoding`nSet-Location -LiteralPath '$here'`n& {`n$line`n} *>&1 | Out-String -Width 220 | Set-Content -LiteralPath '$log' -Encoding UTF8"
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($body))
  Write-Host '관리자 권한으로 실행 중… 완료되면 결과가 한 번에 표시됩니다' -ForegroundColor DarkGray
  try {
    Start-Process powershell -Verb RunAs -WindowStyle Hidden -Wait -ErrorAction Stop `
      -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded
  } catch {
    Write-Host '관리자 권한 승인 안 됨 — 확인 창에서 「예」를 선택해야 실행됩니다' -ForegroundColor Yellow
    return
  }
  if (Test-Path -LiteralPath $log) {
    Get-Content -LiteralPath $log -Encoding UTF8
    Remove-Item -LiteralPath $log
  }
}
"#;

#[derive(Serialize)]
pub struct ShellInfo {
  id: &'static str,
  name: &'static str,
}

#[tauri::command]
pub fn list_shells() -> Vec<ShellInfo> {
  let mut shells = vec![
    ShellInfo {
      id: "powershell",
      name: "PowerShell",
    },
    ShellInfo {
      id: "cmd",
      name: "명령 프롬프트",
    },
  ];
  if Path::new(PWSH).exists() {
    shells.push(ShellInfo {
      id: "pwsh",
      name: "PowerShell 7",
    });
  }
  if Path::new(GIT_BASH).exists() {
    shells.push(ShellInfo {
      id: "bash",
      name: "Git Bash",
    });
  }
  shells
}

pub fn command_for(shell: &str) -> CommandBuilder {
  match shell {
    "cmd" => {
      let mut cmd = CommandBuilder::new("cmd.exe");
      cmd.env("PROMPT", "$E]9;9;$P$E\\$P$G");
      cmd
    }
    "bash" => {
      let mut cmd = CommandBuilder::new(GIT_BASH);
      cmd.args(["--login", "-i"]);
      cmd.env("CHERE_INVOKING", "1");
      cmd.env("PROMPT_COMMAND", r#"printf '\e]9;9;%s\a' "$(cygpath -w "$PWD")""#);
      cmd
    }
    _ => {
      let program = if shell == "pwsh" { PWSH } else { "powershell.exe" };
      let mut cmd = CommandBuilder::new(program);
      cmd.args(["-NoLogo", "-NoExit", "-Command", PS_INIT]);
      cmd
    }
  }
}

/// 앱 안 터미널은 관리자 권한을 얻을 수 없어, 관리자 PowerShell을 바깥 창으로 연다.
#[tauri::command]
pub fn open_admin_shell(cwd: String) -> Result<(), String> {
  let quoted = cwd.replace('\'', "''''");
  let script = format!(
    "Start-Process powershell -Verb RunAs -ArgumentList '-NoExit','-Command','Set-Location -LiteralPath ''{quoted}'''"
  );

  std::process::Command::new("powershell.exe")
    .args(["-NoProfile", "-Command", &script])
    .creation_flags(CREATE_NO_WINDOW)
    .spawn()
    .map_err(|error| error.to_string())?;
  Ok(())
}
