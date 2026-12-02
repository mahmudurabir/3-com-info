import React, { Component, ErrorInfo, ReactNode, useContext, useEffect, useState } from 'react';
import {
  Map as GoogleMap,
  AdvancedMarker,
  Pin,
  InfoWindow,
  APIProviderContext,
  useAdvancedMarkerRef,
  useApiLoadingStatus,
  APILoadingStatus
} from '@vis.gl/react-google-maps';
import { MapPin, Navigation } from 'lucide-react';

interface StoreGoogleMapProps {
  compact?: boolean;
  storeName?: string;
  streetAddress?: string;
  cityZip?: string;
  openingHours?: string;
}

const STORE_COORDINATES = {
  lat: 48.8785223,
  lng: 2.4501883
};

const GOOGLE_MAPS_PLACE_URL =
  'https://www.google.com/maps/place/3+Communes+Informatique/@48.8785258,2.4476134,17z/data=!3m1!4b1!4m6!3m5!1s0x47e66df5c0c630fb:0xfa0edeb620b7c04d!8m2!3d48.8785223!4d2.4501883!16s%2Fg%2F11kbwn4mxx?entry=ttu';

const GOOGLE_MAPS_DIRECTIONS_URL = `https://www.google.com/maps/dir/?api=1&destination=${STORE_COORDINATES.lat},${STORE_COORDINATES.lng}`;

