import type {
  AppSettings,
  ConcreteSttProviderId,
  LanguageCode,
} from '../types/meeting';

export interface RouteDecision {
  primary: ConcreteSttProviderId;
  shadow: ConcreteSttProviderId | null;
  reason: string;
  fallbackChain: ConcreteSttProviderId[];
}

export interface ServerProxyCapabilities {
  hasAssemblyAi: boolean;
  hasOpenAi: boolean;
  hasOpenRouter: boolean;
  /** Server routes /api/llm/chat through an OpenAI-compatible gateway (myproxy). */
  hasMyProxy?: boolean;
  /** Server relays AssemblyAI with its own key, metered against the account quota. */
  hasManagedStt?: boolean;
}

/**
 * 2026 Multilingual Multi-Party Meeting SOTA STT Router.
 * Nov-Dec 2026 Benchmarks (NOTSOFAR distant-mic meetings + Speko + AA-WER):
 * - #1 AssemblyAI-STT-3.7-Realtime (6.30% NOTSOFAR DER, 32-lang code-switching, word-level speaker runs)
 * - #2 ElevenLabs Scribe v3 / v2 Realtime (9.63% NOTSOFAR DER, 4.5% KO CER)
 * - #3 Soniox stt-rt-v6 (4.2% KO CER, $0.12/hr)
 * - #4 Deepgram Nova-3 (low-latency EN/EU)
 */
export function resolveSttRoute(
  settings: AppSettings,
  proxy: ServerProxyCapabilities,
): RouteDecision {
  if (settings.privacyMode === 'local-only') {
    return {
      primary: 'whisperlivekit',
      shadow: null,
      reason: '로컬 보안 모드 (오디오 외부 전송 차단)',
      fallbackChain: ['whisperlivekit'],
    };
  }

  const isAvailable = (id: ConcreteSttProviderId): boolean => {
    switch (id) {
      case 'assemblyai':
        return Boolean(settings.assemblyAiApiKey.trim() || proxy.hasAssemblyAi || proxy.hasManagedStt);
      case 'soniox':
        return Boolean(settings.sonioxApiKey.trim());
      case 'elevenlabs':
        return Boolean(settings.elevenLabsApiKey.trim());
      case 'deepgram':
        return Boolean(settings.deepgramApiKey.trim());
      case 'openai':
        return Boolean(settings.openaiApiKey.trim() || proxy.hasOpenAi);
      case 'openrouter':
        return Boolean(settings.openrouterApiKey.trim() || proxy.hasOpenRouter);
      case 'whisperlivekit':
        return Boolean(settings.whisperLiveKitUrl.trim());
      case 'webspeech':
        return true;
    }
  };

  const rankingByLang = getLanguagePriority(settings.language);

  let primary: ConcreteSttProviderId;
  let reason: string;

  if (settings.provider !== 'auto') {
    primary = settings.provider;
    reason = `수동 지정 (${providerLabel(primary)})`;
  } else {
    const picked = rankingByLang.find((id) => id !== 'whisperlivekit' && isAvailable(id));
    primary = picked ?? 'webspeech';
    reason =
      primary === 'webspeech'
        ? 'API 키 미설정 → 브라우저 기본 음성인식'
        : `다국어 라우터(${settings.language}) → ${providerLabel(primary)}`;
  }

  const shadow =
    settings.shadowProvider !== 'none' &&
    settings.shadowProvider !== primary &&
    isAvailable(settings.shadowProvider)
      ? settings.shadowProvider
      : null;

  const fallbackChain = rankingByLang.filter((id) => id !== primary && isAvailable(id));

  return { primary, shadow, reason, fallbackChain };
}

export function getLanguagePriority(lang: LanguageCode): ConcreteSttProviderId[] {
  if (lang === 'en' || lang === 'es' || lang === 'de' || lang === 'fr') {
    return ['assemblyai', 'elevenlabs', 'deepgram', 'soniox', 'openrouter', 'openai', 'whisperlivekit', 'webspeech'];
  }
  return ['assemblyai', 'elevenlabs', 'soniox', 'openrouter', 'openai', 'deepgram', 'whisperlivekit', 'webspeech'];
}

export function providerLabel(id: ConcreteSttProviderId): string {
  switch (id) {
    case 'assemblyai':
      return 'AssemblyAI 3.7';
    case 'soniox':
      return 'Soniox v6';
    case 'elevenlabs':
      return 'Scribe v3';
    case 'openai':
      return 'GPT-4o Transcribe';
    case 'deepgram':
      return 'Deepgram Nova-3';
    case 'openrouter':
      return 'OpenRouter Audio';
    case 'whisperlivekit':
      return '로컬 SOTA';
    case 'webspeech':
      return 'Web Speech';
  }
}
