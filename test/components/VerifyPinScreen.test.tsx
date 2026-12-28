import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

jest.mock('@/config/features', () => ({
  FEATURES: { BIOMETRIC: true, DFX_BACKEND: false, LEGAL: true },
}));
const { FEATURES: mockFeatures } = jest.requireMock('@/config/features') as {
  FEATURES: { BIOMETRIC: boolean; DFX_BACKEND: boolean; LEGAL: boolean };
};

const mockReplace = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ replace: mockReplace }),
}));

const mockUnlock = jest.fn();
jest.mock('@tetherto/wdk-react-native-core', () => ({
  useWalletManager: () => ({ unlock: mockUnlock }),
}));

const mockVerifyPin = jest.fn();
const mockSetAuthenticated = jest.fn();
const mockSetOnboarded = jest.fn();
const mockAuthenticateBiometric = jest.fn();
const mockAuthState: {
  biometricEnabled: boolean;
  failedAttempts: number;
  isOnboarded: boolean;
  lockedUntil: number | null;
  pinHash: string | null;
  sessionEpoch: number;
} = {
  biometricEnabled: false,
  failedAttempts: 0,
  isOnboarded: true,
  lockedUntil: null,
  pinHash: 'pin$argon2id$current',
  sessionEpoch: 0,
};
jest.mock('@/store', () => {
  const useAuthStore = Object.assign(
    () => ({
      verifyPin: mockVerifyPin,
      setAuthenticated: mockSetAuthenticated,
      authenticateBiometric: mockAuthenticateBiometric,
      biometricEnabled: mockAuthState.biometricEnabled,
      failedAttempts: mockAuthState.failedAttempts,
      isOnboarded: mockAuthState.isOnboarded,
      lockedUntil: mockAuthState.lockedUntil,
      pinHash: mockAuthState.pinHash,
      setOnboarded: mockSetOnboarded,
    }),
    {
      getState: () => ({
        biometricEnabled: mockAuthState.biometricEnabled,
        failedAttempts: mockAuthState.failedAttempts,
        isOnboarded: mockAuthState.isOnboarded,
        lockedUntil: mockAuthState.lockedUntil,
        pinHash: mockAuthState.pinHash,
        sessionEpoch: mockAuthState.sessionEpoch,
      }),
    },
  );
  return { useAuthStore };
});

jest.mock('expo-haptics', () => ({
  notificationAsync: jest.fn(),
  NotificationFeedbackType: { Success: 'success', Error: 'error' },
}));

// eslint-disable-next-line import/first
import VerifyPinScreen from '../../src/features/pin/VerifyPinScreenImpl';
// eslint-disable-next-line import/first
import { GlassPill } from '../../src/components/GlassPill';

async function enterPin(getByTestId: (id: string) => unknown, digits: string) {
  for (const d of digits) {
    await act(async () => {
      fireEvent.press(getByTestId(`pin-key-${d}`) as Parameters<typeof fireEvent.press>[0]);
    });
  }
}

