import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  AgyCliRunner,
  type AgySpawnFn,
  type GitStatusFn,
} from "../src/agy/cli-runner.js";
import {
  assertAllowlistConfigured,
  loadBotConfig,
  loadProjectsRegistry,
  type BotConfig,
  type ProjectsRegistry,
} from "../src/config.js";
import { BotStore } from "../src/db.js";
import {
  startDualEventDaemon,
  type DaemonSpawnFn,
  type DualDaemonHandle,
} from "../src/feishu/dual-daemon.js";
import { FeishuTransport, type CliExecFn } from "../src/feishu/transport.js";
import type { Phase2ExecutorPort } from "../src/orchestrator/phase2-port.js";
import { SessionService } from "../src/orchestrator/session-service.js";

export interface BootstrapBotOptions {
  env?: NodeJS.ProcessEnv;
  daemonSpawnFn?: DaemonSpawnFn;
  larkExecFn?: CliExecFn;
  agySpawnFn?: AgySpawnFn;
  gitStatusFn?: GitStatusFn;
  phase2Port?: Phase2ExecutorPort;
  checkLocalPaths?: boolean;
  onError?: (err: unknown) => void;
}

export interface RunningBot {
  config: BotConfig;
  registry: ProjectsRegistry;
  store: BotStore;
  service: SessionService;
  daemon: DualDaemonHandle;
  shutdown: () => Promise<void>;
}

export async function bootstrapBot(
  opts: BootstrapBotOptions = {},
): Promise<RunningBot> {
  const config = loadBotConfig(opts.env ?? process.env);
  assertAllowlistConfigured(config);

  const registry = loadProjectsRegistry(config.projectsConfigPath, {
    checkLocalPaths: opts.checkLocalPaths ?? true,
  });

  const store = new BotStore(config.sqlitePath);
  const transport = new FeishuTransport({
    larkBin: config.larkBin,
    execFn: opts.larkExecFn,
  });
  const agyRunner = new AgyCliRunner({
    agyBin: config.agyBin,
    spawnFn: opts.agySpawnFn,
    gitStatusFn: opts.gitStatusFn,
  });
  const service = new SessionService({
    config,
    registry,
    store,
    transport,
    agyRunner,
    phase2Port: opts.phase2Port,
  });

  const onError =
    opts.onError ??
    ((err) => {
      console.error("[feishu-agy-bot] error:", err);
    });

  const daemon = startDualEventDaemon({
    store,
    larkBin: config.larkBin,
    spawnFn: opts.daemonSpawnFn,
    onMessage: (msg) => service.handleMessage(msg),
    onCardAction: (action) => service.handleCardAction(action),
    onError,
  });

  let closed = false;
  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await daemon.stop();
    await service.drain();
    store.close();
  };

  return { config, registry, store, service, daemon, shutdown };
}

const isCliEntry =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isCliEntry) {
  bootstrapBot()
    .then(async ({ config, registry, daemon, shutdown }) => {
      const handleSignal = (signal: NodeJS.Signals) => {
        console.log(`[feishu-agy-bot] received ${signal}, shutting down gracefully...`);
        shutdown()
          .then(() => process.exit(0))
          .catch((err) => {
            console.error("[feishu-agy-bot] shutdown error:", err);
            process.exit(1);
          });
      };

      process.once("SIGINT", handleSignal);
      process.once("SIGTERM", handleSignal);

      await daemon.ready;
      console.log(
        `[feishu-agy-bot] ready (projects=${Object.keys(registry.projects).length}, chats=${config.allowedChatIds.length}, users=${config.allowedUserIds.length}, sqlite=${config.sqlitePath})`,
      );
    })
    .catch((err) => {
      console.error(
        "[feishu-agy-bot] startup failed:",
        err instanceof Error ? err.message : err,
      );
      process.exit(1);
    });
}
