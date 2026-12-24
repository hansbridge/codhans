// 코단스 — 인쇄 창이 부르는 윈도우 프린터 명령: 목록, 할 수 있는 것, 대기열로 보내기, 기존 윈도우 인쇄 창 (2026-12-24)
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, State, Window};

use crate::ipp::Status;
use crate::printjob::{self, PrintState, Work};
use crate::winprint::{self, Job, Setup, Sheet};

/// 윈도우 인쇄 창에서 마지막에 고른 설정. 제본·용지함 같은 드라이버 설정은 화면으로 넘길 수 없어 여기 둔다
#[derive(Default)]
pub struct Chosen(Mutex<Option<Setup>>);

impl Work for Job {
  fn status(&self) -> Status {
    Job::status(self)
  }

  fn cancel(&self) {
    Job::cancel(self);
  }

  fn leave(&self) {
    Job::leave(self);
  }
}

fn sheet_json(sheet: &Sheet) -> Value {
  json!({
    "width": sheet.width,
    "height": sheet.height,
    "margins": [sheet.top, sheet.right, sheet.bottom, sheet.left],
  })
}

#[tauri::command(async)]
pub fn printers_list() -> Vec<Value> {
  winprint::printers()
    .into_iter()
    .map(|printer| {
      json!({
        "name": printer.name,
        "isDefault": printer.is_default,
        "addresses": printer.addresses,
        "reasons": printer.reasons,
        "jobs": printer.jobs,
      })
    })
    .collect()
}

#[tauri::command(async)]
pub fn printer_abilities(name: String) -> Result<Value, String> {
  let about = winprint::abilities(&name).ok_or("프린터 정보를 읽지 못했어요")?;
  Ok(json!({ "color": about.color, "duplex": about.duplex, "sheet": sheet_json(&about.sheet) }))
}

/// 윈도우 인쇄 창을 열고 고른 것을 준다. 취소하면 null
#[tauri::command(async)]
pub fn printers_dialog(
  window: Window,
  chosen: State<Chosen>,
  name: String,
  pages: u16,
) -> Result<Option<Value>, String> {
  let owner = window.hwnd().map_err(|error| error.to_string())?.0 as isize;
  let Some(choice) = winprint::dialog(owner, &name, pages)? else {
    return Ok(None);
  };
  let answer = json!({
    "printer": choice.printer,
    "sheet": sheet_json(&choice.sheet),
    "color": choice.color,
    "duplex": choice.duplex,
    "copies": choice.copies,
    "range": choice.range,
  });
  *chosen.0.lock().map_err(|error| error.to_string())? = Some(choice.setup);
  Ok(Some(answer))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
  printer: String,
  name: String,
  copies: i32,
  sides: String,
  color: bool,
  /// 윈도우 인쇄 창에서 고른 설정으로 보낸다
  from_dialog: bool,
}

/// 화면이 만든 쪽 이미지(URF)를 윈도우 대기열로 보낸다. 진행은 print_status로 본다
#[tauri::command]
pub fn printers_send(
  app: AppHandle,
  state: State<PrintState>,
  chosen: State<Chosen>,
  id: String,
  order: Order,
) -> Result<(), String> {
  let setup = if order.from_dialog {
    chosen.0.lock().map_err(|error| error.to_string())?.clone()
  } else {
    winprint::setup(&order.printer, &order.sides, order.color)
  };
  let setup = setup.ok_or("프린터 설정을 읽지 못했어요")?;
  let ticket = winprint::Order {
    printer: order.printer,
    name: order.name,
    copies: order.copies,
    output: None,
  };
  let job = Arc::new(Job::default());
  printjob::start(&app, &state, id, job.clone(), move |path| job.run(&ticket, &setup, path))
}
