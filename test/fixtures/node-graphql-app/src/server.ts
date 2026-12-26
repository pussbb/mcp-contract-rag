import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db/index.js';

const config = loadConfig();
const { db, pool } = createDb(config.DATABASE_URL);
const app = await buildApp(config, db);

if (config.NODE_ENV === 'development') {
  const { remindOverdue } = await import('./jobs/overdue.js');
  const { MemoryMailer } = await import('./mail/mailer.js');
  app.log.info({ sent: await remindOverdue(db, new MemoryMailer()) }, 'overdue reminders');
}

process.once('SIGTERM', () => void app.close().then(() => pool.end()));
await app.listen({ host: config.HOST, port: config.PORT });
