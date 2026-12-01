import pino from 'pino';

const isPretty = process.env.LOG_PRETTY === 'true';

// pino-pretty writes ANSI codes whenever colorize is on, including into a pipe,
// a redirected file and data/bot.<profile>.log, so only colour a terminal.
// NO_COLOR (https://no-color.org) and FORCE_COLOR override that either way.
export const useColor = (env: NodeJS.ProcessEnv, isTTY: boolean): boolean => {
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== '0') return true;
  return isTTY;
};

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  ...(isPretty && {
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: useColor(process.env, Boolean(process.stdout.isTTY)),
        translateTime: 'HH:MM:ss.l',
        ignore: 'pid,hostname',
        singleLine: true,
      },
    },
  }),
});

export const logInfo = (message: string): void => logger.info(message);
export const logWarn = (message: string): void => logger.warn(message);
export const logError = (message: string): void => logger.error(message);
export const logDebug = (message: string): void => logger.debug(message);