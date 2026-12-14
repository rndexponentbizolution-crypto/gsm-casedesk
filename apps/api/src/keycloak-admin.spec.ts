import { KeycloakAdmin } from './keycloak-admin';

describe('KeycloakAdmin.resetAuthenticator', () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const originalFetch = global.fetch;
  const originalSecret = process.env.KEYCLOAK_ADMIN_CLIENT_SECRET;

  beforeEach(() => {
    calls.length = 0;
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'test';
    global.fetch = (url: string, init?: RequestInit) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/token'))
        return Promise.resolve(
          Response.json({ access_token: 't', expires_in: 60 }),
        );
      const method = init?.method ?? 'GET';
      calls.push({
        method,
        path: pathname.replace(/.*\/users/, '/users'),
        body: init?.body
          ? (JSON.parse(init.body as string) as unknown)
          : undefined,
      });
      if (pathname.endsWith('/credentials'))
        return Promise.resolve(
          Response.json([
            { id: 'p', type: 'password' },
            { id: 'o', type: 'otp' },
          ]),
        );
      if (method === 'GET')
        return Promise.resolve(
          Response.json({
            id: 'u',
            email: 'a@b.test',
            requiredActions: ['UPDATE_PASSWORD'],
          }),
        );
      return Promise.resolve(new Response(null, { status: 204 }));
    };
  });

  afterAll(() => {
    global.fetch = originalFetch;
    if (originalSecret === undefined)
      delete process.env.KEYCLOAK_ADMIN_CLIENT_SECRET;
    else process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = originalSecret;
  });

  it('requires a new authenticator before removing the old one, and keeps the password', async () => {
    await new KeycloakAdmin().resetAuthenticator('u');
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([
      {
        method: 'PUT',
        path: '/users/u',
        body: {
          id: 'u',
          email: 'a@b.test',
          requiredActions: ['UPDATE_PASSWORD', 'CONFIGURE_TOTP'],
        },
      },
      { method: 'DELETE', path: '/users/u/credentials/o', body: undefined },
    ]);
  });
});
