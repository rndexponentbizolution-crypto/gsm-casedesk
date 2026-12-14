// Delivers WhatsApp messages from a field agent, as the webhook worker would:
//   node e2e/inbound.cjs +260970000001 "Hi" "PIN reset"
process.env.WORKERS_ENABLED = 'false';
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../apps/api/dist/app.module');
const { AppService } = require('../apps/api/dist/app.service');

(async () => {
  const [phone, ...texts] = process.argv.slice(2);
  const context = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  for (const text of texts) await context.get(AppService).handleInbound({ phone, text }, true);
  await context.close();
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
