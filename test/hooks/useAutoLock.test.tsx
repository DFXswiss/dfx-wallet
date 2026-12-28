import { AppState, type AppStateStatus } from 'react-native';
import { act, render } from '@testing-library/react-native';

const originalCurrentState = Object.getOwnPropertyDescriptor(AppState, 'currentState');

function setCurrentAppState(value: AppStateStatus): void {
  Object.defineProperty(AppState, 'currentState', {
    value,
    configurable: true,
    writable: true,
  });
}

jest.mock('@/config/features', () => ({ FEATURES: { PIN: true } }));

jest.mock('expo-secure-store', () => ({
  setItemAsync: async () => undefined,
  getItemAsync: async () => null,
  deleteItemAsync: async () => undefined,
}));

// eslint-disable-next-line import/first
import { AUTO_LOCK_AFTER_MS, useAutoLock } from '@/hooks/useAutoLock';
// eslint-disable-next-line import/first
import { useAuthStore } from '@/store/auth';

function AutoLockHarness() {
  useAutoLock();
  return null;
}

describe('useAutoLock', () => {
  let listener: ((state: AppStateStatus) => void) | undefined;
  const remove = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    listener = undefined;
    remove.mockReset();
    useAuthStore.setState({ isAuthenticated: false, sessionEpoch: 0, awaySince: null });
    setCurrentAppState('active');
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, nextListener) => {
      listener = nextListener;
      return { remove };
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalCurrentState) {
      Object.defineProperty(AppState, 'currentState', originalCurrentState);
    }
  });

  it('increases the session epoch after the lock window while signed out', () => {
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    render(<AutoLockHarness />);

    act(() => listener?.('background'));
    now.mockReturnValue(1_000 + AUTO_LOCK_AFTER_MS + 1);
    act(() => listener?.('active'));

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().sessionEpoch).toBe(1);
  });

  it('locks at exactly sixty seconds and clears the background timestamp', () => {
    useAuthStore.setState({ isAuthenticated: true });
    expect(AUTO_LOCK_AFTER_MS).toBe(60_000);
    const now = jest.spyOn(Date, 'now').mockReturnValue(2_000);
    render(<AutoLockHarness />);

    act(() => listener?.('background'));
    now.mockReturnValue(2_000 + AUTO_LOCK_AFTER_MS);
    act(() => listener?.('active'));

    expect(useAuthStore.getState().sessionEpoch).toBe(1);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);

    now.mockReturnValue(2_000 + AUTO_LOCK_AFTER_MS * 2);
    act(() => listener?.('active'));

    expect(useAuthStore.getState().sessionEpoch).toBe(1);
  });

  it('treats a mount that is already backgrounded as the start of the lock window', () => {
    setCurrentAppState('background');
    const now = jest.spyOn(Date, 'now').mockReturnValue(4_000);
    render(<AutoLockHarness />);

    now.mockReturnValue(4_000 + AUTO_LOCK_AFTER_MS);
    act(() => listener?.('active'));

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().sessionEpoch).toBe(1);
  });

  it('does not increase the session epoch when the app returns before the window elapses', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(5_000);
    render(<AutoLockHarness />);

    act(() => listener?.('background'));
    now.mockReturnValue(5_000 + AUTO_LOCK_AFTER_MS - 1);
    act(() => listener?.('active'));

    expect(useAuthStore.getState().sessionEpoch).toBe(0);
  });

  it('does not lock when a backgrounded mount returns before the window elapses', () => {
    setCurrentAppState('background');
    const now = jest.spyOn(Date, 'now').mockReturnValue(6_000);
    render(<AutoLockHarness />);

    now.mockReturnValue(6_000 + AUTO_LOCK_AFTER_MS - 1);
    act(() => listener?.('active'));

    expect(useAuthStore.getState().sessionEpoch).toBe(0);
  });

  it('starts the lock window when mounted inactive', () => {
    setCurrentAppState('inactive');
    const now = jest.spyOn(Date, 'now').mockReturnValue(7_000);
    render(<AutoLockHarness />);

    now.mockReturnValue(7_000 + AUTO_LOCK_AFTER_MS + 1);
    act(() => listener?.('active'));

    expect(useAuthStore.getState().sessionEpoch).toBe(1);
  });

  it('locks after an inactive transition reaches the threshold', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(3_000);
    render(<AutoLockHarness />);

    act(() => listener?.('inactive'));
    now.mockReturnValue(3_000 + AUTO_LOCK_AFTER_MS + 1);
    act(() => listener?.('active'));

    expect(useAuthStore.getState().sessionEpoch).toBe(1);
  });

  it('does not lock when inactive for less than the threshold', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(8_000);
    render(<AutoLockHarness />);
    act(() => listener?.('inactive'));
    now.mockReturnValue(8_000 + AUTO_LOCK_AFTER_MS - 1);
    act(() => listener?.('active'));
    expect(useAuthStore.getState().sessionEpoch).toBe(0);
  });

  it('counts from inactive when background follows', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(9_000);
    render(<AutoLockHarness />);
    act(() => listener?.('inactive'));
    now.mockReturnValue(9_000 + AUTO_LOCK_AFTER_MS - 1);
    act(() => listener?.('background'));
    now.mockReturnValue(9_000 + AUTO_LOCK_AFTER_MS);
    act(() => listener?.('active'));
    expect(useAuthStore.getState().sessionEpoch).toBe(1);
  });

  it('removes its AppState listener on unmount', () => {
    const { unmount } = render(<AutoLockHarness />);
    unmount();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  describe('when Android replaces the activity and with it the app root', () => {
    beforeEach(() => {
      useAuthStore.setState({ isAuthenticated: true });
    });

    it('locks at once when the new root mounts active after the window', () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(10_000);
      const { unmount } = render(<AutoLockHarness />);
      act(() => listener?.('background'));
      unmount();

      now.mockReturnValue(10_000 + AUTO_LOCK_AFTER_MS);
      render(<AutoLockHarness />);

      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(useAuthStore.getState().sessionEpoch).toBe(1);
      expect(useAuthStore.getState().awaySince).toBeNull();
    });

    it('locks on active when the new root mounts in the background', () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(10_000);
      const { unmount } = render(<AutoLockHarness />);
      act(() => listener?.('background'));
      unmount();

      setCurrentAppState('background');
      now.mockReturnValue(10_000 + AUTO_LOCK_AFTER_MS - 1);
      render(<AutoLockHarness />);
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
      now.mockReturnValue(10_000 + AUTO_LOCK_AFTER_MS);
      act(() => listener?.('active'));

      expect(useAuthStore.getState().isAuthenticated).toBe(false);
    });

    it('stays unlocked inside the window and starts a new one afterwards', () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(10_000);
      const { unmount } = render(<AutoLockHarness />);
      act(() => listener?.('background'));
      unmount();

      now.mockReturnValue(10_000 + AUTO_LOCK_AFTER_MS - 1);
      render(<AutoLockHarness />);
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
      expect(useAuthStore.getState().awaySince).toBeNull();

      act(() => listener?.('background'));
      now.mockReturnValue(10_000 + AUTO_LOCK_AFTER_MS + 1);
      act(() => listener?.('active'));

      expect(useAuthStore.getState().isAuthenticated).toBe(true);
      expect(useAuthStore.getState().sessionEpoch).toBe(0);
    });

    it('counts from the unmount when the root is gone before the app leaves', () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(10_000);
      const { unmount } = render(<AutoLockHarness />);
      unmount();

      now.mockReturnValue(10_000 + AUTO_LOCK_AFTER_MS);
      render(<AutoLockHarness />);

      expect(useAuthStore.getState().isAuthenticated).toBe(false);
    });

    it('starts no window when the old root goes after the new one is mounted', () => {
      jest.spyOn(Date, 'now').mockReturnValue(10_000);
      const oldRoot = render(<AutoLockHarness />);
      render(<AutoLockHarness />);

      oldRoot.unmount();

      expect(useAuthStore.getState().awaySince).toBeNull();
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
    });

    it.each([
      ['a lock', () => useAuthStore.getState().lockSession()],
      ['a wallet reset', () => useAuthStore.getState().reset()],
    ])('does not lock a session that started after %s', async (_name, endSession) => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(10_000);
      const { unmount } = render(<AutoLockHarness />);
      act(() => listener?.('background'));
      unmount();
      await endSession();

      now.mockReturnValue(10_000 + AUTO_LOCK_AFTER_MS);
      useAuthStore.getState().setAuthenticated(true);
      const { sessionEpoch } = useAuthStore.getState();
      render(<AutoLockHarness />);

      expect(useAuthStore.getState().isAuthenticated).toBe(true);
      expect(useAuthStore.getState().sessionEpoch).toBe(sessionEpoch);
    });
  });
});
