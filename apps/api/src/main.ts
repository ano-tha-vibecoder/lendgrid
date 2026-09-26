import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Logger } from '@nestjs/common';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { openDatabase } from './common/database.js';

// Local dev reads the repo-root .env; deployed environments inject real variables.
for (const candidate of ['.env', '../../.env']) {
  const path = resolve(process.cwd(), candidate);
  if (existsSync(path)) {
    process.loadEnvFile(path);
    break;
  }
}

const config = loadConfig();
const database = await openDatabase(config);
const app = await createApp(config, database);
app.getHttpAdapter().getInstance().on('close', () => void database.close());
await app.listen(config.PORT);
new Logger('Bootstrap').log(`LendGrid API listening on http://localhost:${config.PORT}/v1`);
