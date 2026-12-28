// `src/services/pin.ts` now calls the native argon2 from
// react-native-quick-crypto, which isn't available under the unit Jest
// project (`react-native-nitro-modules` is mapped to an empty stub here).
// Replace it with the same fast, deterministic fake develop previously used
// for `@noble/hashes/argon2` (XOR over `${password}:${salt}`), reshaped for
// the native callback API — running the real Argon2id (m=32768, t=3) for
// every setPin/verifyPin call in this suite pushed it well past Jest's
// default 5s test timeout. This file has no compatibility assertion, so it
// never needs the real implementation.
type NativeArgon2Params = {
  message: Uint8Array;
  nonce: Uint8Array;
  parallelism: number;
  tagLength: number;
  memory: number;
  passes: number;
  version: number;
};

jest.mock('react-native-quick-crypto', () => ({
  argon2: jest.fn(
    (
      _algorithm: string,
      params: NativeArgon2Params,
      callback: (err: Error | null, result: Uint8Array) => void,
    ) => {
      const password = new TextDecoder().decode(params.message);
      const bytes = new Uint8Array(params.tagLength);
      const input = `${password}:${Array.from(params.nonce).join(',')}`;
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = input.charCodeAt(i % input.length) ^ i;
      }
      callback(null, bytes);
    },
  ),
}));

jest.mock('@/services/pin', () => {
  const actual = jest.requireActual<typeof import('@/services/pin')>('@/services/pin');
  return { ...actual, hashPin: jest.fn(actual.hashPin), verifyPin: jest.fn(actual.verifyPin) };
});

import * as SecureStore from 'expo-secure-store';
import * as LA from 'expo-local-authentication';
import { waitFor } from '@testing-library/react-native';
import { dfxApi, dfxAuthService } from '@/features/dfx-backend/services';
import * as PinService from '@/services/pin';
import {
  FIRST_LOCKOUT_ATTEMPT,
  getPostPinDestination,
  PinOverwriteNotAllowedError,
  PinSetupInterruptedError,
  pinLockoutMs,
  useAuthStore,
} from '../../src/store/auth';

const setItemMock = SecureStore.setItemAsync as jest.Mock;
const getItemMock = SecureStore.getItemAsync as jest.Mock;
const deleteItemMock = SecureStore.deleteItemAsync as jest.Mock;
const hasHardwareMock = LA.hasHardwareAsync as jest.Mock;
const isEnrolledMock = LA.isEnrolledAsync as jest.Mock;
const authenticateMock = LA.authenticateAsync as jest.Mock;
const hashPinMock = PinService.hashPin as jest.Mock;
const verifyPinHashMock = PinService.verifyPin as jest.Mock;
const biometricOptions = { promptMessage: 'Unlock wallet', cancelLabel: 'Use PIN' };

const initialState = useAuthStore.getState();

const legacyHashPin = async (pin: string): Promise<string> => {
  const Crypto = await import('expo-crypto');
  let hash = `dfx-wallet-pin-v1:${pin}`;
  for (let i = 0; i < 10000; i++) {
    hash = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, hash);
  }
  return hash;
};

