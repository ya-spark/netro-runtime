# Queue

**Steps 1 and 2 are done.** `netrobot` uses the runtime from here. Only publishing on npm (R08) waits, until the repo is public. The [plan](docs/PLAN.md) has the reasons.

The work for the runtime, in order. Take the first queued item whose needs are done. Specs are written once the [open choices](docs/PLAN.md#still-open) are settled.

- **Repo** says where the code goes.
- **Numbers** start with R, so they never mix with the queues in `netro-platform` and `netro-code`. They never change, so a new item gets the next free number.
- **Status** is one of: Queued, In progress, In review, Done.

## 1. Separate, inside `netrobot`

The runtime starts without NetroBot, while all the code is still in one repo.

| Item | What it adds | Repo | Needs | Status |
| --- | --- | --- | --- | --- |
| R01 The line | A list of what is runtime and what is NetroBot, and a check that stops the runtime from importing the rest | netrobot | None | Done |
| R02 Two classes | The runtime starts by itself, and NetroBot adds its data folder, profile text, tools and services to it | netrobot | R01 | Done |
| R03 Own tables | Separate lists of database steps, tried on data made by today's version | netrobot | R02 | Done |
| R04 Names | `netro.plugin.json`, a runtime version for each plugin, and "agent framework" for LangGraph and Strands | netrobot | R02 | Done |
| R05 Proof | A test program with no web app, sign-in or main assistant that runs an agent, asks for an approval, restarts and finishes | netrobot | R02, R03 | Done |

## 2. Move

`netrobot` gets the runtime from here. Users notice nothing.

| Item | What it adds | Repo | Needs | Status |
| --- | --- | --- | --- | --- |
| R06 Repo ready | Checks on Windows and Linux, and the licence. Before it is public: checks on Mac, and pages on security and contributing | netro-runtime | R05 | Checks done. Public later |
| R07 Move the code | The packages and plugins, with their history and tests | netro-runtime | R05 | Done |
| R08 Packages | Published on npm with one version number, after the tests of `netrobot` pass with them | netro-runtime | R06 public, open choice 2 | Packages made. npm later |
| R09 NetroBot uses them | The moved code is removed, and the installer, Docker image and plugin search work with packages | netrobot | R07 | Done |

## 3. Build for both products

Netro Code can be built on it. NetroBot gets the same with the next update of its packages.

| Item | What it adds | Repo | Needs | Status |
| --- | --- | --- | --- | --- |
| R10 Files and commands | Tools to read, search and change files and run commands. Item 022 in `netro-platform` and C03 in `netro-code` | netro-runtime | R07 | Done. The [notes](docs/FOLDERS.md) say how it works |
| R11 Long tasks | Shortens what was read while a job runs, and asks Claude to cache what repeats. C04 in `netro-code` | netro-runtime | R07 | Done. The [notes](docs/LONG-TASKS.md) say how it works |
| R12 Exact text | Files in a place the user trusts reach the agent word for word | netro-runtime | R10 | Done, with R10 |
| R13 Stricter limits | A product can set a limit, such as "only read", that no permission rule can loosen | netro-runtime | R07 | Done. `forbid` in [what a product sets](docs/PRODUCT.md) |
| R14 Project memory | Memory that belongs to one project | netro-runtime | R07 | Done. See [projects](docs/PRODUCT.md) |
| R15 Connections from Netro Gateway | Connecting to services, their accounts and what they ask come from `netro-gateway`. G08 there | netro-runtime | R07 | Done |
| R16 Questions from a service | A product can show what a service asks during a call. G13 in `netro-gateway` | netro-runtime | R15 | Done |
| R17 Other gateways | The owner can add someone else's gateway, such as n8n, by its address. What is known about each kind comes from `netro-gateway`, or from the product. G14 there | netro-runtime | R15 | Done |
| R18 Names in questions | A question and a rule show the name of a workflow and not only its ID, and a rule can be kept to one. G15 in `netro-gateway` | netro-runtime | R17 | Done |

## Later

Two products safely using the same data, Netroflow as another framework, and a guide for building a product on the runtime.
