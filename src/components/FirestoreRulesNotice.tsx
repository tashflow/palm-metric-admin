import { ShieldAlert } from 'lucide-react';
import { useLanguage } from '../contexts/LanguageContext';
import { RULES_DEPLOYMENT_ADVISORY } from '../lib/firestoreRulesText';

interface FirestoreRulesNoticeProps {
  compact?: boolean;
}

export function FirestoreRulesNotice({ compact = false }: FirestoreRulesNoticeProps) {
  const { lang } = useLanguage();

  return (
    <div className="p-3.5 rounded-xl bg-[#FFFBEB] border border-[#FCD34D] text-xs text-[#78350F] space-y-1.5">
      <div className="flex items-start gap-2">
        <ShieldAlert className="w-4 h-4 text-[#92400E] shrink-0 mt-0.5" />
        <div className="space-y-1">
          <p className="font-semibold text-[#92400E]">
            {lang === 'ar'
              ? 'تم رفض العملية بواسطة قواعد أمان Firestore في palm-metric-app'
              : 'Operation blocked by Firestore security rules in palm-metric-app'}
          </p>
          {!compact && (
            <p className="leading-relaxed">
              {lang === 'ar'
                ? RULES_DEPLOYMENT_ADVISORY.ar
                : RULES_DEPLOYMENT_ADVISORY.en}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
