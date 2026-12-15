import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import { privateDir } from './config.js';
import { D2LError } from './errors.js';

/** Kernel flock, with automatic release on process/pipe closure. Never unlink a flock file. */
export class ProfileLock {
  private child?: ChildProcessWithoutNullStreams;
  async acquire(stateDir: string): Promise<void> {
    await privateDir(stateDir);
    const mac = process.platform === 'darwin';
    const child = mac ? spawn('/usr/bin/perl', ['-e',
      'use Fcntl qw(:flock); open(my $lock, ">>", $ARGV[0]) or exit 74; flock($lock, LOCK_EX | LOCK_NB) or exit($!{EWOULDBLOCK} ? 73 : 74); $|=1; print "locked\\n"; while (<STDIN>) {}',
      join(stateDir, 'owner.lock')], { stdio: 'pipe' }) : spawn('flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '73',
      join(stateDir, 'owner.lock'), process.execPath, '-e',
      'process.stdout.write("locked\\n"); process.stdin.resume(); process.stdin.on("end",()=>process.exit(0));'], { stdio: 'pipe' });
    this.child = child;
    let diagnostics = '';
    child.stderr.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-1000); });
    await new Promise<void>((resolve, reject) => {
      child.once('error', () => reject(new D2LError('SERVER_FEATURE_MISSING', mac
        ? 'macOS profile locking requires /usr/bin/perl.' : 'Linux flock is required (install util-linux).')));
      child.once('exit', code => reject(new D2LError(code === 73 ? 'PROFILE_IN_USE' : 'SERVER_FEATURE_MISSING',
        code === 73 ? 'Another server or login command owns this state directory. Stop it before starting another owner.' : 'Unable to acquire the profile lock.', { exitCode: code, diagnostics })));
      child.stdout.once('data', () => resolve());
    });
  }
  async release(): Promise<void> {
    const child = this.child; this.child = undefined;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.stdin.end(); });
  }
}
