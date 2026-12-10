# Workspace: projects, code and Claude

The workspace puts a project's code, terminals and notes on one screen, on a computer, an iPad or a phone. Claude working in a project gets your notes for it, remembers what it learned, and can work on its to-dos.

## Set it up

It works through the terminal on your server. On the plain Linux install (not Docker), run this on the server:

```bash
sudo reconnotes-server terminal-setup yourname
```

It makes the user if needed, installs the SSH server, tmux, git, `gh` and Claude Code, sets the terminal's password and restarts Reconnotes. It asks before each step. [[Terminal in the app]] explains every step.

Then open **Workspace** in the sidebar. Until everything is ready, it shows a checklist of what's done and what's left, with the command for each missing piece and a **Check again** button. After that, the checklist is in each project's menu (**⋯ › Setup checklist**). If you don't want the workspace, choose **Hide Workspace from the sidebar** on the checklist. *Settings › Sync › Terminal* brings it back.

## Open it

- **Workspace** in the sidebar,
- *Settings › Sync › Terminal › Open the workspace*, or
- **Workspace** in the command list (⌘K).

It asks for the terminal's password. With **Remember this device** ticked, that device opens it without the password for 30 days from its last use:

- In the iPhone and iPad app, the unlock sits in the Keychain behind Face ID, so opening takes a glance.
- In a browser, it's kept for that browser. Leave the box unticked on a shared computer.
- On the server, only that device's own key can use the unlock.
- **Lock**, a new terminal password, or *Settings › Sync › Terminal › Forget* ends it.

Without the box ticked, it stays open while you use it (up to 12 hours, or 2 hours idle).

Closing the workspace only hides it. Your tabs stay as they were, even after the app restarts. Terminal tabs are tmux sessions on the server: when the connection drops (the phone sleeps, you switch networks, you close the app), the tab reconnects to the same session as soon as the app is back. A tab ends only when you `exit` its shell.

## After setup

- Sign in to Claude once: run `claude` in a terminal tab.
- To clone private GitHub repositories, sign in to GitHub: `gh auth login`.

## Make a project

Choose **New project…** at the top. Then give it:

- **Clone from GitHub**: `owner/repository` or any git address. Leave it empty to use a folder that's already there.
- **Folder on the server**: by default `~/projects/<name>`. Folders already in `~/projects` are suggested.
- **Its notes**: a folder of notes, or a new one named after the project, inside a **Workspace** folder that holds every project's notes. Projects made before that are moved into it once.

Making the project also:

- adds a note called **"<project> – memory"**. Claude adds what it learned and decided to it, and reads it at the start of every session.
- gives Claude a key of its own. The key sees only this project's notes folder, and Claude can work on that folder's to-dos and write notes in it. You can find it in Settings › AI apps as "Claude – <project>". The key is saved in `~/.config/reconnotes` on the server, never in the repository.
- adds Reconnotes to Claude Code's tools, for this folder only.
- adds a start-up hook to `.claude/settings.local.json`, which git is told to ignore. It hands Claude its context as each session starts: your #ai-context notes, the project's memory, its Ready for AI to-dos and notes edited in the last day.

If Claude Code wasn't installed yet, install it, then choose **⋯ › Connect Claude to its notes again**.

## Using it

- **Files**: open a folder, or search for a file by name. Files open in tabs where you can edit and save them (⌘S). If a file changed on the server since you opened it, for example because Claude edited it, saving is refused, so nothing gets overwritten.
- **Terminals**: **+** opens a terminal, or a terminal with Claude already running. Each tab is a tmux session on the server, so it keeps running when you close the app or your phone sleeps. **+** also lists the sessions still running, so you can go back to them.
- **To Claude**: the robot button types a reference into the terminal running Claude:
  - next to a file or folder: `@path`
  - in an open file: the file, or the lines you selected (`@path#L12-30`)
  - next to a note: the note
  Then finish the sentence, for example "…fix the bug in here".
- **Git**: the branch, what changed (tap a file to see its diff), and links to the repository and its pull request.
- **Notes**: the project's memory, its context notes and its other notes. You can make a new note, open one (**Back to the workspace** returns you), or:
  - **Work on its Ready for AI to-dos**: Claude claims, does and completes them.
  - **Save to memory**: Claude adds what it learned in this session to the memory note.

## Automations: Claude by itself

In the **Auto** tab, Claude can work on a project on its own, on the server (`claude -p` in the project's folder):

- **When a to-do in the project's notes is marked Ready for AI.** The server checks every minute, which costs nothing. Claude runs only when a new to-do is waiting.
- **And/or every so many minutes**, for a standing job.

Each automation has a prompt (by default: work on the Ready for AI to-dos) and a limit on what it may do without asking:

- **Only your notes:** Reconnotes' tools.
- **Notes, and edit the project's files:** no commands.
- **Anything:** commands too, such as tests and git. Only use this for a project you trust it with.

Every run happens in a terminal tab of its own, named `auto-…`. Use **Watch** (or **Its terminal** afterwards) to follow Claude's steps as they happen, or to read what it did. The tab stays open after the run until the next one starts. Every run is also listed with its output, and your devices are notified when one finishes.

With **Get the latest from git first** (on for new automations), each run pulls before it starts, so Claude works on the newest code. It only pulls when that needs no merge; otherwise it says so and works on what's there. The Git tab's ⤓ button does the same by hand. Switch any automation off, or delete it, in the Auto tab or in *Settings › Sync › Terminal*. Switching one off or deleting it needs no password. Switching one on or editing it happens in the workspace.

## Claude Code on your own AI

Claude Code can run on your own models instead of Anthropic's, at no cost per use. It needs an Ollama agent in *Settings › AI agents*, on Ollama 0.14 or newer, which speaks the API Claude Code uses.

- **Terminal:** **+ › Claude Code on <your agent>** opens a terminal with Claude Code using that model.
- **Automations:** choose the agent under **Which AI**.

Everything else works the same: the project's notes, its memory, its to-dos and its hooks. Use a model made for coding (`qwen3-coder`, for example), and give Ollama a context window of at least 32k tokens (`OLLAMA_CONTEXT_LENGTH=32768`), because Claude Code sends long instructions. Smaller models are slower and make more mistakes than Claude.

## Help Claude know the project

Make a note in the project's folder and tag it **#ai-context**. The Notes tab offers to make one: "A context note for Claude". Put in it what Claude should always know: how to run the tests, conventions, what not to touch. Claude gets it at the start of every session. (Claude's key for the project sees only the project's notes folder, so put the note there.)

## On a phone

One pane at a time: Files, Git, Notes and Tabs along the bottom. Terminal tabs have a row of keys that a phone keyboard lacks: Esc, Tab, Ctrl, ^C, the arrows and Enter.

## Troubleshooting

- **"The terminal isn't set up on the server"**: follow [[Terminal in the app]].
- **"Locked"**: the unlock ran out or was locked. Enter the password again.
- **Terminals don't keep running**: install tmux (above).
- **Claude doesn't see the notes**: open the project's menu (**⋯**) and choose **Connect Claude to its notes again**. Then start a new Claude session; `/mcp` in Claude should list reconnotes.
