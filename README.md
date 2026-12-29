# Netro runtime

The part that runs agents, shared by every Netro product: Netro Assistant, Netro Agents and Netro Code. It has jobs, permissions, chats, memory, costs, stored keys and plugins, and no screens of its own.

- [Vision](docs/VISION.md): what the runtime is and what it is not
- [Plan](docs/PLAN.md): how it was separated from `netrobot`, and how the products use it
- [Files and commands](docs/FOLDERS.md): what an agent can do in your folders, and what it cannot
- [Long tasks](docs/LONG-TASKS.md): how a long job stays within what the model can read, and costs less
- [What a product sets](docs/PRODUCT.md): limits and projects
- [Queue](QUEUE.md): the work, in order

## Use it in a product

The packages are not on npm yet, so a product keeps built copies of them. [`netrobot`](https://github.com/ya-spark/netrobot) has them in `vendor/`, and brings in the newest with:

```sh
node scripts/update-runtime.mjs <folder of netro-runtime>
```

Change the runtime here first, and merge it. Then run that in `netrobot`, and open a pull request there. `npm run packages -- <folder>` makes the packages by themselves.

## Work on it

You need Node.js 24 or newer.

```sh
npm ci
npm run check
```

That builds everything and runs the lint rules and tests. [`runtime-alone.mjs`](packages/core/test-programs/runtime-alone.mjs) is the smallest product on the runtime: it starts it, makes an agent and answers an approval. To write a plugin, start with the [plugin SDK](packages/plugin-sdk/README.md).
