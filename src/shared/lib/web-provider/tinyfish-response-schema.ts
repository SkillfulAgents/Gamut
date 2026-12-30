import { z } from 'zod'

// Zod-at-the-boundary for TinyFish Search (GET api.search.tinyfish.ai) and Fetch
// (POST api.fetch.tinyfish.ai). Only the fields the adapter maps are declared.

const httpUrl = z.string().refine((value) => {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
  } catch {
    return false
  }
})

export const TinyFishSearchResponseSchema = z.object({
  results: z.array(z.object({
    url: z.string(),
    title: z.string().nullish(),
    snippet: z.string().nullish(),
    date: z.string().nullish(), // present for news and some web results
  })),
})

export const TinyFishFetchResponseSchema = z.object({
  results: z.array(z.object({
    url: z.string(),
    final_url: httpUrl.nullish(),
    title: z.string().nullish(),
    published_date: z.string().nullish(),
    text: z.string().nullish(),
  })),
  // One entry per URL that could not be read, alongside a 200.
  errors: z.array(z.object({
    url: z.string().nullish(),
    error: z.string().nullish(),
    status: z.number().nullish(),
  })).nullish(),
})

export const TinyFishErrorSchema = z.object({
  error: z.object({ code: z.string().nullish() }).nullish(),
})

export { httpUrl as tinyFishHttpUrl }
