// Scan a suffix once, including when the input has no suffix at all.
export function trimTrailing(value: string, character: '/' | ','): string {
  let end = value.length
  while (end > 0 && value[end - 1] === character) end--
  return value.slice(0, end)
}
