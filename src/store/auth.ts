import { create } from 'zustand';
import { FEATURES } from '@/config/features';
import type { BiometricPromptOptions } from '@/features/biometric/biometric';
import { hashPin, needsPinRehash, verifyPin as verifyPinHash } from '@/services/pin';
import { secureStorage, StorageKeys } from '@/services/storage';

export type { BiometricPromptOptions };

/**
 * Lazy handle to the biometric service. Resolved through a conditional
 * `require()` so a build with `EXPO_PUBLIC_ENABLE_BIOMETRIC` off does
 * not load `expo-local-authentication` (the only thing the biometric
 * module imports) into the MVP bundle. `authenticateBiometric` below
 * checks the same flag and short-circuits when the module is absent.
 */
const biometricModule: {
  authenticateWithBiometric: (options: BiometricPromptOptions) => Promise<boolean>;
  isBiometricAvailable: () => Promise<boolean>;
} | null = FEATURES.BIOMETRIC
  ? // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('@/features/biometric/biometric')
  : null;

/**
 * Lazy handle to the DFX API client and auth service. The store needs
 * them when rehydrating a persisted DFX session token and when reset
 * clears that session. When `EXPO_PUBLIC_ENABLE_DFX_BACKEND` is off
 * there is no DFX session, so the import is elided and both paths are
 * no-ops.
 */
const dfxModule: {
  dfxApi: {
    setAuthToken: (token: string) => void;
    clearAuthToken: () => void;
  };
  dfxAuthService: {
    adoptStoredToken: (token: string | null) => void;
  };
} | null = FEATURES.DFX_BACKEND
  ? // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('@/features/dfx-backend/services')
  : null;

type AuthState = {
  isOnboarded: boolean;
  isAuthenticated: boolean;
  sessionEpoch: number;
  /** When the user left the app, or null while it is in use. Kept in memory only. */
  awaySince: number | null;
  isDfxAuthenticated: boolean;
  biometricEnabled: boolean;
  pinHash: string | null;
  failedAttempts: number;
  lockedUntil: number | null;
  isHydrated: boolean;
  hydrateError: string | null;

  hydrate: () => Promise<void>;
  setOnboarded: (value: boolean) => Promise<void>;
  setAuthenticated: (value: boolean) => void;
  lockSession: () => void;
  setDfxAuthenticated: (value: boolean) => void;
  setPin: (pin: string) => Promise<void>;
  verifyPin: (pin: string) => Promise<boolean>;
  authenticateBiometric: (options: BiometricPromptOptions) => Promise<boolean>;
  setBiometricEnabled: (enabled: boolean) => Promise<void>;
  reset: () => Promise<void>;
};

export class PinOverwriteNotAllowedError extends Error {
  constructor() {
    super('An existing PIN cannot be replaced while the wallet is locked');
    this.name = 'PinOverwriteNotAllowedError';
  }
}

export class PinSetupInterruptedError extends Error {
  constructor() {
    super('PIN setup was interrupted before the PIN was saved');
    this.name = 'PinSetupInterruptedError';
  }
}

export const FIRST_LOCKOUT_ATTEMPT = 5;
const INITIAL_LOCKOUT_MS = 30_000;
const MAX_LOCKOUT_MS = 60 * 60 * 1000;

export function pinLockoutMs(failedAttempts: number): number {
  if (failedAttempts < FIRST_LOCKOUT_ATTEMPT) return 0;
  return Math.min(
    INITIAL_LOCKOUT_MS * 2 ** (failedAttempts - FIRST_LOCKOUT_ATTEMPT),
    MAX_LOCKOUT_MS,
  );
}

export type PostPinDestination = {
  route: '/(auth)/(tabs)/dashboard' | '/(onboarding)/legal-disclaimer';
  shouldSetOnboarded: boolean;
};

