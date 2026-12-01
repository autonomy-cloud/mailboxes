import { createPublicKey, generateKeyPair, type KeyObject } from 'node:crypto';
import { promisify } from 'node:util';

const generateKeyPairAsync = promisify(generateKeyPair);

export type DkimKeyMaterial = {
  /** PKCS#1 PEM, the form the mail server stores for its own RSA keys. */
  privateKeyPkcs1Pem: string;
  /** PKCS#8 DER base64 without armour or line breaks, the form the sending provider takes. */
  privateKeyPkcs8Base64: string;
  /** SubjectPublicKeyInfo DER base64: the `p=` value of the DKIM TXT record. */
  publicKeyBase64: string;
};

/** 2048-bit RSA: the widest key every DNS provider and receiver handles. */
export async function generateDkimKey(): Promise<DkimKeyMaterial> {
  const { privateKey } = await generateKeyPairAsync('rsa', { modulusLength: 2048 });
  return dkimKeyMaterial(privateKey);
}

export function dkimKeyMaterial(privateKey: KeyObject): DkimKeyMaterial {
  return {
    privateKeyPkcs1Pem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    privateKeyPkcs8Base64: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    publicKeyBase64: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64'),
  };
}

export function dkimTxtValue(publicKeyBase64: string): string {
  return `v=DKIM1; k=rsa; h=sha256; p=${publicKeyBase64}`;
}

/** Selectors are `<prefix><generation>`; a rotation moves to the next generation. */
export function dkimSelector(prefix: string, generation: number): string {
  return `${prefix}${generation}`;
}

export function selectorGeneration(prefix: string, selector: string): number | undefined {
  if (!selector.startsWith(prefix)) return undefined;
  const rest = selector.slice(prefix.length);
  if (!/^[1-9][0-9]{0,5}$/u.test(rest)) return undefined;
  return Number(rest);
}
