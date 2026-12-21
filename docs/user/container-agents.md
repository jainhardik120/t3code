# Container agents

A container agent is a Claude thread that runs inside its own Docker container. It sees only what its Dockerfile puts there: no other files from the repository, no git history, no `CLAUDE.md`, and none of Claude's memories. Use one when knowing too much would spoil the work, such as reviewing a single package, checking documentation against what it describes, or using an app as a first-time user.

Container agents run on Linux machines with Docker, use that machine's Claude sign-in, and start from the web and desktop apps.

## Start one

1. In a new thread, type `/subagent` and pick an agent.
2. Fill in its inputs. The first time, and again whenever its files change, review and approve those files.
3. Send your message. The first message builds the image, so it can take a few minutes.

The thread then works like any other. Its container stops when idle and starts again with the same files when you send another message. Anything the agent saves in `/out` opens from the thread. Deleting the thread removes the container and keeps `/out`.

## Add an agent to a project

Create a folder in `.t3/agents`, named with lowercase letters, digits and dashes:

```text
.t3/agents/package-reviewer/
  agent.md
  t3.json
  Dockerfile
```

`agent.md` is a standard Claude subagent file. T3 Code uses `description`, `tools`, `disallowedTools` and the prompt. You choose the model in the composer.

```markdown
---
name: package-reviewer
description: Reviews one package with nothing else in view.
tools: Read, Write, Bash
---

Review the package in /work. Write your findings to /out/report.md.
```

`t3.json` sets what the agent can reach and what to ask when it starts:

```json
{
  "environment": { "dockerfile": "Dockerfile", "context": "." },
  "network": { "internet": false, "localPorts": [3000] },
  "parameters": [
    { "name": "PACKAGE", "label": "Package", "options": ["core", "ui"] },
    { "name": "FOCUS", "default": "correctness", "required": false }
  ]
}
```

- `dockerfile` is relative to the agent's folder. `context` is relative to the project folder.
- `internet` is off by default, which leaves only Claude's own API. With it on, the agent reaches the public internet but not your local network.
- `localPorts` are ports on this machine that the agent opens as `localhost`.
- Each parameter reaches the Dockerfile as a build argument of the same name. Use it however you like:

```dockerfile
FROM node:24-bookworm-slim
ARG PACKAGE
ARG T3_UID
ARG T3_GID
WORKDIR /work
COPY --chown=${T3_UID}:${T3_GID} packages/${PACKAGE}/ ./
```

## Give it a browser

Add `browser` to `t3.json` and the agent can use web pages the way a person does. It clicks, types, drags, scrolls and resizes, and after each step it sees the frames that changed, how long the page took to respond, layout shifts, console errors and failed requests.

```json
{
  "environment": { "context": ".t3/agents/ux-auditor" },
  "network": { "internet": true, "localPorts": [3000] },
  "browser": { "viewport": { "width": 1440, "height": 900 } },
  "secrets": [{ "name": "password", "label": "Test account password" }]
}
```

- The browser follows the same `network` rules as the agent and needs nothing in your Dockerfile. The first use downloads about 1.7 GB.
- `/out/evidence` keeps the frames of every step, for reports to link to, and `/out/video` a recording. The recording is finished when the container stops.
- T3 Code asks for each of the `secrets` when you first start the agent and stores it on that machine for the project. The agent types a secret by name with `type_secret`. Its value is removed from the text the agent sees, but a page that shows it on screen shows it in the pictures too. Use a test account.
- Sign-ins last for the life of the thread.

## Good to know

- Use a glibc image such as Debian or Ubuntu. Claude Code does not start on Alpine.
- The agent runs as your user, not root. Give it files it should change with `--chown=${T3_UID}:${T3_GID}`, and install packages in the Dockerfile.
- The image's `ENTRYPOINT` and `CMD` do not run.
- Building always has internet access, whatever `internet` says.
- Add a `.dockerignore`. Without one, `COPY . .` can bring in `.env` files. Build arguments stay readable in the image, so never use a parameter for a secret.
- An agent with `Bash` can read the short-lived Claude token it runs on. Allow internet access only for agents and content you trust with that.
- A thread keeps the files it started with. After you change an agent, start a new thread.
- Container agents don't get T3 Code's tools, skills, or your MCP servers, cannot be forked, and cannot read files you attach other than images.
- You can't watch or control the agent's browser live. Open a step in the conversation to see its frames.
