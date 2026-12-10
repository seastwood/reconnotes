# Terminal in the app

A shell on your server, inside Reconnotes: run `claude`, update the server with `sudo reconnotes-update`, or anything else, from any of your devices. A terminal is the whole machine, so it's guarded more than anything else in Reconnotes:

- **Off unless you switch it on on the server.** Nothing in the app can switch it on.
- **A password of its own**, asked every time it opens, on top of the device's key. Five wrong passwords lock it for 15 minutes.
- **Only over HTTPS**, so the password and what you type never cross the network in the clear.
- **It runs as a user you choose, never as root** (you can still use `sudo`). Reconnotes logs in to the server itself over SSH, with a key that works only from the server itself, and it checks the server's host key. The shell is a real login, while the Reconnotes service stays locked down.
- **Every session is listed** (device, address, when and how long), and **your devices get a notification** each time one opens.

## Switch it on

You need the SSH server on the machine (`sudo apt install openssh-server`, if `ssh` isn't there yet) and HTTPS for Reconnotes ([[HTTPS with a private certificate]] or [[HTTPS with your own domain]]).

```bash
sudo reconnotes-server terminal-setup <your user>
sudo systemctl restart reconnotes
```

Replace `<your user>` with your own login on the server, such as the one you SSH in with. The setup does the following:

- asks for the terminal's password, twice
- makes a key for the server and adds it to that user's `~/.ssh/authorized_keys`, limited to logins from the server itself
- records the server's host key, so the terminal can't be pointed at another machine
- sets `RECON_TERMINAL=true` and `RECON_TERMINAL_USER` in `/etc/reconnotes.env`
- tries logging in, so you know at once whether it works

`sudo reconnotes-update` sets up the `reconnotes-server` command. Without it, use `cd /opt/reconnotes/apps/server && sudo node dist/index.js terminal-setup <your user>`.

## Use it

*Settings › Sync › Terminal › Open the terminal*, or **Terminal on the server** in the command list (⌘K). Enter the password. On a phone or iPad, a row under the terminal gives you the keys a touch keyboard lacks: Esc, Tab, Ctrl (then a letter), ^C and the arrows. Closing the terminal ends the session. Start long jobs in `tmux` or `screen` if you want them to keep running.

## Change it or switch it off

- **A new password or another user:** run the setup again.
- **Off:** set `RECON_TERMINAL=false` in `/etc/reconnotes.env` and restart the server. To also remove the key, delete the line ending in `reconnotes-terminal` from the user's `~/.ssh/authorized_keys`.
