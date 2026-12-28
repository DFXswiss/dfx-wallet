import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ImageBackground, Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { useWalletManager } from '@tetherto/wdk-react-native-core';
import { BrandLogo, DarkBackdrop, Icon, PinProcessingOverlay, PrimaryButton } from '@/components';
import { FEATURES } from '@/config/features';
import { needsPinRehash } from '@/services/pin';
import { useAuthStore } from '@/store';
import { FIRST_LOCKOUT_ATTEMPT, getPostPinDestination } from '@/store/auth';
import { Typography, useColors, useResolvedScheme, type ThemeColors } from '@/theme';

function sessionStillCurrent(capturedEpoch: number): boolean {
  return useAuthStore.getState().sessionEpoch === capturedEpoch;
}

function freshPinLockActive(): boolean {
  const lockedUntilNow = useAuthStore.getState().lockedUntil;
  return lockedUntilNow !== null && lockedUntilNow > Date.now();
}

/**
 * PIN-unlock screen for the cold-start path.
 *
 * Visual: the dashboard's mountain illustration is reused as the background
 * in light mode so the unlock surface feels continuous with the post-auth
 * experience. Dark mode swaps to a solid surface so the bright sky doesn't
 * fight the dark text.
 */
export default function VerifyPinScreen() {
  const router = useRouter();
  const { t } = useTranslation();
  const {
    verifyPin,
    setAuthenticated,
    authenticateBiometric,
    biometricEnabled,
    failedAttempts,
    pinHash,
    lockedUntil,
    isOnboarded,
    setOnboarded,
  } = useAuthStore();
  const { unlock } = useWalletManager();
  const colors = useColors();
  const scheme = useResolvedScheme();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const [pin, setPinValue] = useState('');
  const [error, setError] = useState<'finish' | 'incorrect' | null>(null);
  const [unlockFailed, setUnlockFailed] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [biometricInFlight, setBiometricInFlight] = useState(false);
  const [processing, setProcessing] = useState(false);
  const unlockedRef = useRef(false);
  const biometricInFlightRef = useRef(false);
  const cancelStaleUnlock = useCallback(() => {
    unlockedRef.current = false;
    setProcessing(false);
    setPinValue('');
  }, []);
  const isLocked = lockedUntil !== null && lockedUntil > now;
  const isLegacyPin = pinHash !== null && needsPinRehash(pinHash);
  const remainingSeconds = isLocked ? Math.max(1, Math.ceil((lockedUntil - now) / 1000)) : 0;

  const finishAuthentication = useCallback(
    async (capturedEpoch: number) => {
      try {
        const destination = getPostPinDestination(isOnboarded, FEATURES.LEGAL);
        if (destination.shouldSetOnboarded) await setOnboarded(true);
        if (!sessionStillCurrent(capturedEpoch) || freshPinLockActive()) {
          cancelStaleUnlock();
          return;
        }
        setAuthenticated(true);
        router.replace(destination.route);
      } catch (err) {
        console.warn('verify: failed to finish authentication', err);
        unlockedRef.current = false;
        setAuthenticated(false);
        setError('finish');
        setPinValue('');
      } finally {
        setProcessing(false);
      }
    },
    [cancelStaleUnlock, isOnboarded, router, setAuthenticated, setOnboarded],
  );

  const goToRecovery = useCallback(() => {
    router.replace('/(onboarding)/restore-wallet');
  }, [router]);

  const unlockWallet = useCallback(() => unlock('default'), [unlock]);

  const tryBiometric = useCallback(async () => {
    if (lockedUntil !== null && lockedUntil > Date.now()) return;
    if (unlockedRef.current || processing || biometricInFlightRef.current) return;
    biometricInFlightRef.current = true;
    const capturedEpoch = useAuthStore.getState().sessionEpoch;
    setBiometricInFlight(true);
    try {
      const success = await authenticateBiometric({
        promptMessage: t('biometric.prompt'),
        cancelLabel: t('biometric.usePin'),
      });
      if (!sessionStillCurrent(capturedEpoch)) {
        cancelStaleUnlock();
        return;
      }
      if (!success) return;
      // Re-read: lockedUntil from this closure is stale once the prompt resolves.
      const lockedUntilNow = useAuthStore.getState().lockedUntil;
      if (lockedUntilNow !== null && lockedUntilNow > Date.now()) return;
      try {
        await unlockWallet();
      } catch (err) {
        console.warn('verify: biometric unlock failed', err);
        setUnlockFailed(true);
        return;
      }
      if (!sessionStillCurrent(capturedEpoch)) {
        cancelStaleUnlock();
        return;
      }
      if (freshPinLockActive()) {
        cancelStaleUnlock();
        return;
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await finishAuthentication(capturedEpoch);
    } catch (err) {
      console.warn('verify: biometric authentication failed', err);
    } finally {
      biometricInFlightRef.current = false;
      setBiometricInFlight(false);
    }
  }, [
    authenticateBiometric,
    cancelStaleUnlock,
    finishAuthentication,
    lockedUntil,
    processing,
    t,
    unlockWallet,
  ]);

  useEffect(() => {
    if (biometricEnabled) void tryBiometric();
    // Prompts on its own only when the screen opens. `lockedUntil` is left out
    // on purpose: a correct PIN clears it while that PIN is still unlocking the
    // wallet, and a prompt must not appear on top of that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [biometricEnabled]);

  const handleDigit = (digit: string) => {
    if (unlockedRef.current || biometricInFlightRef.current || processing || isLocked) return;
    setError(null);
    setUnlockFailed(false);
    const newPin = pin + digit;
    if (newPin.length > 6) return;
    setPinValue(newPin);

    if (newPin.length === 6) {
      void checkPin(newPin);
    }
  };

  const checkPin = async (pinValue: string) => {
    if (unlockedRef.current) return;
    const capturedEpoch = useAuthStore.getState().sessionEpoch;
    setProcessing(true);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (unlockedRef.current) return;

    let isValid = false;
    try {
      isValid = await verifyPin(pinValue);
    } catch (err) {
      console.warn('verify: PIN verification threw', err);
    }
    if (!sessionStillCurrent(capturedEpoch)) {
      cancelStaleUnlock();
      return;
    }
    if (unlockedRef.current) return;
    if (isValid) {
      unlockedRef.current = true;
      try {
        await unlockWallet();
      } catch (err) {
        console.warn('verify: PIN unlock failed', err);
        unlockedRef.current = false;
        setProcessing(false);
        setUnlockFailed(true);
        setPinValue('');
        return;
      }
      if (!sessionStillCurrent(capturedEpoch)) {
        cancelStaleUnlock();
        return;
      }
      if (freshPinLockActive()) {
        cancelStaleUnlock();
        return;
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await finishAuthentication(capturedEpoch);
      return;
    }
    setProcessing(false);
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    setError('incorrect');
    setPinValue('');
  };

  const handleSubmit = () => {
    if (unlockedRef.current || biometricInFlightRef.current || processing || isLocked) return;
    if (!isLegacyPin || pin.length < 4) return;
    void checkPin(pin);
  };

  const handleDelete = () => {
    if (isLocked) return;
    setError(null);
    setPinValue(pin.slice(0, -1));
  };

  useEffect(() => {
    if (!isLocked) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isLocked]);

  const getPinErrorMessage = () => {
    if (error === 'finish') return t('pin.finishError');
    if (failedAttempts < FIRST_LOCKOUT_ATTEMPT) {
      return t('pin.incorrectAttemptsLeft', {
        count: FIRST_LOCKOUT_ATTEMPT - failedAttempts,
      });
    }
    return t('pin.tooMany');
  };

  const body = (
    <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right', 'bottom']}>
      <View style={styles.content} testID="verify-pin-screen">
        <BrandLogo size="auth" style={styles.logoWrap} />
        <Text style={styles.title}>{t('pin.enterTitle')}</Text>

        {isLocked && (
          <Text style={styles.locked} testID="verify-pin-locked">
            {t('pin.lockedFor', { count: remainingSeconds })}
          </Text>
        )}

        {!isLocked && biometricEnabled && (
          <Pressable
            testID="verify-pin-biometric-button"
            style={({ pressed }) => [styles.biometricPill, pressed && styles.pressed]}
            onPress={tryBiometric}
            disabled={biometricInFlight}
            accessibilityRole="button"
            accessibilityLabel={t('pin.biometricCta')}
          >
            <Icon name="user" size={18} color={colors.primary} />
            <Text style={styles.biometricText}>{t('pin.biometricCta')}</Text>
          </Pressable>
        )}

        {!isLocked && unlockFailed && (
          <>
            <Text style={styles.error} testID="verify-pin-unlock-error">
              {t('pin.unlockFailed')}
            </Text>
            <PrimaryButton
              testID="verify-pin-recovery-button"
              variant="outlined"
              title={t('pin.recoveryCta')}
              onPress={goToRecovery}
            />
          </>
        )}

        {!isLocked && error && !unlockFailed && (
          <Text style={styles.error} testID="verify-pin-error">
            {getPinErrorMessage()}
          </Text>
        )}

        <View style={styles.dots} testID="verify-pin-dots">
          {Array.from({ length: 6 }).map((_, i) => (
            <View
              key={i}
              style={[styles.dot, i < pin.length && styles.dotFilled, error && styles.dotError]}
            />
          ))}
        </View>

        <View style={styles.numpad}>
          {['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del'].map((key) => {
            if (key === '') {
              return <View key={key} style={styles.numpadKey} />;
            }
            return (
              <Pressable
                key={key}
                testID={key === 'del' ? 'pin-key-delete' : `pin-key-${key}`}
                style={({ pressed }) => [styles.numpadKey, pressed && styles.numpadKeyPressed]}
                disabled={isLocked}
                accessibilityState={{ disabled: isLocked }}
                onPress={() => (key === 'del' ? handleDelete() : handleDigit(key))}
                android_ripple={{ color: colors.surfaceLight, borderless: false, radius: 36 }}
                accessibilityRole="button"
                accessibilityLabel={key === 'del' ? 'Delete' : key}
              >
                <Text style={styles.numpadText}>{key === 'del' ? '⌫' : key}</Text>
              </Pressable>
            );
          })}
        </View>

        {isLegacyPin && (
          <PrimaryButton
            testID="verify-pin-submit"
            title={t('common.confirm')}
            onPress={handleSubmit}
            disabled={pin.length < 4 || processing || isLocked || biometricInFlight}
          />
        )}
      </View>
    </SafeAreaView>
  );

  return (
    <View style={styles.bg}>
      {scheme === 'dark' ? (
        <DarkBackdrop baseColor={colors.background} />
      ) : (
        <ImageBackground
          source={require('../../../assets/dashboard-bg.png')}
          style={StyleSheet.absoluteFill}
          resizeMode="cover"
        />
      )}
      {body}
      {processing && <PinProcessingOverlay />}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    bg: {
      flex: 1,
      backgroundColor: colors.background,
    },
    safeArea: {
      flex: 1,
    },
    content: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingTop: 40,
      paddingBottom: 32,
      gap: 18,
    },
    logoWrap: {
      marginBottom: 8,
    },
    title: {
      ...Typography.headlineMedium,
      color: colors.text,
    },
    error: {
      ...Typography.bodyMedium,
      color: colors.error,
      textAlign: 'center',
    },
    locked: {
      ...Typography.bodyLarge,
      color: colors.error,
      textAlign: 'center',
      paddingHorizontal: 32,
      marginTop: 48,
    },
    biometricPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 18,
      paddingVertical: 10,
      borderRadius: 999,
      backgroundColor: colors.primaryLight,
    },
    pressed: {
      opacity: 0.7,
    },
    biometricText: {
      ...Typography.bodyMedium,
      color: colors.primary,
      fontWeight: '700',
    },
    dots: {
      flexDirection: 'row',
      gap: 16,
      marginVertical: 24,
    },
    dot: {
      width: 16,
      height: 16,
      borderRadius: 8,
      borderWidth: 2,
      borderColor: colors.primary,
    },
    dotFilled: {
      backgroundColor: colors.primary,
    },
    dotError: {
      borderColor: colors.error,
    },
    numpad: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'center',
      width: 280,
      marginTop: 32,
    },
    numpadKey: {
      width: 72,
      height: 72,
      borderRadius: 36,
      margin: 8,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.cardOverlay,
    },
    // Brand-coloured pressed state — PIN entry is high-confidence and the
    // tap should feel definite, not subtle. `primaryLight` is the same
    // tint used on Settings row icons so the interaction language is
    // consistent across the app.
    numpadKeyPressed: {
      backgroundColor: colors.primaryLight,
    },
    numpadText: {
      color: colors.text,
      fontSize: 28,
      fontWeight: '600',
      lineHeight: 32,
      textAlign: 'center',
      includeFontPadding: false,
    },
  });
