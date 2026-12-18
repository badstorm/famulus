// Restarting the agent after a config change: the process starts itself again with the same command and exits.
// In the container the entrypoint's process is replaced the same way (or the restart policy starts it again).
import { spawn } from 'child_process';
import { logger } from '../utils/logger';

export function scheduleRestart(delayMs = 500): void {
  setTimeout(() => {
    logger.info('Restarting to apply the new configuration...');
    try {
      spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit', detached: true }).unref();
      process.exit(0);
    } catch (err) {
      logger.error(`Restart failed: ${err}`);
      process.exit(1);
    }
  }, delayMs);
}
