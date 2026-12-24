// 코단스 — 쪽 이미지의 글자 인식: 윈도우에 설치된 한국어 문자 인식 기능을 쓴다 (2026-12-24)
use serde::Serialize;
use windows::Globalization::Language;
use windows::Graphics::Imaging::{BitmapDecoder, BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};
use windows_core::HSTRING;

#[derive(Serialize)]
pub struct OcrError {
  code: &'static str,
  message: String,
  languages: Vec<String>,
}

impl From<windows_core::Error> for OcrError {
  fn from(error: windows_core::Error) -> Self {
    Self::new("windows_ocr", format!("Windows 글자 인식 오류 ({error})"))
  }
}

impl OcrError {
  fn new(code: &'static str, message: impl Into<String>) -> Self {
    Self { code, message: message.into(), languages: Vec::new() }
  }
}

#[derive(Serialize)]
pub struct OcrPage {
  width: i32,
  height: i32,
  language: String,
  lines: Vec<OcrLine>,
}

#[derive(Serialize)]
struct OcrLine {
  text: String,
  words: Vec<OcrWord>,
}

#[derive(Serialize)]
struct OcrWord {
  text: String,
  rect: [f32; 4],
}

struct Apartment;

impl Drop for Apartment {
  fn drop(&mut self) {
    unsafe { RoUninitialize() };
  }
}

#[tauri::command]
pub async fn ocr_page(request: tauri::ipc::Request<'_>) -> Result<OcrPage, OcrError> {
  let tauri::ipc::InvokeBody::Raw(image) = request.body() else {
    return Err(OcrError::new("empty_image", "쪽 이미지를 받지 못했습니다"));
  };
  let image = image.clone();
  tauri::async_runtime::spawn_blocking(move || recognize(&image))
    .await
    .map_err(|err| OcrError::new("worker", format!("글자 인식 작업 오류 ({err})")))?
}

fn recognize(image: &[u8]) -> Result<OcrPage, OcrError> {
  if image.is_empty() {
    return Err(OcrError::new("empty_image", "쪽 이미지가 비어 있습니다"));
  }
  unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
  let _apartment = Apartment;
  let languages = OcrEngine::AvailableRecognizerLanguages()?
    .into_iter()
    .map(|value| value.LanguageTag().map(|tag| tag.to_string_lossy()))
    .collect::<windows_core::Result<Vec<_>>>()?;
  let Some(tag) = languages.iter().find(|tag| {
    tag.split('-').next().is_some_and(|part| part.eq_ignore_ascii_case("ko"))
  }) else {
    return Err(OcrError {
      code: "korean_language_missing",
      message: "Windows 한국어 광학 문자 인식 언어가 설치되어 있지 않습니다".into(),
      languages,
    });
  };
  let language = Language::CreateLanguage(&HSTRING::from(tag.as_str()))?;
  let engine = OcrEngine::TryCreateFromLanguage(&language)?;
  let stream = InMemoryRandomAccessStream::new()?;
  let writer = DataWriter::CreateDataWriter(&stream.GetOutputStreamAt(0)?)?;
  writer.WriteBytes(image)?;
  writer.StoreAsync()?.join()?;
  writer.DetachStream()?;
  stream.Seek(0)?;

  let decoder = BitmapDecoder::CreateAsync(&stream)?.join()?;
  let limit = OcrEngine::MaxImageDimension()?;
  if decoder.PixelWidth()?.max(decoder.PixelHeight()?) > limit {
    return Err(OcrError::new("image_too_large", format!("쪽 이미지 한 변의 상한은 {limit}px입니다")));
  }
  let bitmap = decoder.GetSoftwareBitmapAsync()?.join()?;
  let bitmap = SoftwareBitmap::Convert(&bitmap, BitmapPixelFormat::Gray8)?;
  let result = engine.RecognizeAsync(&bitmap)?.join()?;

  let mut lines = Vec::new();
  for line in result.Lines()? {
    let mut words = Vec::new();
    for word in line.Words()? {
      let rect = word.BoundingRect()?;
      words.push(OcrWord {
        text: word.Text()?.to_string_lossy(),
        rect: [rect.X, rect.Y, rect.Width, rect.Height],
      });
    }
    lines.push(OcrLine { text: line.Text()?.to_string_lossy(), words });
  }
  Ok(OcrPage {
    width: bitmap.PixelWidth()?,
    height: bitmap.PixelHeight()?,
    language: tag.clone(),
    lines,
  })
}
