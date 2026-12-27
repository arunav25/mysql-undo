import { execFileSync } from 'node:child_process';

/** The CLI tests run the built binary. Build once for the whole run. */
export default function setup(): void {
  execFileSync('npm', ['run', 'build', '--silent'], { stdio: 'pipe' });
}
