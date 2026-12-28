/**
 * Call from the Enter keydown that moved focus. The key is still down, and its
 * repeats would act on whatever has focus now: send the message, or press the
 * button of the popover that just opened. Ends when the key comes up.
 */
export function ignoreHeldEnter(): void {
  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Enter') return
    // A fresh press means we missed the previous release.
    if (!event.repeat) return end()
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  function onKeyUp(event: KeyboardEvent) {
    if (event.key === 'Enter') end()
  }
  function end() {
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('keyup', onKeyUp, true)
    window.removeEventListener('blur', end)
  }
  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('keyup', onKeyUp, true)
  // The key can come up in another window.
  window.addEventListener('blur', end)
}
