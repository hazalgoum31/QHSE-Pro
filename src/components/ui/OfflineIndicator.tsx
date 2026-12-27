import { WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Lang } from '../../types/qhse';

const OFFLINE_COPY: Record<Lang, string> = {
  ar: 'أنت غير متصل بالإنترنت — قد تكون بعض التغييرات معلّقة حتى عودة الاتصال.',
  fr: 'Hors connexion — certaines modifications attendront le retour du réseau.',
  en: 'You are offline — changes will sync when your connection returns.',
};

export function OfflineIndicator({ lang }: { lang: Lang }) {
  const [offline, setOffline] = useState(!navigator.onLine);

  useEffect(() => {
    const goOffline = () => setOffline(true);
    const goOnline = () => setOffline(false);
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);
    return () => {
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
    };
  }, []);

  if (!offline) return null;

  return (
    <div className="w-full bg-amber-50 dark:bg-amber-950/60 border-b border-amber-200 dark:border-amber-800 px-4 py-2 text-xs text-amber-900 dark:text-amber-200 flex items-center justify-center gap-2">
      <WifiOff className="w-3.5 h-3.5 shrink-0" />
      <span>{OFFLINE_COPY[lang]}</span>
    </div>
  );
}
