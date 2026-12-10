# Agents, MCP and code folders – a plan

Written 10 December 2026, from the requests of 9 December. Nothing here is built yet. It's the
proposed shape and order of the work, with the decisions that still need to be made marked
**Decide**.

The rule for all of it: the app should still feel like Apple Notes. Each new ability is a kind of
folder or a menu item that works like the rest of the app. None of it gets its own separate app
inside the app.

---

## 1. What devot does, and what to take from it

[devot](https://github.com/devot-notes/devot) is a local-first Markdown notes app for the Mac and
iPhone (Tauri + Rust, SQLite). Its AI side, as its README describes it:

- **An MCP server over stdio only.** `devot --cli mcp` runs inside the Mac app's binary and talks
  to the running app. There's no HTTP endpoint. Tools: `list_notebooks`, `search_notes`,
  `read_note`, `list_tags`, `create_note`, `update_note`, `append_to_note`, `trash_note`,
  `create_notebook`.
- **Access per notebook.** Only notebooks with *Allow AI Access* switched on are visible to an
  agent. One global switch sets *Read only* or *Read and write*. The token stays in the keychain
  and never goes into a client's config file.
- **Every agent edit is reviewable.** The previous version goes into revision history first, and
  *Review Changes* accepts or undoes each agent edit.
- **Note statuses** are none / active / on hold / completed / dropped. That's a status on a
  *note*. devot has **no task queue**: no "ready", no claiming, no recording of results. The
  agent workflow you described goes beyond what devot does.
- Also: a two-way Markdown mirror folder, a CLI (`devot append --today …`), `devot://` links,
  and a web clipper.
- **Licence: FSL-1.1-MIT** (MIT two years after each release, before that only non-competing
  use). **We take ideas, not code.** Everything below is our own design. That fits anyway:
  devot is Rust/SQLite and Reconnotes is TypeScript/Yjs.

What Reconnotes already has that devot doesn't: a server that is always on, a job queue, AI
agents with fallbacks, version history with restore, and *Edit* with *Revert* in the chat. Its MCP
server can therefore do more than devot's.

---

## 2. MCP in Reconnotes

### How MCP works, briefly

MCP (Model Context Protocol) is a standard way for an AI app (Claude Code, Claude Desktop,
claude.ai, others) to call tools that another program offers. Reconnotes would be the program:
it says "I have `search_notes`, `read_note`, `claim_task`…" and the AI calls them while it works.
The AI's own subscription or tokens pay for the thinking. Reconnotes only answers the calls.

### The server side

- An **MCP endpoint on the Reconnotes server** (`/mcp`, Streamable HTTP), served from the same
  process, with the same TLS and auth as the app.
- A tiny **stdio bridge** (`reconnotes mcp`, an npm/npx command) for clients that only speak stdio.
  It forwards to the server.
- **One key per agent**, as *Settings › Devices* already does for devices. Each agent key gets:
  - the **folders it can see** (like devot's *Allow AI Access*, but per agent). Sub-folders
    inherit, and can be switched off.
  - **Read only** or **Read and write**
  - **May take tasks**: yes/no, and from which task lists
  - a name and an icon, shown on everything it does ("Done by *Home Ollama*")

  This covers "my self-hosted agent gets this, Claude Pro gets that". Revoking a key takes effect
  at once.
- **Tools**: `list_folders`, `search_notes` (the existing search, including by meaning),
  `read_note` (Markdown, plus **pictures as image content**, so Claude *sees* them: the clipboard
  can't do this), `create_note`, `update_note` (whole text or exact patches), `append_to_note`,
  `list_tasks`, `claim_task`, `update_task`, `complete_task`, `drop_task`.
- **Every agent write is a version.** It goes through the same path as *Edit* in the chat: the
  version goes into history first, the change is marked as the agent's, and **Revert** puts it
  back. A note open on your iPad updates live, because it's a Yjs change like any other.

### Which Claude can connect

| Client | How it reaches your server |
|---|---|
| **Claude Code** (with Pro/Max login or API key) | `claude mcp add --transport http reconnotes https://<server>/mcp --header "Authorization: Bearer <agent key>"`. Works on your LAN or VPN. |
| **Claude Desktop** | Its config runs the stdio bridge, or it adds the server as a connector. On LAN/VPN the stdio bridge is the reliable way. |
| **claude.ai** (web/phone, custom connector) | The connector is called **from Anthropic's servers**, so your server must be reachable from the internet over HTTPS with OAuth. Your server is VPN-only today, so this needs a deliberate choice (see Decide). |
| **Your own agents** (Ollama etc.) | They don't need MCP. They already run inside the job queue. |

**Decide:** expose a narrow, OAuth-protected `/mcp` to the internet (through your HAProxy, MCP
only, nothing else) so claude.ai and the Claude phone app can use it? Or keep it to
LAN/VPN, with Claude Code and Desktop only?

### Agent tasks: the workflow you described

A **task list** is a to-do list in a note, or a whole folder, that you mark *For agents* (⋯ menu).
Each item gets a small status pill, in the same place as the due-date chip:

`Draft` → **Ready** → **Working** (who, since when) → **Done** / **Dropped** / **Needs you**

- You write items as usual. When an item is ready, tap its pill, or type `!ready`.
- You choose **who takes it**: *any connected agent*, *this agent*, or *run on the server*.
- **Claiming is a lease.** `claim_task` hands an item to exactly one agent for 15 minutes,
  renewed while it reports progress. If the agent goes quiet, the item goes back to Ready on its
  own. No item is done twice and none gets lost.
- **Results are recorded** under the item: a short summary inline, the full output (text,
  files, links to a branch or pull request) in a result note linked from it. *Needs you* asks a
  question, and your answer sends the item back to Ready.
- The **Jobs** view shows agent tasks beside the server's jobs, so one place shows everything
  that's running.

**Who does the work, and who pays:**

1. **Your self-hosted agent.** Reconnotes runs the item as a job in its own queue, with your
   Ollama models. Free, private, one at a time on the GPU.
2. **Claude with an API key** (tokens). Also a server job, using the existing Claude agent and
   its monthly spending cap.
3. **Your Claude Pro/Max subscription.** Reconnotes **can't** start work on a subscription by
   itself. Subscriptions are for Anthropic's apps, not for third-party servers to call. Instead
   the Claude app *pulls* work: Claude Code (logged in with your subscription) connects over MCP
   and is told "take the Ready tasks in *Projects › Reconnotes*", by you, or on a schedule with
   `claude -p` from cron or a Claude Code routine on your Mac. This is within the subscription's
   terms and uses its limits, not tokens.

---

## 3. Code folders: projects, clones and outside folders

### Why they can't simply be notes

A note is a Yjs document. It syncs to every device, is kept offline, and goes into backups and
search. A repository with 40,000 files and `node_modules` would swamp all of that. Code also has
to stay **plain files on disk**, or git, Xcode and compilers can't use it. So a project is a new
kind of folder, a **code folder**, whose files live on the server's disk as ordinary files.
Reconnotes shows and edits them there, and doesn't turn them into notes.

### Three ways to get one

1. **Clone from GitHub**: *New › Code folder › Clone…* with a repository URL. GitHub sign-in uses
   a token kept on the server. Lists your repositories.
2. **Drag in a folder or a zip**: uploaded in the background and resumable, with a progress bar.
3. **Link an outside folder**: any path on the server (a bind mount, a NAS share, a Syncthing
   folder). Reconnotes doesn't own it: it watches it and edits it in place.

In the sidebar it looks like a folder with a `</>` badge. Open it and the note list becomes the
file tree. Tap a file and the note pane becomes the editor.

### The editor

- **CodeMirror 6**: the standard web code editor, light and touch-friendly. It gives syntax
  colouring for every common language, bracket matching, search/replace, folding, multiple
  cursors, and an Apple-Notes-quiet theme in your fonts and colours.
- **Linting and language smarts**, step by step: first built-in linters (JSON, YAML, JS/TS
  syntax). Then the server runs language servers (TypeScript, Python, Swift via `sourcekit-lsp`
  on Linux, Go, Rust) and streams diagnostics and completion to the editor.
- Markdown files open as notes. They render and can be edited richly, and save back as Markdown.
- Pictures, PDFs and other files open as they do in a note today.

### Safety: no lost or corrupted files

Another program (Xcode, VS Code, git, your AI agent) can change the same files at the same time.
The plan:

- **Every save is conditional.** The editor saves "this file, if it's still version X"
  (content hash + mtime). If someone else changed it meanwhile, nothing is overwritten. You
  see *Changed on disk* with a side-by-side comparison: keep yours, take theirs, or merge.
- **Atomic writes**: write to a temp file in the same folder, `fsync`, then rename. A crash or a
  full disk never leaves half a file.
- **A file watcher** (inotify) reloads open files that changed outside and shows a quiet
  "Updated from disk".
- **Advisory locks** while a file has unsaved edits in Reconnotes. They're shown to other
  Reconnotes devices and agents. Agents' writes go through the same conditional saves.
- **Git is the safety net.** Before an agent edits a project, Reconnotes commits or stashes a
  checkpoint (`reconnotes: before <task>`), so any agent change can be undone with one tap.
  Plain folders without git get a lightweight snapshot instead.
- Excluded from backups by default (git is the backup), with an opt-in.

### Using Xcode on the same folder

The files are on the Linux server, so the Mac reaches them in one of two ways:

- **A network share** (Samba/SMB, *Settings › Code folders › Share on the network*). Finder ›
  Connect to Server, then open the project in Xcode. Easiest, but builds of large projects over
  SMB are slow, and Xcode writes `DerivedData` locally anyway.
- **Two-way sync to a local copy** (Syncthing or Mutagen, set up with a guide). Xcode works at
  full speed on local files, and the conditional saves above catch conflicts.

**Decide:** start with the SMB share (simplest), and add the sync guide if builds are too slow?

The reverse also works: a project that lives on the Mac reaches the server through Syncthing into
a linked folder, as in way 3 above.

### Not choking the job queue

Today's queue runs one job at a time so the GPU isn't overloaded. Code folders would add huge
amounts of work (indexing a repo, embeddings, clones). So:

- **A separate background lane** for code-folder work, with its own limits, and the CPU work
  (clone, file scan, text index) running beside AI jobs. Only GPU work (embeddings, AI) shares
  the GPU queue, and **always after** anything you started yourself, in small slices, so a
  question asked meanwhile goes first.
- **Smart indexing.** It respects `.gitignore` and skips binaries, `node_modules`, build output
  and files over 1 MB. It's incremental by content hash, so a `git pull` re-indexes only what
  changed. Each code folder has a size cap and a "don't index" switch.
- **Search and Ask understand code.** Chunks are cut at function and class boundaries, with the
  file path and line numbers, so *Ask this folder* answers "where is the sync retry done?"
  with links that open the file at the line.
- Large clones go to disk with progress shown in Jobs, and can be cancelled.

### Building and GitHub

- **Git in the app**: changes (a diff view), commit, branch, pull, push, open a pull request,
  through the server with your GitHub token. It all sits in one *Source control* panel styled
  like the chat panel.
- **Builds and tests** run on the server as jobs. The output streams into the job, with errors
  linked to the line. They run in a container per project, so a build script can't touch your
  notes. Linux builds only: an iOS/macOS build still happens in Xcode on the Mac.
- **Agents on code**: a task item can say "fix #12 in *Projects › X*". The agent (your Ollama, or
  Claude Code over MCP with file tools on that code folder) works on a branch, and the result
  is a pull request linked under the item.

---

## 4. Order of work

Each step is useful on its own:

1. ✅ *Copy as Markdown* and *Export Markdown* with pictures (done, 10 Dec).
2. ✅ **MCP read-only** (done, 10 Dec): `/mcp`, a key per AI app with folder access,
   `list_folders`, `list_notes`, `search_notes`, `read_note` with images, and the stdio bridge
   (`/mcp/bridge.mjs`). OAuth sign-in comes with opening `/mcp` to the internet (decision 1:
   LAN/VPN first).
3. ✅ **Agent tasks** (done, 10 Dec): *Ready for AI* on to-dos (the robot button, *Hand open
   to-dos to AI*), `list_tasks`, `claim_task` with a 30-minute lease, `update_task`,
   `complete_task` with a linked result note, `drop_task`, `ask_user`; a version before each
   write, notifications, the status tag and its menu, and a *May work on tasks* switch per key.
   Folders show which AI apps can read them.
   ✅ **Your AI on the server** (done, 10 Dec): to-dos *for your AI* (`aiFor = your-ai`) are
   picked up as soon as the note is saved and worked through the job queue (summary, result note,
   question or drop; it retries when the AI server is unreachable). MCP tools `ask_home_ai`
   (Ask your notes, scoped to the key's folders), `home_ai_work` (a text job, a note read on the
   server), `home_ai_result` and `hand_to_home_ai`. These save Claude's tokens on lookups and
   routine work. Each key has its own permissions for these (ask, text jobs, passing to-dos on).
   For all apps: only agents on your own network (default) and a number of requests an hour
   per app, with at most 3 waiting at once.
   Still to do: general write tools (create and edit notes), and choosing a specific AI app
   per to-do.
4. **Code folders, read**: clone, upload, link a folder; file tree and a read-only CodeMirror
   viewer; background indexing; *Ask this folder* over code.
5. **Code folders, edit**: conditional and atomic saves, the watcher, the SMB share, git
   checkpoints, the source control panel.
6. **Language servers, builds, pull requests from tasks.**

## Decide

1. Should `/mcp` be reachable from the internet (for claude.ai and the Claude phone app), or stay
   on LAN/VPN (Claude Code and Desktop)?
2. Which first after this: **MCP + agent tasks** (steps 2–3) or **code folders** (steps 4–5)?
   The plan assumes MCP first: it's smaller and you use lists with agents daily.
3. Is the server's disk big enough for cloned repositories, or should code folders live on a
   separate disk or NAS path (a setting)?
4. Mac access: an SMB share first, or a Syncthing/Mutagen sync?
