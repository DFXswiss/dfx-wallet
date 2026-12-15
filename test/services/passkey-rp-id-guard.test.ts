/**
 * Guard for the passkey relying-party ID.
 *
 * The wallet seed is derived from the passkey's PRF output with public
 * constants, so every web origin that may request the passkey can derive the
 * seed. WebAuthn lets the RP ID's host and every host below it use the
 * credential; the apex `dfx.swiss` would hand that power to every DFX
 * subdomain, including third-party run ones. The RP ID is therefore pinned to
 * the dedicated host `passkey.wallet.dfx.swiss` (docs/passkey-architecture.md).
 *
 * Reads the real constant from the passkey service and the real `app.json`,
 * so a change in either place that breaks the pairing fails here.
 */
import appConfig from '../../app.json';
import { RP_ID } from '../../src/features/passkey/services/passkey-service';

jest.mock('react-native', () => ({ Platform: { OS: 'ios', Version: '18' } }));
jest.mock('react-native-passkey', () => ({
  Passkey: { isSupported: jest.fn(), create: jest.fn(), get: jest.fn() },
}));

const EXPECTED_RP_ID = 'passkey.wallet.dfx.swiss';

function webcredentialDomains(): string[] {
  const entries: string[] = appConfig.expo.ios.associatedDomains ?? [];
  return entries
    .filter((entry) => entry.startsWith('webcredentials:'))
    .map((entry) => entry.slice('webcredentials:'.length).split('?')[0] ?? '');
}

describe('passkey relying-party ID guard', () => {
  it('is exactly the dedicated host passkey.wallet.dfx.swiss', () => {
    expect(RP_ID).toBe(EXPECTED_RP_ID);
  });

  it('is never the apex dfx.swiss', () => {
    expect(RP_ID).not.toBe('dfx.swiss');
  });

  it('declares exactly one webcredentials associated domain in app.json', () => {
    expect(webcredentialDomains()).toHaveLength(1);
  });

  it('pairs the app.json webcredentials domain with the RP ID', () => {
    expect(webcredentialDomains()).toEqual([RP_ID]);
  });
});
