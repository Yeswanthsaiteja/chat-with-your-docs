import { config } from "./config.js";
import { runMigrations } from "./db/migrate.js";
import { logger } from "./logger.js";

async function main() {
  const applied = await runMigrations({
    connectionString: config.MIGRATION_DATABASE_URL,
    appUserPassword: config.APP_DB_PASSWORD,
    log: (m) => logger.info(m),
  });
  logger.info({ applied: applied.length }, "migrations complete");
}

main().catch((err) => {
  logger.error({ err: { message: (err as Error).message } }, "migration failed");
  process.exit(1);
});