export function getPostPinDestination(
  isOnboarded: boolean,
  legalEnabled: boolean,
): PostPinDestination {
  if (isOnboarded) {
    return { route: '/(auth)/(tabs)/dashboard', shouldSetOnboarded: false };
  }
  if (legalEnabled) {
    return { route: '/(onboarding)/legal-disclaimer', shouldSetOnboarded: false };
  }
  return { route: '/(auth)/(tabs)/dashboard', shouldSetOnboarded: true };
}

const BIOMETRIC_KEY = 'biometricEnabled';

/**
 * PIN verification, PIN setup and reset write the same storage keys. They run
 * one after another, so a PIN saved while a reset is still cleaning up is not
 * removed by it, and a reset never leaves a PIN of an earlier setup behind.
 */
let pinStorageQueue: Promise<void> = Promise.resolve();

function enqueuePinStorage<T>(task: () => Promise<T>): Promise<T> {
  const run = pinStorageQueue.then(task);
  pinStorageQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Best effort: a counter that cannot be removed only makes the next start
 * stricter, so it must not turn a correct or new PIN into a failure.
 */
async function clearPinFailureCounters(): Promise<void> {
  await Promise.allSettled([
    secureStorage.remove(StorageKeys.PIN_FAILED_ATTEMPTS),
    secureStorage.remove(StorageKeys.PIN_LOCKED_UNTIL),
  ]);
}

const RESET_VERIFICATION_KEYS = [
  StorageKeys.IS_ONBOARDED,
  StorageKeys.PIN_HASH,
  StorageKeys.ENCRYPTED_SEED,
  StorageKeys.DFX_AUTH_TOKEN,
  StorageKeys.WALLET_ORIGIN,
  StorageKeys.PASSKEY_CREDENTIAL_ID,
  StorageKeys.PASSKEY_DERIVATION_VERSION,
  StorageKeys.PIN_FAILED_ATTEMPTS,
  StorageKeys.PIN_LOCKED_UNTIL,
] as const;

type ResetCleanupTask = {
  cleanup: () => void | Promise<void>;
  verificationKey?: (typeof RESET_VERIFICATION_KEYS)[number];
};

export const useAuthStore = create<AuthState>((set, get) => ({
  isOnboarded: false,
  isAuthenticated: false,
  sessionEpoch: 0,
  awaySince: null,
  isDfxAuthenticated: false,
  biometricEnabled: false,
  pinHash: null,
  failedAttempts: 0,
  lockedUntil: null,
  isHydrated: false,
  hydrateError: null,

  hydrate: async () => {
    set({ hydrateError: null });
    try {
      const [pinHash, isOnboarded, dfxToken, biometric, failedAttempts, lockedUntil] =
        await Promise.all([
          secureStorage.get(StorageKeys.PIN_HASH),
          secureStorage.get(StorageKeys.IS_ONBOARDED),
          secureStorage.get(StorageKeys.DFX_AUTH_TOKEN),
          secureStorage.get(BIOMETRIC_KEY),
          secureStorage.get(StorageKeys.PIN_FAILED_ATTEMPTS),
          secureStorage.get(StorageKeys.PIN_LOCKED_UNTIL),
        ]);

      const parsedFailedAttempts = failedAttempts === null ? 0 : Number(failedAttempts);
      const hasValidFailedAttempts =
        Number.isSafeInteger(parsedFailedAttempts) && parsedFailedAttempts >= 0;
      const hydratedFailedAttempts = hasValidFailedAttempts
        ? parsedFailedAttempts
        : FIRST_LOCKOUT_ATTEMPT;
      const parsedLockedUntil = lockedUntil === null ? null : Number(lockedUntil);
      const now = Date.now();
      let hydratedLockedUntil: number | null = null;
      if (!hasValidFailedAttempts) {
        hydratedLockedUntil = now + pinLockoutMs(hydratedFailedAttempts);
      } else if (
        parsedLockedUntil !== null &&
        Number.isSafeInteger(parsedLockedUntil) &&
        parsedLockedUntil > now
      ) {
        hydratedLockedUntil = Math.min(parsedLockedUntil, now + MAX_LOCKOUT_MS);
      } else if (
        parsedLockedUntil !== null &&
        Number.isSafeInteger(parsedLockedUntil) &&
        parsedLockedUntil > 0 &&
        parsedLockedUntil <= now
      ) {
        hydratedLockedUntil = null;
      } else if (hydratedFailedAttempts >= FIRST_LOCKOUT_ATTEMPT) {
        hydratedLockedUntil = now + pinLockoutMs(hydratedFailedAttempts);
      }

      // Re-arm both the API client and the auth service with the persisted
      // token so authenticated requests work after a cold start, and so the
      // service's `linkAddress` / `isAuthenticated` checks see the same token
      // the API client is sending out. With the DFX backend deferred there is
      // no client to arm — the persisted token can stay where it is in secure
      // storage until a build with the flag on picks it up.
      if (dfxModule) {
        if (dfxToken) {
          dfxModule.dfxApi.setAuthToken(dfxToken);
          dfxModule.dfxAuthService.adoptStoredToken(dfxToken);
        } else {
          dfxModule.dfxApi.clearAuthToken();
          dfxModule.dfxAuthService.adoptStoredToken(null);
        }
      }

      set({
        pinHash,
        isOnboarded: isOnboarded === 'true',
        isDfxAuthenticated: dfxToken !== null,
        biometricEnabled: biometric === 'true',
        failedAttempts: hydratedFailedAttempts,
        lockedUntil: hydratedLockedUntil,
        isHydrated: true,
        hydrateError: null,
      });
    } catch (error) {
      set({
        hydrateError: error instanceof Error ? error.message : 'Authentication storage unavailable',
        isHydrated: false,
      });
    }
  },

  setOnboarded: async (value) => {
    await secureStorage.set(StorageKeys.IS_ONBOARDED, String(value));
    set({ isOnboarded: value });
  },

  setAuthenticated: (value) =>
    set((state) => ({
      isAuthenticated: value,
      sessionEpoch: state.isAuthenticated && !value ? state.sessionEpoch + 1 : state.sessionEpoch,
      // A time from before this session must not lock it. While the app is away
      // the time starts again instead of ending, so the new session still locks.
      awaySince:
        value && !state.isAuthenticated && state.awaySince !== null ? Date.now() : state.awaySince,
    })),
  lockSession: () =>
    set((state) => ({
      isAuthenticated: false,
      sessionEpoch: state.sessionEpoch + 1,
    })),
  setDfxAuthenticated: (value) => set({ isDfxAuthenticated: value }),

  setPin: async (pin) => {
    const { pinHash, isAuthenticated, sessionEpoch } = get();
    if (pinHash && !isAuthenticated) throw new PinOverwriteNotAllowedError();
    const hash = await hashPin(pin);
    return enqueuePinStorage(async () => {
      const { pinHash: previousHash, sessionEpoch: currentEpoch } = get();
      if (currentEpoch !== sessionEpoch) throw new PinSetupInterruptedError();
      await secureStorage.set(StorageKeys.PIN_HASH, hash);
      if (get().sessionEpoch === sessionEpoch) await clearPinFailureCounters();
      if (get().sessionEpoch !== sessionEpoch) {
        try {
          if (previousHash) {
            await secureStorage.set(StorageKeys.PIN_HASH, previousHash);
          } else {
            await secureStorage.remove(StorageKeys.PIN_HASH);
          }
        } catch {
          // The setup is already being reported as not saved. Keep a failed
          // rollback inside this function.
        }
        throw new PinSetupInterruptedError();
      }
      set({ pinHash: hash, failedAttempts: 0, lockedUntil: null });
    });
  },

  verifyPin: async (pin) => {
    const { pinHash, lockedUntil, sessionEpoch } = get();
    if (!pinHash) return false;
    if (lockedUntil && lockedUntil > Date.now()) return false;

    const capturedHash = pinHash;
    const capturedEpoch = sessionEpoch;
    const sessionStillOwnsPin = () => {
      const state = get();
      return state.sessionEpoch === capturedEpoch && state.pinHash === capturedHash;
    };

    return enqueuePinStorage(async () => {
      if (!sessionStillOwnsPin()) return false;
      const { lockedUntil: currentLockedUntil } = get();
      if (currentLockedUntil && currentLockedUntil > Date.now()) return false;

      const nextAttempts = get().failedAttempts + 1;
      const lockoutMs = pinLockoutMs(nextAttempts);
      const nextLockedUntil = lockoutMs > 0 ? Date.now() + lockoutMs : null;

      try {
        if (!sessionStillOwnsPin()) return false;
        await secureStorage.set(StorageKeys.PIN_FAILED_ATTEMPTS, String(nextAttempts));
        if (!sessionStillOwnsPin()) return false;
        if (nextLockedUntil) {
          await secureStorage.set(StorageKeys.PIN_LOCKED_UNTIL, String(nextLockedUntil));
        } else {
          await secureStorage.remove(StorageKeys.PIN_LOCKED_UNTIL);
        }
      } catch {
        return false;
      }

      const ok = await verifyPinHash(pin, capturedHash);
      if (!sessionStillOwnsPin()) {
        // The hash still belongs to this attempt and only the epoch moved.
        // A replaced or cleared hash keeps the previous early return.
        if (get().pinHash === capturedHash) {
          if (ok) {
            await clearPinFailureCounters();
            set({ failedAttempts: 0, lockedUntil: null });
          } else {
            set({ failedAttempts: nextAttempts, lockedUntil: nextLockedUntil });
          }
        }
        return false;
      }
      if (!ok) {
        set({ failedAttempts: nextAttempts, lockedUntil: nextLockedUntil });
        return false;
      }

      if (!sessionStillOwnsPin()) return false;
      await clearPinFailureCounters();
      if (!sessionStillOwnsPin()) return false;
      set({ failedAttempts: 0, lockedUntil: null });
      if (needsPinRehash(capturedHash)) {
        void (async () => {
          try {
            const migratedHash = await hashPin(pin);
            if (!sessionStillOwnsPin()) return;
            await secureStorage.set(StorageKeys.PIN_HASH, migratedHash);
            if (sessionStillOwnsPin()) set({ pinHash: migratedHash });
          } catch {
            // Authentication succeeded; keep the legacy hash and retry migration
            // on the next successful unlock rather than locking out the user.
          }
        })();
      }
      return true;
    });
  },

  authenticateBiometric: async (options) => {
    if (!biometricModule) return false;
    const { biometricEnabled } = get();
    if (!biometricEnabled) return false;
    const available = await biometricModule.isBiometricAvailable();
    if (!available) return false;
    return biometricModule.authenticateWithBiometric(options);
  },

  setBiometricEnabled: async (enabled) => {
    // Persist the user's preference unconditionally — the lock screen
    // already gates `authenticateBiometric` on a live hardware check
    // before prompting, so saving "enabled = true" on a simulator does
    // no harm. Silently dropping the write here previously made the
    // Settings toggle appear broken (it bounced straight back to off).
    await secureStorage.set(BIOMETRIC_KEY, String(enabled));
    set({ biometricEnabled: enabled });
  },

  reset: () => {
    set((state) => ({ sessionEpoch: state.sessionEpoch + 1 }));
    return enqueuePinStorage(clearWalletAccessData);
  },
}));

async function clearWalletAccessData(): Promise<void> {
  const cleanupTasks: ResetCleanupTask[] = [
    { cleanup: () => secureStorage.remove(StorageKeys.ACCOUNTS) },
    { cleanup: () => secureStorage.remove(StorageKeys.DFX_LINKED_CHAINS) },
    {
      cleanup: () => secureStorage.remove(StorageKeys.PIN_HASH),
      verificationKey: StorageKeys.PIN_HASH,
    },
    {
      cleanup: () => secureStorage.remove(StorageKeys.IS_ONBOARDED),
      verificationKey: StorageKeys.IS_ONBOARDED,
    },
    {
      cleanup: () => secureStorage.remove(StorageKeys.ENCRYPTED_SEED),
      verificationKey: StorageKeys.ENCRYPTED_SEED,
    },
    {
      cleanup: () => secureStorage.remove(StorageKeys.DFX_AUTH_TOKEN),
      verificationKey: StorageKeys.DFX_AUTH_TOKEN,
    },
    {
      cleanup: () => secureStorage.remove(StorageKeys.WALLET_ORIGIN),
      verificationKey: StorageKeys.WALLET_ORIGIN,
    },
    {
      cleanup: () => secureStorage.remove(StorageKeys.PASSKEY_CREDENTIAL_ID),
      verificationKey: StorageKeys.PASSKEY_CREDENTIAL_ID,
    },
    {
      cleanup: () => secureStorage.remove(StorageKeys.PASSKEY_DERIVATION_VERSION),
      verificationKey: StorageKeys.PASSKEY_DERIVATION_VERSION,
    },
    {
      cleanup: () => secureStorage.remove(StorageKeys.PIN_FAILED_ATTEMPTS),
      verificationKey: StorageKeys.PIN_FAILED_ATTEMPTS,
    },
    {
      cleanup: () => secureStorage.remove(StorageKeys.PIN_LOCKED_UNTIL),
      verificationKey: StorageKeys.PIN_LOCKED_UNTIL,
    },
    { cleanup: () => secureStorage.remove(StorageKeys.WALLET_TYPE) },
    { cleanup: () => secureStorage.remove(BIOMETRIC_KEY) },
  ];
  if (dfxModule) {
    cleanupTasks.push(
      { cleanup: () => dfxModule.dfxApi.clearAuthToken() },
      { cleanup: () => dfxModule.dfxAuthService.adoptStoredToken(null) },
    );
  }

  const failures: unknown[] = [];
  try {
    const results = await Promise.all(
      cleanupTasks.map(async (task) => {
        try {
          await task.cleanup();
          return { status: 'fulfilled' as const, task };
        } catch (reason) {
          return { status: 'rejected' as const, task, reason };
        }
      }),
    );
    const criticalRemovalFailures = new Map<(typeof RESET_VERIFICATION_KEYS)[number], unknown>();
    results.forEach((result) => {
      if (result.status !== 'rejected') return;
      const verificationKey = result.task.verificationKey;
      if (verificationKey) {
        criticalRemovalFailures.set(verificationKey, result.reason);
      } else {
        failures.push(result.reason);
      }
    });

    const verificationResults = await Promise.all(
      RESET_VERIFICATION_KEYS.map(async (key) => {
        try {
          const storedValue = await secureStorage.get(key);
          if (storedValue !== null) {
            await secureStorage.remove(key);
            if ((await secureStorage.get(key)) !== null) {
              throw new Error(`Secure storage key remained after reset: ${key}`);
            }
          }
          return { key, status: 'fulfilled' as const };
        } catch (reason) {
          return { key, status: 'rejected' as const, reason };
        }
      }),
    );
    verificationResults.forEach((result) => {
      if (result.status !== 'rejected') return;
      const verificationKey = result.key;
      if (criticalRemovalFailures.has(verificationKey)) {
        failures.push(criticalRemovalFailures.get(verificationKey));
      }
      failures.push(result.reason);
    });
  } finally {
    useAuthStore.setState({
      isOnboarded: false,
      isAuthenticated: false,
      isDfxAuthenticated: false,
      biometricEnabled: false,
      pinHash: null,
      failedAttempts: 0,
      lockedUntil: null,
      hydrateError: null,
    });
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, 'Failed to clear all wallet access data');
  }
}
