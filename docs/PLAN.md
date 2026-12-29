# Netro runtime plan

Last updated: 29 December 2026. The runtime's code is now in this repo, which stays private for now. `netrobot` still uses its own copy.

## Agreed

- The runtime gets its own repo, `netro-runtime`. Netro Assistant, Netro Agents and Netro Code share it.
- The agent framework is the user's choice, starting with LangGraph. Netroflow comes later, and nothing depends on it.
- `netrobot` has priority 1 and `netro-code` priority 2. `netro-gateway` grows alongside both.
- Step 1 is done, inside `netrobot`.
- The code is copied here now, and this repo stays private for now. Yaseen chose this on 30 December 2026. `netrobot` keeps its own copy until this repo is public.
- Netro Code stays private, and building it starts after the shared runtime is ready.

The rest is a proposal, corrected with what step 1 showed.

## In short

1. **More moves than the part called "runtime" today.** The interface and the two framework plugins cannot run an agent without the job service, the permission gate, AI models, storage and the plugin loader. Those move together.
2. **First separate, then move.** The line between runtime and product is drawn inside `netrobot`, where every existing test still checks it. Only then does the code change repo.
3. **Move before the first public release of `netrobot`.** There is none yet, so names and interfaces can still change without breaking anyone's plugin.
4. **`netro-runtime` has to be public before `netrobot` uses it.** `netrobot` is public, and nobody could build it if it needed a private repo. Until then there are [two copies](#two-copies-for-now).

## One word, two meanings

Today "runtime" means the LangGraph or Strands plugin. From here on:

| Word | Meaning |
| --- | --- |
| **Runtime** | Everything in this repo |
| **Agent framework** | LangGraph, Strands, or later Netroflow. A plugin in the runtime |

Step 1 renames the plugin type `runtime` in the code to `framework`.

## How it fits together

```mermaid
flowchart TD
    bot["netrobot: Netro Assistant and Netro Agents, web app, schedules, Telegram"] --> rt
    code["netro-code: projects, code search, changes and undo, git, terminal screen"] --> rt
    subgraph rt["netro-runtime"]
        engine["Jobs, permission gate, plugin loader, chats, costs, keys, storage"] --> fw["Agent framework: LangGraph, Strands, Netroflow later"]
        engine --> others["Plugins: AI models, memory, safety, agents, gateways"]
    end
    rt --> gw["Netro Gateway: Gmail, GitHub and other services, over MCP"]
```

Arrows go one way. The runtime never imports anything from a product.

## What moves and what stays

Checked in the `netrobot` code on 29 December 2026.

| Part of `netrobot` | Moves to `netro-runtime` | Stays in `netrobot` |
| --- | --- | --- |
| `packages/contracts` | All interfaces, and `views.ts`: the 16 types from `api.ts` that the runtime itself uses | The rest of `api.ts`, which is what the server sends to the web app |
| `packages/plugin-sdk` | All of it: the agent helpers, model helpers and test kits | Nothing |
| `packages/core`, base | Plugin loader, separate plugin processes, replacing and recovering plugins, database, encrypted keys, activity log, backups | The recovery page |
| `packages/core/src/services` | Jobs, steps (`trails`), gate, permission rules, pause, chats, files in chats, costs, memories, learning from chats, skills, agent scopes, settings, sign-ins to services, events, adding plugins | Main assistant, first chat, tips, starter skills, profile, schedules, Telegram and other channels, document libraries, tool packs, default gateway, changes the assistant asks for, web sessions, app updates |
| `plugins/framework`, called `plugins/runtime` before step 1 | LangGraph, Strands | |
| `plugins/models` | Claude, OpenAI, Gemini, Ollama, AWS Bedrock | |
| `plugins/memory`, `safety`, `agents`, `gateways` | All | |
| `plugins/accounts`, `automation`, `channels`, `tools` | | All |
| `apps` | | Web app, server and `netrobot` command |

In `packages/core`, about 8,000 lines move and 3,800 stay, without tests. Another 900 lines, in `netrobot.ts`, have to be split between the two.

**The line was less clean than this plan first said.** It named one file that crossed it: `rules.ts` needs a name from `documents.ts`. That missed 16 types in `api.ts` that the runtime also uses. They are now in `views.ts`, and a check in `netrobot` refuses new crossings. The largest knot was `netrobot.ts`, the one class that started and connected everything.

**Netro Gateway.** Connecting to MCP servers and signing in to services moves here first, because both products need it now. When `netro-gateway` has code, that part goes there, and the runtime keeps only the interface.

## What has to be untangled first

All of this happens inside `netrobot`, before anything moves.

1. **One class starts everything.** It is split in two. The runtime's part starts plugins, jobs, chats and permissions. NetroBot's part adds the main assistant, schedules, channels and the rest.
2. **Places for a product to add its own.** The runtime asks the product for:
   - its data folder, which has the product's name. Messages no longer name the product
   - which plugin types it needs. Netro Code has no sign-in, so it needs no accounts plugin
   - text for the agent, such as the user's profile or the rules in `AGENTS.md`
   - tools of its own, such as document libraries or code search
   - stricter limits, such as a mode that only reads. This one is not in step 1, and comes with R13
3. **One database, two owners.** Of the 13 steps that build the tables, 5 are only for NetroBot: web sessions, schedules, channel senders, requested changes and libraries. The product gets its own list of steps, so either side can add a step without the other. Both lists are recorded in the same table of the same database, so data made by today's version keeps working.
4. **Names.** `netrobot.plugin.json` becomes `netro.plugin.json`, and a plugin says which runtime version it works with instead of which NetroBot version. Plugins and MCP servers that a user added are converted at the next start, and the old file is kept.
5. **Proof.** A small test program with no web app, no sign-in and no main assistant runs one agent, asks for one approval, restarts and finishes. It is a test in `netrobot`, and runs on LangGraph and on Strands.

## How the products use it

**As npm packages at an exact version.** Each product lists the version it was tested with, and updates when it is ready.

| Package | What it holds | Who uses it |
| --- | --- | --- |
| `contracts` | Interfaces | Everyone, also the web app |
| `plugin-sdk` | What a plugin author needs | Plugins |
| `core` | The runtime itself | `netrobot`, `netro-code` |
| One for each plugin | LangGraph, Claude and so on | The product that includes it |

All get the same version number and are released together.

Git submodules were the first idea for Netro Code, and are not used. `netrobot` is run from a plain copy of its repo with `npm start`. A submodule is missing from GitHub's ZIP download, and from a clone made without an extra option, so NetroBot would not start.

**NetroBot** keeps its web app, server and command. Its class starts the runtime and adds its own services. Nothing changes for the user.

**Netro Code** starts the same runtime from a terminal, with the data folder `.netro-code`. It adds its own tools for code, its modes and its undo.

**Working on both at once.** A developer links a local copy of the runtime into a product. Before each release of the runtime, the tests of `netrobot` run against it, and those of `netro-code` once it has some.

**Two products at the same time.** Each has its own data at first. If both used one database, both would pick up the same job. Sharing keys and projects comes later, as an item of its own.

## New work for the runtime

These were planned as changes to `netrobot`. Both products need them, so they are built here once.

| What | Why |
| --- | --- |
| Files and commands | Item 022 in the platform queue. Netro Code cannot start without it |
| Long tasks | Nothing is shortened while a job runs, so a long job fills what the model can read |
| Prompt caching | We never ask Claude to cache what repeats, which makes long jobs cost more |
| Exact text from trusted files | Content from outside is rewritten by a separate reader, for safety. Code has to arrive word for word |
| Memory for a project | The data type is there, but nothing can add one yet |

## Order of work

| Step | Where | At the end |
| --- | --- | --- |
| 1. Separate | `netrobot` | The runtime starts without NetroBot, in the same repo |
| 2. Move | both | `netrobot` gets the runtime from `netro-runtime`, and users notice nothing |
| 3. Build for both | `netro-runtime` | Netro Code can be built on it, and NetroBot can work with files and commands |

Step 1 can be stopped after any item, and leaves `netrobot` better either way. Building Netro Code itself starts after step 2.

### Two copies for now

Until `netrobot` uses the packages from this repo, the runtime's code is in both places. To keep the copies from drifting apart:

- **What `netrobot` already has is changed there**, and [`scripts/from-netrobot.sh`](../scripts/from-netrobot.sh) brings it here, with its history. Work on `netrobot` can go on as usual.
- **What is new is built here**, such as files and commands. NetroBot gets it when it moves over to the packages.
- The packages keep their `@netrobot/` names until they are published. Renaming them now would make every change harder to bring over.

**When `netrobot` moves over (R09), other work on `packages/` and `plugins/` there waits.** Open pull requests are merged first.

## Risks

| Risk | What we do |
| --- | --- |
| It delays `netrobot`, which has priority 1 | Step 1 is small items, each merged by itself. Step 2 is done in one go |
| Existing chats, keys or memories stop working | The new version is tried on a copy of data made by today's version, forwards and back, before it is merged |
| A change now needs two pull requests, one in each repo | Something moves only when a second product needs it. What only NetroBot uses stays |
| The installer and the Docker image break. Both copy the plugins from folders in the repo | They change in the same item as the move, and are tested on Windows, Mac and Linux |
| The runtime grows into a second product | It has no screens and no command, and a check refuses any import from a product |

## Still open

Each has a suggestion, which is used until Yaseen decides.

1. **When does `netro-runtime` become public, under MIT like `netrobot`?** Private for now. Suggested: before the first public release of `netrobot`, because `netrobot` cannot use the packages until then. The code that moves is already public under MIT, so this gives nothing new away. MIT also allows use in a private product, which Netro Code is.
2. **What are the packages called on npm?** Suggested: `@netro-runtime/core` and so on. On 29 December 2026 that name was not in use on npm, but `@netro` seems to be taken by someone else. Yaseen has to make the npm account.
3. **Does the user choose the framework for each agent, or one for all?** Suggested: one for all, as now.
