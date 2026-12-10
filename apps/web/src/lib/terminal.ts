/** Open the terminal on the server from anywhere (Settings, the command list): App.tsx listens. */
export const openTerminal = () => window.dispatchEvent(new Event('reconnotes:terminal'))
