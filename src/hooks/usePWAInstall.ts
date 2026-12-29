import { useCallback, useEffect, useState } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

declare global {
  interface Window {
    __qhseDeferredPrompt?: BeforeInstallPromptEvent | null;
  }
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(() => {
    if (typeof window === 'undefined') return null;
    return window.__qhseDeferredPrompt || null;
  });
  const [isInstalled, setIsInstalled] = useState(false);
  const [isIos, setIsIos] = useState(false);
  const [isInAppBrowser, setIsInAppBrowser] = useState(false);
  const [isInIframe, setIsInIframe] = useState(false);

  useEffect(() => {
    const standalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    setIsInstalled(standalone);

    const ua = window.navigator.userAgent || '';
    const iosDevice = /iPad|iPhone|iPod/.test(ua) && !('MSStream' in window);
    setIsIos(iosDevice);

    const inApp = /FBAN|FBAV|Instagram|WhatsApp|TikTok|BytedanceWebview|musical_ly|Line\/|MicroMessenger|Snapchat|Twitter|LinkedInApp/i.test(
      ua
    );
    setIsInAppBrowser(inApp);

    try {
      setIsInIframe(window.self !== window.top);
    } catch {
      setIsInIframe(true);
    }

    // Pick up prompt captured before React mounted
    if (window.__qhseDeferredPrompt) {
      setDeferredPrompt(window.__qhseDeferredPrompt);
    }

    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      const promptEvent = e as BeforeInstallPromptEvent;
      window.__qhseDeferredPrompt = promptEvent;
      setDeferredPrompt(promptEvent);
    };
    const onAppInstalled = () => {
      window.__qhseDeferredPrompt = null;
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onAppInstalled);
    };
  }, []);

  const promptInstall = useCallback(async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => {
    const activePrompt = deferredPrompt || window.__qhseDeferredPrompt || null;
    if (!activePrompt) return 'unavailable';
    try {
      await activePrompt.prompt();
      const choice = await activePrompt.userChoice;
      window.__qhseDeferredPrompt = null;
      setDeferredPrompt(null);
      if (choice.outcome === 'accepted') {
        setIsInstalled(true);
      }
      return choice.outcome;
    } catch {
      return 'unavailable';
    }
  }, [deferredPrompt]);

  return {
    isInstalled,
    isIos,
    isInAppBrowser,
    isInIframe,
    canPromptNative: Boolean(deferredPrompt),
    promptInstall,
  };
}
