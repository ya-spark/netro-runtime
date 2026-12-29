import { type ChildProcess, spawn } from 'node:child_process';
import type { Id, Json } from '@netro-runtime/contracts';
import { plainEnvironment } from '../isolated.js';

const windows = process.platform === 'win32';
const headLength = 8000;
const tailLength = 24_000;

/** Without these, ordinary programs do not start. None of them holds a key. */
const alsoPassedOn = [
  ...['USER', 'LOGNAME', 'SHELL', 'LC_ALL', 'LC_CTYPE'],
  ...['PATHEXT', 'COMSPEC', 'WINDIR', 'SYSTEMDRIVE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH'],
  ...['APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)'],
  ...['NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'],
];

function environment(): Record<string, string> {
  const more = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      alsoPassedOn.includes(entry[0].toUpperCase()) && entry[1] !== undefined,
  );
  // Nobody is there to answer a question or to turn a page.
  const quiet = { TERM: 'dumb', NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' };
  return {
    ...plainEnvironment(),
    ...Object.fromEntries(more),
    ...quiet,
    GIT_TERMINAL_PROMPT: '0',
  };
}

/** Ends a command and everything that it started. */
function end(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (windows) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    }).on('error', () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // It has ended already.
  }
}

export interface Command {
  command: string;
  folder: string;
  seconds: number;
  /** The sandbox to run it in. */
  sandbox?: CommandSandbox;
}

/** Keeps commands from reaching more than they need. A product brings one, as the runtime has none. */
export interface CommandSandbox {
  /** What it lets a command do, for the agent, or nothing if it does not work on this computer. */
  about(): Promise<string | undefined>;
  /** Makes one command ready. Throws if it cannot, and then the command is not run at all. */
  wrap(about: { command: string; folder: string }): Promise<{
    /** What to run in its place, with the same shell. */
    command: string;
    /** Called once it has ended. Says what it was kept from, for the agent. */
    end?(output: string): Promise<string | undefined>;
  }>;
}

/** Runs commands for jobs, one shell for each. Nothing goes on once a command has ended. */
export class Commands {
  private readonly running = new Map<Id, Set<() => void>>();

  /** The start and the end of what it printed, as a long output would fill what a model can read. */
  async run(jobId: Id, { sandbox, ...given }: Command): Promise<Json> {
    if (!sandbox) return this.start(jobId, given);
    const { command, folder } = given;
    const { command: wrapped, end: ended } = await sandbox.wrap({ command, folder });
    let output = '';
    try {
      const result = await this.start(jobId, { ...given, command: wrapped });
      output = String(result['output']);
      const kept = await ended?.(output);
      return { ...result, command, ...(kept !== undefined && { sandbox: kept }) };
    } catch (error) {
      await ended?.(output);
      throw error;
    }
  }

  private start(
    jobId: Id,
    { command, folder, seconds }: Command,
  ): Promise<{ [name: string]: Json }> {
    return new Promise((done, failed) => {
      const child = spawn(command, {
        cwd: folder,
        shell: true,
        env: environment(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // A group of its own, so that all of it can be ended.
        detached: !windows,
      });
      let head = '';
      let tail = '';
      let left = 0;
      const add = (text: string) => {
        const room = headLength - head.length;
        head += text.slice(0, room);
        tail += text.slice(room);
        if (tail.length > tailLength * 2) {
          left += tail.length - tailLength;
          tail = tail.slice(-tailLength);
        }
      };
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', add);

      let why: string | undefined;
      const stop = (reason: string) => {
        why ??= reason;
        end(child);
      };
      const stopped = () => stop('It was stopped before it ended.');
      const own = this.running.get(jobId) ?? new Set();
      this.running.set(jobId, own.add(stopped));
      const timer = setTimeout(
        () => stop(`It took longer than ${seconds} seconds, so it was stopped.`),
        seconds * 1000,
      );
      const finish = () => {
        clearTimeout(timer);
        own.delete(stopped);
        if (own.size === 0) this.running.delete(jobId);
      };

      child.once('error', (error) => {
        finish();
        failed(error);
      });
      // Something it left running keeps the output open. That is ended too.
      child.once('exit', () => {
        const last = setTimeout(() => {
          end(child);
          child.stdout.destroy();
          child.stderr.destroy();
        }, 500);
        child.once('close', () => clearTimeout(last));
      });
      child.once('close', (code, signal) => {
        finish();
        if (tail.length > tailLength) {
          left += tail.length - tailLength;
          tail = tail.slice(-tailLength);
        }
        const cut = left > 0 ? `\n[${left} characters left out here]\n` : '';
        done({
          command,
          exit: code ?? signal,
          output: head + cut + tail,
          ...(why !== undefined && { stopped: why }),
        });
      });
    });
  }

  stop(jobId: Id): void {
    for (const stop of this.running.get(jobId) ?? []) stop();
  }

  stopAll(): void {
    for (const jobId of [...this.running.keys()]) this.stop(jobId);
  }
}
