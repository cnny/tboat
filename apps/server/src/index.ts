import { buildServer } from './app.js';

async function main() {
  const { app, ctx } = await buildServer();

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down TBoat control plane...');
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await app.listen({
    host: ctx.config.host,
    port: ctx.config.port,
  });

  app.log.info(
    `TBoat Zero-LLM Control Plane listening on http://${ctx.config.host}:${ctx.config.port} (pubsub=${ctx.pubsub.mode})`,
  );
}

main().catch((err) => {
  console.error('Failed to start TBoat Server:', err);
  process.exit(1);
});
