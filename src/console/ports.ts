export type ConsolePortKind = 'api' | 'page';

const VARIABLE: Record<ConsolePortKind, string> = {
  api: 'CONSOLE_API_PORT',
  page: 'CONSOLE_PAGE_PORT',
};

// Both servers bind a fixed port, and the raw EADDRINUSE a newcomer sees names
// neither the variable nor the reason. Say which one to move.
export const portInUseMessage = (kind: ConsolePortKind, port: number): string =>
  `Port ${port} is already in use (is another "npm run ui" running?). ` +
  `Set ${VARIABLE[kind]} to a free port and start again.`;
