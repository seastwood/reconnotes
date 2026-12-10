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

It asks for the terminal's password once, then stays open while you use it (up to 12 hours, or 2 hours without using it). **Lock** asks for it again.

## After setup

- Sign in to Claude once: run `claude` in a terminal tab.
- To clone private GitHub repositories, sign in to GitHub: `gh auth login`.

## Make a project

Choose **New project…** at the top. Then give it:

- **Clone from GitHub**: `owner/repository` or any git address. Leave it empty to use a folder that's already there.
- **Folder on the server**: by default `~/projects/<name>`. Folders already in `~/projects` are suggested.
- **Its notes**: a folder of notes, or a new one named after the project.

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

## Help Claude know the project

Make a note in the project's folder and tag it **#ai-context**. The Notes tab offers to make one: "A context note for Claude". Put in it what Claude should always know: how to run the tests, conventions, what not to touch. Claude gets it at the start of every session. (Claude's key for the project sees only the project's notes folder, so put the note there.)

## On a phone

One pane at a time: Files, Git, Notes and Tabs along the bottom. Terminal tabs have a row of keys that a phone keyboard lacks: Esc, Tab, Ctrl, ^C, the arrows and Enter.

## Troubleshooting

- **"The terminal isn't set up on the server"**: follow [[Terminal in the app]].
- **"Locked"**: the unlock ran out or was locked. Enter the password again.
- **Terminals don't keep running**: install tmux (above).
- **Claude doesn't see the notes**: open the project's menu (**⋯**) and choose **Connect Claude to its notes again**. Then start a new Claude session; `/mcp` in Claude should list reconnotes.
