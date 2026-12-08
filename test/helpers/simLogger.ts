// Captures the kit's log lines instead of printing them, so tests can count
// outcome lines (one terminal outcome per submit).
const lines: string[] = [];

export const logLines = (): string[] => lines;

const push = (message: string): void => {
  lines.push(message);
};

export const loggerMock = {
  logInfo: push,
  logWarn: push,
  logError: push,
  logDebug: push,
};
