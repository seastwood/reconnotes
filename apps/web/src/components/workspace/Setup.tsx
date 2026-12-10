import { useState } from 'react'
import { Check, Circle, Copy, EyeOff, RotateCw, X } from 'lucide-react'
import { useWorkspace } from '../../lib/workspace'
import { hideWorkspace } from '../../lib/terminal'

/**
 * What the workspace needs, ticked off: the server's answer to
 * GET /api/workspace/check (workspaceCheck.ts), with the command for
 * each missing piece and the guide that explains it.
 */

export interface WorkspaceCheck {
  docker: boolean
  enabled: boolean
  ready: boolean
  user: string | null
  secure: boolean
  sshError: string | null
  tools: { tmux: boolean; git: boolean; claude: boolean; gh: boolean; ghSignedIn: boolean } | null
}

/** Can the workspace open at all (the rest is nice to have)? */
export const usable = (c: WorkspaceCheck) => !c.docker && c.enabled && c.ready && c.secure && !c.sshError

interface Item {
  done: boolean
  title: string
  why?: string
  /** run this (on the server, or in a terminal tab) */
  command?: string
  /** a guide in the Reconnotes Setup notes */
  guide?: string
  optional?: boolean
}

export function items(c: WorkspaceCheck): Item[] {
  const user = c.user ?? '<your user>'
  if (c.docker)
    return [
      {
        done: false,
        title: 'Reconnotes runs in Docker: the workspace needs the plain Linux install',
        why: 'The terminal and the workspace log in to the machine itself over SSH, which a container can’t do. Your notes can move over: see “Install the server”, option A.',
        guide: 'Install the server',
      },
    ]
  const t = c.tools
  return [
    {
      done: c.enabled && c.ready,
      title: 'The terminal is set up on the server',
      why: 'The workspace works through it: it logs in as a user of yours, with its own password. This command does the rest too: it makes the user, installs the SSH server and the tools below, and restarts Reconnotes, asking first.',
      command: `sudo reconnotes-server terminal-setup ${c.user ?? 'yourname'}`,
      guide: 'Terminal in the app',
    },
    {
      done: c.secure,
      title: 'This device connects over HTTPS',
      why: 'The terminal opens only over HTTPS. Make a certificate on the server, then change the address in Settings › Sync to https://…:8443.',
      command: 'sudo reconnotes-server https-setup',
      guide: 'HTTPS with a private certificate',
    },
    ...(c.ready
      ? [
          {
            done: !c.sshError && !!t,
            title: `The server can log in as ${user}`,
            why: c.sshError ? `It couldn’t: ${c.sshError}. Is the SSH server running?` : undefined,
            command: 'sudo systemctl enable --now ssh',
            guide: 'Terminal in the app',
          },
          {
            done: !!t?.tmux,
            title: 'tmux, so terminal tabs keep running',
            why: 'Without it, a terminal tab ends when the app closes.',
            command: 'sudo apt install -y tmux',
            optional: true,
          },
          { done: !!t?.git, title: 'git', command: 'sudo apt install -y git', optional: true },
          {
            done: !!t?.claude,
            title: `Claude Code, for ${user}`,
            why: 'Run in a terminal tab, then start claude once to sign in. Afterwards, “Connect Claude to its notes again” in a project’s menu.',
            command: 'curl -fsSL https://claude.ai/install.sh | bash',
            optional: true,
          },
          {
            done: !!t?.gh && t.ghSignedIn,
            title: 'GitHub’s gh, signed in',
            why: 'To clone private repositories by name and see pull requests.',
            command: t?.gh ? 'gh auth login' : 'sudo apt install -y gh && gh auth login',
            optional: true,
          },
        ]
      : []),
  ]
}

export function Setup({ check, onRecheck, onOpenGuide, onClose, compact }: { check: WorkspaceCheck; onRecheck: () => void; onOpenGuide: (title: string) => void; onClose?: () => void; compact?: boolean }) {
  const ws = useWorkspace()
  const [copied, setCopied] = useState<string | null>(null)
  const list = items(check).filter((i) => !compact || !i.done)
  const guideExists = (title: string) => ws.notes.some((n) => !n.trashedAt && n.title === title)
  if (compact && !list.length) return null
  return (
    <div className={`ws-setup${compact ? ' compact' : ''}`}>
      {!compact && (
        <>
          <h3>Set up the workspace</h3>
          <p className="hint">
            Your projects’ code, terminals that keep running, git and notes in one place, with Claude connected to your notes. It needs a few things on your server first. Do the steps
            in order, then check again.
          </p>
        </>
      )}
      {compact && <p className="hint">Nice to have, on the server:</p>}
      <ol>
        {list.map((i) => (
          <li key={i.title} className={i.done ? 'done' : undefined}>
            <span className="ws-setup-mark">{i.done ? <Check size={16} /> : <Circle size={16} />}</span>
            <div>
              <strong>{i.title}</strong>
              {i.optional && !i.done && <small> (optional)</small>}
              {!i.done && i.why && <p>{i.why}</p>}
              {!i.done && i.command && (
                <div className="ws-setup-cmd">
                  <code>{i.command}</code>
                  <button
                    className="icon"
                    onClick={() => void navigator.clipboard.writeText(i.command!).then(() => (setCopied(i.command!), setTimeout(() => setCopied(null), 1500)))}
                    aria-label="Copy the command"
                    title="Copy"
                  >
                    {copied === i.command ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                </div>
              )}
              {!i.done && i.guide && guideExists(i.guide) && (
                <button className="text ws-setup-guide" onClick={() => onOpenGuide(i.guide!)}>
                  Open the guide “{i.guide}”
                </button>
              )}
            </div>
          </li>
        ))}
      </ol>
      <div className="row">
        <button onClick={onRecheck}>
          <RotateCw size={14} /> Check again
        </button>
        {!compact && guideExists('Workspace') && (
          <button className="text" onClick={() => onOpenGuide('Workspace')}>
            The workspace guide
          </button>
        )}
        {!compact && !usable(check) && (
          <button className="text" onClick={() => (hideWorkspace(true), onClose?.())} title="Settings › Sync › Terminal shows it again">
            <EyeOff size={14} /> Hide Workspace from the sidebar
          </button>
        )}
        {compact && onClose && (
          <button className="text" onClick={onClose}>
            <X size={14} /> Not now
          </button>
        )}
      </div>
    </div>
  )
}
