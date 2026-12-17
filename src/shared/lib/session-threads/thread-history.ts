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
  return threadHistoryPage(people, agent, humanTime, agentTime, false, false).rows
}

// Stop where either reader needs another page. Anything beyond that gap
// could fall between unseen replies, even at a timestamp tie.
export function threadHistoryPage<H, A>(
  people: readonly H[],
  agent: readonly A[],
  humanTime: (row: H) => Time,
  agentTime: (row: A) => Time,
  moreHuman: boolean,
  moreAgent: boolean,
) {
  const rows: (H | A)[] = []
  let h = people.length
  let a = agent.length
  while (h || a) {
    if ((!h && moreHuman) || (!a && moreAgent)) break
    if (a && (!h || agentComesLast(agentTime(agent[a - 1]), humanTime(people[h - 1])))) rows.push(agent[--a])
    else rows.push(people[--h])
  }
  const earlier = !h && moreHuman ? 'teammate' : !a && moreAgent ? 'agent' : undefined
  return { rows: rows.reverse(), earlier }
}
