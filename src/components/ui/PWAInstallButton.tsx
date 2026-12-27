import { Download, Share, PlusSquare, Check, X } from 'lucide-react';
import { useState } from 'react';
import { usePWAInstall } from '../../hooks/usePWAInstall';
import type { Lang } from '../../types/qhse';

interface PWAInstallButtonProps {
  lang: Lang;
  variant?: 'primary' | 'secondary' | 'ghost';
  compact?: boolean;
}

const LABELS = {
  ar: {
    install: 'تثبيت التطبيق',
    installed: 'التطبيق مثبت',
    title: 'تثبيت تطبيق QHSE Pro',
    iosStep1: 'اضغط على زر المشاركة في Safari بالأسفل.',
    iosStep2: 'اختر «إضافة إلى الشاشة الرئيسية» لتثبيت التطبيق.',
    browserStep: 'من قائمة المتصفح (⋮ أو ⋯)، اختر «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية».',
    desktopNote: 'يعمل التطبيق في نافذة مستقلة مع وصول سريع ورابط مخصص لمؤسستك.',
    close: 'حسناً',
  },
  fr: {
    install: 'Installer l’application',
    installed: 'Installée',
    title: 'Installer QHSE Pro',
    iosStep1: 'Appuyez sur le bouton Partager dans Safari en bas de l’écran.',
    iosStep2: 'Choisissez « Sur l’écran d’accueil » pour installer l’application.',
    browserStep: 'Depuis le menu du navigateur (⋮ ou ⋯), sélectionnez « Installer l’application ».',
    desktopNote: 'L’application s’ouvre en fenêtre autonome avec votre lien d’organisation dédié.',
    close: 'Fermer',
  },
  en: {
    install: 'Install App',
    installed: 'Installed',
    title: 'Install QHSE Pro',
    iosStep1: 'Tap the Share button in Safari at the bottom of your screen.',
    iosStep2: 'Select “Add to Home Screen” to install the app.',
    browserStep: 'Open your browser menu (⋮ or ⋯) and select “Install app” or “Add to Home screen”.',
    desktopNote: 'Launches as a standalone app pinned to your organization link.',
    close: 'Got it',
  },
};

export function PWAInstallButton({ lang, variant = 'secondary', compact = false }: PWAInstallButtonProps) {
  const { isInstalled, isIos, canPromptNative, promptInstall } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);
  const t = LABELS[lang];

  if (isInstalled) {
    if (compact) return null;
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-emerald-700 dark:text-emerald-400 whitespace-nowrap shrink-0">
        <Check className="w-3.5 h-3.5" />
        {t.installed}
      </span>
    );
  }

  const handleClick = async () => {
    if (canPromptNative) {
      const result = await promptInstall();
      if (result === 'unavailable') setShowGuide(true);
    } else {
      setShowGuide(true);
    }
  };

  const styles =
    variant === 'primary'
      ? 'bg-teal-700 hover:bg-teal-800 text-white border border-transparent'
      : variant === 'ghost'
        ? 'bg-transparent hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700'
        : 'bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-teal-700 dark:text-teal-400 border border-teal-200 dark:border-teal-900';

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        className={`inline-flex items-center justify-center gap-1.5 rounded-lg text-xs font-medium px-3 py-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${styles}`}
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        <span className={compact ? 'hidden sm:inline' : ''}>{t.install}</span>
      </button>

      {showGuide && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
          onClick={() => setShowGuide(false)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2.5">
                <img src="/icon.svg" alt="QHSE Pro" className="w-8 h-8 rounded-lg" />
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{t.title}</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="p-1 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                aria-label={t.close}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="py-4 space-y-3 text-sm text-slate-600 dark:text-slate-300">
              {isIos ? (
                <>
                  <div className="flex items-start gap-3">
                    <Share className="w-4 h-4 mt-0.5 text-teal-700 dark:text-teal-400 shrink-0" />
                    <p>{t.iosStep1}</p>
                  </div>
                  <div className="flex items-start gap-3">
                    <PlusSquare className="w-4 h-4 mt-0.5 text-teal-700 dark:text-teal-400 shrink-0" />
                    <p>{t.iosStep2}</p>
                  </div>
                </>
              ) : (
                <div className="flex items-start gap-3">
                  <Download className="w-4 h-4 mt-0.5 text-teal-700 dark:text-teal-400 shrink-0" />
                  <p>{t.browserStep}</p>
                </div>
              )}
              <p className="text-xs text-slate-500 dark:text-slate-400 pt-2 border-t border-slate-100 dark:border-slate-800">
                {t.desktopNote}
              </p>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="px-4 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-medium cursor-pointer"
              >
                {t.close}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
