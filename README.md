# Netro runtime

The part that runs agents, shared by every Netro product: Netro Assistant, Netro Agents and Netro Code. It has jobs, permissions, chats, memory, costs, stored keys and plugins, and no screens of its own.

- [Vision](docs/VISION.md): what the runtime is and what it is not
- [Plan](docs/PLAN.md): how it was separated from `netrobot`, and how the products use it
- [Queue](QUEUE.md): the work, in order

## Two copies for now

[`netrobot`](https://github.com/ya-spark/netrobot) still uses its own copy of this code, because this repo is private.

- Change what `netrobot` already has **there**. Then run `sh scripts/from-netrobot.sh` here, which brings the change over with its history. It needs [git-filter-repo](https://github.com/newren/git-filter-repo).
- Build what is new **here**.

## Work on it

You need Node.js 24 or newer.

```sh
npm ci
npm run check
```

That builds everything and runs the lint rules and tests. [`runtime-alone.mjs`](packages/core/test-programs/runtime-alone.mjs) is the smallest product on the runtime: it starts it, makes an agent and answers an approval. To write a plugin, start with the [plugin SDK](packages/plugin-sdk/README.md).
