# What a product sets

A product gives the runtime a `product` object when it opens it. All of it is optional, and none of it can make a permission looser.

## Limits

`forbid` says why an action may not be done now, or nothing if it may. This is a mode that only reads:

```ts
const product: Product = {
  forbid: async ({ action, projectId }) =>
    modeOf(projectId) === 'plan' && action.effect !== 'read'
      ? 'Plan mode only reads. Give the user the plan.'
      : undefined,
};
```

- **No permission rule gets past it**, and neither does a yes that was given before. It is asked first, so the person is not asked about something that is forbidden anyway.
- **A change counts from the next action.** It is asked again just before each action is done. A command that is already running goes on; end it with `runtime.folders.stop(jobId)`.
- **If it fails or is slow, the action is refused.**
- **The agent gets the reason**, so write it for the agent too. The history shows it to the person.
- It gets the chat and the project of the job. Keep the mode in the product, where nothing that an agent reads can change it.

It covers every action that goes through the permission gate: tools, files, commands and messages. Saving a memory and writing a file into the chat do not go through it, as they change nothing outside the product.

## Around the tools

`around` stands around every tool call of an agent, also those for folders and commands:

```ts
const product: Product = {
  around: (gateways) => ({
    ...gateways,
    call: async (scope, call) => {
      if (call.tool === 'run_command') await keepCopy();
      return gateways.call(scope, call);
    },
  }),
};
```

Use it to hide a tool, to keep a copy before a change, or to add a note to a result. The permission gate is behind it, so nothing here makes an action happen that is not allowed. A call that waits for a person fails with `needs_approval`, and comes again with the same id once they answered.

To add tools, use `beside`.

## A sandbox for commands

The runtime has no sandbox of its own. A product that has one gives it as `sandbox`:

```ts
const product: Product = {
  sandbox: {
    about: async () => 'It can change files only in the folder, and reach no sites.',
    wrap: async ({ command, folder }) => ({
      command: await inSandbox(command, folder),
      end: async (output) => whatItWasKeptFrom(output),
    }),
  },
};
```

- **The person sees the command as it is**, and `outside` in the details of the action says whether it runs in the sandbox.
- **An agent can ask to run one outside**, for what cannot work inside. A rule for a command in the sandbox does not cover that, so it is asked about on its own.
- **If `about` gives nothing**, the sandbox does not work on this computer. Every command then counts as outside.
- **If `wrap` fails, the command is not run.**

## Questions from a service

A service can ask something in the middle of a call, such as which calendar to use. Set `showsQuestions` if the product shows these:

```ts
for (const asked of runtime.questions.waiting(person)) show(asked);
runtime.questions.answer(person, asked.id, { calendar: 'Work' });
```

- **`fields` is a JSON Schema** of what to fill in. With no properties it is a yes or no: `{}` means yes, and `undefined` means no.
- **The words are the service's.** Show which service asks, and never ask for a password this way. Such questions are refused before they get here.
- **The call waits**, for five minutes at most. After that, or after a restart, the answer is no.
- A plain "are you sure?" is not shown if the person has just allowed that very call.

Without `showsQuestions`, everything but that last one gets a no, and the agent is told what was asked.

## Projects

A project keeps the chats of one piece of work together, with a memory of their own.

```ts
const projectId = await runtime.projects.add(person, 'My app');
await runtime.jobs.send(person, { agentId, projectId, text: 'Look at the tests' });
```

- **A job is in the project of its chat**, and a chat stays in the project it began in. An agent cannot change that.
- **What is remembered about a project** is seen only by jobs in it, whichever agent does them. Facts about the person still go to the shared memory.
- **Deleting a project** deletes its memory. Its chats stay.
- `runtime.projects.chats` lists its chats, and `runtime.memories.list` has its memory with the kind `project`.

## Gateways of others

`runtime.connections.others()` lists the kinds of gateways that someone else makes and the owner can add, such as n8n. Show them with a box for the address, and add one with:

```ts
await runtime.connections.add(scope, { name: 'n8n', url: 'http://localhost:5678', otherGateway: 'n8n' });
```

It is then a server like any other that the owner added. Put it into a gateway, and link that to an agent beside your own gateways. Only the tools that we know are offered, and a workflow is run only after a person was asked.

The kinds come from Netro Gateway. To use others, give a list as `otherGateways`.
