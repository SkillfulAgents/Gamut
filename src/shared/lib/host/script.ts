import { startScriptProcess, type ScriptProcess } from './script-process'

/** Starts a script the user approved on this machine, with the interpreter for its type. */
export function startHostScript(script: string, scriptType: string): ScriptProcess {
  switch (scriptType) {
    // The whole script as one -e: osascript reads its line breaks, blank lines included, as they are.
    case 'applescript': return startScriptProcess('osascript', ['-e', script])
    case 'shell': return startScriptProcess('/bin/zsh', ['-c', script])
    default: return startScriptProcess('powershell.exe', ['-Command', script])
  }
}
