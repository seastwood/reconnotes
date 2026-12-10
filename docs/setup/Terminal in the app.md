# Terminal in the app

A shell on your server, inside Reconnotes: run `claude`, update the server with `sudo reconnotes-update`, or anything else, from any of your devices. A terminal is the whole machine, so it's guarded more than anything else in Reconnotes:

- **Off unless you switch it on on the server.** Nothing in the app can switch it on.
- **A password of its own**, asked every time it opens, on top of the device's key. Five wrong passwords lock it for 15 minutes.
- **Only over HTTPS**, so the password and what you type never cross the network in the clear.
- **It runs as a user you choose, never as root** (you can still use `sudo`). Reconnotes logs in to the server itself over SSH, with a key that works only from the server itself, and it checks the server's host key. The shell is a real login, while the Reconnotes service stays locked down.
- **Every session is listed** (device, address, when and how long), and **your devices get a notification** each time one opens.

## Switch it on

You need:

- **The plain Linux install** ([[Install the server]], option A). The terminal logs in to the machine itself over SSH, which a Docker container can't do, so a Docker install has no terminal or workspace.
- **HTTPS**: the app must reach the server over `https://` ([[HTTPS with a private certificate]] or [[HTTPS with your own domain]]). The terminal won't open over http.

Then run two commands on the server. Pick a name for your user instead of `seth`; it must not be root:

```bash
sudo reconnotes-update
sudo reconnotes-server terminal-setup seth
```

The first updates Reconnotes so it has the terminal. The second does the setup. It asks before each step, and pressing Enter means yes:

1. **Makes the user**, if there isn't one, and lets it use `sudo`. `adduser` asks for the user's own login password, then for a full name, room number and phone numbers. Those are leftovers from shared university computers, so press Enter to skip them.
2. **Installs the SSH server** if it's missing, and starts it.
3. **Asks for the terminal's password**, twice, at least 10 characters. It's separate from the user's login password.
4. **Sets up the login.** It makes a key for the server and adds it to the user's `~/.ssh/authorized_keys`, usable only from the server itself. It records the server's host key, so the terminal can't be pointed at another machine. It switches the terminal on in `/etc/reconnotes.env`, then tries logging in. That should print **"✓ Logged in as seth over SSH: it works."**
5. **Installs what the [[Workspace]] uses**: tmux, git and GitHub's `gh`, plus Claude Code for your user.
6. **Restarts Reconnotes** so the terminal is switched on, then prints the address to connect to.

Then open the app over HTTPS. Choose **Workspace** in the sidebar, or *Settings › Sync › Terminal*. If anything is still missing, the workspace shows a checklist with the command for each item.

The first time you run `claude` in a terminal, it asks you to sign in.

For scripts: `RECON_SETUP_YES=1` answers yes to every question, and `RECON_TERMINAL_PASSWORD` gives the password.

## If something goes wrong

- **`apt` says 404 Not Found:** the server's package list is out of date. Run `apt update`, then the install again.
- **`terminal-setup` says it runs in Docker:** see above. The terminal needs the plain Linux install.
- **`terminal-setup` says "RECON_TOKEN must be set":** the server is still running an older build that doesn't know `terminal-setup`. Run `reconnotes-update`, then try again.
- **`reconnotes-server: command not found`:** run `reconnotes-update` once, which adds it. Or use `cd /opt/reconnotes/apps/server && node dist/index.js terminal-setup seth`.
- **"✗ Couldn't log in as seth over SSH":** check that SSH is running (`systemctl status ssh`) and allows keys (`PubkeyAuthentication yes` in `/etc/ssh/sshd_config`), then run the setup again.
- **The app says it opens only over HTTPS:** change the server address in *Settings › Sync* to `https://…`.
- **No Terminal section in Settings:** reload the app, or close and reopen it on iPhone and iPad. On iPhone and iPad it needs a version of the app built after the terminal was added.

## Use it

*Settings › Sync › Terminal › Open the terminal*, or **Terminal on the server** in the command list (⌘K). Enter the password. On a phone or iPad, a row under the terminal gives you the keys a touch keyboard lacks: Esc, Tab, Ctrl (then a letter), ^C and the arrows. Closing the terminal ends the session. Start long jobs in `tmux` or `screen` if you want them to keep running, or use the [[Workspace]]: its terminal tabs keep running on their own.

## Change it or switch it off

- **A new password or another user:** run the setup again.
- **Off:** set `RECON_TERMINAL=false` in `/etc/reconnotes.env` and restart the server. To also remove the key, delete the line ending in `reconnotes-terminal` from the user's `~/.ssh/authorized_keys`.

Next: [[Workspace]] puts your projects' code, terminals that keep running and notes on one screen, with Claude connected to your notes.
