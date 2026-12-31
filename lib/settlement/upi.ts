import { assertValidAmountPaise } from './types';

export interface BuildUpiUriInput {
  upiId: string | null | undefined;
  displayName: string;
  amountPaise: number;
  currency: string;
  note?: string | null;
}

const UPI_ID_REGEX = /^[a-zA-Z0-9._-]{2,}@[a-zA-Z]{2,}$/;
const MAX_UPI_TEXT_LENGTH = 50;
const HUNDRED = BigInt(100);

function sanitizeUpiText(raw: string): string {
  let stripped = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      stripped += ' ';
    } else {
      stripped += raw[i];
    }
  }
  return stripped.replace(/\s+/g, ' ').trim().slice(0, MAX_UPI_TEXT_LENGTH).trim();
}

function formatPaiseAsDecimal(amountPaise: number): string {
  const paiseBig = BigInt(amountPaise);
  const whole = paiseBig / HUNDRED;
  const fractional = String(paiseBig % HUNDRED).padStart(2, '0');
  return `${whole.toString()}.${fractional}`;
}

export function buildUpiUri(input: BuildUpiUriInput): string | null {
  if (input.currency !== 'INR' || typeof input.upiId !== 'string') {
    return null;
  }

  const pa = input.upiId.trim();
  if (!UPI_ID_REGEX.test(pa)) {
    return null;
  }

  const validAmountPaise = assertValidAmountPaise(input.amountPaise, 'amountPaise');
  const am = formatPaiseAsDecimal(validAmountPaise);
  const cleanDisplayName =
    typeof input.displayName === 'string' ? sanitizeUpiText(input.displayName) : '';
  const pn = cleanDisplayName.length > 0 ? cleanDisplayName : 'Member';
  const tn = typeof input.note === 'string' ? sanitizeUpiText(input.note) : '';

  // Use encodeURIComponent instead of URLSearchParams so spaces encode as %20 for UPI apps.
  const baseUri = `upi://pay?pa=${encodeURIComponent(pa)}&pn=${encodeURIComponent(pn)}&am=${am}&cu=INR`;
  return tn.length > 0 ? `${baseUri}&tn=${encodeURIComponent(tn)}` : baseUri;
}