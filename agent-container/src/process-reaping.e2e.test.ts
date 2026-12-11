/**
 * End-to-end process reaping against the real agent image: gamut-start runs the
 * server under tini, which reaps what is orphaned in the container (agent-browser's
 * daemons and Chrome once the browser closes, whatever the agent backgrounds) and
 * passes a stop on to the server.
 *
 * Opt-in: needs Docker. Builds the image first.
 *   RUN_REAPING_E2E=1 npx vitest run src/process-reaping.e2e.test.ts
 * Set REAPING_E2E_IMAGE to test an already-built image without rebuilding.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as path from 'path';
import { fileURLToPath } from 'url';

const ENABLED = process.env.RUN_REAPING_E2E === '1';
const PREBUILT_IMAGE = process.env.REAPING_E2E_IMAGE;
const IMAGE = PREBUILT_IMAGE || 'superagent-reaping-e2e';
const CONTEXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const containers: string[] = [];

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();
}

function start(runArgs: string[] = [], command: string[] = []): string {
  const container = docker('run', '-d', ...runArgs, IMAGE, ...command);
  containers.push(container);
  return container;
}

function sh(container: string, script: string): string {
  return docker('exec', container, 'sh', '-c', script);
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`not true within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const healthy = (container: string) =>
  waitFor(() => sh(container, 'curl -s -o /dev/null -w "%{http_code}" localhost:3000/health || true') === '200', 60_000);

interface Proc { pid: number; ppid: number; user: string; stat: string; command: string }

function processes(container: string): Proc[] {
  return sh(container, 'ps -eo pid=,ppid=,user=,stat=,args=').split('\n').map((line) => {
    const [pid, ppid, user, stat, ...command] = line.trim().split(/\s+/);
    return { pid: Number(pid), ppid: Number(ppid), user, stat, command: command.join(' ') };
  });
}

const zombies = (container: string) => processes(container).filter((p) => p.stat.startsWith('Z'));

function browser(container: string, route: string, sessionId: string): void {
  const body = JSON.stringify({ sessionId, url: 'data:text/html,<h1>reaped</h1>', location: 'container' });
  sh(container, `curl -sf -m 120 -X POST localhost:3000/browser/${route} -H 'Content-Type: application/json' -d '${body}'`);
}

/** The container's Chrome opened and closed: its agent-browser daemons and Chrome exit as orphans. */
async function expectBrowserCycleReaped(container: string): Promise<void> {
  browser(container, 'open', 'reap-1');
  browser(container, 'close', 'reap-1');
  await waitFor(() => !processes(container).some((p) => !p.stat.startsWith('Z') && /agent-browser|chrome/.test(p.command)), 10_000);
  await waitFor(() => zombies(container).length === 0, 5_000);
}

describe.skipIf(!ENABLED)('process reaping in the agent image', () => {
  beforeAll(() => {
    if (!PREBUILT_IMAGE) {
      execFileSync('docker', ['build', '-t', IMAGE, CONTEXT], { stdio: 'ignore', timeout: 900_000 });
    }
  }, 900_000);

  afterAll(() => {
    spawnSync('docker', ['rm', '-f', ...containers], { stdio: 'ignore', timeout: 60_000 });
  }, 60_000);

  // Root is Apple Container and Cloudflare: start.sh drops to claude before tini runs.
  it.each([
    ['claude', []],
    ['root', ['--user', 'root']],
  ])('started as %s, runs the server under tini as claude, which reaps the browser and what the shell leaves behind', async (_label, runArgs) => {
    const container = start(runArgs);
    await healthy(container);
    const all = processes(container);
    expect(all.find((p) => p.pid === 1)).toMatchObject({ user: 'claude', command: 'tini -s -- node dist/server.js' });
    expect(all.find((p) => p.command === 'node dist/server.js')).toMatchObject({ ppid: 1, user: 'claude' });

    await expectBrowserCycleReaped(container);

    // The shell exits before its background child, which is then PID 1's to reap.
    sh(container, 'sleep 0.3 & exit 0');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(zombies(container)).toEqual([]);
  }, 180_000);

  it('passes a stop on to the server, which shuts down by its own handler', async () => {
    const container = start();
    await healthy(container);
    const started = Date.now();
    docker('stop', '-t', '20', container);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(docker('inspect', '-f', '{{.State.ExitCode}}', container)).toBe('0');
    expect(execFileSync('docker', ['logs', container], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).toContain('shutting down gracefully');
  }, 60_000);

  it('reaps as subreaper where something else is PID 1', async () => {
    // `; exit` keeps bash from replacing itself with gamut-start.
    const container = start([], ['bash', '-c', 'gamut-start; exit $?']);
    await healthy(container);
    const tini = processes(container).find((p) => p.command.startsWith('tini '));
    expect(tini).toMatchObject({ ppid: 1 });
    await expectBrowserCycleReaped(container);
  }, 180_000);

  it('started again under a start (as Cloudflare\'s workspace server does), runs one tini and still stops the server', async () => {
    // A middle process that runs gamut-start and passes SIGTERM on, like cf-workspace-server.mjs.
    const middle = "const c = require('child_process').spawn('gamut-start', [], { stdio: 'inherit', cwd: '/app' }); process.on('SIGTERM', () => c.kill('SIGTERM')); c.on('exit', (code) => process.exit(code ?? 1))";
    const container = start(['--user', 'root'], ['gamut-start', 'node', '-e', middle]);
    await healthy(container);
    expect(processes(container).filter((p) => p.command.startsWith('tini '))).toHaveLength(1);
    await expectBrowserCycleReaped(container);

    docker('stop', '-t', '20', container);
    expect(docker('inspect', '-f', '{{.State.ExitCode}}', container)).toBe('0');
    expect(execFileSync('docker', ['logs', container], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).toContain('shutting down gracefully');
  }, 180_000);
});
