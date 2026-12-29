# Vision

The Netro runtime runs agents. It takes a request, asks an AI model, uses tools with your permission, and carries on until the work is done. Every Netro product is built on it, so an agent works the same way in each.

It is one part of Netro. The [vision for all of Netro](https://github.com/ya-spark/netro-platform/blob/main/docs/VISION.md) is in `netro-platform`.

## Who it is for

- **People who use Netro** never see it. They notice that permissions, costs and AI models work the same in Netro Assistant and Netro Code.
- **We** build and fix each thing once.
- **Developers** can write a plugin once and use it in every Netro product. Later, they could build a product of their own on the runtime.

## What it does

- Runs a job from start to finish, also after a restart, and lets a person watch, redirect, pause or stop it.
- Works with the agent framework you choose. LangGraph comes first, Strands is there too, and Netroflow may come later.
- Works with any AI model: Claude, OpenAI, Gemini, or one on your own computer. It counts the cost and stops at your limit.
- Asks before any action that needs your yes, and records what was done.
- Lets an agent work with files and commands, only in the folders you choose.
- Keeps chats, memory, skills, files and encrypted keys on your computer.
- Loads plugins, and goes back to the last one that worked if a new one fails.

## What it is not

- **Not an app.** It has no screens, no sign-in page and no command of its own. Each product brings those.
- **Not a server.** It is a library that runs inside a product. Nothing extra has to be installed or started.
- **Not an agent framework.** LangGraph is one. The runtime puts the framework to work, and keeps permissions, models, memory and chats outside it.
- **Not tied to one product.** It never mentions Netro Assistant or Netro Code.

## What we hold to

- **Permissions cannot be skipped.** A product, a plugin or a framework can make them stricter, never looser.
- **Only what is shared.** Something belongs here when a second product needs it. Until then it stays in the product that has it.
- **Small steps.** A new version of the runtime never forces a product to update that day.
- **Your data keeps working.** Moving the code never loses a chat, a key or a memory.