describe('VerifyPinScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReplace.mockReset();
    mockSetAuthenticated.mockReset();
    mockSetOnboarded.mockReset();
    mockSetOnboarded.mockResolvedValue(undefined);
    mockVerifyPin.mockReset();
    mockUnlock.mockReset();
    mockAuthenticateBiometric.mockReset();
    mockVerifyPin.mockResolvedValue(false);
    mockUnlock.mockResolvedValue(undefined);
    mockAuthenticateBiometric.mockResolvedValue(false);
    mockFeatures.LEGAL = true;
    mockAuthState.biometricEnabled = false;
    mockAuthState.failedAttempts = 0;
    mockAuthState.isOnboarded = true;
    mockAuthState.lockedUntil = null;
    mockAuthState.pinHash = 'pin$argon2id$current';
    mockAuthState.sessionEpoch = 0;
    jest.spyOn(global, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 0;
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('verifies the 6-digit PIN, authenticates and unlocks the wallet on success', async () => {
    mockVerifyPin.mockResolvedValue(true);
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');

    expect(mockVerifyPin).toHaveBeenCalledWith('123456');
    expect(mockSetAuthenticated).toHaveBeenCalledWith(true);
    expect(mockUnlock).toHaveBeenCalledWith('default');
    expect(mockReplace).toHaveBeenCalledWith('/(auth)/(tabs)/dashboard');
  });

  it('routes successful PIN verification to legal when onboarding is incomplete', async () => {
    mockAuthState.isOnboarded = false;
    mockVerifyPin.mockResolvedValue(true);
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');

    expect(mockSetOnboarded).not.toHaveBeenCalled();
    expect(mockSetAuthenticated).toHaveBeenCalledWith(true);
    expect(mockReplace).toHaveBeenCalledWith('/(onboarding)/legal-disclaimer');
  });

  it('completes onboarding before the dashboard when legal is disabled', async () => {
    mockFeatures.LEGAL = false;
    mockAuthState.isOnboarded = false;
    mockVerifyPin.mockResolvedValue(true);
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');

    expect(mockSetOnboarded).toHaveBeenCalledWith(true);
    expect(mockSetAuthenticated).toHaveBeenCalledWith(true);
    expect(mockReplace).toHaveBeenCalledWith('/(auth)/(tabs)/dashboard');
    expect(mockSetOnboarded.mock.invocationCallOrder[0]).toBeLessThan(
      mockReplace.mock.invocationCallOrder[0]!,
    );
  });

  it('shows an error and allows retry when finishing authentication rejects', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockFeatures.LEGAL = false;
    mockAuthState.isOnboarded = false;
    mockVerifyPin.mockResolvedValue(true);
    mockSetOnboarded.mockImplementationOnce(async () => {
      throw new Error('keychain unavailable');
    });
    const { getByTestId, queryByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');

    await waitFor(() =>
      expect(getByTestId('verify-pin-error').children.join('')).toBe('pin.finishError'),
    );
    expect(queryByTestId('pin-processing-overlay')).toBeNull();
    expect(mockSetAuthenticated).toHaveBeenCalledWith(false);
    expect(mockReplace).not.toHaveBeenCalled();

    await enterPin(getByTestId, '123456');

    expect(mockVerifyPin).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/(auth)/(tabs)/dashboard'));
    warn.mockRestore();
  });

  it('authenticates only after the wallet unlock resolves', async () => {
    mockVerifyPin.mockResolvedValue(true);
    const calls: string[] = [];
    let resolveUnlock: () => void = () => {};
    mockUnlock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUnlock = resolve;
          calls.push('unlock');
        }),
    );
    mockSetAuthenticated.mockImplementation(() => void calls.push('auth'));
    mockReplace.mockImplementation(() => void calls.push('route'));

    const { getByTestId } = render(<VerifyPinScreen />);
    await enterPin(getByTestId, '123456');

    // Unlock is still pending: neither auth nor navigation may have happened.
    expect(calls).toEqual(['unlock']);

    await act(async () => {
      resolveUnlock();
    });

    expect(calls).toEqual(['unlock', 'auth', 'route']);
  });

  it('only submits once the 6th digit is entered', async () => {
    const { getByTestId } = render(<VerifyPinScreen />);
    await enterPin(getByTestId, '12345');
    expect(mockVerifyPin).not.toHaveBeenCalled();
    await enterPin(getByTestId, '6');
    expect(mockVerifyPin).toHaveBeenCalledTimes(1);
  });

  it('requires explicit submit for 4- and 5-digit legacy PINs', async () => {
    mockAuthState.pinHash = 'abcdef';
    const { getByTestId } = render(<VerifyPinScreen />);

    expect(getByTestId('verify-pin-submit').props.accessibilityState?.disabled).toBe(true);
    await enterPin(getByTestId, '123');
    expect(getByTestId('verify-pin-submit').props.accessibilityState?.disabled).toBe(true);
    await enterPin(getByTestId, '4');
    expect(getByTestId('verify-pin-submit').props.accessibilityState?.disabled).toBeFalsy();
    expect(mockVerifyPin).not.toHaveBeenCalled();
    await enterPin(getByTestId, '5');
    expect(getByTestId('verify-pin-submit').props.accessibilityState?.disabled).toBeFalsy();
    expect(mockVerifyPin).not.toHaveBeenCalled();
  });

  it('submits a 4-digit legacy PIN once and shows the error', async () => {
    mockAuthState.pinHash = 'abcdef';
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '1234');
    await act(async () => {
      fireEvent.press(getByTestId('verify-pin-submit'));
    });

    expect(mockVerifyPin).toHaveBeenCalledTimes(1);
    expect(mockVerifyPin.mock.calls[0]).toEqual(['1234']);
    expect(getByTestId('verify-pin-error')).toBeTruthy();
  });

  it('shows the processing overlay while a legacy submit is pending', async () => {
    mockAuthState.pinHash = 'abcdef';
    mockVerifyPin.mockImplementation(() => new Promise<boolean>(() => undefined));
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '1234');
    await act(async () => {
      fireEvent.press(getByTestId('verify-pin-submit'));
    });

    expect(getByTestId('pin-processing-overlay')).toBeTruthy();
    expect(getByTestId('verify-pin-submit').props.accessibilityState?.disabled).toBe(true);
  });

  it('ignores further digits while a successful legacy unlock is pending', async () => {
    let resolveUnlock: () => void = () => undefined;
    mockAuthState.pinHash = 'abcdef';
    mockVerifyPin.mockImplementation(async (pin: string) => pin === '1234');
    mockUnlock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUnlock = resolve;
        }),
    );
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '1234');
    await act(async () => {
      fireEvent.press(getByTestId('verify-pin-submit'));
    });
    expect(mockUnlock).toHaveBeenCalledTimes(1);

    await enterPin(getByTestId, '56');

    expect(mockVerifyPin).toHaveBeenCalledTimes(1);
    expect(mockVerifyPin).not.toHaveBeenCalledWith('123456');

    await act(async () => resolveUnlock());

    await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
  });

  it.each(['1234', '12345'])('unlocks a valid %s legacy PIN via submit', async (legacyPin) => {
    mockAuthState.pinHash = 'abcdef';
    mockVerifyPin.mockImplementation(async (pin: string) => pin === legacyPin);
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, legacyPin);
    await act(async () => {
      fireEvent.press(getByTestId('verify-pin-submit'));
    });

    expect(mockVerifyPin.mock.calls).toEqual([[legacyPin]]);
    expect(mockSetAuthenticated).toHaveBeenCalledWith(true);
    expect(mockUnlock).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledTimes(1);
  });

  it('auto-verifies a 6-digit legacy PIN exactly once and shows the remaining attempts', async () => {
    mockAuthState.pinHash = 'abcdef';
    mockVerifyPin.mockImplementation(async () => {
      mockAuthState.failedAttempts += 1;
      return false;
    });
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');

    expect(mockVerifyPin.mock.calls).toEqual([['123456']]);
    expect(mockAuthState.failedAttempts).toBe(1);
    expect(getByTestId('verify-pin-error').children.join('')).toBe(
      'pin.incorrectAttemptsLeft:{"count":4}',
    );
  });

  it('shows the processing overlay while final PIN verification is pending', async () => {
    mockVerifyPin.mockImplementation(() => new Promise<boolean>(() => undefined));
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');

    expect(getByTestId('pin-processing-overlay')).toBeTruthy();
  });

  it('hides the processing overlay again after a wrong PIN', async () => {
    let resolveVerification: (value: boolean) => void = () => undefined;
    mockVerifyPin.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveVerification = resolve;
        }),
    );
    const { getByTestId, queryByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');
    expect(getByTestId('pin-processing-overlay')).toBeTruthy();

    await act(async () => {
      resolveVerification(false);
    });

    await waitFor(() => expect(queryByTestId('pin-processing-overlay')).toBeNull());
    expect(getByTestId('verify-pin-error')).toBeTruthy();
  });

  it('does not submit or show the overlay for a partial PIN', async () => {
    mockVerifyPin.mockImplementation(() => new Promise<boolean>(() => undefined));
    const { getByTestId, queryByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '1234');

    expect(mockVerifyPin).not.toHaveBeenCalled();
    expect(queryByTestId('pin-processing-overlay')).toBeNull();
  });

  it('hides the overlay when wallet unlock throws', async () => {
    let rejectUnlock: (reason?: unknown) => void = () => undefined;
    mockVerifyPin.mockResolvedValue(true);
    mockUnlock.mockImplementation(
      () =>
        new Promise<void>((_, reject) => {
          rejectUnlock = reject;
        }),
    );
    const { getByTestId, queryByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');
    expect(getByTestId('pin-processing-overlay')).toBeTruthy();

    await act(async () => {
      rejectUnlock(new Error('wallet unavailable'));
    });

    await waitFor(() => expect(queryByTestId('pin-processing-overlay')).toBeNull());
  });

  it('shows the error feedback and does not authenticate on a wrong PIN', async () => {
    mockVerifyPin.mockResolvedValue(false);
    const { getByTestId, queryByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '000000');

    expect(getByTestId('verify-pin-error')).toBeTruthy();
    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    expect(mockUnlock).not.toHaveBeenCalled();
    expect(queryByTestId('verify-pin-locked')).toBeNull();
  });

  it('shows the PIN error instead of crashing when verifyPin throws', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockVerifyPin.mockRejectedValue(new Error('keystore unavailable'));
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '111111');

    expect(getByTestId('verify-pin-error').children.join('')).toBe(
      'pin.incorrectAttemptsLeft:{"count":5}',
    );
    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('stays fail-closed when the wallet unlock rejects a correct PIN', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockVerifyPin.mockResolvedValue(true);
    mockUnlock.mockRejectedValue(new Error('secret unlock detail'));
    const { getByTestId, queryByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');

    const message = getByTestId('verify-pin-unlock-error').children.join('');
    // The screen renders the generic i18n message; nothing from the thrown
    // error reaches the UI.
    expect(message).toBe('pin.unlockFailed');
    expect(message).not.toContain('secret unlock detail');
    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    // The user stays on the verify screen and can retry.
    expect(getByTestId('verify-pin-screen')).toBeTruthy();
    expect(queryByTestId('verify-pin-recovery-button')).toBeTruthy();
    warn.mockRestore();
  });

  it('routes the recovery button to the restore-wallet screen', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockVerifyPin.mockResolvedValue(true);
    mockUnlock.mockRejectedValue(new Error('worklet not booted'));
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');
    await act(async () => {
      fireEvent.press(getByTestId('verify-pin-recovery-button'));
    });

    expect(mockReplace).toHaveBeenCalledWith('/(onboarding)/restore-wallet');
    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('stays fail-closed when a successful biometric is followed by a rejected unlock', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockAuthState.biometricEnabled = true;
    mockAuthenticateBiometric.mockResolvedValue(true);
    mockUnlock.mockRejectedValue(new Error('worklet not booted'));
    const { getByTestId } = render(<VerifyPinScreen />);

    await waitFor(() => expect(mockUnlock).toHaveBeenCalledWith('default'));

    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(getByTestId('verify-pin-unlock-error')).toBeTruthy();
    expect(getByTestId('verify-pin-recovery-button')).toBeTruthy();
    warn.mockRestore();
  });

  it('ignores PIN digits while biometric wallet unlock is pending', async () => {
    mockAuthState.biometricEnabled = true;
    mockAuthenticateBiometric.mockResolvedValue(true);
    let resolveUnlock: () => void = () => undefined;
    mockUnlock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUnlock = resolve;
        }),
    );
    const { getByTestId } = render(<VerifyPinScreen />);
    await waitFor(() => expect(mockUnlock).toHaveBeenCalled());
    await enterPin(getByTestId, '123456');
    expect(mockVerifyPin).not.toHaveBeenCalled();
    await act(async () => resolveUnlock());
  });

  it('disables the legacy submit while biometric wallet unlock is pending', async () => {
    mockAuthState.pinHash = 'abcdef';
    mockAuthState.biometricEnabled = true;
    mockAuthenticateBiometric.mockResolvedValueOnce(false).mockResolvedValue(true);
    let resolveUnlock: () => void = () => undefined;
    mockUnlock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUnlock = resolve;
        }),
    );
    const { getByTestId } = render(<VerifyPinScreen />);
    await waitFor(() => expect(mockAuthenticateBiometric).toHaveBeenCalledTimes(1));
    await enterPin(getByTestId, '1234');
    expect(getByTestId('verify-pin-submit').props.accessibilityState?.disabled).toBeFalsy();

    await act(async () => {
      fireEvent.press(getByTestId('verify-pin-biometric-button'));
    });
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(1));
    expect(getByTestId('verify-pin-submit').props.accessibilityState?.disabled).toBe(true);
    await act(async () => {
      fireEvent.press(getByTestId('verify-pin-submit'));
    });

    expect(mockVerifyPin).not.toHaveBeenCalled();
    await act(async () => resolveUnlock());
  });

  it('does not authenticate if a PIN lock starts while onboarding is saved', async () => {
    mockFeatures.LEGAL = false;
    mockAuthState.isOnboarded = false;
    mockVerifyPin.mockResolvedValue(true);
    let resolveOnboarded: () => void = () => undefined;
    mockSetOnboarded.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveOnboarded = resolve;
        }),
    );
    const { getByTestId } = render(<VerifyPinScreen />);
    await enterPin(getByTestId, '123456');
    await waitFor(() => expect(mockSetOnboarded).toHaveBeenCalledWith(true));
    mockAuthState.lockedUntil = Date.now() + 60_000;
    await act(async () => resolveOnboarded());
    expect(mockSetAuthenticated).not.toHaveBeenCalledWith(true);
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('authenticates and navigates after a successful biometric unlock', async () => {
    mockAuthState.biometricEnabled = true;
    mockAuthenticateBiometric.mockResolvedValue(true);
    const { getByTestId } = render(<VerifyPinScreen />);

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/(auth)/(tabs)/dashboard'));

    expect(mockSetAuthenticated).toHaveBeenCalledWith(true);
    expect(mockAuthenticateBiometric).toHaveBeenCalledWith({
      promptMessage: 'biometric.prompt',
      cancelLabel: 'biometric.usePin',
    });
    expect(getByTestId('verify-pin-screen')).toBeTruthy();
  });

  it('shows remaining attempts from persistent state after an incorrect PIN', async () => {
    mockAuthState.failedAttempts = 3;
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '999999');

    expect(getByTestId('verify-pin-error').children.join('')).toBe(
      'pin.incorrectAttemptsLeft:{"count":2}',
    );
  });

  it('shows a ticking persistent lockout, blocks PIN input and clears its timer', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-10-01T00:00:00Z'));
    mockAuthState.failedAttempts = 5;
    mockAuthState.lockedUntil = Date.now() + 30_000;
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval');
    const { getByTestId, unmount } = render(<VerifyPinScreen />);

    expect(getByTestId('verify-pin-locked').children.join('')).toBe('pin.lockedFor:{"count":30}');
    expect(getByTestId('pin-key-1').props.accessibilityState?.disabled).toBe(true);
    expect(getByTestId('pin-key-delete').props.accessibilityState?.disabled).toBe(true);
    fireEvent.press(getByTestId('pin-key-1'));
    expect(mockVerifyPin).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(1_000);
    });
    expect(getByTestId('verify-pin-locked').children.join('')).toBe('pin.lockedFor:{"count":29}');

    unmount();
    expect(clearIntervalSpy).toHaveBeenCalled();
  });

  it('disables the legacy submit when the store reports a lockout', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-10-01T00:00:00Z'));
    mockAuthState.pinHash = 'abcdef';
    const view = render(<VerifyPinScreen />);

    await enterPin(view.getByTestId, '1234');
    expect(view.getByTestId('verify-pin-submit').props.accessibilityState?.disabled).toBeFalsy();

    mockAuthState.failedAttempts = 5;
    mockAuthState.lockedUntil = Date.now() + 30_000;
    view.rerender(<VerifyPinScreen />);

    expect(view.getByTestId('verify-pin-locked')).toBeTruthy();
    expect(view.getByTestId('pin-key-1').props.accessibilityState?.disabled).toBe(true);
    expect(view.getByTestId('verify-pin-submit').props.accessibilityState?.disabled).toBe(true);
  });

  it('does not unlock when a lockout lands while the biometric prompt is pending', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockAuthState.biometricEnabled = true;
    let resolvePrompt: (success: boolean) => void = () => undefined;
    mockAuthenticateBiometric.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePrompt = resolve;
        }),
    );
    const view = render(<VerifyPinScreen />);

    await waitFor(() => expect(mockAuthenticateBiometric).toHaveBeenCalledTimes(1));
    mockAuthState.lockedUntil = Date.now() + 60_000;
    view.rerender(<VerifyPinScreen />);
    expect(view.getByTestId('verify-pin-locked')).toBeTruthy();

    await act(async () => {
      resolvePrompt(true);
    });

    expect(mockUnlock).not.toHaveBeenCalled();
    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(view.getByTestId('verify-pin-locked')).toBeTruthy();
    expect(view.getByTestId('verify-pin-screen')).toBeTruthy();
    expect(view.getByTestId('pin-key-1').props.accessibilityState?.disabled).toBe(true);
    expect(warn).not.toHaveBeenCalledWith(
      'verify: biometric authentication failed',
      expect.anything(),
    );
    expect(warn).not.toHaveBeenCalledWith('verify: biometric unlock failed', expect.anything());
    view.unmount();
    warn.mockRestore();
  });

  it('does not prompt biometrics on mount while locked out', async () => {
    mockAuthState.biometricEnabled = true;
    mockAuthState.lockedUntil = Date.now() + 60_000;
    render(<VerifyPinScreen />);
    await act(async () => {});
    expect(mockAuthenticateBiometric).not.toHaveBeenCalled();
  });

  it('does not prompt biometrics when a correct PIN clears an expired lockout', async () => {
    // Keeps the requestAnimationFrame stub from beforeEach, which PIN entry needs.
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame'] });
    jest.setSystemTime(new Date('2026-10-01T00:00:00Z'));
    mockAuthState.biometricEnabled = true;
    mockAuthState.lockedUntil = Date.now() + 30_000;
    mockVerifyPin.mockImplementation(async () => {
      mockAuthState.lockedUntil = null;
      return true;
    });
    let resolveUnlock: () => void = () => undefined;
    mockUnlock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUnlock = resolve;
        }),
    );
    const view = render(<VerifyPinScreen />);
    act(() => {
      jest.advanceTimersByTime(31_000);
    });
    expect(view.queryByTestId('verify-pin-locked')).toBeNull();

    await enterPin(view.getByTestId, '123456');
    expect(mockUnlock).toHaveBeenCalledTimes(1);
    view.rerender(<VerifyPinScreen />);
    await act(async () => {});
    expect(mockAuthenticateBiometric).not.toHaveBeenCalled();

    // The button does not start a second unlock either.
    await act(async () => {
      fireEvent.press(view.getByTestId('verify-pin-biometric-button'));
    });
    expect(mockAuthenticateBiometric).not.toHaveBeenCalled();

    await act(async () => resolveUnlock());
    expect(mockUnlock).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledWith('/(auth)/(tabs)/dashboard');
  });

  it('auto-prompts biometric unlock on mount when enabled', async () => {
    mockAuthState.biometricEnabled = true;
    const { getByTestId, getByLabelText, UNSAFE_getByType } = render(<VerifyPinScreen />);
    await waitFor(() => expect(mockAuthenticateBiometric).toHaveBeenCalledTimes(1));
    expect(getByTestId('verify-pin-biometric-button')).toBeTruthy();
    // The biometric CTA renders on the shared glass pill module instead of
    // a one-off opaque pill (JK: "alle Karten ... müssen Glas design haben").
    expect(UNSAFE_getByType(GlassPill)).toBeTruthy();
    // Regression: switching the CTA from a plain Pressable to GlassPill (G3)
    // silently dropped `accessibilityRole`/`accessibilityLabel` since the
    // module had no a11y passthrough yet — restored now that it does (G5).
    expect(getByTestId('verify-pin-biometric-button').props.accessibilityRole).toBe('button');
    expect(getByLabelText('pin.biometricCta')).toBeTruthy();
  });

  it('does not prompt biometrics when disabled', async () => {
    mockAuthState.biometricEnabled = false;
    const { queryByTestId } = render(<VerifyPinScreen />);
    await act(async () => {}); // flush mount effects
    expect(mockAuthenticateBiometric).not.toHaveBeenCalled();
    expect(queryByTestId('verify-pin-biometric-button')).toBeNull();
  });

  it('does not authenticate when the session epoch changes while wallet unlock is pending', async () => {
    mockFeatures.LEGAL = false;
    mockAuthState.isOnboarded = false;
    mockVerifyPin.mockResolvedValue(true);
    let resolveUnlock: () => void = () => undefined;
    mockUnlock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUnlock = resolve;
        }),
    );
    const { getByTestId, queryByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');
    expect(mockUnlock).toHaveBeenCalledWith('default');
    mockAuthState.sessionEpoch = 1;

    await act(async () => {
      resolveUnlock();
    });

    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockSetOnboarded).not.toHaveBeenCalled();
    expect(queryByTestId('verify-pin-error')).toBeNull();
    expect(queryByTestId('pin-processing-overlay')).toBeNull();

    mockUnlock.mockResolvedValue(undefined);
    await enterPin(getByTestId, '654321');
    expect(mockVerifyPin).toHaveBeenLastCalledWith('654321');
    expect(mockVerifyPin).toHaveBeenCalledTimes(2);
  });

  it('does not show an incorrect-PIN error when verification fails because the session changed', async () => {
    mockVerifyPin.mockImplementationOnce(async () => {
      mockAuthState.sessionEpoch = 1;
      return false;
    });
    const { getByTestId, queryByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');

    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(queryByTestId('verify-pin-error')).toBeNull();
    expect(queryByTestId('pin-processing-overlay')).toBeNull();
    await enterPin(getByTestId, '654321');
    expect(mockVerifyPin).toHaveBeenCalledTimes(2);
    expect(mockVerifyPin).toHaveBeenLastCalledWith('654321');
  });

  it('does not authenticate when the session epoch changes while biometric unlock is pending', async () => {
    mockFeatures.LEGAL = false;
    mockAuthState.isOnboarded = false;
    mockAuthState.biometricEnabled = true;
    mockAuthenticateBiometric.mockResolvedValue(true);
    let resolveUnlock: () => void = () => undefined;
    mockUnlock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUnlock = resolve;
        }),
    );
    const { queryByTestId } = render(<VerifyPinScreen />);

    await waitFor(() => expect(mockUnlock).toHaveBeenCalledWith('default'));
    mockAuthState.sessionEpoch = 1;
    await act(async () => {
      resolveUnlock();
    });

    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockSetOnboarded).not.toHaveBeenCalled();
    expect(queryByTestId('verify-pin-error')).toBeNull();
  });

  it('does not unlock when the session epoch changes while the biometric prompt is pending', async () => {
    mockAuthState.biometricEnabled = true;
    let resolvePrompt: (success: boolean) => void = () => undefined;
    mockAuthenticateBiometric.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePrompt = resolve;
        }),
    );
    const { queryByTestId } = render(<VerifyPinScreen />);

    await waitFor(() => expect(mockAuthenticateBiometric).toHaveBeenCalledTimes(1));
    mockAuthState.sessionEpoch = 1;
    await act(async () => {
      resolvePrompt(true);
    });

    expect(mockUnlock).not.toHaveBeenCalled();
    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(queryByTestId('verify-pin-error')).toBeNull();
  });

  it('does not authenticate when a PIN lockout is active after wallet unlock', async () => {
    mockVerifyPin.mockResolvedValue(true);
    let resolveUnlock: () => void = () => undefined;
    mockUnlock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUnlock = resolve;
        }),
    );
    const { getByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledWith('default'));
    mockAuthState.lockedUntil = Date.now() + 60_000;
    await act(async () => {
      resolveUnlock();
    });

    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('does not authenticate when a PIN lockout is active after biometric wallet unlock', async () => {
    mockAuthState.biometricEnabled = true;
    mockAuthenticateBiometric.mockResolvedValue(true);
    let resolveUnlock: () => void = () => undefined;
    mockUnlock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUnlock = resolve;
        }),
    );
    render(<VerifyPinScreen />);

    await waitFor(() => expect(mockUnlock).toHaveBeenCalledWith('default'));
    mockAuthState.lockedUntil = Date.now() + 60_000;
    await act(async () => {
      resolveUnlock();
    });

    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('does not authenticate when the session epoch changes while onboarding is saved', async () => {
    mockFeatures.LEGAL = false;
    mockAuthState.isOnboarded = false;
    mockVerifyPin.mockResolvedValue(true);
    let resolveOnboarded: () => void = () => undefined;
    mockSetOnboarded.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveOnboarded = resolve;
        }),
    );
    const { getByTestId, queryByTestId } = render(<VerifyPinScreen />);

    await enterPin(getByTestId, '123456');
    await waitFor(() => expect(mockSetOnboarded).toHaveBeenCalledWith(true));
    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    mockAuthState.sessionEpoch = 1;

    await act(async () => {
      resolveOnboarded();
    });

    expect(mockSetAuthenticated).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(queryByTestId('verify-pin-error')).toBeNull();
    expect(queryByTestId('pin-processing-overlay')).toBeNull();
  });
});
