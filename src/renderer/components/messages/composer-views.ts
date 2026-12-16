import type { EditorView } from 'prosemirror-view'

export const editorViews = new WeakMap<HTMLElement, EditorView>()

/** Remove this occurrence even when the same reference appears twice. */
export function removeComposerChip(button: HTMLElement) {
  const editor = button.closest<HTMLElement>('[data-composer-input]')
  const atom = button.closest<HTMLElement>('[data-chip]')
  const view = editor && editorViews.get(editor)
  if (!view?.editable || !atom?.parentNode) return
  const pos = view.posAtDOM(atom.parentNode, Array.from(atom.parentNode.childNodes).indexOf(atom))
  if (view.state.doc.nodeAt(pos)?.type.name !== 'chip') return
  view.dispatch(view.state.tr.delete(pos, pos + 1))
  view.focus()
}
