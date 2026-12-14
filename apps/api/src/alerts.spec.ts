import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { lastDigits, sendAlert } from './alerts';

describe('alerts', () => {
  let server: Server;
  let status = 200;
  const bodies: string[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        bodies.push(body);
        res.writeHead(status).end();
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    process.env.ALERT_WEBHOOK_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  });
  afterAll(async () => {
    delete process.env.ALERT_WEBHOOK_URL;
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  it('posts the text and reports failures without throwing', async () => {
    expect(await sendAlert('hello')).toBe(true);
    expect(JSON.parse(bodies[0])).toEqual({ text: 'hello' });
    status = 500;
    expect(await sendAlert('again')).toBe(false);
  });

  it('does nothing when no webhook is set', async () => {
    const url = process.env.ALERT_WEBHOOK_URL;
    delete process.env.ALERT_WEBHOOK_URL;
    expect(await sendAlert('x')).toBe(false);
    process.env.ALERT_WEBHOOK_URL = url;
  });

  it('hides most of a phone number', () => {
    expect(lastDigits('+260971234567')).toBe('…4567');
  });
});
