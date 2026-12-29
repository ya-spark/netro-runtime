# Files and commands

An agent can work in folders on the computer, once a person gives it one with `runtime.folders.save`. Without a folder it does not even see these tools.

## What a person chooses

| For each folder and agent | Meaning |
| --- | --- |
| `access: read` | It may list, search and read |
| `access: ask` | It asks before each change to a file |
| `access: change` | It changes files without asking |
| `commands` | It may ask to run commands there |
| `trusted` | It reads files word for word. Without it, a reader without tools reports what they say, because someone else may have put instructions in them |

The narrowest folder decides: a "read" folder inside a "change" folder stays "read". The home folder itself, and any folder with the product's own data, cannot be chosen.

If an agent has several folders, all of them have to be trusted for it to read any of them word for word.

## What always holds

- **Nothing outside the folders.** A link that leads out is refused, also when it is put there after the person said yes.
- **An allow rule for a command covers exactly that command, in that folder.** A rule such as "may run commands" is not enough. The safety plugin decides, and the core checks it again.
- **A refused command does not run in another form,** because any other text is asked about again.
- **No file is replaced unseen.** To replace a file, the agent has to have read it as it is now.
- **Files that usually hold passwords or keys**, such as `.env`, ask first by name, and searches leave them out.
- **Git's own folder** can be read, but not changed.
- **Deleting a file asks every time.** So far only files and empty folders can be deleted.
- **A command ends with everything it started**: when it is done, takes too long, or the job is paused or stopped. It does not get the product's environment, which can hold keys.

Only a job from the person, or from their schedule, has these tools. Work that comes from a chat channel or from another agent does not.

## What does not hold yet

**A command runs as the person themselves.** Once allowed, it can read and change files outside the folder, and reach the internet. An allowed `npm test` also runs whatever the agent wrote into the tests. So give `commands` only where you would run the agent's work yourself. A sandbox for commands is C12 in the queue of `netro-code`.
