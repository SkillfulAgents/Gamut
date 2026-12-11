import { describe, expect, it } from 'vitest'
import { isHostAllowed } from './allowed-hosts'
import { matchScopes } from './scope-matcher'
import { SCOPE_MAPS } from './scope-maps'
import { getScopeLabel } from './scope-metadata'

const ANALYTICS_HOST = 'youtubeanalytics.googleapis.com'
const UPLOAD_HOST = 'www.googleapis.com'

// YouTube Analytics v2, checked against discovery revision 20261202:
// https://youtubeanalytics.googleapis.com/$discovery/rest?version=v2
const ANALYTICS_READ_SCOPES = [
  'youtube',
  'youtube.readonly',
  'youtubepartner',
  'yt-analytics-monetary.readonly',
  'yt-analytics.readonly',
]
// Google also accepts the read-only scopes for these, but they create, change
// and delete the channel owner's Analytics groups, so the map leaves the
// read-only scopes out: a "read: allow" policy must not cover them.
const ANALYTICS_GROUP_WRITE_SCOPES = ['youtube', 'youtubepartner']

const ANALYTICS_ENDPOINTS = [
  ['GET', '/v2/reports', ANALYTICS_READ_SCOPES],
  ['GET', '/v2/groups', ANALYTICS_READ_SCOPES],
  ['GET', '/v2/groupItems', ANALYTICS_READ_SCOPES],
  ['POST', '/v2/groups', ANALYTICS_GROUP_WRITE_SCOPES],
  ['PUT', '/v2/groups', ANALYTICS_GROUP_WRITE_SCOPES],
  ['DELETE', '/v2/groups', ANALYTICS_GROUP_WRITE_SCOPES],
  ['POST', '/v2/groupItems', ANALYTICS_GROUP_WRITE_SCOPES],
  ['DELETE', '/v2/groupItems', ANALYTICS_GROUP_WRITE_SCOPES],
] as const

// YouTube Data API v3 media uploads, checked against discovery revision 20261204:
// https://youtube.googleapis.com/$discovery/rest?version=v3 (each method's mediaUpload paths)
const UPLOADS = [
  ['videos', ['youtube', 'youtube.force-ssl', 'youtube.upload', 'youtubepartner']],
  ['thumbnails/set', ['youtube', 'youtube.force-ssl', 'youtube.upload', 'youtubepartner']],
  ['watermarks/set', ['youtube', 'youtube.force-ssl', 'youtube.upload', 'youtubepartner']],
  ['channelBanners/insert', ['youtube', 'youtube.force-ssl', 'youtube.upload']],
  ['captions', ['youtube.force-ssl', 'youtubepartner']],
  ['playlistImages', ['youtube', 'youtube.force-ssl', 'youtubepartner']],
] as const

function labelsOf(scopes: readonly string[]) {
  return scopes.map((scope) => getScopeLabel('youtube', scope))
}

describe('YouTube Analytics through a YouTube connection', () => {
  it('lets the youtube toolkit call the Analytics host', () => {
    expect(isHostAllowed('youtube', ANALYTICS_HOST)).toBe(true)
    expect(isHostAllowed('youtube', 'YouTubeAnalytics.GoogleApis.Com')).toBe(true)
  })

  it('keeps other Google hosts closed to the youtube toolkit', () => {
    expect(isHostAllowed('youtube', 'gmail.googleapis.com')).toBe(false)
    expect(isHostAllowed('youtube', 'youtubereporting.googleapis.com')).toBe(false)
  })

  it('declares the Analytics scopes as read scopes', () => {
    for (const scope of ['yt-analytics.readonly', 'yt-analytics-monetary.readonly']) {
      expect(SCOPE_MAPS.youtube.allScopes).toContain(scope)
      expect(getScopeLabel('youtube', scope)).toBe('read')
    }
  })

  it.each(ANALYTICS_ENDPOINTS)('classifies %s %s with the expected scopes', (method, path, scopes) => {
    const result = matchScopes('youtube', method, path, ANALYTICS_HOST)
    expect(result.matched).toBe(true)
    expect(result.scopes.toSorted()).toEqual([...scopes].sort())
    expect(result.endpointDescription).toBeTruthy()
    expect(labelsOf(result.scopes)).not.toContain(undefined)
  })

  it('treats reading reports and groups as a read', () => {
    for (const path of ['/v2/reports', '/v2/groups', '/v2/groupItems']) {
      expect(labelsOf(matchScopes('youtube', 'GET', path, ANALYTICS_HOST).scopes)).toContain('read')
    }
  })

  it('never treats changing Analytics groups as a read', () => {
    for (const [method, path] of ANALYTICS_ENDPOINTS.filter(([method]) => method !== 'GET')) {
      const labels = labelsOf(matchScopes('youtube', method, path, ANALYTICS_HOST).scopes)
      expect(labels).not.toContain('read')
      expect(labels).toContain('write')
    }
  })

  it.each([
    ['GET', '/v2/unknown'],
    ['GET', '/v1/reports'],
    ['PATCH', '/v2/groups'],
    ['PUT', '/v2/groupItems'],
    ['GET', '/v2/reports/extra'],
  ])('keeps unknown %s %s unclassified', (method, path) => {
    expect(matchScopes('youtube', method, path, ANALYTICS_HOST).matched).toBe(false)
  })
})

describe('YouTube media uploads', () => {
  it.each(UPLOADS)('classifies an upload to %s as a write with the documented scopes', (resource, scopes) => {
    // A resumable upload starts with one request and sends the bytes with PUT
    // requests to the same path, so every method on an upload path is the upload.
    for (const prefix of ['/upload/youtube/v3/', '/resumable/upload/youtube/v3/']) {
      for (const method of ['POST', 'PUT']) {
        const result = matchScopes('youtube', method, `${prefix}${resource}`, UPLOAD_HOST)
        expect(result.matched).toBe(true)
        expect(result.scopes.toSorted()).toEqual([...scopes].sort())
        expect(result.endpointDescription).toBeTruthy()
        const labels = labelsOf(result.scopes)
        expect(labels).not.toContain(undefined)
        expect(labels).not.toContain('read')
      }
    }
  })

  it('keeps unknown upload paths unclassified', () => {
    expect(matchScopes('youtube', 'POST', '/upload/youtube/v3/unknown', UPLOAD_HOST).matched).toBe(false)
    expect(matchScopes('youtube', 'POST', '/upload/youtube/v2/videos', UPLOAD_HOST).matched).toBe(false)
  })

  it('still classifies the metadata-only calls on the same resources', () => {
    const result = matchScopes('youtube', 'POST', '/youtube/v3/videos', 'youtube.googleapis.com')
    expect(result.matched).toBe(true)
    expect(result.scopes).toContain('youtube.upload')
  })
})
