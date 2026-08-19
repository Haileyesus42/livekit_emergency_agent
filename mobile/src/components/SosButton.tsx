import React from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';

interface SosButtonProps {
  onPress: () => void;
  disabled?: boolean;
}

export function SosButton({ onPress, disabled }: SosButtonProps) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [styles.button, pressed && styles.pressed, disabled && styles.disabled]}
      accessibilityRole="button"
      accessibilityLabel="Trigger emergency SOS"
    >
      <Text style={styles.label}>SOS</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: 180,
    height: 180,
    borderRadius: 90,
    backgroundColor: '#D32F2F',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.3,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  pressed: {
    backgroundColor: '#B71C1C',
  },
  disabled: {
    backgroundColor: '#9E9E9E',
  },
  label: {
    color: '#FFFFFF',
    fontSize: 36,
    fontWeight: '800',
    letterSpacing: 2,
  },
});
