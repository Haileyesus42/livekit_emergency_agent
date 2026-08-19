import React, { useCallback, useEffect, useState } from 'react';
import { SafeAreaView, StyleSheet, Text, View } from 'react-native';
import { SosButton } from '../components/SosButton';
import { bootstrapDevCredentialsIfNeeded, getUserId } from '../services/credentials';
import { triggerSos } from '../services/emergencyApi';
import { getCurrentLocationSnapshot, requestLocationPermission } from '../services/location';

type SosState = 'idle' | 'sending' | 'sent' | 'error';

export function HomeScreen() {
  const [sosState, setSosState] = useState<SosState>('idle');
  const [sosError, setSosError] = useState<string | null>(null);
  const [hasUser, setHasUser] = useState(false);

  useEffect(() => {
    (async () => {
      await bootstrapDevCredentialsIfNeeded();
      setHasUser(Boolean(await getUserId()));
      await requestLocationPermission();
    })();
  }, []);

  const handlePress = useCallback(async () => {
    setSosState('sending');
    setSosError(null);
    try {
      // Best-effort — an SOS must never be blocked by a slow or failed GPS
      // fix. The backend falls back to the last known location if this fails.
      const location = await getCurrentLocationSnapshot().catch(() => undefined);
      await triggerSos(location);
      setSosState('sent');
    } catch (err) {
      setSosState('error');
      setSosError(err instanceof Error ? err.message : 'Unknown error');
    }
  }, []);

  return (
    <SafeAreaView style={styles.container}>
      <Text style={styles.title}>Umojee</Text>

      {!hasUser && (
        <Text style={styles.warning}>No user configured on this device — SOS will fail until this is set up.</Text>
      )}

      <View style={styles.buttonWrapper}>
        <SosButton onPress={handlePress} disabled={sosState === 'sending'} />
      </View>

      <View style={styles.feedback}>
        {sosState === 'sending' && <Text style={styles.statusText}>Sending SOS…</Text>}
        {sosState === 'sent' && <Text style={styles.success}>Help is on the way. Stay where you are if it's safe.</Text>}
        {sosState === 'error' && <Text style={styles.error}>Failed to send SOS: {sosError}. Try again.</Text>}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 48,
    backgroundColor: '#FFFFFF',
  },
  title: {
    fontSize: 28,
    fontWeight: '700',
  },
  warning: {
    color: '#B71C1C',
    textAlign: 'center',
    paddingHorizontal: 24,
  },
  buttonWrapper: {
    alignItems: 'center',
  },
  feedback: {
    minHeight: 48,
    paddingHorizontal: 24,
  },
  statusText: {
    color: '#555555',
  },
  success: {
    color: '#2E7D32',
    textAlign: 'center',
    fontWeight: '600',
  },
  error: {
    color: '#B71C1C',
    textAlign: 'center',
  },
});
