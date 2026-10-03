import * as Crypto from 'expo-crypto';

// uuidv7 (client ids) needs crypto.getRandomValues, which React Native does not provide.
const g = globalThis as unknown as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } };
g.crypto ??= {};
g.crypto.getRandomValues ??= (array: Uint8Array) => Crypto.getRandomValues(array);
