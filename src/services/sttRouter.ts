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
  hasOpenAi: boolean;
  hasOpenRouter: boolean;
}

/**
 * 2026 Multilingual SOTA STT Router.
 * Routes commercial STT APIs dynamically by spoken language, code-switching
 * profile, privacy constraint, and available credentials — avoiding single-vendor
 * lock-in and supporting live A/B shadow benchmarking.
 *
 * Benchmark basis (2026 Speko & multi-speaker evaluations):
 * - CJK / Multilingual Code-Switching (`auto`, `ko`, `ja`, `zh`):
 *   Soniox stt-rt-v6 (4.2% KO CER, native diarization + multilingual switching)
 *   > ElevenLabs Scribe v2 (4.5%) > OpenAI gpt-4o-transcribe (4.9%) > Deepgram Nova-3 > Local > WebSpeech
 * - English / European (`en`, `es`, `de`, `fr`):
 *   Deepgram Nova-3 (lowest finalize latency + strong EN/EU diarization)
 *   > Soniox stt-rt-v6 > OpenAI gpt-4o-transcribe > ElevenLabs Scribe v2 > Local > WebSpeech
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
    return ['deepgram', 'soniox', 'openrouter', 'openai', 'elevenlabs', 'whisperlivekit', 'webspeech'];
  }
  return ['soniox', 'elevenlabs', 'openrouter', 'openai', 'deepgram', 'whisperlivekit', 'webspeech'];
}

export function providerLabel(id: ConcreteSttProviderId): string {
  switch (id) {
    case 'soniox':
      return 'Soniox v6';
    case 'elevenlabs':
      return 'Scribe v2';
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
