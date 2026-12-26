import { useEffect, useState } from 'react'
import { resolveRevisionAnchorRuns, type DocxDocument, type DocxTextRunInfo } from '@silurus/ooxml/docx'

type Mark = { run: Readonly<DocxTextRunInfo>; removed: boolean }

function revisionMarks(model: DocxDocument, runs: DocxTextRunInfo[]): Mark[] {
  // Resolve only against the paragraph's visible runs. A table cell can span pages.
  const paragraphs = new Map<string, DocxTextRunInfo[]>()
  for (const run of runs) {
    if (!run.source) continue
    const key = run.source.path.join('.')
    const paragraph = paragraphs.get(key)
    if (paragraph) paragraph.push(run)
    else paragraphs.set(key, [run])
  }
  const marks: Mark[] = []
  for (const anchor of model.revisionAnchorRanges()) {
    const paragraph = paragraphs.get(anchor.source.path.join('.'))
    // A fallback points to a neighbouring run, which may be unchanged.
    if (!paragraph || anchor.geometryFallback) continue
    const kind = model.revisions[anchor.revisionIndex]?.kind
    const removed = kind === 'deletion' || kind === 'moveFrom'
    if (!removed && kind !== 'insertion' && kind !== 'moveTo') continue
    for (const run of resolveRevisionAnchorRuns(anchor, paragraph)) marks.push({ run, removed })
  }
  return marks
}

// Word run shading can cover Silurus's underline. Tint the full change without
// touching the text layer, using page-relative coordinates so a resize still fits.
export function DocxRevisions({ model, pageIndex }: { model: DocxDocument; pageIndex: number }) {
  const [marks, setMarks] = useState<Mark[]>([])
  const { widthPt, heightPt } = model.pageSize(pageIndex)
  useEffect(() => {
    if (!widthPt || !heightPt) return
    let active = true
    void model.collectPageRuns(pageIndex, { width: widthPt }).then(runs => {
      if (active) setMarks(revisionMarks(model, runs))
    }).catch(() => { /* The viewer still renders its own revision marks. */ })
    return () => { active = false }
  }, [model, pageIndex, widthPt, heightPt])

  if (!marks.length) return null
  return <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
    {marks.map(({ run, removed }, i) => {
      const { x, y, width, height } = run.highlightBounds ?? { x: run.x, y: run.y, width: run.w, height: run.h }
      return <span
        key={i}
        data-revision={removed ? 'deletion' : 'insertion'}
        className={`absolute origin-top-left ${removed ? 'bg-rose-500/[.13]' : 'bg-emerald-500/[.14]'}`}
        style={{
          left: `${100 * x / widthPt}%`, top: `${100 * y / heightPt}%`,
          width: `${100 * width / widthPt}%`, height: `${100 * height / heightPt}%`,
          transform: run.transform,
        }}
      />
    })}
  </div>
}
