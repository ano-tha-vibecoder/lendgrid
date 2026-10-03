import { useState } from 'react';
import { Image, ScrollView, Switch, Text, View } from 'react-native';
import { router } from 'expo-router';
import * as Crypto from 'expo-crypto';
import { File, Paths } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import * as Location from 'expo-location';
import { uuidv7 } from 'uuidv7';
import { BorrowerCreateRequest } from '@lendgrid/schemas';
import { appSync, syncNow } from '../../src/lib/sync';
import { Banner, Button, Card, colors, Field, styles } from '../../src/ui';

/** Same draft wording and version as the back office (apps/web borrowers/[id]); pending legal review. */
const CONSENT_VERSION = 'consent-en-2026-10-v1';
const CONSENTS = [
  { purpose: 'data_processing', label: 'Process my information', text: 'The lender may store and use my details to assess and manage my loan.' },
  { purpose: 'statement_analysis', label: 'Analyse my statements', text: 'The lender may read my mobile-money or bank statements to understand my income.' },
  { purpose: 'credit_bureau_check', label: 'Credit bureau check', text: 'The lender may check my record with a credit bureau.' },
] as const;

interface Photo {
  kind: 'id_front' | 'selfie' | 'stall_photo';
  uri: string;
  size: number;
  sha256: string;
}

export default function NewBorrowerScreen() {
  const [f, setF] = useState({ first_name: '', last_name: '', date_of_birth: '', national_id: '', phone: '', district: '', address: '', daily_sales: '' });
  const [consent, setConsent] = useState<Record<string, boolean>>({ data_processing: false, statement_analysis: false, credit_bureau_check: false });
  const [gps, setGps] = useState<{ lat: number; lng: number } | null>(null);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));

  const locate = async () => {
    setBusy('gps');
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (!perm.granted) return setNotice('Location permission is off; GPS was not recorded.');
      // GPS works without data signal; balanced accuracy keeps it quick on low-end phones.
      const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      setGps({ lat: Number(pos.coords.latitude.toFixed(6)), lng: Number(pos.coords.longitude.toFixed(6)) });
    } finally {
      setBusy(null);
    }
  };

  const takePhoto = async (kind: Photo['kind']) => {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) return setNotice('Camera permission is off.');
    const shot = await ImagePicker.launchCameraAsync({ quality: 0.6, exif: false });
    const asset = shot.assets?.[0];
    if (shot.canceled || !asset) return;
    // Keep our own copy: the camera cache can be cleared before the photo has uploaded.
    const file = new File(Paths.document, `${uuidv7()}.jpg`);
    new File(asset.uri).copy(file);
    const bytes = await file.bytes();
    const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes);
    const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    setPhotos((p) => [...p.filter((x) => x.kind !== kind), { kind, uri: file.uri, size: bytes.length, sha256 }]);
  };

  const save = async () => {
    const id = uuidv7();
    const body = {
      type: 'individual', first_name: f.first_name, last_name: f.last_name, date_of_birth: f.date_of_birth, national_id: f.national_id.trim() || null,
      phone: f.phone.trim() || null, district: f.district.trim() || null, address: f.address.trim() || null, location: gps, source: 'field',
      business: f.daily_sales.trim() ? { sector: 'retail_food', premises: 'market_stall', verified_daily_sales: f.daily_sales.trim() } : null,
    };
    const parsed = BorrowerCreateRequest.safeParse(body);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const i of parsed.error.issues) next[String(i.path[0])] ??= i.message;
      setErrors(next);
      return;
    }
    if (!consent.data_processing) return setNotice('The borrower must agree to “Process my information” before you can save.');
    setBusy('save');
    try {
      const { engine } = await appSync();
      await engine.capture('borrower.create', { id, ...parsed.data });
      for (const c of CONSENTS) {
        await engine.capture('consent.capture', {
          id: uuidv7(), borrower_id: id,
          consent: { purpose: c.purpose, granted: consent[c.purpose] ?? false, text_version: CONSENT_VERSION, language: 'en', channel: 'field_app' },
        });
      }
      for (const p of photos) {
        await engine.attachFile({ borrower_id: id, kind: p.kind, mime: 'image/jpeg', size: p.size, sha256: p.sha256, uri: p.uri, gps });
      }
      void syncNow(); // no-op offline; the network listener retries when signal returns
      router.replace(`/borrower/${id}`);
    } finally {
      setBusy(null);
    }
  };

  const photo = (kind: Photo['kind']) => photos.find((p) => p.kind === kind);
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      {notice ? <Banner tone="warn">{notice}</Banner> : null}
      <Card title="Identity">
        <Field label="First name" value={f.first_name} onChangeText={set('first_name')} error={errors.first_name} />
        <Field label="Surname" value={f.last_name} onChangeText={set('last_name')} error={errors.last_name} />
        <Field label="Date of birth (YYYY-MM-DD)" value={f.date_of_birth} onChangeText={set('date_of_birth')} error={errors.date_of_birth} placeholder="1990-06-01" keyboardType="numbers-and-punctuation" />
        <Field label="National ID number" value={f.national_id} onChangeText={set('national_id')} error={errors.national_id} placeholder="63-123456 A 78" autoCapitalize="characters" />
      </Card>

      <Card title="Contact and business">
        <Field label="Mobile number" value={f.phone} onChangeText={set('phone')} error={errors.phone} placeholder="0771 234 567" keyboardType="phone-pad" />
        <Field label="District" value={f.district} onChangeText={set('district')} />
        <Field label="Address or landmark" value={f.address} onChangeText={set('address')} />
        <Field label="Daily sales you observed (USD)" value={f.daily_sales} onChangeText={set('daily_sales')} error={errors.business} keyboardType="decimal-pad" />
        <Button title={gps ? `GPS ${gps.lat}, ${gps.lng}` : 'Record GPS location'} kind="secondary" onPress={locate} busy={busy === 'gps'} />
      </Card>

      <Card title="Consent (read each statement aloud)">
        <Text style={[styles.muted, { marginBottom: 10, fontSize: 12 }]}>{CONSENT_VERSION}</Text>
        {CONSENTS.map((c) => (
          <View key={c.purpose} style={[styles.row, { marginBottom: 12, alignItems: 'flex-start' }]}>
            <View style={{ flex: 1 }}>
              <Text style={{ fontWeight: '700', color: colors.ink }}>{c.label}</Text>
              <Text style={styles.muted}>“{c.text}”</Text>
            </View>
            <Switch value={consent[c.purpose]} onValueChange={(v) => setConsent((s) => ({ ...s, [c.purpose]: v }))} trackColor={{ true: colors.forest700, false: colors.line }} />
          </View>
        ))}
      </Card>

      <Card title="Photos">
        {(['id_front', 'selfie', 'stall_photo'] as const).map((kind) => (
          <View key={kind} style={[styles.row, { marginBottom: 10 }]}>
            {photo(kind) ? <Image source={{ uri: photo(kind)!.uri }} style={{ width: 56, height: 56, borderRadius: 8 }} /> : null}
            <View style={{ flex: 1 }}>
              <Button
                title={`${photo(kind) ? 'Retake' : 'Take'} ${kind === 'id_front' ? 'ID photo' : kind === 'selfie' ? 'selfie' : 'business photo'}`}
                kind="secondary"
                onPress={() => void takePhoto(kind)}
              />
            </View>
          </View>
        ))}
        <Text style={[styles.muted, { fontSize: 12 }]}>Photos upload after the borrower syncs. They are deleted from this phone once uploaded.</Text>
      </Card>

      <Button title="Save borrower" onPress={save} busy={busy === 'save'} />
    </ScrollView>
  );
}
