// Reshapes an emergency_events row's snapshot columns (JSONB, as stored by
// createEmergencyEvent) into the flat context shape the orchestrator works
// with. Replaces what used to be a local DB lookup by user id — there's no
// local users/contacts/medical table anymore, the snapshot IS the source of
// truth from here on (see docs/INTEGRATION.md for where it comes from).
export function contextFromEvent(event) {
  const contacts = (event.contacts_snapshot ?? [])
    .slice()
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));

  return {
    userId: event.external_user_id,
    fullName: event.user_snapshot?.fullName ?? 'the user',
    preferredLanguage: event.user_snapshot?.preferredLanguage ?? 'en',
    medical: {
      bloodType: event.medical_snapshot?.bloodType ?? null,
      allergies: event.medical_snapshot?.allergies ?? [],
      medications: event.medical_snapshot?.medications ?? [],
      conditions: event.medical_snapshot?.conditions ?? [],
      emergencyNotes: event.medical_snapshot?.emergencyNotes ?? null,
    },
    contacts,
    lastLocation:
      event.location_latitude != null
        ? {
            latitude: Number(event.location_latitude),
            longitude: Number(event.location_longitude),
            recordedAt: event.location_recorded_at,
          }
        : null,
  };
}
