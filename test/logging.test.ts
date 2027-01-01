import { inspect } from 'util';
import { Saturday } from '../src';

const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

const client = () => new Saturday({ apiKey: 'sk_test_SECRET', bearerToken: 'eyJ.SECRET.token', maxRetries: 0 });

it.each([
  ['the client', (c: Saturday) => c],
  ['a resource', (c: Saturday) => c.nutrition],
])('printing %s shows neither the API key nor the bearer token', (_name, pick) => {
  const printed = inspect(pick(client()), { depth: Infinity });
  expect(printed).not.toContain('SECRET');
  expect(printed).toContain('https://test-api.saturday.fit');
});

it('console.log(client) writes no credential', () => {
  const write = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  new (jest.requireActual('console').Console)(process.stdout).log(client());
  const printed = write.mock.calls.map(call => String(call[0])).join('');
  write.mockRestore();
  expect(printed).toContain('Saturday');
  expect(printed).not.toContain('SECRET');
});

it('still sends the credential', async () => {
  const mock = jest.fn().mockImplementation(async () => Response.json({ status: 'ok' }));
  global.fetch = mock;
  await client().meta.health();
  await new Saturday({ apiKey: 'sk_test_SECRET', maxRetries: 0 }).meta.health();
  expect(mock.mock.calls.map(call => call[1].headers.Authorization)).toEqual(['Bearer eyJ.SECRET.token', 'Bearer sk_test_SECRET']);
});
