# Queue

**Step 1 is being built, inside `netrobot`.** Step 2 waits for Yaseen's go-ahead. The [plan](docs/PLAN.md) has the reasons.

The work for the runtime, in order. Take the first queued item whose needs are done. Specs are written once the [open choices](docs/PLAN.md#still-open) are settled.

- **Repo** says where the code goes.
- **Numbers** start with R, so they never mix with the queues in `netro-platform` and `netro-code`. They never change, so a new item gets the next free number.
- **Status** is one of: Queued, In progress, In review, Done.

## 1. Separate, inside `netrobot`

The runtime starts without NetroBot, while all the code is still in one repo.

| Item | What it adds | Repo | Needs | Status |
| --- | --- | --- | --- | --- |
| R01 The line | A list of what is runtime and what is NetroBot, and a check that stops the runtime from importing the rest | netrobot | None | In review |
| R02 Two classes | The runtime starts by itself, and NetroBot adds its data folder, profile text, tools and services to it | netrobot | R01 | In progress |
| R03 Own tables | Separate lists of database steps, tried on data made by today's version | netrobot | R02 | In progress |
| R04 Names | `netro.plugin.json`, a runtime version for each plugin, and "agent framework" for LangGraph and Strands | netrobot | R02 | In progress |
| R05 Proof | A test program with no web app, sign-in or main assistant that runs an agent, asks for an approval, restarts and finishes | netrobot | R02, R03 | In progress |

## 2. Move

`netrobot` gets the runtime from here. Users notice nothing.

| Item | What it adds | Repo | Needs | Status |
| --- | --- | --- | --- | --- |
| R06 Repo ready | Public, with the licence, checks on Windows, Mac and Linux, and pages on security and contributing | netro-runtime | R05, open choice 1 | Queued |
| R07 Move the code | The packages and plugins, with their history and tests | netro-runtime | R06 | Queued |
| R08 Packages | Published on npm with one version number, after the tests of `netrobot` pass with them | netro-runtime | R07, open choice 3 | Queued |
| R09 NetroBot uses them | The moved code is removed, and the installer, Docker image and plugin search work with packages | netrobot | R08 | Queued |

## 3. Build for both products

Netro Code can be built on it, and NetroBot gets the same.

| Item | What it adds | Repo | Needs | Status |
| --- | --- | --- | --- | --- |
| R10 Files and commands | Tools to read, search and change files and run commands. Item 022 in `netro-platform` and C03 in `netro-code` | netro-runtime | R09 | Queued |
| R11 Long tasks | Shortens what was read while a job runs, and asks Claude to cache what repeats. C04 in `netro-code` | netro-runtime | R09 | Queued |
| R12 Exact text | Files in a place the user trusts reach the agent word for word | netro-runtime | R10 | Queued |
| R13 Stricter limits | A product can set a limit, such as "only read", that no permission rule can loosen | netro-runtime | R09 | Queued |
| R14 Project memory | Memory that belongs to one project | netro-runtime | R09 | Queued |

## Later

Two products safely using the same data, moving the service connections to `netro-gateway` once it has code, Netroflow as another framework, and a guide for building a product on the runtime.
