import { pino } from "pino";
import { installCrashHandlers, logSettings, pinoOptions } from "@thermis/server-kit";
import { createAuthApp } from "./app.js";
import { loadEnv } from "./env.js";
import { hydraAdmin } from "./infrastructure/hydra-admin.js";
import { InternalApi } from "./infrastructure/internal-api.js";

const env = loadEnv();
// Shared convention (packages/server-kit/src/logging.ts): LOG_ENABLED, LOG_LEVEL, LOG_FORMAT.
const logger = pino(pinoOptions("thermis-auth", logSettings(process.env, env.NODE_ENV === "development")));
installCrashHandlers(logger);
const app = createAuthApp({ env, logger, hydra: hydraAdmin(env.HYDRA_ADMIN_URL), api: new InternalApi(env.INTERNAL_API_URL, env.INTERNAL_SERVICE_TOKEN) });
const server = app.listen(env.PORT, env.HOST, () => logger.info({ port: env.PORT }, "login & consent app listening"));
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
