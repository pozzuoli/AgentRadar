/** Message for a server that could not listen on its port. */
export function listenErrorMessage(err: NodeJS.ErrnoException, port: number): string {
  if (err.code !== 'EADDRINUSE') return `Could not start the server on port ${port}: ${err.message}`
  return `Port ${port} is already in use (another AgentRadar, or another program). ` +
    'Stop it, or start with --port <number>.'
}
