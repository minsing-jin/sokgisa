import type { AppSettings, GlossaryEntry } from '../types/meeting';

const SETTINGS_KEY = 'sokgisa:settings:v3';
const GLOSSARY_KEY = 'sokgisa:glossary:v3';

export const DEFAULT_SETTINGS: AppSettings = {
  provider: 'auto',
  shadowProvider: 'none',
  language: 'auto',
  privacyMode: 'cloud',
  assemblyAiApiKey: '',
  sonioxApiKey: '',
  elevenLabsApiKey: '',
  deepgramApiKey: '',
  openaiApiKey: '',
  openrouterApiKey: '',
  llmBaseUrl: 'https://api.openai.com/v1',
  llmModel: 'google/gemini-3.1-flash-lite',
  whisperLiveKitUrl: 'ws://127.0.0.1:8000/asr',
  captureTabAudio: false,
};

export function loadSettings(): AppSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<AppSettings>) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: AppSettings): void {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore private-mode storage quota failures
  }
}

export function loadSavedGlossary(): GlossaryEntry[] {
  try {
    const raw = window.localStorage.getItem(GLOSSARY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as GlossaryEntry[]) : [];
  } catch {
    return [];
  }
}

export function saveGlossary(entries: GlossaryEntry[]): void {
  try {
    window.localStorage.setItem(GLOSSARY_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage quota failures
  }
}
