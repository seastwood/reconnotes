# Terminal in the app

A shell on your server, inside Reconnotes: run `claude`, update the server with `sudo reconnotes-update`, or anything else, from any of your devices. A terminal is the whole machine, so it's guarded more than anything else in Reconnotes:

- **Off unless you switch it on on the server.** Nothing in the app can switch it on.
- **A password of its own**, asked every time it opens, on top of the device's key. Five wrong passwords lock it for 15 minutes.
- **Only over HTTPS**, so the password and what you type never cross the network in the clear.
- **It runs as a user you choose, never as root** (you can still use `sudo`). Reconnotes logs in to the server itself over SSH, with a key that works only from the server itself, and it checks the server's host key. The shell is a real login, while the Reconnotes service stays locked down.
- **Every session is listed** (device, address, when and how long), and **your devices get a notification** each time one opens.

## Switch it on

Do this on the server, as root (or put `sudo` in front of each command). Your app must reach the server over `https://` ([[HTTPS with a private certificate]] or [[HTTPS with your own domain]]), because the terminal won't open over http.

**1. Update Reconnotes**, so the server has the terminal:

```bash
reconnotes-update
```

It should end with "Running again on port 8787". If `reconnotes-update` isn't a command yet, run `cd /opt/reconnotes && git pull && bash scripts/update.sh` once.

**2. Make a user for yourself**, if you only have root. The terminal never runs as root:

```bash
adduser seth
usermod -aG sudo seth
```

Use any name instead of `seth`. `adduser` asks for that user's login password, then for a full name, room number and phone numbers. Those are leftovers from shared university computers that nothing uses, so press Enter to skip them. `usermod -aG sudo` lets the user run admin commands with `sudo` in the terminal.

**3. Install the SSH server**, which the terminal logs in through:

```bash
apt update
apt install -y openssh-server
systemctl enable --now ssh
```

**4. Set up the terminal:**

```bash
reconnotes-server terminal-setup seth
systemctl restart reconnotes
```

It asks for the terminal's password twice, at least 10 characters. This password is the terminal's own, separate from the user's login password. Then it:

- makes a key for the server and adds it to the user's `~/.ssh/authorized_keys`, limited to logins from the server itself
- records the server's host key, so the terminal can't be pointed at another machine
- sets `RECON_TERMINAL=true` and `RECON_TERMINAL_USER` in `/etc/reconnotes.env`
- tries logging in

It should end with **"✓ Logged in as seth over SSH: it works."**

**5. Run Claude in it (optional).** Open the terminal (below), then install Claude Code once for your user:

```bash
curl -fsSL https://claude.ai/install.sh | bash
claude
```

The first time, `claude` asks you to sign in.

## If something goes wrong

- **`apt` says 404 Not Found:** the server's package list is out of date. Run `apt update`, then the install again.
- **`terminal-setup` says "RECON_TOKEN must be set":** the server is still running an older build that doesn't know `terminal-setup`. Run `reconnotes-update`, then try again.
- **`reconnotes-server: command not found`:** run `reconnotes-update` once, which adds it. Or use `cd /opt/reconnotes/apps/server && node dist/index.js terminal-setup seth`.
- **"✗ Couldn't log in as seth over SSH":** check that SSH is running (`systemctl status ssh`) and allows keys (`PubkeyAuthentication yes` in `/etc/ssh/sshd_config`), then run the setup again.
- **The app says it opens only over HTTPS:** change the server address in *Settings › Sync* to `https://…`.
- **No Terminal section in Settings:** reload the app, or close and reopen it on iPhone and iPad. On iPhone and iPad it needs a version of the app built after the terminal was added.

## Use it

*Settings › Sync › Terminal › Open the terminal*, or **Terminal on the server** in the command list (⌘K). Enter the password. On a phone or iPad, a row under the terminal gives you the keys a touch keyboard lacks: Esc, Tab, Ctrl (then a letter), ^C and the arrows. Closing the terminal ends the session. Start long jobs in `tmux` or `screen` if you want them to keep running.

## Change it or switch it off

- **A new password or another user:** run the setup again.
- **Off:** set `RECON_TERMINAL=false` in `/etc/reconnotes.env` and restart the server. To also remove the key, delete the line ending in `reconnotes-terminal` from the user's `~/.ssh/authorized_keys`.

Next: [[Workspace]] puts your projects' code, terminals that keep running and notes on one screen, with Claude connected to your notes.
