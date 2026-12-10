/** Open the terminal on the server from anywhere (Settings, the command list): App.tsx listens. */
export const openTerminal = () => window.dispatchEvent(new Event('reconnotes:terminal'))

/** Open the workspace (projects: code, terminals and notes) from anywhere: App.tsx listens. */
export const openWorkspace = () => window.dispatchEvent(new Event('reconnotes:workspace'))
