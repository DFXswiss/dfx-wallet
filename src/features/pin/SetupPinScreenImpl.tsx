import { useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { useTranslation } from 'react-i18next';
import { useWalletManager } from '@tetherto/wdk-react-native-core';
import {
  BrandLogo,
  DfxBackgroundScreen,
  OnboardingStepIndicator,
  PinPad,
  PinProcessingOverlay,
} from '@/components';
import { FEATURES } from '@/config/features';
import { useAuthStore } from '@/store';
import { getPostPinDestination, PinSetupInterruptedError } from '@/store/auth';
import { Typography, useColors, type ThemeColors } from '@/theme';

type SetupError = 'mismatch' | 'save' | 'unlock';

export default function SetupPinScreen() {
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();
  const { t } = useTranslation();
  const { setPin, setAuthenticated, setOnboarded } = useAuthStore();
  const { status, unlock } = useWalletManager();
  const [shouldUnlockWallet] = useState(() => status !== 'UNLOCKED');
  const [pin, setPinValue] = useState('');
  const [step, setStep] = useState<'create' | 'confirm'>('create');
  const [firstPin, setFirstPin] = useState('');
  const [error, setError] = useState<SetupError | null>(null);
  const [processing, setProcessing] = useState(false);

  const handleDigit = (digit: string) => {
    if (processing) return;
    setError(null);
    const newPin = pin + digit;
    if (newPin.length > 6) return;
    setPinValue(newPin);

    if (newPin.length === 6) {
      if (step === 'create') {
        setFirstPin(newPin);
        setPinValue('');
        setStep('confirm');
      } else if (newPin === firstPin) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        void completeSetup(newPin);
      } else {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        setError('mismatch');
        setPinValue('');
      }
    }
  };

  const completeSetup = async (pinValue: string) => {
    const { pinHash, isAuthenticated, isOnboarded, sessionEpoch } = useAuthStore.getState();
    const resetInterruptedSetup = () => {
      setAuthenticated(false);
      setProcessing(false);
      setPinValue('');
      setFirstPin('');
      setStep('create');
    };
    if (pinHash) {
      if (!isAuthenticated) {
        router.replace('/(pin)/verify');
        return;
      }
      router.replace(getPostPinDestination(isOnboarded, FEATURES.LEGAL).route);
      return;
    }
    let pinSaved = false;
    try {
      setProcessing(true);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (useAuthStore.getState().sessionEpoch !== sessionEpoch) {
        resetInterruptedSetup();
        return;
      }
      if (shouldUnlockWallet) {
        try {
          await unlock('default');
        } catch (err) {
          setAuthenticated(false);
          setProcessing(false);
          console.warn('setup-pin: wallet unlock failed', err);
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
          setError('unlock');
          setPinValue('');
          setFirstPin('');
          setStep('create');
          return;
        }
        if (useAuthStore.getState().sessionEpoch !== sessionEpoch) {
          resetInterruptedSetup();
          return;
        }
      }
      setAuthenticated(true);
      try {
        await setPin(pinValue);
        pinSaved = true;
      } catch (err) {
        if (!(err instanceof PinSetupInterruptedError)) throw err;
        resetInterruptedSetup();
        return;
      }
      if (!FEATURES.LEGAL) await setOnboarded(true);
      // With `EXPO_PUBLIC_ENABLE_LEGAL` off, the disclaimer step is
      // not part of the onboarding flow; skip straight to the
      // dashboard so the user does not bounce through a redirect stub.
      router.replace(
        FEATURES.LEGAL ? '/(onboarding)/legal-disclaimer' : '/(auth)/(tabs)/dashboard',
      );
    } catch (err) {
      setAuthenticated(false);
      setProcessing(false);
      if (pinSaved) {
        // Only finishing onboarding failed. The PIN is stored, so asking for a
        // new one would mislead; the unlock screen retries the missing step.
        console.warn('setup-pin: failed to finish onboarding', err);
        router.replace('/(pin)/verify');
        return;
      }
      console.warn('setup-pin: failed to persist PIN', err);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setError('save');
      setPinValue('');
      setFirstPin('');
      setStep('create');
    }
  };

  const handleDelete = () => {
    setError(null);
    setPinValue(pin.slice(0, -1));
  };

  return (
    <View style={styles.screen}>
      <DfxBackgroundScreen
        backdropVariant="pin"
        contentStyle={styles.content}
        testID={step === 'create' ? 'setup-pin-screen' : 'setup-pin-confirm-screen'}
      >
        <BrandLogo size="auth" style={styles.logo} />
        <OnboardingStepIndicator current={2} />
        <Text style={styles.title}>{step === 'create' ? t('pin.create') : t('pin.confirm')}</Text>
        <Text style={styles.description}>
          {step === 'create' ? t('pin.createDescription') : t('pin.confirmDescription')}
        </Text>
        {error && (
          <Text style={styles.error} testID="setup-pin-error">
            {error === 'unlock'
              ? t('pin.unlockFailed')
              : error === 'save'
                ? t('pin.saveError')
                : t('pin.mismatch')}
          </Text>
        )}

        <PinPad
          value={pin}
          error={error !== null}
          onDigit={handleDigit}
          onDelete={handleDelete}
          dotsTestID="setup-pin-dots"
        />
      </DfxBackgroundScreen>
      {processing && <PinProcessingOverlay />}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    screen: {
      flex: 1,
    },
    content: {
      alignItems: 'center',
      paddingVertical: 48,
      gap: 18,
    },
    logo: {
      marginBottom: 8,
    },
    title: {
      ...Typography.headlineMedium,
      color: colors.text,
    },
    description: {
      ...Typography.bodyMedium,
      color: colors.textSecondary,
      textAlign: 'center',
    },
    error: {
      ...Typography.bodyMedium,
      color: colors.error,
    },
  });
