// Each source has a durable order (reply position or transcript order).
// Compare only the ends of the two streams. Resorting the entire list by
// wall time would reorder replies after a clock change or a timestamp tie.
type Time = Date | string

export function agentComesLast(agent: Time, human: Time) {
  return +new Date(agent) >= +new Date(human)
}

export function mergeThreadHistory<H, A>(
  people: readonly H[],
  agent: readonly A[],
  humanTime: (row: H) => Time,
  agentTime: (row: A) => Time,
) {
  const rows: (H | A)[] = []
  let h = people.length
  let a = agent.length
  while (h || a) {
    if (a && (!h || agentComesLast(agentTime(agent[a - 1]), humanTime(people[h - 1])))) rows.push(agent[--a])
    else rows.push(people[--h])
  }
  return rows.reverse()
}
