import pino from 'pino';

const isPretty = process.env.LOG_PRETTY === 'true';

// `SYS:` renders the computer's local time. Without it pino-pretty prints UTC
// with no zone marker, so a log read next to the wall clock (or the local page,
// which shows JSON log times in local time) is off by the UTC offset.
// The format must stay `HH:MM:ss.l`: the page's parseLogLine reads that shape.
export const PRETTY_OPTIONS = {
  colorize: true,
  translateTime: 'SYS:HH:MM:ss.l',
  ignore: 'pid,hostname',
  singleLine: true,
};

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  ...(isPretty && {
    transport: {
      target: 'pino-pretty',
      options: PRETTY_OPTIONS,
    },
  }),
});

export const logInfo = (message: string): void => logger.info(message);
export const logWarn = (message: string): void => logger.warn(message);
export const logError = (message: string): void => logger.error(message);
export const logDebug = (message: string): void => logger.debug(message);