import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

export const workerRoot = join(import.meta.dirname, '../..');
export const repoRoot = join(workerRoot, '../..');
export const wranglerBin = join(workerRoot, 'node_modules/wrangler/bin/wrangler.js');

async function freePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('Expected a TCP address'));
      });
    });
  });
}

export async function startWrangler({
  config = '../../wrangler.jsonc',
  persistTo,
  vars = {},
  readyPath = '/healthz',
  port: requestedPort,
}: {
  config?: string;
  persistTo: string;
  vars?: Record<string, string>;
  readyPath?: string;
  port?: number;
}) {
  const [port, inspector] = await Promise.all([requestedPort ?? freePort(), freePort()]);
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    [
      wranglerBin,
      'dev',
      '--local',
      '--config',
      config,
      '--ip',
      '127.0.0.1',
      '--port',
      String(port),
      '--inspector-port',
      String(inspector),
      '--persist-to',
      persistTo,
      '--show-interactive-dev-session=false',
      ...Object.entries(vars).flatMap(([name, value]) => ['--var', `${name}:${value}`]),
    ],
    {
      cwd: workerRoot,
      detached: true,
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: 'false',
        WRANGLER_HIDE_BANNER: 'true',
        CI: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  let exited = false;
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (data: Buffer) => {
      output = (output + data.toString()).slice(-16_000);
    });
  }
  const closed = new Promise<void>((resolve) => {
    child.once('error', (error) => {
      output += error.message;
    });
    child.once('close', () => {
      exited = true;
      resolve();
    });
  });
  async function stop() {
    if (exited || !child.pid) return closed;
    const pid = child.pid;
    process.kill(-pid, 'SIGINT');
    const force = globalThis.setTimeout(() => {
      if (!exited) process.kill(-pid, 'SIGKILL');
    }, 5_000);
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  }

  const deadline = Date.now() + 60_000;
  while (!exited && Date.now() < deadline) {
    try {
      const response = await fetch(url + readyPath, { signal: AbortSignal.timeout(2_000) });
      await response.body?.cancel();
      return { url, port, stop, output: () => output };
    } catch {
      await setTimeout(200);
    }
  }
  await stop();
  throw new Error(`Local Wrangler did not start:\n${output}`);
}

export function persistedDoFiles(dir: string): string[] {
  const root = join(dir, 'v3', 'do');
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.sqlite') && basename(name) !== 'metadata.sqlite')
    .map((name) => join(root, name));
}

export function persistedDoBytes(dir: string): Buffer[] {
  const root = join(dir, 'v3', 'do');
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name)));
}
