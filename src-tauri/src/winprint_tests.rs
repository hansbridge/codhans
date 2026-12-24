// 코단스 — winprint.rs 시험: 프린터를 부르지 않는 계산만 다룬다 (2026-12-24)
use super::*;

#[test]
fn hosts() {
  assert_eq!(host_of("http://192.168.0.7:80/setup"), "192.168.0.7");
  assert_eq!(host_of("https://printer.local"), "printer.local");
  assert_eq!(host_of("http://[fe80::1]:631/ipp/print"), "fe80::1");
}

#[test]
fn paper_printers_only() {
  assert!(makes_paper("Samsung M203x Series", "SEC842519DFFB43(1)", "Samsung M203x Series"));
  assert!(makes_paper("HP LaserJet", "USB001", "HP LaserJet PCL6"));
  assert!(!makes_paper("OneNote (Desktop)", "nul:", "Send to Microsoft OneNote 16 Driver"));
  assert!(!makes_paper("U+Webfax", "LGUFAX:", "Dell 3100cn PS"));
  assert!(!makes_paper("Hancom PDF", "Hancom PDF Port", "Hancom PDF"));
}

#[test]
fn status_names() {
  assert_eq!(printer_reasons(0x10 | 0x80, 0x400), ["media-empty-error", "offline"]);
  assert_eq!(printer_reasons(0, 0x400), ["offline"]);
}
