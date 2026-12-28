/**
 * Deterministic Composer sigil parser per DESIGN_SYSTEM.md v2.0 (§6.10).
 * No LLM classification latency or routing ambiguity; always returns a crisp
 * `echo` preview line shown beneath the input before Enter is pressed.
 */
export type ParsedCommand =
  | { kind: 'fact'; text: string; backdateSec: number; destructive: false; echo: string }
  | { kind: 'speaker'; speakerName: string; factText?: string; backdateSec: number; destructive: false; echo: string }
  | { kind: 'agenda'; agendaTitle: string; destructive: false; echo: string }
  | { kind: 'decision'; text: string; backdateSec: number; destructive: false; echo: string }
  | { kind: 'todo'; owner?: string; text: string; backdateSec: number; destructive: false; echo: string }
  | { kind: 'term'; heard: string; fixed: string; destructive: false; echo: string }
  | { kind: 'prune'; query: string; destructive: true; previewLabel: string; echo: string }
  | {
      kind: 'flip-polarity';
      targetPolarity: '보류' | '확정' | '취소';
      detail: string;
      destructive: true;
      previewLabel: string;
      echo: string;
    };

export function parseComposerInput(rawInput: string): ParsedCommand | null {
  let text = rawInput.trim();
  if (!text) return null;

  let backdateSec = 10;
  while (text.startsWith('<')) {
    backdateSec += 10;
    text = text.slice(1).trimStart();
  }
  if (!text) return null;

  // Escape leading sigil with `\`
  if (text.startsWith('\\') && text.length > 1) {
    const literal = text.slice(1);
    return { kind: 'fact', text: literal, backdateSec, destructive: false, echo: '→ 사실 고정 ●' };
  }

  // Slash commands: `/안건`, `/결정`, `/용어 a=b`
  if (text.startsWith('/')) {
    const body = text.slice(1).trim();
    if (!body) return null;

    if (body.startsWith('결정')) {
      const rest = body.slice(2).trim();
      if (!rest) return null;
      return { kind: 'decision', text: rest, backdateSec, destructive: false, echo: '→ 결정 ●' };
    }

    if (body.startsWith('용어')) {
      const rest = body.slice(2).trim();
      const parts = rest.split(/=|->|→/).map((p) => p.trim());
      if (parts.length >= 2 && parts[0] && parts[1]) {
        return {
          kind: 'term',
          heard: parts[0],
          fixed: parts[1],
          destructive: false,
          echo: `→ 용어 · ${parts[0]} → ${parts[1]}`,
        };
      }
      return null;
    }

    const agendaTitle = body.replace(/^안건\s*/, '').trim();
    if (!agendaTitle) return null;
    return { kind: 'agenda', agendaTitle, destructive: false, echo: `→ 안건 · ${agendaTitle}` };
  }

  // `@이름` or `@이름 텍스트`
  if (text.startsWith('@')) {
    const rest = text.slice(1).trim();
    if (!rest) return null;
    const match = rest.match(/^([^\s:]+)(?:[:\s]+([\s\S]+))?$/);
    if (!match) return null;
    const speakerName = match[1].trim();
    const factText = match[2]?.trim();
    return {
      kind: 'speaker',
      speakerName,
      factText: factText || undefined,
      backdateSec,
      destructive: false,
      echo: factText ? `→ ${speakerName} 발언 고정 ●` : `→ 화자 · ${speakerName}`,
    };
  }

  // `!` locked fact / decision (or polarity flip)
  if (text.startsWith('!')) {
    const body = text.slice(1).trim();
    if (!body) return null;
    const flipMatch = body.match(
      /^(보류|확정|취소)(?:로\s*변경|으로\s*변경|로\s*수정|\s*아님)?(?:\s*[:\-]\s*(.+))?$/,
    );
    if (flipMatch) {
      const targetPolarity = flipMatch[1] as '보류' | '확정' | '취소';
      const detail = flipMatch[2]?.trim() || '';
      const label = `최근 결정을 '${targetPolarity}'(으)로 변경${detail ? `: ${detail}` : ''}`;
      return {
        kind: 'flip-polarity',
        targetPolarity,
        detail,
        destructive: true,
        previewLabel: label,
        echo: `→ ${label}`,
      };
    }
    return { kind: 'decision', text: body, backdateSec, destructive: false, echo: '→ 결정 · 사실 고정 ●' };
  }

  // `- [@이름] 텍스트` todo, or `--` / `-제외` prune
  if (text.startsWith('--') || text.startsWith('-제외')) {
    const query = text.replace(/^(--|-제외)\s*/, '').trim();
    const label = query ? `'${query}' 포함 블록 제외` : '직전 블록 제외';
    return { kind: 'prune', query, destructive: true, previewLabel: label, echo: `→ ${label}` };
  }

  if (text.startsWith('- ')) {
    const body = text.slice(2).trim();
    if (!body) return null;
    const ownerMatch = body.match(/^@([^\s]+)\s+([\s\S]+)$/);
    if (ownerMatch) {
      return {
        kind: 'todo',
        owner: ownerMatch[1],
        text: ownerMatch[2].trim(),
        backdateSec,
        destructive: false,
        echo: `→ 할 일 · ${ownerMatch[1]} ●`,
      };
    }
    return { kind: 'todo', text: body, backdateSec, destructive: false, echo: '→ 할 일 ●' };
  }

  return { kind: 'fact', text, backdateSec, destructive: false, echo: '→ 사실 고정 ●' };
}

