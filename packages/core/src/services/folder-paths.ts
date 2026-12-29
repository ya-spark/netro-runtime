import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type AgentFolder, PluginFailure } from '@netro-runtime/contracts';

const windows = process.platform === 'win32';
const invalid = (message: string) => new PluginFailure('invalid', message);
const outside = () =>
  new PluginFailure('not_allowed', 'That is not in a folder that this agent may use.');

/** Whether a path is a folder or in it. Both have to be real paths. */
export function inside(folder: string, path: string): boolean {
  const way = relative(folder, path);
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/** Files that usually hold passwords and keys. */
export function isSecret(path: string): boolean {
  const parts = path.toLowerCase().split(/[\\/]/);
  const name = parts.at(-1)!;
  if (/^\.env(\..+)?$/.test(name)) return !/\.(example|sample|template)$/.test(name);
  return (
    /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(name) ||
    ['.npmrc', '.netrc', '_netrc', '.pgpass', '.git-credentials'].includes(name) ||
    /^credentials(\.json)?$/.test(name) ||
    parts.some((part) => ['.ssh', '.gnupg', '.aws'].includes(part))
  );
}

/** The real path of something that may not be there yet. Links on the way are followed. */
async function real(path: string): Promise<string> {
  const missing: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return join(await realpath(at), ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(at) === at) throw outside();
      // A link to something that is missing. Writing to it would make a file wherever it points.
      if (await lstat(at).catch(() => undefined)) throw outside();
      missing.unshift(basename(at));
    }
  }
}

export interface Place {
  folder: AgentFolder;
  path: string;
}

/**
 * Where a path leads, if that is in one of these folders. It is asked for again just before
 * anything is done, because a link can be put there in the meantime.
 */
export async function locate(folders: AgentFolder[], own: string, given: string): Promise<Place> {
  if (/\p{Cc}/u.test(given)) throw invalid('That is not a path.');
  if (!isAbsolute(given) && folders.length > 1) {
    throw invalid(
      `Give the whole path. The folders are: ${folders.map((it) => it.path).join(', ')}.`,
    );
  }
  const path = await real(resolve(folders[0]!.path, given));
  // The narrowest one says what may be done.
  const [folder] = folders
    .filter((item) => inside(item.path, path))
    .sort((a, b) => b.path.length - a.path.length);
  if (!folder || inside(own, path)) throw outside();
  const parts = relative(folder.path, path).split(sep);
  // Windows takes these for other files than they seem to be.
  if (windows && parts.some((it) => /:|[. ]$|^(con|nul|aux|prn|com\d|lpt\d)(\.|$)/i.test(it))) {
    throw invalid('Windows does not allow that name.');
  }
  return { folder, path };
}

/** Git keeps its own settings and scripts in here, and runs some of them by itself. */
export const isGit = (folder: string, path: string) =>
  relative(folder, path)
    .split(sep)
    .some((part) => part.toLowerCase() === '.git');

/** The real path of a folder, if a person can give it to an agent. */
export async function choosable(given: string, own: string): Promise<string> {
  if (!isAbsolute(given)) throw invalid('Give the whole path of the folder.');
  const path = await realpath(given).catch(() => {
    throw new PluginFailure('not_found', 'That folder does not exist.');
  });
  const home = await realpath(homedir()).catch(() => homedir());
  if (inside(path, home)) {
    throw invalid('Choose a folder inside your home folder, not all of it.');
  }
  if (inside(path, own) || inside(own, path)) {
    throw invalid('That folder has the data of this program, with your keys and chats.');
  }
  return path;
}