const StoreMapFallback: React.FC<{
  compact: boolean;
  storeName: string;
  streetAddress: string;
  cityZip: string;
  openingHours: string;
  canLoadInteractive?: boolean;
  onRequestInteractive?: () => void;
}> = ({
  compact,
  storeName,
  streetAddress,
  cityZip,
  openingHours,
  canLoadInteractive = false,
  onRequestInteractive
}) => (
  <div className="w-full h-full bg-emerald-50/70 flex flex-col items-center justify-center p-4 text-center space-y-2">
    <MapPin className="w-6 h-6 text-[#3f704d]" />
    <div className="text-xs font-semibold text-emerald-950">{storeName}</div>
    <div className="text-[11px] text-gray-600">
      {streetAddress}, {cityZip}
    </div>
    {!compact && (
      <div className="text-[10px] font-semibold text-emerald-700">{openingHours}</div>
    )}
    <div className="flex flex-wrap items-center justify-center gap-2 pt-0.5">
      {canLoadInteractive && onRequestInteractive && (
        <button
          type="button"
          onClick={onRequestInteractive}
          className="inline-flex items-center space-x-1.5 bg-white hover:bg-emerald-100 text-[#3f704d] border border-emerald-300 px-3 py-1.5 rounded-xl text-[11px] font-semibold transition cursor-pointer"
        >
          <MapPin className="w-3 h-3" />
          <span>{compact ? 'Carte interactive' : 'Charger la carte interactive'}</span>
        </button>
      )}
      <a
        href={GOOGLE_MAPS_PLACE_URL}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center space-x-1.5 bg-[#3f704d] hover:bg-[#335c3f] text-white px-3 py-1.5 rounded-xl text-[11px] font-semibold transition"
      >
        <Navigation className="w-3 h-3" />
        <span>Voir sur Google Maps</span>
      </a>
      {!compact && (
        <a
          href={GOOGLE_MAPS_DIRECTIONS_URL}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center space-x-1.5 bg-white hover:bg-emerald-50 text-[#3f704d] border border-emerald-200 px-3 py-1.5 rounded-xl text-[11px] font-semibold transition"
        >
          <span>Itinéraire</span>
        </a>
      )}
    </div>
  </div>
);

interface MapErrorBoundaryProps {
  fallback: ReactNode;
  children: ReactNode;
}

interface MapErrorBoundaryState {
  hasError: boolean;
}

class MapErrorBoundary extends Component<MapErrorBoundaryProps, MapErrorBoundaryState> {
  state: MapErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): MapErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Handled gracefully by rendering StoreMapFallback
  }

  render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

const InteractiveStoreMap: React.FC<Required<StoreGoogleMapProps>> = ({
  compact,
  storeName,
  streetAddress,
  cityZip,
  openingHours
}) => {
  const loadingStatus = useApiLoadingStatus();
  const [infoWindowOpen, setInfoWindowOpen] = useState(!compact);
  const [mapReady, setMapReady] = useState(false);
  const [markerRef, marker] = useAdvancedMarkerRef();
  const [mapsUnavailable, setMapsUnavailable] = useState<boolean>(() => {
    const win = window as typeof window & {
      __gmpAuthFailureCode?: string;
      __gmpQuotaExceeded?: boolean;
    };
    return Boolean(win.__gmpAuthFailureCode || win.__gmpQuotaExceeded);
  });

  useEffect(() => {
    const handleFailure = () => setMapsUnavailable(true);
    window.addEventListener('gmp-auth-failure', handleFailure);
    window.addEventListener('gmp-quota-exceeded', handleFailure);
    return () => {
      window.removeEventListener('gmp-auth-failure', handleFailure);
      window.removeEventListener('gmp-quota-exceeded', handleFailure);
    };
  }, []);

  const fallbackNode = (
    <StoreMapFallback
      compact={compact}
      storeName={storeName}
      streetAddress={streetAddress}
      cityZip={cityZip}
      openingHours={openingHours}
    />
  );

  if (
    mapsUnavailable ||
    loadingStatus === APILoadingStatus.FAILED ||
    loadingStatus === APILoadingStatus.AUTH_FAILURE
  ) {
    return fallbackNode;
  }

  return (
    <MapErrorBoundary fallback={fallbackNode}>
      <div className="w-full h-full relative">
        <GoogleMap
          mapId="DEMO_MAP_ID"
          defaultCenter={STORE_COORDINATES}
          defaultZoom={compact ? 15 : 16}
          gestureHandling={compact ? 'cooperative' : 'greedy'}
          disableDefaultUI={compact}
          style={{ width: '100%', height: '100%' }}
          internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
          onTilesLoaded={() => {
            setMapReady(true);
            const win = window as typeof window & { __gmpAuthFailureCode?: string };
            if (!win.__gmpAuthFailureCode) {
              try {
                window.sessionStorage.setItem('gmp_preview_map_enabled', '1');
              } catch {}
            }
          }}
        >
          <AdvancedMarker
            ref={markerRef}
            position={STORE_COORDINATES}
            title={`${storeName} — ${streetAddress}, ${cityZip}`}
            onClick={() => setInfoWindowOpen((prev) => !prev)}
          >
            <Pin
              background="#3f704d"
              borderColor="#1e3a24"
              glyphColor="#ffffff"
              scale={compact ? 0.95 : 1.15}
            />
          </AdvancedMarker>

          {!compact && mapReady && infoWindowOpen && marker && (
            <InfoWindow
              anchor={marker}
              maxWidth={260}
              onClose={() => setInfoWindowOpen(false)}
              onCloseClick={() => setInfoWindowOpen(false)}
            >
              <div className="p-1 text-left space-y-1">
                <div className="font-bold text-xs text-emerald-950">{storeName}</div>
                <div className="text-[11px] text-gray-600 leading-snug">
                  {streetAddress}
                  <br />
                  {cityZip}
                </div>
                <div className="text-[10px] font-semibold text-emerald-700">
                  {openingHours}
                </div>
                <a
                  href={GOOGLE_MAPS_DIRECTIONS_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center space-x-1 text-[11px] font-semibold text-[#3f704d] hover:underline pt-0.5"
                >
                  <Navigation className="w-3 h-3" />
                  <span>Itinéraire</span>
                </a>
              </div>
            </InfoWindow>
          )}
        </GoogleMap>
      </div>
    </MapErrorBoundary>
  );
};

export const StoreGoogleMap: React.FC<StoreGoogleMapProps> = ({
  compact = false,
  storeName = '3 Communes Informatique',
  streetAddress = '4-6 boulevard de la Boissière',
  cityZip = '93230 Romainville',
  openingHours = 'Ouvert 7j/7'
}) => {
  const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined;
  const apiContext = useContext(APIProviderContext);
  const [authBlocked, setAuthBlocked] = useState<boolean>(() => {
    const win = window as typeof window & { __gmpAuthFailureCode?: string };
    return Boolean(win.__gmpAuthFailureCode);
  });

  useEffect(() => {
    const onAuthFail = () => setAuthBlocked(true);
    window.addEventListener('gmp-auth-failure', onAuthFail);
    return () => window.removeEventListener('gmp-auth-failure', onAuthFail);
  }, []);

  if (!apiKey || !apiContext) {
    return (
      <StoreMapFallback
        compact={compact}
        storeName={storeName}
        streetAddress={streetAddress}
        cityZip={cityZip}
        openingHours={openingHours}
        canLoadInteractive={Boolean(apiKey) && !authBlocked}
        onRequestInteractive={() => {
          window.dispatchEvent(new CustomEvent('gmp-request-load'));
        }}
      />
    );
  }

  return (
    <InteractiveStoreMap
      compact={compact}
      storeName={storeName}
      streetAddress={streetAddress}
      cityZip={cityZip}
      openingHours={openingHours}
    />
  );
};