/**
 * Fast local regex pre-flight parser (≤100ms, never blocks Start).
 * Supports: "민수 지영 현우 / 로드맵 리뷰", calendar invites, numbered agendas, and "a=b" glossary.
 */
export function parsePreFlightPaste(raw: string): {
  attendees: string[];
  agendas: string[];
  glossary: Array<{ wrong: string; right: string }>;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { attendees: [], agendas: [], glossary: [] };

  const attendees: string[] = [];
  const agendas: string[] = [];
  const glossary: Array<{ wrong: string; right: string }> = [];

  // One-liner shorthand: "민수 지영 현우 / 안건1, 안건2"
  if (!trimmed.includes('\n') && trimmed.includes('/')) {
    const [left, right] = trimmed.split('/').map((s) => s.trim());
    if (left) {
      left
        .split(/[\s,、·]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 1 && s.length <= 16)
        .forEach((n) => attendees.push(n));
    }
    if (right) {
      right
        .split(/[,、]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((a) => agendas.push(a));
    }
    return {
      attendees: Array.from(new Set(attendees)).slice(0, 8),
      agendas: Array.from(new Set(agendas)).slice(0, 10),
      glossary,
    };
  }

  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (/https?:\/\/|zoom\.us|meet\.google|teams\.microsoft/i.test(line)) continue;

    // Glossary rule `a=b` or `a -> b`
    const glMatch = line.match(/^([^=→\-]+?)\s*(?:=|→|->)\s*(.+)$/);
    if (glMatch && glMatch[1].trim().length <= 24 && glMatch[2].trim().length <= 24) {
      glossary.push({ wrong: glMatch[1].trim(), right: glMatch[2].trim() });
      continue;
    }

    // Explicit attendees line
    if (/^(참석자?|attendees?|participants?)\s*[:：]/i.test(line)) {
      const rest = line.replace(/^[^:：]+[:：]\s*/, '');
      rest
        .split(/[,、·/\s]+/)
        .map((s) => s.replace(/<[^>]+>/g, '').trim())
        .filter((s) => s.length >= 1 && s.length <= 18)
        .forEach((n) => attendees.push(n));
      continue;
    }

    // Email address -> display name or local-part
    const emailMatch = line.match(/([가-힣A-Za-z0-9._-]+)@[A-Za-z0-9.-]+/);
    if (emailMatch) {
      attendees.push(emailMatch[1]);
      continue;
    }

    // Numbered / bulleted lines -> agenda
    if (/^(?:\d+[.)]\s*|[-*•]\s*|안건\s*[:：]\s*)/.test(line)) {
      const clean = line.replace(/^(?:\d+[.)]\s*|[-*•]\s*|안건\s*[:：]\s*)/, '').trim();
      if (clean) agendas.push(clean);
      continue;
    }

    // Short space-separated names on first line
    if (attendees.length === 0 && line.length <= 40 && !/[.!?]/.test(line)) {
      const tokens = line.split(/[\s,、·]+/).filter(Boolean);
      if (tokens.length >= 2 && tokens.length <= 8 && tokens.every((t) => t.length <= 8)) {
        tokens.forEach((t) => attendees.push(t));
        continue;
      }
    }

    agendas.push(line);
  }

  return {
    attendees: Array.from(new Set(attendees)).slice(0, 8),
    agendas: Array.from(new Set(agendas)).slice(0, 10),
    glossary,
  };
}
