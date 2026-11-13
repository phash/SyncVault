// ---------------------------------------------------------------------------
// Whether the app window is hidden (tray, minimised, covered — on Windows an
// occluded window reports 'hidden' too). One definition for the WebSocket
// commit (#130), the event refresh (#17) and the live clocks (#96).
// ---------------------------------------------------------------------------

export function isDocumentHidden(): boolean {
  try {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  } catch {
    return false;
  }
}
