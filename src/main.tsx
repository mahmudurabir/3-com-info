import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

type GmpWindow = typeof window & {
  gm_authFailure?: () => void;
  __gmpAuthFailureCode?: string;
  __gmpQuotaExceeded?: boolean;
};

const gmpWindow = window as GmpWindow;
let lastMapsErrorKind: 'quota' | 'auth' | null = null;
let lastMapsErrorCode = '';
let loggedRefererGuidance = false;

const MAPS_AUTH_ERROR_CODES = [
  'RefererNotAllowedMapError',
  'InvalidKeyMapError',
  'ApiNotActivatedMapError',
  'MissingKeyMapError',
  'ApiProjectMapError',
  'UnauthorizedURLForClientIdMapError',
  'DeletedApiProjectMapError',
  'ExpiredKeyMapError'
];

const notifyAuthFailure = (code: string) => {
  lastMapsErrorKind = 'auth';
  lastMapsErrorCode = code;
  gmpWindow.__gmpAuthFailureCode = code;
  setTimeout(() => {
    window.dispatchEvent(new CustomEvent('gmp-auth-failure', { detail: { code } }));
  }, 0);
};

const notifyQuotaExceeded = () => {
  lastMapsErrorKind = 'quota';
  lastMapsErrorCode = 'OverQuotaMapError';
  gmpWindow.__gmpQuotaExceeded = true;
  setTimeout(() => {
    window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
  }, 0);
};

// Google Maps Platform Tier 1 Quota & Auth Failure Detection
gmpWindow.gm_authFailure = () => {
  if (lastMapsErrorKind === 'quota') {
    notifyQuotaExceeded();
    return;
  }

  notifyAuthFailure(lastMapsErrorCode || 'AuthFailure');
};

const origError = console.error;
console.error = (...args: unknown[]) => {
  origError.apply(console, args);
  const msg = args.map((a) => String(a)).join(' ');

  if (msg.includes('OverQuotaMapError') || msg.includes('QuotaExceededError')) {
    notifyQuotaExceeded();
    return;
  }

  const matchedAuthCode = MAPS_AUTH_ERROR_CODES.find((code) => msg.includes(code));
  if (matchedAuthCode) {
    if (matchedAuthCode === 'RefererNotAllowedMapError' && !loggedRefererGuidance) {
      loggedRefererGuidance = true;
      console.warn(
        `[Google Maps] Autorisation requise pour cette origine (${window.location.origin}/*) dans Google Cloud Console > Identifiants > Restrictions HTTP.`
      );
    }
    notifyAuthFailure(matchedAuthCode);
  }
};

// Prevent secondary cross-origin "Script error." noise after Maps JS API auth/load rejection
window.addEventListener(
  'error',
  (event: ErrorEvent) => {
    const isCrossOriginScriptError =
      event.message === 'Script error.' && !event.filename && event.lineno === 0;
    if (isCrossOriginScriptError && (gmpWindow.__gmpAuthFailureCode || gmpWindow.__gmpQuotaExceeded)) {
      event.preventDefault();
    }
  },
  true
);

createRoot(document.getElementById('root')!).render(<App />);