beforeEach(() => {
  setItemMock.mockReset();
  getItemMock.mockReset();
  deleteItemMock.mockReset();
  hasHardwareMock.mockReset();
  isEnrolledMock.mockReset();
  authenticateMock.mockReset();
  const actualPin = jest.requireActual<typeof import('@/services/pin')>('@/services/pin');
  hashPinMock.mockReset().mockImplementation(actualPin.hashPin);
  verifyPinHashMock.mockReset().mockImplementation(actualPin.verifyPin);
  setItemMock.mockImplementation(async () => undefined);
  getItemMock.mockImplementation(async () => null);
  deleteItemMock.mockImplementation(async () => undefined);
  hasHardwareMock.mockResolvedValue(true);
  isEnrolledMock.mockResolvedValue(true);
  authenticateMock.mockResolvedValue({ success: true });
  useAuthStore.setState({ ...initialState }, true);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('pinLockoutMs', () => {
  it('starts the first lockout on the configured fifth failed attempt', () => {
    expect(FIRST_LOCKOUT_ATTEMPT).toBe(5);
    expect(pinLockoutMs(FIRST_LOCKOUT_ATTEMPT - 1)).toBe(0);
    expect(pinLockoutMs(FIRST_LOCKOUT_ATTEMPT)).toBeGreaterThan(0);
  });

  it.each([0, 1, 2, 3, 4])('returns no delay before attempt %i', (attempts) => {
    expect(pinLockoutMs(attempts)).toBe(0);
  });

  it.each([
    [5, 30_000],
    [6, 60_000],
    [7, 120_000],
  ])('returns an exponential delay for attempt %i', (attempts, expected) => {
    expect(pinLockoutMs(attempts)).toBe(expected);
  });

  it('caps the delay at one hour', () => {
    expect(pinLockoutMs(100)).toBe(3_600_000);
  });
});

describe('getPostPinDestination', () => {
  it('routes onboarded users to the dashboard', () => {
    expect(getPostPinDestination(true, true)).toEqual({
      route: '/(auth)/(tabs)/dashboard',
      shouldSetOnboarded: false,
    });
  });

  it('routes unfinished onboarding to the legal disclaimer when enabled', () => {
    expect(getPostPinDestination(false, true)).toEqual({
      route: '/(onboarding)/legal-disclaimer',
      shouldSetOnboarded: false,
    });
  });

  it('finishes onboarding and routes to the dashboard when legal is disabled', () => {
    expect(getPostPinDestination(false, false)).toEqual({
      route: '/(auth)/(tabs)/dashboard',
      shouldSetOnboarded: true,
    });
  });
});

describe('useAuthStore', () => {
  describe('initial state', () => {
    it('starts unauthenticated and unhydrated', () => {
      const s = useAuthStore.getState();
      expect(s.isOnboarded).toBe(false);
      expect(s.isAuthenticated).toBe(false);
      expect(s.sessionEpoch).toBe(0);
      expect(s.isDfxAuthenticated).toBe(false);
      expect(s.biometricEnabled).toBe(false);
      expect(s.pinHash).toBeNull();
      expect(s.failedAttempts).toBe(0);
      expect(s.lockedUntil).toBeNull();
      expect(s.isHydrated).toBe(false);
      expect(s.hydrateError).toBeNull();
    });
  });

  describe('setAuthenticated / setDfxAuthenticated', () => {
    it('flips the in-memory flag', () => {
      useAuthStore.getState().setAuthenticated(true);
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
      useAuthStore.getState().setDfxAuthenticated(true);
      expect(useAuthStore.getState().isDfxAuthenticated).toBe(true);
    });

    it('increments the session epoch only when an authenticated session is locked', () => {
      const initialEpoch = useAuthStore.getState().sessionEpoch;

      useAuthStore.getState().setAuthenticated(true);
      expect(useAuthStore.getState().sessionEpoch).toBe(initialEpoch);

      useAuthStore.getState().setAuthenticated(true);
      expect(useAuthStore.getState().sessionEpoch).toBe(initialEpoch);

      useAuthStore.getState().setAuthenticated(false);
      expect(useAuthStore.getState().sessionEpoch).toBe(initialEpoch + 1);

      useAuthStore.getState().setAuthenticated(false);
      expect(useAuthStore.getState().sessionEpoch).toBe(initialEpoch + 1);

      useAuthStore.getState().setAuthenticated(true);
      expect(useAuthStore.getState().sessionEpoch).toBe(initialEpoch + 1);
    });

    it('starts the away time again only when a new session starts while the app is away', () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(2_000);
      expect(useAuthStore.getState().awaySince).toBeNull();
      useAuthStore.getState().setAuthenticated(true);
      expect(useAuthStore.getState().awaySince).toBeNull();

      useAuthStore.setState({ awaySince: 1_000 });
      useAuthStore.getState().setAuthenticated(true);
      expect(useAuthStore.getState().awaySince).toBe(1_000);

      useAuthStore.getState().setAuthenticated(false);
      now.mockReturnValue(3_000);
      useAuthStore.getState().setAuthenticated(true);
      expect(useAuthStore.getState().awaySince).toBe(3_000);
    });
  });

  describe('lockSession', () => {
    it('increments the session epoch when the user is already signed out', () => {
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      const epoch = useAuthStore.getState().sessionEpoch;

      useAuthStore.getState().lockSession();

      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(useAuthStore.getState().sessionEpoch).toBe(epoch + 1);
      useAuthStore.getState().setAuthenticated(false);
      expect(useAuthStore.getState().sessionEpoch).toBe(epoch + 1);
    });
  });

  describe('setOnboarded', () => {
    it('persists to secureStorage and updates state', async () => {
      await useAuthStore.getState().setOnboarded(true);
      expect(setItemMock).toHaveBeenCalledWith('isOnboarded', 'true', {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      expect(useAuthStore.getState().isOnboarded).toBe(true);
    });

    it('rejects without flipping state when secureStorage write fails', async () => {
      setItemMock.mockRejectedValueOnce(new Error('keychain unavailable'));
      await expect(useAuthStore.getState().setOnboarded(true)).rejects.toThrow(
        'keychain unavailable',
      );
      expect(useAuthStore.getState().isOnboarded).toBe(false);
    });
  });

  describe('setPin', () => {
    it('persists hashed PIN and stores hash in memory', async () => {
      await useAuthStore.getState().setPin('123456');
      expect(setItemMock).toHaveBeenCalledTimes(1);
      const [key, hash] = setItemMock.mock.calls[0];
      expect(key).toBe('pinHash');
      expect(typeof hash).toBe('string');
      expect(hash.length).toBeGreaterThan(0);
      expect(useAuthStore.getState().pinHash).toBe(hash);
    });

    it('clears previous PIN failure counters when setting a PIN', async () => {
      const stored = new Map([
        ['pinFailedAttempts', '5'],
        ['pinLockedUntil', '123456'],
      ]);
      deleteItemMock.mockImplementation(async (key: string) => {
        stored.delete(key);
      });
      useAuthStore.setState({ failedAttempts: 5, lockedUntil: 123456 });
      await useAuthStore.getState().setPin('123456');
      expect(stored.has('pinFailedAttempts')).toBe(false);
      expect(stored.has('pinLockedUntil')).toBe(false);
      expect(useAuthStore.getState()).toMatchObject({ failedAttempts: 0, lockedUntil: null });
    });

    it('uses a fresh salt for the same PIN', async () => {
      await useAuthStore.getState().setPin('123456');
      const first = useAuthStore.getState().pinHash;
      useAuthStore.getState().setAuthenticated(true);
      await useAuthStore.getState().setPin('123456');
      const second = useAuthStore.getState().pinHash;
      expect(first).not.toBe(second);
    });

    it('produces different hashes for different inputs', async () => {
      await useAuthStore.getState().setPin('123456');
      const a = useAuthStore.getState().pinHash;
      useAuthStore.getState().setAuthenticated(true);
      await useAuthStore.getState().setPin('654321');
      const b = useAuthStore.getState().pinHash;
      expect(a).not.toBe(b);
    });

    it('propagates secureStorage errors', async () => {
      setItemMock.mockRejectedValueOnce(new Error('disk full'));
      await expect(useAuthStore.getState().setPin('123456')).rejects.toThrow('disk full');
      expect(useAuthStore.getState().pinHash).toBeNull();
    });

    it('rejects overwriting an existing PIN while locked and leaves its hash unchanged', async () => {
      useAuthStore.setState({ pinHash: 'existing-hash', isAuthenticated: false });

      await expect(useAuthStore.getState().setPin('654321')).rejects.toBeInstanceOf(
        PinOverwriteNotAllowedError,
      );

      expect(useAuthStore.getState().pinHash).toBe('existing-hash');
      expect(setItemMock).not.toHaveBeenCalled();
    });

    it('allows an authenticated user to replace an existing PIN', async () => {
      useAuthStore.setState({ pinHash: 'existing-hash', isAuthenticated: true });

      await useAuthStore.getState().setPin('654321');

      expect(useAuthStore.getState().pinHash).not.toBe('existing-hash');
      expect(setItemMock).toHaveBeenCalledWith('pinHash', expect.any(String), {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
    });

    // Red mutation: drop the sessionEpoch check after hashPin returns.
    it('rejects with PinSetupInterruptedError when the session ends while hashing', async () => {
      useAuthStore.setState({ pinHash: 'existing-hash', isAuthenticated: true });
      let releaseHash!: (hash: string) => void;
      hashPinMock.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            releaseHash = resolve;
          }),
      );

      const pending = useAuthStore.getState().setPin('654321');
      await waitFor(() => expect(hashPinMock).toHaveBeenCalledTimes(1));
      useAuthStore.getState().setAuthenticated(false);
      releaseHash('new-hash');
      await expect(pending).rejects.toBeInstanceOf(PinSetupInterruptedError);

      expect(setItemMock).not.toHaveBeenCalled();
      expect(useAuthStore.getState().pinHash).toBe('existing-hash');
    });

    // Red mutation: drop the sessionEpoch check after the PIN_HASH write.
    it('rejects with PinSetupInterruptedError when the session ends during persistence', async () => {
      useAuthStore.setState({ isAuthenticated: true });
      let releaseWrite!: () => void;
      setItemMock.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseWrite = resolve;
          }),
      );

      const pending = useAuthStore.getState().setPin('123456');
      await waitFor(() => expect(setItemMock).toHaveBeenCalledTimes(1));
      expect(useAuthStore.getState().pinHash).toBeNull();

      useAuthStore.getState().setAuthenticated(false);
      releaseWrite();
      await expect(pending).rejects.toBeInstanceOf(PinSetupInterruptedError);

      expect(setItemMock).toHaveBeenCalledTimes(1);
      expect(setItemMock).toHaveBeenCalledWith('pinHash', expect.any(String), {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      expect(deleteItemMock).toHaveBeenCalledWith('pinHash');
      expect(useAuthStore.getState().pinHash).toBeNull();
    });

    // Red mutation: skip the rollback set of the hash captured at entry.
    it('restores the previous PIN hash when the session ends after the new hash is written', async () => {
      useAuthStore.setState({ pinHash: 'existing-hash', isAuthenticated: true });
      let releaseWrite!: () => void;
      setItemMock.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseWrite = resolve;
          }),
      );

      const pending = useAuthStore.getState().setPin('654321');
      await waitFor(() => expect(setItemMock).toHaveBeenCalledTimes(1));
      useAuthStore.getState().setAuthenticated(false);
      releaseWrite();
      await expect(pending).rejects.toBeInstanceOf(PinSetupInterruptedError);

      expect(setItemMock).toHaveBeenLastCalledWith('pinHash', 'existing-hash', {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      expect(deleteItemMock).not.toHaveBeenCalledWith('pinHash');
      expect(useAuthStore.getState().pinHash).toBe('existing-hash');
    });

    // Red mutation: let the rollback rejection escape instead of PinSetupInterruptedError.
    it('still reports an interrupted setup when rolling the saved PIN back fails', async () => {
      useAuthStore.setState({ isAuthenticated: true });
      let releaseWrite!: () => void;
      setItemMock.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseWrite = resolve;
          }),
      );
      deleteItemMock.mockRejectedValueOnce(new Error('keychain remove failed'));

      const pending = useAuthStore.getState().setPin('123456');
      await waitFor(() => expect(setItemMock).toHaveBeenCalledTimes(1));
      useAuthStore.getState().setAuthenticated(false);
      releaseWrite();

      await expect(pending).rejects.toMatchObject({
        name: 'PinSetupInterruptedError',
        message: 'PIN setup was interrupted before the PIN was saved',
      });
      expect(deleteItemMock).toHaveBeenCalledWith('pinHash');
    });
  });

  describe('verifyPin', () => {
    it('returns false when no pinHash is set', async () => {
      const ok = await useAuthStore.getState().verifyPin('123456');
      expect(ok).toBe(false);
    });

    it('returns true for the correct PIN', async () => {
      await useAuthStore.getState().setPin('123456');
      const ok = await useAuthStore.getState().verifyPin('123456');
      expect(ok).toBe(true);
    });

    it('returns false for an incorrect PIN', async () => {
      await useAuthStore.getState().setPin('123456');
      const ok = await useAuthStore.getState().verifyPin('999999');
      expect(ok).toBe(false);
      expect(useAuthStore.getState().failedAttempts).toBe(1);
      expect(setItemMock).toHaveBeenCalledWith('pinFailedAttempts', '1', {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
    });

    // Red mutation: hash the PIN before the pessimistic counter write succeeds.
    it('refuses to hash when the pessimistic counter write fails', async () => {
      useAuthStore.setState({ pinHash: 'stored-hash', failedAttempts: 2, lockedUntil: null });
      setItemMock.mockImplementationOnce(async () => {
        throw new Error('keychain unavailable');
      });

      await expect(useAuthStore.getState().verifyPin('123456')).resolves.toBe(false);

      expect(verifyPinHashMock).not.toHaveBeenCalled();
      expect(useAuthStore.getState().failedAttempts).toBe(2);
      expect(useAuthStore.getState().lockedUntil).toBeNull();
    });

    // Red mutations: write only after hashing, or omit the successful-verification reset.
    it('persists the attempt before hashing and clears it after successful verification', async () => {
      const persisted: Record<string, string> = {};
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      setItemMock.mockImplementation(async (key: string, value: string) => {
        persisted[key] = value;
      });
      deleteItemMock.mockImplementation(async (key: string) => {
        delete persisted[key];
      });
      useAuthStore.setState({ pinHash: 'stored-hash', failedAttempts: 4, lockedUntil: null });
      verifyPinHashMock.mockImplementationOnce(async () => {
        expect(persisted.pinFailedAttempts).toBe('5');
        expect(persisted.pinLockedUntil).toBe('1030000');
        return true;
      });

      await expect(useAuthStore.getState().verifyPin('123456')).resolves.toBe(true);

      const persistedAttemptIndex = setItemMock.mock.calls.findIndex(
        (call) => call[0] === 'pinFailedAttempts',
      );
      const clearedAttemptIndex = deleteItemMock.mock.calls.findIndex(
        (call) => call[0] === 'pinFailedAttempts',
      );
      expect(persistedAttemptIndex).toBeGreaterThanOrEqual(0);
      expect(clearedAttemptIndex).toBeGreaterThanOrEqual(0);
      expect(verifyPinHashMock).toHaveBeenCalledTimes(1);
      expect(setItemMock.mock.invocationCallOrder[persistedAttemptIndex]).toBeLessThan(
        verifyPinHashMock.mock.invocationCallOrder[0]!,
      );
      expect(verifyPinHashMock.mock.invocationCallOrder[0]).toBeLessThan(
        deleteItemMock.mock.invocationCallOrder[clearedAttemptIndex]!,
      );
      expect(deleteItemMock).toHaveBeenCalledWith('pinFailedAttempts');
      expect(deleteItemMock).toHaveBeenCalledWith('pinLockedUntil');
      expect(persisted.pinFailedAttempts).toBeUndefined();
      expect(persisted.pinLockedUntil).toBeUndefined();
      expect(useAuthStore.getState().failedAttempts).toBe(0);
      expect(useAuthStore.getState().lockedUntil).toBeNull();
      now.mockRestore();
    });

    // Red mutation: let a rejected counter removal escape from verifyPin.
    it('accepts the correct PIN when clearing the persisted counters fails', async () => {
      deleteItemMock.mockImplementation(async (key: string) => {
        if (key === 'pinFailedAttempts' || key === 'pinLockedUntil') {
          throw new Error('keychain remove failed');
        }
      });
      useAuthStore.setState({ pinHash: 'stored-hash', failedAttempts: 4, lockedUntil: null });
      verifyPinHashMock.mockImplementationOnce(async () => true);

      await expect(useAuthStore.getState().verifyPin('123456')).resolves.toBe(true);

      expect(deleteItemMock).toHaveBeenCalledWith('pinFailedAttempts');
      expect(deleteItemMock).toHaveBeenCalledWith('pinLockedUntil');
      expect(useAuthStore.getState()).toMatchObject({ failedAttempts: 0, lockedUntil: null });
    });

    // Red mutation: persist the counter only after PIN hashing completes.
    it('rehydrates an attempt persisted before PIN verification crashes', async () => {
      const persisted: Record<string, string> = { pinHash: 'stored-hash' };
      setItemMock.mockImplementation(async (key: string, value: string) => {
        persisted[key] = value;
      });
      deleteItemMock.mockImplementation(async (key: string) => {
        delete persisted[key];
      });
      getItemMock.mockImplementation(async (key: string) => persisted[key] ?? null);
      const verificationError = new Error('verification interrupted');
      verifyPinHashMock.mockImplementationOnce(async () => {
        throw verificationError;
      });
      useAuthStore.setState({ pinHash: 'stored-hash', failedAttempts: 0, lockedUntil: null });

      await expect(useAuthStore.getState().verifyPin('123456')).rejects.toBe(verificationError);
      expect(persisted.pinFailedAttempts).toBe('1');

      useAuthStore.setState({ pinHash: null, failedAttempts: 0, lockedUntil: null });
      await useAuthStore.getState().hydrate();

      expect(useAuthStore.getState().failedAttempts).toBe(1);
    });

    it('writes no lockout keys or failed attempts after reset wins during PIN verification', async () => {
      const persisted: Record<string, string> = { pinHash: 'stored-hash' };
      setItemMock.mockImplementation(async (key: string, value: string) => {
        persisted[key] = value;
      });
      deleteItemMock.mockImplementation(async (key: string) => {
        delete persisted[key];
      });
      getItemMock.mockImplementation(async (key: string) => persisted[key] ?? null);
      let releaseVerification!: (value: boolean) => void;
      verifyPinHashMock.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseVerification = resolve;
          }),
      );
      useAuthStore.setState({ pinHash: 'stored-hash', failedAttempts: 0, lockedUntil: null });

      const verification = useAuthStore.getState().verifyPin('123456');
      await waitFor(() => expect(verifyPinHashMock).toHaveBeenCalledTimes(1));
      const writesBeforeReset = setItemMock.mock.calls.length;
      const deletesBeforeReset = deleteItemMock.mock.calls.length;

      const resetPromise = useAuthStore.getState().reset();
      expect(deleteItemMock).toHaveBeenCalledTimes(deletesBeforeReset);
      releaseVerification(false);
      await expect(verification).resolves.toBe(false);
      await resetPromise;

      expect(useAuthStore.getState().failedAttempts).toBe(0);
      expect(persisted.pinFailedAttempts).toBeUndefined();
      expect(persisted.pinLockedUntil).toBeUndefined();
      expect(
        setItemMock.mock.calls
          .slice(writesBeforeReset)
          .some(([key]) => key === 'pinFailedAttempts' || key === 'pinLockedUntil'),
      ).toBe(false);
    });

    it('counts queued failed PIN verifications one at a time', async () => {
      let resolveVerification!: (value: boolean) => void;
      const verification = new Promise<boolean>((resolve) => {
        resolveVerification = resolve;
      });
      verifyPinHashMock
        .mockImplementationOnce(() => verification)
        .mockImplementationOnce(() => verification);
      useAuthStore.setState({ pinHash: 'stored-hash' });

      const attempts = [
        useAuthStore.getState().verifyPin('111111'),
        useAuthStore.getState().verifyPin('222222'),
      ];
      resolveVerification(false);
      await Promise.all(attempts);

      expect(useAuthStore.getState().failedAttempts).toBe(2);
      expect(setItemMock).toHaveBeenLastCalledWith('pinFailedAttempts', '2', {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
    });

    // Red mutation: remove the lockout re-check inside the verification queue.
    it('refuses queued PIN verifications after an overlapping attempt locks the wallet', async () => {
      const actualVerifyPinHash =
        jest.requireActual<typeof import('@/services/pin')>('@/services/pin').verifyPin;
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      for (let attempt = 0; attempt < FIRST_LOCKOUT_ATTEMPT + 1; attempt++) {
        verifyPinHashMock.mockImplementationOnce(async () => false);
      }
      useAuthStore.setState({ pinHash: 'stored-hash', failedAttempts: 0, lockedUntil: null });

      try {
        const results = await Promise.all(
          Array.from({ length: FIRST_LOCKOUT_ATTEMPT + 1 }, (_, attempt) =>
            useAuthStore.getState().verifyPin(String(attempt)),
          ),
        );

        expect(results).toEqual(Array(FIRST_LOCKOUT_ATTEMPT + 1).fill(false));
        expect(results.at(-1)).toBe(false);
        expect(verifyPinHashMock).toHaveBeenCalledTimes(FIRST_LOCKOUT_ATTEMPT);
        expect(useAuthStore.getState().failedAttempts).toBe(FIRST_LOCKOUT_ATTEMPT);
        expect(useAuthStore.getState().lockedUntil).toBe(1_030_000);
        const failedAttemptWrites = setItemMock.mock.calls.filter(
          ([key]) => key === 'pinFailedAttempts',
        );
        expect(failedAttemptWrites).toHaveLength(FIRST_LOCKOUT_ATTEMPT);
        expect(failedAttemptWrites.at(-1)?.[1]).toBe('5');
      } finally {
        verifyPinHashMock.mockReset();
        verifyPinHashMock.mockImplementation(actualVerifyPinHash);
        now.mockRestore();
      }
    });

    // Red mutation: remove the PIN-hash re-check inside the verification queue.
    it('refuses a queued verification when its PIN hash is reset while waiting', async () => {
      const actualVerifyPinHash =
        jest.requireActual<typeof import('@/services/pin')>('@/services/pin').verifyPin;
      let resolveVerification!: (value: boolean) => void;
      const verification = new Promise<boolean>((resolve) => {
        resolveVerification = resolve;
      });
      verifyPinHashMock
        .mockImplementationOnce(() => verification)
        .mockImplementationOnce(async () => false);
      useAuthStore.setState({ pinHash: 'stored-hash', failedAttempts: 0, lockedUntil: null });

      try {
        const firstAttempt = useAuthStore.getState().verifyPin('111111');
        await waitFor(() => expect(verifyPinHashMock).toHaveBeenCalledTimes(1));
        const queuedAttempt = useAuthStore.getState().verifyPin('222222');
        useAuthStore.setState({ pinHash: null });
        setItemMock.mockClear();
        deleteItemMock.mockClear();
        resolveVerification(false);

        await expect(Promise.all([firstAttempt, queuedAttempt])).resolves.toEqual([false, false]);
        expect(verifyPinHashMock).toHaveBeenCalledTimes(1);
        expect(setItemMock).not.toHaveBeenCalled();
        expect(deleteItemMock).not.toHaveBeenCalled();
      } finally {
        verifyPinHashMock.mockReset();
        verifyPinHashMock.mockImplementation(actualVerifyPinHash);
      }
    });

    it('does not count a queued verification against a pin hash it did not start with', async () => {
      const actualVerifyPinHash =
        jest.requireActual<typeof import('@/services/pin')>('@/services/pin').verifyPin;
      let resolveVerification!: (value: boolean) => void;
      const verification = new Promise<boolean>((resolve) => {
        resolveVerification = resolve;
      });
      verifyPinHashMock
        .mockImplementationOnce(() => verification)
        .mockImplementationOnce(async () => false);
      useAuthStore.setState({ pinHash: 'stored-hash', failedAttempts: 0, lockedUntil: null });

      try {
        const firstAttempt = useAuthStore.getState().verifyPin('111111');
        await waitFor(() => expect(verifyPinHashMock).toHaveBeenCalledTimes(1));
        const queuedAttempt = useAuthStore.getState().verifyPin('222222');
        useAuthStore.setState({ pinHash: 'new-hash' });
        setItemMock.mockClear();
        resolveVerification(false);

        await expect(Promise.all([firstAttempt, queuedAttempt])).resolves.toEqual([false, false]);
        expect(verifyPinHashMock).toHaveBeenCalledTimes(1);
        expect(verifyPinHashMock).not.toHaveBeenCalledWith('222222', 'new-hash');
        // The in-flight hash changed before the failure committed, so it counts nothing.
        expect(useAuthStore.getState().failedAttempts).toBe(0);
        expect(useAuthStore.getState().pinHash).toBe('new-hash');
        expect(setItemMock).not.toHaveBeenCalled();
      } finally {
        verifyPinHashMock.mockReset();
        verifyPinHashMock.mockImplementation(actualVerifyPinHash);
      }
    });

    // Red mutation: return false after verifyPinHash without clearing the provisional failure.
    it('does not unlock and clears the provisional failure when the session is locked during verification after a correct PIN', async () => {
      const persisted: Record<string, string> = {};
      setItemMock.mockImplementation(async (key: string, value: string) => {
        persisted[key] = value;
      });
      deleteItemMock.mockImplementation(async (key: string) => {
        delete persisted[key];
      });
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      let releaseVerification!: (value: boolean) => void;
      verifyPinHashMock.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseVerification = resolve;
          }),
      );
      useAuthStore.setState({
        pinHash: 'stored-hash',
        isAuthenticated: true,
        failedAttempts: 4,
        lockedUntil: null,
        sessionEpoch: 3,
      });

      const pending = useAuthStore.getState().verifyPin('123456');
      await waitFor(() => expect(verifyPinHashMock).toHaveBeenCalledTimes(1));
      useAuthStore.getState().lockSession();
      releaseVerification(true);

      await expect(pending).resolves.toBe(false);
      expect(persisted.pinFailedAttempts).toBeUndefined();
      expect(persisted.pinLockedUntil).toBeUndefined();
      expect(deleteItemMock).toHaveBeenCalledWith('pinFailedAttempts');
      expect(deleteItemMock).toHaveBeenCalledWith('pinLockedUntil');
      expect(useAuthStore.getState()).toMatchObject({
        failedAttempts: 0,
        isAuthenticated: false,
        lockedUntil: null,
        pinHash: 'stored-hash',
      });
      now.mockRestore();
    });

    // Red mutation: return false after a wrong PIN without copying the written counters into the store.
    it('keeps the written failure in the store when the session is locked during verification after a wrong PIN', async () => {
      const persisted: Record<string, string> = {};
      setItemMock.mockImplementation(async (key: string, value: string) => {
        persisted[key] = value;
      });
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      let releaseVerification!: (value: boolean) => void;
      verifyPinHashMock.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseVerification = resolve;
          }),
      );
      useAuthStore.setState({
        pinHash: 'stored-hash',
        isAuthenticated: true,
        failedAttempts: 4,
        lockedUntil: null,
        sessionEpoch: 3,
      });

      const pending = useAuthStore.getState().verifyPin('000000');
      await waitFor(() => expect(verifyPinHashMock).toHaveBeenCalledTimes(1));
      const deletesBeforeEnd = deleteItemMock.mock.calls.length;
      useAuthStore.getState().lockSession();
      releaseVerification(false);

      await expect(pending).resolves.toBe(false);
      expect(persisted.pinFailedAttempts).toBe('5');
      expect(persisted.pinLockedUntil).toBe(String(1_000_000 + pinLockoutMs(5)));
      expect(deleteItemMock).toHaveBeenCalledTimes(deletesBeforeEnd);
      expect(useAuthStore.getState()).toMatchObject({
        failedAttempts: 5,
        isAuthenticated: false,
        lockedUntil: 1_000_000 + pinLockoutMs(5),
        pinHash: 'stored-hash',
      });
      now.mockRestore();
    });

    // Red mutation: clear or recount the failure after the captured PIN hash was replaced.
    it('writes nothing further when the PIN hash changes during verification', async () => {
      useAuthStore.setState({
        pinHash: 'stored-hash',
        isAuthenticated: true,
        failedAttempts: 2,
        lockedUntil: null,
      });
      let releaseVerification!: (value: boolean) => void;
      verifyPinHashMock.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseVerification = resolve;
          }),
      );

      const pending = useAuthStore.getState().verifyPin('123456');
      await waitFor(() => expect(verifyPinHashMock).toHaveBeenCalledTimes(1));
      useAuthStore.setState({ pinHash: 'replacement-hash' });
      const writes = setItemMock.mock.calls.length;
      const deletes = deleteItemMock.mock.calls.length;
      releaseVerification(true);

      await expect(pending).resolves.toBe(false);
      expect(setItemMock).toHaveBeenCalledTimes(writes);
      expect(deleteItemMock).toHaveBeenCalledTimes(deletes);
      expect(useAuthStore.getState()).toMatchObject({
        failedAttempts: 2,
        isAuthenticated: true,
        lockedUntil: null,
        pinHash: 'replacement-hash',
      });
    });

    it('serializes concurrent failure persistence and rehydrates the stored lockout', async () => {
      type PendingWrite = {
        key: string;
        value: string;
        resolve: () => void;
      };
      const persisted: Record<string, string> = { pinHash: 'stored-hash' };
      const pendingWrites: PendingWrite[] = [];
      setItemMock.mockImplementation(
        (key: string, value: string) =>
          new Promise<void>((resolve) => {
            pendingWrites.push({
              key,
              value,
              resolve: () => {
                persisted[key] = value;
                resolve();
              },
            });
          }),
      );
      let resolveVerification!: (value: boolean) => void;
      const verification = new Promise<boolean>((resolve) => {
        resolveVerification = resolve;
      });
      verifyPinHashMock.mockImplementationOnce(() => verification);
      useAuthStore.setState({ pinHash: 'stored-hash', failedAttempts: 4, lockedUntil: null });
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);

      const attempts = [
        useAuthStore.getState().verifyPin('111111'),
        useAuthStore.getState().verifyPin('222222'),
      ];
      await waitFor(() => expect(pendingWrites).toHaveLength(1));
      pendingWrites.shift()?.resolve();
      await waitFor(() => expect(pendingWrites).toHaveLength(1));
      pendingWrites.shift()?.resolve();
      await waitFor(() => expect(verifyPinHashMock).toHaveBeenCalledTimes(1));
      resolveVerification(false);
      await waitFor(() => expect(useAuthStore.getState().failedAttempts).toBe(5));

      await expect(Promise.all(attempts)).resolves.toEqual([false, false]);

      expect(verifyPinHashMock).toHaveBeenCalledTimes(1);
      expect(pendingWrites).toHaveLength(0);
      expect(persisted.pinFailedAttempts).toBe('5');
      expect(persisted.pinLockedUntil).toBe(String(1_000_000 + pinLockoutMs(5)));

      const storedLockUntil = 1_000_000 + pinLockoutMs(5) + 90_000;
      persisted.pinLockedUntil = String(storedLockUntil);
      getItemMock.mockImplementation(async (key: string) => persisted[key] ?? null);
      useAuthStore.setState({ pinHash: null, failedAttempts: 0, lockedUntil: null });
      await useAuthStore.getState().hydrate();

      expect(useAuthStore.getState().failedAttempts).toBe(5);
      expect(useAuthStore.getState().lockedUntil).toBe(storedLockUntil);
      now.mockRestore();
    });

    it('locks a legacy PIN after five wrong counted attempts', async () => {
      const legacyHash = await legacyHashPin('1234');
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      useAuthStore.setState({ pinHash: legacyHash });

      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(useAuthStore.getState().verifyPin('9999')).resolves.toBe(false);
      }

      expect(useAuthStore.getState().failedAttempts).toBe(5);
      expect(useAuthStore.getState().lockedUntil).toBe(1_030_000);
      now.mockRestore();
    });

    it('keeps the prior attempt and lockout in memory when pessimistic persistence rejects', async () => {
      await useAuthStore.getState().setPin('123456');
      useAuthStore.setState({ failedAttempts: 4, lockedUntil: null });
      setItemMock.mockClear();
      setItemMock.mockImplementationOnce(async () => {
        throw new Error('keychain unavailable');
      });
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);

      await expect(useAuthStore.getState().verifyPin('999999')).resolves.toBe(false);

      expect(verifyPinHashMock).not.toHaveBeenCalled();
      expect(useAuthStore.getState().failedAttempts).toBe(4);
      expect(useAuthStore.getState().lockedUntil).toBeNull();
      now.mockRestore();
    });

    it('does not calculate a hash while a persisted lockout is active', async () => {
      useAuthStore.setState({
        pinHash: 'stored-hash',
        failedAttempts: 5,
        lockedUntil: Date.now() + 30_000,
      });

      await expect(useAuthStore.getState().verifyPin('123456')).resolves.toBe(false);

      expect(verifyPinHashMock).not.toHaveBeenCalled();
      expect(setItemMock).not.toHaveBeenCalled();
      expect(deleteItemMock).not.toHaveBeenCalled();
    });

    it('clears persisted failures and lockout after a successful verification', async () => {
      await useAuthStore.getState().setPin('123456');
      useAuthStore.setState({ failedAttempts: 4, lockedUntil: Date.now() - 1 });
      deleteItemMock.mockClear();

      await expect(useAuthStore.getState().verifyPin('123456')).resolves.toBe(true);

      expect(deleteItemMock).toHaveBeenCalledWith('pinFailedAttempts');
      expect(deleteItemMock).toHaveBeenCalledWith('pinLockedUntil');
      expect(useAuthStore.getState().failedAttempts).toBe(0);
      expect(useAuthStore.getState().lockedUntil).toBeNull();
    });

    it('migrates a valid 4-digit legacy PIN hash after successful verification', async () => {
      const legacyHash = await legacyHashPin('1234');
      useAuthStore.setState({ pinHash: legacyHash });

      const ok = await useAuthStore.getState().verifyPin('1234');

      expect(ok).toBe(true);
      await waitFor(() =>
        expect(setItemMock).toHaveBeenCalledWith(
          'pinHash',
          expect.stringMatching(/^pin\$argon2id\$/),
          { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY },
        ),
      );
      await waitFor(() =>
        expect(useAuthStore.getState().pinHash).toBe(setItemMock.mock.calls.at(-1)?.[1]),
      );
    });
  });

  describe('hydrate', () => {
    it('reads all auth keys and reflects them in state', async () => {
      const now = 1_700_000_000_000;
      const lockedUntil = now + 60_000;
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
      getItemMock.mockImplementation(async (key: string) => {
        if (key === 'pinHash') return 'stored-hash';
        if (key === 'isOnboarded') return 'true';
        if (key === 'dfxAuthToken') return 'jwt';
        if (key === 'biometricEnabled') return 'true';
        if (key === 'pinFailedAttempts') return '6';
        if (key === 'pinLockedUntil') return String(lockedUntil);
        return null;
      });

      await useAuthStore.getState().hydrate();

      const s = useAuthStore.getState();
      expect(s.pinHash).toBe('stored-hash');
      expect(s.isOnboarded).toBe(true);
      expect(s.isDfxAuthenticated).toBe(true);
      expect(s.biometricEnabled).toBe(true);
      expect(s.failedAttempts).toBe(6);
      expect(s.lockedUntil).toBe(lockedUntil);
      expect(s.isHydrated).toBe(true);
      nowSpy.mockRestore();
    });

    it.each(['NaN', '-1', '1.5'])(
      'fails safe when stored failed attempts are invalid: %s',
      async (storedFailedAttempts) => {
        getItemMock.mockImplementation(async (key: string) => {
          if (key === 'pinFailedAttempts') return storedFailedAttempts;
          return null;
        });
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);

        await useAuthStore.getState().hydrate();

        expect(useAuthStore.getState().failedAttempts).toBe(5);
        expect(useAuthStore.getState().lockedUntil).toBe(1_030_000);
        expect(useAuthStore.getState().lockedUntil).toBeGreaterThan(Date.now());
        expect(setItemMock).not.toHaveBeenCalled();
        nowSpy.mockRestore();
      },
    );

    it.each(['abc', '-5', '0'])(
      'ignores an invalid stored lockout timestamp: %s',
      async (storedLockedUntil) => {
        getItemMock.mockImplementation(async (key: string) => {
          if (key === 'pinFailedAttempts') return '3';
          if (key === 'pinLockedUntil') return storedLockedUntil;
          return null;
        });

        await useAuthStore.getState().hydrate();

        expect(useAuthStore.getState().failedAttempts).toBe(3);
        expect(useAuthStore.getState().lockedUntil).toBeNull();
      },
    );

    it.each([null, 'NaN', '0', '-5'])(
      're-derives the lockout for five valid attempts when the timestamp is %s',
      async (storedLockedUntil) => {
        getItemMock.mockImplementation(async (key: string) => {
          if (key === 'pinFailedAttempts') return '5';
          if (key === 'pinLockedUntil') return storedLockedUntil;
          return null;
        });
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);

        await useAuthStore.getState().hydrate();

        expect(useAuthStore.getState().failedAttempts).toBe(5);
        expect(useAuthStore.getState().lockedUntil).toBe(1_000_000 + pinLockoutMs(5));
        nowSpy.mockRestore();
      },
    );

    it('keeps a missing lockout timestamp unset below the first lockout attempt', async () => {
      getItemMock.mockImplementation(async (key: string) =>
        key === 'pinFailedAttempts' ? '3' : null,
      );

      await useAuthStore.getState().hydrate();

      expect(useAuthStore.getState().failedAttempts).toBe(3);
      expect(useAuthStore.getState().lockedUntil).toBeNull();
    });

    it('drops a stored lockout timestamp that is already in the past', async () => {
      getItemMock.mockImplementation(async (key: string) => {
        if (key === 'pinFailedAttempts') return '5';
        if (key === 'pinLockedUntil') return '123456';
        return null;
      });

      await useAuthStore.getState().hydrate();

      expect(useAuthStore.getState().failedAttempts).toBe(5);
      expect(useAuthStore.getState().lockedUntil).toBeNull();
    });

    it('caps a far-future stored lockout at the maximum lockout window', async () => {
      const now = 1_700_000_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
      getItemMock.mockImplementation(async (key: string) => {
        if (key === 'pinFailedAttempts') return '5';
        if (key === 'pinLockedUntil') return String(now + 7 * 24 * 60 * 60 * 1000);
        return null;
      });

      await useAuthStore.getState().hydrate();

      expect(useAuthStore.getState().lockedUntil).toBe(now + 60 * 60 * 1000);
      nowSpy.mockRestore();
    });

    it('restores a persisted failed-attempt counter and lockout on a later hydrate', async () => {
      const persisted: Record<string, string> = { pinHash: 'invalid-hash' };
      setItemMock.mockImplementation(async (key: string, value: string) => {
        persisted[key] = value;
      });
      deleteItemMock.mockImplementation(async (key: string) => {
        delete persisted[key];
      });
      getItemMock.mockImplementation(async (key: string) => persisted[key] ?? null);
      useAuthStore.setState({ pinHash: persisted.pinHash ?? null });
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);

      for (let attempt = 0; attempt < 5; attempt++) {
        await useAuthStore.getState().verifyPin('999999');
      }
      const persistedLockout = Number(persisted.pinLockedUntil);
      expect(persistedLockout).toBe(1_030_000);
      useAuthStore.setState({ failedAttempts: 0, lockedUntil: null });

      await useAuthStore.getState().hydrate();

      expect(useAuthStore.getState().failedAttempts).toBe(5);
      expect(useAuthStore.getState().lockedUntil).toBe(persistedLockout);
      expect(useAuthStore.getState().pinHash).toBe('invalid-hash');
      nowSpy.mockRestore();
    });

    it('treats absent keys as not-onboarded / not-authenticated', async () => {
      await useAuthStore.getState().hydrate();
      const s = useAuthStore.getState();
      expect(s.pinHash).toBeNull();
      expect(s.isOnboarded).toBe(false);
      expect(s.isDfxAuthenticated).toBe(false);
      expect(s.biometricEnabled).toBe(false);
      expect(s.isHydrated).toBe(true);
    });

    it('treats isOnboarded=="false" string as false', async () => {
      getItemMock.mockImplementation(async (key: string) => {
        if (key === 'isOnboarded') return 'false';
        return null;
      });
      await useAuthStore.getState().hydrate();
      expect(useAuthStore.getState().isOnboarded).toBe(false);
    });

    it('rearms dfxAuthService with the stored JWT so cold-start linkAddress works', async () => {
      getItemMock.mockImplementation(async (key: string) =>
        key === 'dfxAuthToken' ? 'jwt-from-keychain' : null,
      );

      await useAuthStore.getState().hydrate();

      // Without this `adoptStoredToken` step, `linkAddress` would throw
      // "Not authenticated" on first post-boot use even though dfxApi has
      // the bearer header set.
      expect(dfxAuthService.getAccessToken()).toBe('jwt-from-keychain');
      expect(dfxAuthService.isAuthenticated()).toBe(true);
    });

    it('clears the dfxAuthService token when no JWT is stored', async () => {
      dfxAuthService.adoptStoredToken('residual');

      await useAuthStore.getState().hydrate();

      expect(dfxAuthService.getAccessToken()).toBeNull();
    });

    it('records a secure-storage hydration error and remains unhydrated', async () => {
      getItemMock.mockRejectedValueOnce(new Error('keychain unavailable'));

      await useAuthStore.getState().hydrate();

      expect(useAuthStore.getState().hydrateError).toBe('keychain unavailable');
      expect(useAuthStore.getState().isHydrated).toBe(false);
    });
  });

  describe('reset', () => {
    it('increments the session epoch before asynchronous cleanup finishes', async () => {
      let finishAccountsRemoval!: () => void;
      const accountsRemoval = new Promise<void>((resolve) => {
        finishAccountsRemoval = resolve;
      });
      deleteItemMock.mockImplementation(async (key: string) => {
        if (key === 'accounts') await accountsRemoval;
      });
      const previousSessionEpoch = useAuthStore.getState().sessionEpoch;

      const reset = useAuthStore.getState().reset();

      expect(useAuthStore.getState().sessionEpoch).toBe(previousSessionEpoch + 1);
      finishAccountsRemoval();
      await reset;
    });

    // Red mutation: write the PIN outside the queue reset runs in.
    it('keeps a PIN that is set while a reset is still cleaning up', async () => {
      const persisted: Record<string, string> = { pinHash: 'old-hash' };
      let finishAccountsRemoval!: () => void;
      const accountsRemoval = new Promise<void>((resolve) => {
        finishAccountsRemoval = resolve;
      });
      setItemMock.mockImplementation(async (key: string, value: string) => {
        persisted[key] = value;
      });
      getItemMock.mockImplementation(async (key: string) => persisted[key] ?? null);
      deleteItemMock.mockImplementation(async (key: string) => {
        if (key === 'accounts') await accountsRemoval;
        delete persisted[key];
      });
      hashPinMock.mockImplementationOnce(async () => 'new-hash');

      const reset = useAuthStore.getState().reset();
      await waitFor(() => expect(persisted.pinHash).toBeUndefined());
      const setup = useAuthStore.getState().setPin('123456');
      await waitFor(() => expect(hashPinMock).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(persisted.pinHash).toBeUndefined();

      finishAccountsRemoval();
      await Promise.all([reset, setup]);

      expect(persisted.pinHash).toBe('new-hash');
      expect(useAuthStore.getState().pinHash).toBe('new-hash');
    });

    // Red mutation: let reset clean up without waiting for a PIN write in flight.
    it('leaves no PIN behind when it starts while a PIN is being saved', async () => {
      const persisted: Record<string, string> = {};
      let releaseWrite!: () => void;
      setItemMock.mockImplementation(async (key: string, value: string) => {
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        persisted[key] = value;
      });
      getItemMock.mockImplementation(async (key: string) => persisted[key] ?? null);
      deleteItemMock.mockImplementation(async (key: string) => {
        delete persisted[key];
      });

      const setup = useAuthStore.getState().setPin('123456');
      const interrupted = expect(setup).rejects.toBeInstanceOf(PinSetupInterruptedError);
      await waitFor(() => expect(setItemMock).toHaveBeenCalledTimes(1));
      const reset = useAuthStore.getState().reset();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(deleteItemMock).not.toHaveBeenCalled();

      releaseWrite();
      await interrupted;
      await reset;

      expect(persisted.pinHash).toBeUndefined();
      expect(useAuthStore.getState().pinHash).toBeNull();
    });

    it('removes all secure-storage keys and clears state', async () => {
      const clearAuthToken = jest.spyOn(dfxApi, 'clearAuthToken');
      const adoptStoredToken = jest.spyOn(dfxAuthService, 'adoptStoredToken');
      dfxAuthService.adoptStoredToken('residual-token');
      clearAuthToken.mockClear();
      adoptStoredToken.mockClear();
      useAuthStore.setState({
        isOnboarded: true,
        isAuthenticated: true,
        isDfxAuthenticated: true,
        biometricEnabled: true,
        pinHash: 'hash',
        failedAttempts: 7,
        lockedUntil: 123456,
        hydrateError: 'stale error',
      });
      const previousSessionEpoch = useAuthStore.getState().sessionEpoch;

      await useAuthStore.getState().reset();

      expect(clearAuthToken).toHaveBeenCalledTimes(1);
      expect(adoptStoredToken).toHaveBeenCalledWith(null);
      expect(deleteItemMock).toHaveBeenCalledWith('accounts');
      expect(deleteItemMock).toHaveBeenCalledWith('dfxLinkedChains');
      expect(deleteItemMock).toHaveBeenCalledWith('pinHash');
      expect(deleteItemMock).toHaveBeenCalledWith('isOnboarded');
      expect(deleteItemMock).toHaveBeenCalledWith('encryptedSeed');
      expect(deleteItemMock).toHaveBeenCalledWith('dfxAuthToken');
      expect(deleteItemMock).toHaveBeenCalledWith('walletOrigin');
      expect(deleteItemMock).toHaveBeenCalledWith('passkeyCredentialId');
      expect(deleteItemMock).toHaveBeenCalledWith('passkeyDerivationVersion');
      expect(deleteItemMock).toHaveBeenCalledWith('pinFailedAttempts');
      expect(deleteItemMock).toHaveBeenCalledWith('pinLockedUntil');
      expect(deleteItemMock).toHaveBeenCalledWith('walletType');
      expect(deleteItemMock).toHaveBeenCalledWith('biometricEnabled');

      const s = useAuthStore.getState();
      expect(s.isOnboarded).toBe(false);
      expect(s.isAuthenticated).toBe(false);
      expect(s.sessionEpoch).toBe(previousSessionEpoch + 1);
      expect(s.isDfxAuthenticated).toBe(false);
      expect(s.biometricEnabled).toBe(false);
      expect(s.pinHash).toBeNull();
      expect(s.failedAttempts).toBe(0);
      expect(s.lockedUntil).toBeNull();
      expect(s.hydrateError).toBeNull();
    });

    // Red mutations: skip the read-back or skip the one allowed removal retry.
    it('retries a critical removal that remains present and resolves when the retry succeeds', async () => {
      const persisted: Record<string, string> = {
        dfxAuthToken: 'token',
        isOnboarded: 'true',
        passkeyCredentialId: 'credential',
        passkeyDerivationVersion: '1',
        pinHash: 'hash',
        walletOrigin: 'passkey',
      };
      let onboardingRemovalAttempts = 0;
      deleteItemMock.mockImplementation(async (key: string) => {
        if (key === 'isOnboarded') {
          onboardingRemovalAttempts += 1;
          if (onboardingRemovalAttempts === 1) throw new Error('transient removal failure');
        }
        delete persisted[key];
      });
      getItemMock.mockImplementation(async (key: string) => persisted[key] ?? null);

      await expect(useAuthStore.getState().reset()).resolves.toBeUndefined();

      expect(onboardingRemovalAttempts).toBe(2);
      expect(persisted).toEqual({});
      expect(getItemMock).toHaveBeenCalledWith('isOnboarded');
      expect(getItemMock).toHaveBeenCalledWith('pinHash');
      expect(getItemMock).toHaveBeenCalledWith('dfxAuthToken');
      expect(getItemMock).toHaveBeenCalledWith('walletOrigin');
      expect(getItemMock).toHaveBeenCalledWith('passkeyCredentialId');
      expect(getItemMock).toHaveBeenCalledWith('passkeyDerivationVersion');
    });

    // Red mutation: omit the critical-key removal retry.
    it('rejects after a critical key remains present following the retry', async () => {
      const persisted: Record<string, string> = { pinHash: 'hash' };
      getItemMock.mockImplementation(async (key: string) => persisted[key] ?? null);
      deleteItemMock.mockImplementation(async (key: string) => {
        if (key !== 'pinHash') delete persisted[key];
      });
      useAuthStore.setState({ isOnboarded: true, pinHash: 'hash' });

      await expect(useAuthStore.getState().reset()).rejects.toBeInstanceOf(AggregateError);

      expect(deleteItemMock.mock.calls.filter(([key]) => key === 'pinHash')).toHaveLength(2);
      expect(useAuthStore.getState().isOnboarded).toBe(false);
      expect(useAuthStore.getState().pinHash).toBeNull();
    });

    it.each(['encryptedSeed', 'pinFailedAttempts', 'pinLockedUntil'])(
      'rejects when %s remains after reset',
      async (key) => {
        const persisted: Record<string, string> = { [key]: 'leftover' };
        getItemMock.mockImplementation(async (storageKey: string) => persisted[storageKey] ?? null);
        deleteItemMock.mockImplementation(async (storageKey: string) => {
          if (storageKey !== key) delete persisted[storageKey];
        });

        await expect(useAuthStore.getState().reset()).rejects.toBeInstanceOf(AggregateError);

        expect(deleteItemMock.mock.calls.filter(([storageKey]) => storageKey === key)).toHaveLength(
          2,
        );
      },
    );

    // Red mutation: trust the failed initial removal without read-back and retry verification.
    it('reports both removal and verification failures for a persistently failing critical key', async () => {
      const removalError = new Error('persistent removal failure');
      getItemMock.mockImplementation(async (key: string) => (key === 'pinHash' ? 'hash' : null));
      deleteItemMock.mockImplementation(async (key: string) => {
        if (key === 'pinHash') throw removalError;
      });

      let thrown: unknown;
      try {
        await useAuthStore.getState().reset();
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(AggregateError);
      expect((thrown as AggregateError).errors).toEqual([removalError, removalError]);
      expect(deleteItemMock.mock.calls.filter(([key]) => key === 'pinHash')).toHaveLength(2);
    });

    // Red mutation: skip the post-removal read-back, or omit PIN_LOCKED_UNTIL
    // (and the other verification keys) from RESET_VERIFICATION_KEYS.
    it.each(['pinHash', 'encryptedSeed', 'pinFailedAttempts', 'pinLockedUntil'])(
      'rejects when reading back %s fails',
      async (key) => {
        const readError = new Error('keychain read unavailable');
        getItemMock.mockImplementation(async (storageKey: string) => {
          if (storageKey === key) throw readError;
          return null;
        });

        let thrown: unknown;
        try {
          await useAuthStore.getState().reset();
        } catch (error) {
          thrown = error;
        }

        expect(thrown).toBeInstanceOf(AggregateError);
        expect((thrown as AggregateError).errors).toContain(readError);
      },
    );

    it('clears in-memory auth and continues cleanup when one storage removal fails', async () => {
      const removalError = new Error('keychain unavailable');
      const clearAuthToken = jest.spyOn(dfxApi, 'clearAuthToken');
      const adoptStoredToken = jest.spyOn(dfxAuthService, 'adoptStoredToken');
      dfxAuthService.adoptStoredToken('residual-token');
      clearAuthToken.mockClear();
      adoptStoredToken.mockClear();
      deleteItemMock.mockImplementation(async (key: string) => {
        if (key === 'accounts') throw removalError;
      });
      useAuthStore.setState({
        isOnboarded: true,
        isAuthenticated: true,
        isDfxAuthenticated: true,
        biometricEnabled: true,
        pinHash: 'hash',
        failedAttempts: 7,
        lockedUntil: 123456,
      });

      let thrown: unknown;
      try {
        await useAuthStore.getState().reset();
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(AggregateError);
      expect((thrown as AggregateError).errors).toEqual([removalError]);
      expect(deleteItemMock).toHaveBeenCalledWith('walletType');
      expect(deleteItemMock).toHaveBeenCalledWith('biometricEnabled');
      expect(clearAuthToken).toHaveBeenCalledTimes(1);
      expect(adoptStoredToken).toHaveBeenCalledWith(null);
      expect(dfxAuthService.getAccessToken()).toBeNull();
      expect(useAuthStore.getState()).toMatchObject({
        isOnboarded: false,
        isAuthenticated: false,
        isDfxAuthenticated: false,
        biometricEnabled: false,
        pinHash: null,
        failedAttempts: 0,
        lockedUntil: null,
      });
    });
  });

  describe('authenticateBiometric', () => {
    it('returns false when biometric is disabled, without calling the OS', async () => {
      useAuthStore.setState({ biometricEnabled: false });
      const ok = await useAuthStore.getState().authenticateBiometric(biometricOptions);
      expect(ok).toBe(false);
      expect(hasHardwareMock).not.toHaveBeenCalled();
      expect(authenticateMock).not.toHaveBeenCalled();
    });

    it('returns false when biometric is enabled but no hardware is available', async () => {
      useAuthStore.setState({ biometricEnabled: true });
      hasHardwareMock.mockResolvedValueOnce(false);
      const ok = await useAuthStore.getState().authenticateBiometric(biometricOptions);
      expect(ok).toBe(false);
      expect(authenticateMock).not.toHaveBeenCalled();
    });

    it('returns false when no biometric is enrolled', async () => {
      useAuthStore.setState({ biometricEnabled: true });
      isEnrolledMock.mockResolvedValueOnce(false);
      const ok = await useAuthStore.getState().authenticateBiometric(biometricOptions);
      expect(ok).toBe(false);
      expect(authenticateMock).not.toHaveBeenCalled();
    });

    it('returns true when the OS authentication prompt succeeds', async () => {
      useAuthStore.setState({ biometricEnabled: true });
      authenticateMock.mockResolvedValueOnce({ success: true });
      const ok = await useAuthStore.getState().authenticateBiometric(biometricOptions);
      expect(ok).toBe(true);
      expect(authenticateMock).toHaveBeenCalledTimes(1);
      expect(authenticateMock).toHaveBeenCalledWith({
        ...biometricOptions,
        biometricsSecurityLevel: 'strong',
        disableDeviceFallback: true,
      });
    });

    it('returns false when the OS authentication prompt is cancelled', async () => {
      useAuthStore.setState({ biometricEnabled: true });
      authenticateMock.mockResolvedValueOnce({ success: false });
      const ok = await useAuthStore.getState().authenticateBiometric(biometricOptions);
      expect(ok).toBe(false);
    });
  });

  describe('setBiometricEnabled', () => {
    it('persists "true" and updates state when hardware is available', async () => {
      await useAuthStore.getState().setBiometricEnabled(true);
      expect(setItemMock).toHaveBeenCalledWith('biometricEnabled', 'true', {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      expect(useAuthStore.getState().biometricEnabled).toBe(true);
    });

    it('still persists the preference when enabling without enrolled hardware (lock-screen falls back to PIN)', async () => {
      hasHardwareMock.mockResolvedValueOnce(false);
      await useAuthStore.getState().setBiometricEnabled(true);
      expect(setItemMock).toHaveBeenCalledWith('biometricEnabled', 'true', {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      expect(useAuthStore.getState().biometricEnabled).toBe(true);
    });

    it('persists "false" without checking hardware when disabling', async () => {
      useAuthStore.setState({ biometricEnabled: true });
      await useAuthStore.getState().setBiometricEnabled(false);
      expect(setItemMock).toHaveBeenCalledWith('biometricEnabled', 'false', {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      expect(useAuthStore.getState().biometricEnabled).toBe(false);
    });

    it('propagates secureStorage rejection without flipping state', async () => {
      setItemMock.mockRejectedValueOnce(new Error('keychain locked'));
      await expect(useAuthStore.getState().setBiometricEnabled(true)).rejects.toThrow(
        'keychain locked',
      );
      expect(useAuthStore.getState().biometricEnabled).toBe(false);
    });
  });
});

describe('useAuthStore (biometric + DFX backend OFF — MVP build)', () => {
  it('authenticateBiometric short-circuits to false when the biometric module is absent', async () => {
    // Re-require the store with FEATURES.BIOMETRIC disabled so the
    // `require('@/features/biometric/biometric')` is replaced with
    // null. This validates the MVP-mode build behaviour where the
    // module is not bundled at all.
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@/config/features', () => ({
        FEATURES: { BIOMETRIC: false, DFX_BACKEND: false },
      }));
      const mod = await import('../../src/store/auth');
      const ok = await mod.useAuthStore.getState().authenticateBiometric(biometricOptions);
      expect(ok).toBe(false);
    });
  });

  it('hydrate() skips the DFX token rearm path when the DFX module is absent', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@/config/features', () => ({
        FEATURES: { BIOMETRIC: false, DFX_BACKEND: false },
      }));
      const mod = await import('../../src/store/auth');
      // Should complete without touching any DFX module (none is loaded).
      await mod.useAuthStore.getState().hydrate();
      expect(mod.useAuthStore.getState().isHydrated).toBe(true);
    });
  });
});
