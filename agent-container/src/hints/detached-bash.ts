// In a simple Bash command, quoted words, escaped characters and comments are data.
// Keep a placeholder for each word so a quoted operator cannot become shell syntax.
const SHELL_DATA = /\\\n|\\[\s\S]|\$'(?:\\[\s\S]|[^'\\])*'|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|(?:^|(?<=[\s;&|()<>]))#[^\n]*/g
// The other uses of & are operators such as &&, 2>&1, <&0, &>>, |& and ;&.
const BACKGROUND_OPERATOR = /(?<![;&|<>])&(?![&>])/

/** Strip simple command prefixes so "then wait" is a wait and "echo wait" is an argument. */
function simpleCommands(list: string): string[] {
  const prefix = /^(?:(?:if|elif|then|else|while|until|do|!|builtin|command|exec|time)\s+|[a-zA-Z_]\w*=\S*\s+)*/
  return list.split(/&&|\|&|[;|\n]/).map((command) => command.trimStart().replace(prefix, ''))
}

function explicitlyDetaches(command: string): boolean {
  if (/^disown(?=$|[\s<>])/.test(command)) return true
  // Only literal setsid options followed by a program. -w/--wait keeps the
  // parent alive. A --wait after the program name belongs to the worker.
  const options = /^(?:\/(?:usr\/)?bin\/)?setsid\s+((?:(?:-[cf]+|--ctty|--fork)\s+)+)(?:--\s+)?(?=[a-zA-Z./])/.exec(command)?.[1]
  return options?.includes('f') ?? false
}

/** Recognize simple job-control commands conservatively before refusing a Bash call. */
export function launchesDetachedBashJob(command: unknown): boolean {
  if (typeof command !== 'string' || !/&|disown|setsid/.test(command)) return false
  const shell = command.replace(/\$\{\w+\}/g, '_').replace(SHELL_DATA, (part) => {
    if (part.startsWith('#') || part === '\\\n') return ''
    // Nested code can have quotes of its own. Leave the quote visible so we abstain below.
    if (part.startsWith('"') && /\$[({]|`/.test(part)) return part
    return '_'
  })

  // Here-documents can contain entire scripts as data. Compound expressions can
  // also give & another meaning (arithmetic, parameter expansion, case patterns).
  // Leave these and nested shell code alone rather than guessing what will run.
  if (/<<|\(\(|\[\[|[{}'"`]|\bcase\b/.test(shell)) return false
  const lists = shell.split(BACKGROUND_OPERATOR).map(simpleCommands)
  const commands = lists.flat()
  if (commands.some(explicitlyDetaches)) return true
  if (lists.length === 1) return false
  // A later wait or cleanup can keep ownership in the shell. An EXIT trap can
  // be installed before the launch. A kill -0 probe only checks for the PID.
  const afterLaunch = lists[lists.length - 1]
  return !commands.some((cmd) => /^trap(?=$|[\s<>])/.test(cmd)) &&
    !afterLaunch.some((cmd) => /^(?:wait|fg)(?=$|[\s<>])|^(?:\/(?:usr\/)?bin\/)?kill(?=$|\s)(?!\s+-0\b)/.test(cmd))
}
