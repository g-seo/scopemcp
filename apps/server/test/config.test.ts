import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('binds to loopback by default', () => {
    expect(loadConfig({})).toMatchObject({ host: '127.0.0.1', port: 3000 });
  });

  it.each(['abc', '-1', '70000', '30.5'])('rejects PORT=%s', (PORT) => {
    expect(() => loadConfig({ PORT })).toThrow(/PORT/);
  });
});
