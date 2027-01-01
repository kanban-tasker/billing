import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, isAbsolute, join, parse } from 'node:path';

function isDockerPath(path: string): boolean {
  if (!isAbsolute(path) || path.endsWith('/')) return false;
  if (process.platform !== 'win32') return basename(path) === 'docker';
  // A path rooted on the current drive (e.g. \tools\docker.exe) is ambiguous.
  return parse(path).root.length > 1 && !path.endsWith('\\') && basename(path).toLowerCase() === 'docker.exe';
}

// Do not search the checkout or the package manager's PATH for a privileged CLI.
export function dockerCli(explicitPath?: string): string {
  const windows = process.platform === 'win32';
  if (explicitPath !== undefined) {
    if (!isDockerPath(explicitPath))
      throw new Error('Supply an absolute path to the Docker CLI.');
    return explicitPath;
  }

  const candidates = windows
    ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Docker', 'Docker', 'resources', 'bin', 'docker.exe')]
    : ['/usr/bin/docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker',
      '/Applications/Docker.app/Contents/Resources/bin/docker', '/snap/bin/docker'];
  const command = candidates.find(candidate => isDockerPath(candidate) && existsSync(candidate));
  if (!command) throw new Error('Docker CLI missing from standard installation locations.');
  return command;
}

function inspectHost(executable: string, env: NodeJS.ProcessEnv): string {
  // Context inspection reads local CLI metadata without contacting the selected daemon.
  return execFileSync(executable, ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
    env, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe']
  }).replace(/\r?\n$/, '');
}

// Loopback ports only belong to these fixtures when the engine is local. Resolve it
// once so switching Docker contexts cannot redirect readiness checks or cleanup.
export function localDocker(explicitPath?: string, environment = process.env, inspect = inspectHost) {
  const executable = dockerCli(explicitPath);
  if (environment.DOCKER_HOST && environment.DOCKER_CONTEXT)
    throw new Error('Select a local Docker endpoint using only one of DOCKER_HOST and DOCKER_CONTEXT.');
  const host = environment.DOCKER_HOST || inspect(executable, environment);
  const socket = /^unix:\/\/\/[^/\\\r\n\0][^\\\r\n\0]*$/.test(host);
  const pipe = /^npipe:\/{4}\.\/pipe\/[\w.-]+$/.test(host);
  if (!socket && !pipe) throw new Error('Select a local Docker Unix socket or named pipe.');

  const env = Object.fromEntries(Object.entries(environment)
    .filter(([key]) => !/^DOCKER_(HOST|CONTEXT)$/i.test(key)));
  return { executable, env, args: (...args: string[]) => ['--host', host, ...args] };
}
