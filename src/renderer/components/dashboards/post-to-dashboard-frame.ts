/**
 * Posts to a dashboard frame's document. With sign-in the document is served
 * under its pass with a `sandbox` CSP, so it has no origin a target could name:
 * the message goes to whatever document the frame holds. False when there is
 * no window.
 */
export function postToDashboardFrame(frame: HTMLIFrameElement | null, message: Record<string, unknown>): boolean {
  if (!frame?.contentWindow) return false
  frame.contentWindow.postMessage(message, '*')
  return true
}
