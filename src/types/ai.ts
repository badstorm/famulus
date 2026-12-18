export interface AiResponse {
  content: string;
  jsonData?: string | null;
}

export interface AiMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  name?: string;
  toolCallId?: string;
}

export interface AiTool {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

export interface AiOptions {
  cwd?: string;
  transcriptDir?: string;
  saveTranscript?: boolean;
  /** The run's origin (default 'analyze') and the caller's reference, as in ctx.runs.request(). */
  origin?: string;
  ref?: string;
}

// === Funzioni libere per i task (equivalenti Python di ai/base.py + ai/prompts.py) ===

/** Cerca il blocco JSON nella risposta AI (markdown ```json, inline {} o []). */
export function extractJson(response: string): string | null {
  if (!response) return null;
  const jsonMatch = response.match(/```json\s*([\s\S]*?)```/);
  if (jsonMatch) {
    const candidate = jsonMatch[1].trim();
    if (candidate.startsWith('{') || candidate.startsWith('[')) return candidate;
  }
  for (const [open, close] of [['{', '}'], ['[', ']']]) {
    const start = response.indexOf(open);
    if (start === -1) continue;
    const end = response.lastIndexOf(close);
    if (end > start) {
      const candidate = response.slice(start, end + 1).trim();
      try {
        JSON.parse(candidate);
        return candidate;
      } catch { /* non valido: continua */ }
    }
  }
  return null;
}

/** Estrae la sezione "## <heading>" da una risposta markdown. */
export function extractSection(response: string, heading: string): string | null {
  if (!response) return null;
  const pattern = new RegExp(`##\\s*${heading}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|\\Z)`, 'i');
  const match = response.match(pattern);
  return match ? match[1].trim() : null;
}

/** Sezione "Allegati" per i prompt (elenco file disponibili in input_dir). */
export function attachmentSection(
  filenames: string[] | null | undefined,
  inputDir: string | null | undefined,
): string {
  if (!(filenames && filenames.length) || !inputDir) return '';
  const lines = [
    '\n## Allegati',
    `I file allegati sono disponibili in: ${inputDir}`,
  ];
  for (const fname of filenames) lines.push(`  - ${inputDir}/${fname}`);
  lines.push('Leggi e analizza ogni allegato usando gli strumenti a tua disposizione.');
  return lines.join('\n') + '\n';
}


export abstract class BaseAiClient {
  protected systemPrompt: string;
  protected config: any;

  constructor(config: any, systemPrompt?: string) {
    this.config = config;
    this.systemPrompt = systemPrompt || config.ai.defaultSystemPrompt;
  }

  abstract analyze(
    prompt: string,
    options?: AiOptions
  ): Promise<AiResponse>;

  abstract testConnection(): Promise<[boolean, string]>;

  protected extractJson(response: string): string | null {
    return extractJson(response);
  }

  protected extractSection(response: string, heading: string): string | null {
    return extractSection(response, heading);
  }
}