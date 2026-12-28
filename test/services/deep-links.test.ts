import { resolveIncomingPath } from '../../src/config/deep-links';

describe('resolveIncomingPath', () => {
  it.each(['dfxwallet://buy', '/(auth)/send?to=attacker', '', 'not a valid URL'])(
    'starts at the root when the app is launched with %j',
    (path) => {
      expect(resolveIncomingPath(path, true)).toBe('/');
    },
  );

  // Expo Router skips an empty path, so only the in-app handler acts on the URL.
  it.each(['dfxwallet://buy', '/(auth)/send?to=attacker', '', 'not a valid URL'])(
    'leaves the router where it is when the running app receives %j',
    (path) => {
      expect(resolveIncomingPath(path, false)).toBe('');
    },
  );
});
