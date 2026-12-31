import { existsSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';

// Do not search the checkout or the package manager's PATH for a privileged CLI.
export function dockerCli(explicitPath?: string): string {
  const windows = process.platform === 'win32';
  if (explicitPath !== undefined) {
    if (!isAbsolute(explicitPath) || basename(explicitPath) !== (windows ? 'docker.exe' : 'docker'))
      throw new Error('Supply an absolute path to the Docker CLI.');
    return explicitPath;
  }

  const candidates = windows
    ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Docker', 'Docker', 'resources', 'bin', 'docker.exe')]
    : ['/usr/bin/docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker',
      '/Applications/Docker.app/Contents/Resources/bin/docker', '/snap/bin/docker'];
  const command = candidates.find(candidate => isAbsolute(candidate) && existsSync(candidate));
  if (!command) throw new Error('Docker CLI missing from standard installation locations.');
  return command;
}
