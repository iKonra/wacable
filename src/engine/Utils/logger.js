import { createLogger } from '../../util/logger.js';
/** Engine default logger: JSON lines on stderr, level from WACABLE_LOG_LEVEL (default 'warn'). */
export default createLogger({ level: (typeof process !== 'undefined' && process.env && process.env.WACABLE_LOG_LEVEL) || 'warn' });
