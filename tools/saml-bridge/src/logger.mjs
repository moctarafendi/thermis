// Structured JSON logging to stdout, the same shape as the other Thermis services (Alloy -> Loki).
//   LOG_ENABLED=false turns logging off; LOG_LEVEL=error|warn|info|debug|trace (default info).
export const LEVELS = Object.freeze({ trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 });

export function createLog({ enabled = true, level = "info", service = "saml-bridge", write = (line) => console.log(line) } = {}) {
  if (!enabled) return () => {};
  const min = LEVELS[level] ?? LEVELS.info;
  return (entry) => {
    const lvl = entry.level ?? "info";
    if ((LEVELS[lvl] ?? LEVELS.info) < min) return;
    write(JSON.stringify({ time: new Date().toISOString(), service, ...entry, level: lvl }));
  };
}

export const logOptionsFromEnv = (env = process.env) => ({
  enabled: !/^(false|0|off|no)$/i.test(String(env.LOG_ENABLED ?? "true")),
  level: Object.hasOwn(LEVELS, String(env.LOG_LEVEL ?? "").toLowerCase()) ? String(env.LOG_LEVEL).toLowerCase() : "info",
});
