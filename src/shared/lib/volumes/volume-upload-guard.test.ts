import { expect, it } from 'vitest'
import { VolumeUploadGuard } from './volume-upload-guard'

it.each([
  ['before the guard heard of the upload', false, false],
  ['while the upload ran', true, false],
  ['while the upload ran, whose end arrives after all', true, true],
])('refuses the cleanup of an upload whose host went away %s, then lets the file be deleted', (_when, began, ends) => {
  const guard = new VolumeUploadGuard()
  const upload = began ? guard.begin('file') : 0
  guard.interrupted('file')
  if (ends) guard.end('file', upload, 'stored')
  expect([guard.allowDelete('file'), guard.allowDelete('file'), guard.allowDelete('other')]).toEqual([false, true, true])
})

it('lets a file be deleted after the upload is sent again and stored', () => {
  const guard = new VolumeUploadGuard()
  guard.begin('file')
  guard.interrupted('file')
  expect(guard.allowDelete('file')).toBe(false)
  guard.end('file', guard.begin('file'), 'stored')
  expect(guard.allowDelete('file')).toBe(true)
})
