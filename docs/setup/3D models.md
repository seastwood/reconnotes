# 3D models

Describe something to make, such as "a phone stand, 80 mm wide, leaning back 15°", and it appears in your note as a 3D model. You can turn it round, change it by describing the change, and download it to 3D print or open in CAD.

## How it works

- **Your AI writes the model.** The AI agents set up for *Ask your notes* (Settings › AI agents), usually your own on your server, write a short script in **Sculta-Pipe**, the language of [Sculta](https://github.com/wrong-nebula/sculta).
- **Sculta builds it** into a solid model and a picture. If Sculta finds a problem, your AI is told what went wrong and tries again, up to three times.
- **It all stays in the note.** The model's script, its picture, the model file and every earlier version are stored in the note, so they sync to your devices and work offline.

Sculta installs itself on the server the first time you make a model. Nothing to set up.

## Make one

1. In a note, open **Aa** (the format panel) and choose **3D model**.
2. Describe it, with sizes, and send.

Sizes are in millimetres unless you say otherwise.

## Change it

- **Describe a change:** "make it 10 mm taller", "add a hole for an M4 screw in the middle", "round the edges more". The earlier version is kept.
- **Script:** edit the script by hand, then **Build this script**.
- **Versions:** every earlier version, to go back to.
- **3D:** turn it round with a finger or the mouse, pinch or scroll to zoom.
- **Files:** STL or 3MF for 3D printing, STEP for CAD programs, GLB or OBJ for 3D viewers.

## With Claude and other AI apps

AI apps connected to Reconnotes (*AI apps (MCP)*) with permission to write can make and change models too. They can:

- write the script themselves (`make_3d_model` with `script`; `get_3d_language` describes the language), or
- describe the model and let your AI on the server write it, which costs them nothing.

They get a picture of the result back, or Sculta's errors to fix. Claude in the [[Workspace]] can do this too.

## Keeping Sculta up to date

*Settings › Sync › Add-ons* shows Sculta's version and the newest one.

- **Update:** the new version is installed next to the one in use and tried before it's used. If it doesn't work, nothing changes. The version before is kept, so you can go back to it.
- **Update automatically:** once a day, tried the same way.
- **Safety:** Sculta is installed without running any install scripts, as the server's own unprivileged user. To use your own copy instead (a native build, say), set `RECON_SCULTA` to its command in `/etc/reconnotes.env`.

## If something goes wrong

- **"Couldn't install Sculta":** the server needs to reach npm (registry.npmjs.org). Try again from *Settings › Sync › Add-ons*.
- **It keeps failing to build:** say more about the shape, or edit the script. A bigger model of your own AI writes better scripts.
- **"This is taking much longer than it should":** the job may have stopped (a server restart, say). Ask again.
