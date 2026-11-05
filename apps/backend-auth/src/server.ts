import { pino } from "pino";
import { createAuthApp } from "./app.js";
import { loadEnv } from "./env.js";
import { hydraAdmin } from "./hydra.js";
import { InternalApi } from "./internal-api.js";

const env = loadEnv();
const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: "thermis-auth" },
  ...(env.NODE_ENV === "development" ? { transport: { target: "pino-pretty", options: { singleLine: true } } } : {}),
});
const app = createAuthApp({ env, logger, hydra: hydraAdmin(env.HYDRA_ADMIN_URL), api: new InternalApi(env.INTERNAL_API_URL, env.INTERNAL_SERVICE_TOKEN) });
const server = app.listen(env.PORT, env.HOST, () => logger.info({ port: env.PORT }, "login & consent app listening"));
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
