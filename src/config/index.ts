import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { CloudConfig, parseCloudConfig } from '../consult/consult';
import { engineOf, MALLEUS_PROVIDER_ID } from '../ai/malleus';

// Carica variabili ambiente da .env solo se non sono già impostate, senza sovrascrivere quelle esistenti.
if (!process.env.OPENAI_API_KEY && !process.env.AI_API_KEY && fs.existsSync('.env')) {
  dotenv.config({ override: false });
}

export interface AiConfig {
  provider: string;
  apiKey: string;
  modelName: string;
  thinkingLevel?: string;
  defaultSystemPrompt: string;
  language: string;
  timeoutSeconds: number;
  embeddingBaseUrl: string;
  embeddingModel: string;
  embeddingApiKey: string;
  embeddingDimensions: number;
  /** The local OpenAI-compatible server (Malleus), as written in ai.openai_base_url / ai.openai_model_id. */
  openaiBaseUrl: string;
  openaiModelId: string;
  /** The model's provider id in the harness's catalog (no "/"): model_name is "<openaiProviderId>/<openaiModelId>". */
  openaiProviderId: string;
  openaiModelDisplayName: string;
  /** Optional model details; unset ones are read from the server's /v1/models or left to the harness. */
  openaiContextWindow?: number;
  openaiMaxTokens?: number;
  openaiSupportsImages?: boolean;
  openaiReasoning?: boolean;
  openaiThinkingFormat?: string;
  openaiThinkingLevelMap?: Record<string, any>;
  /** The cloud model the local one may consult; undefined = off. */
  cloud?: CloudConfig;
}

export interface ProcessingConfig {
  pollIntervalSeconds: number;
}

export interface Config {
  ai: AiConfig;
  log: {
    level: string;
  };
  processing?: ProcessingConfig;
  /** Every other section (module sections included), as written in the YAML. */
  extra: Record<string, any>;
}

export class ConfigLoader {
  static load(configPath: string): Config {
    if (!fs.existsSync(configPath)) {
      throw new Error(`Config file not found: ${configPath}`);
    }

    const yaml = require('js-yaml');
    const data = yaml.load(fs.readFileSync(configPath, 'utf8'));
    
    if (!data) {
      throw new Error(`Config file is empty: ${configPath}`);
    }

    const config = this.parseConfig(data);
    this.validate(config);
    return config;
  }

  /** The config without the runtime checks and without throwing: undefined when the file is missing or unreadable. */
  static loadLenient(configPath: string): Config | undefined {
    try {
      if (!fs.existsSync(configPath)) return undefined;
      const yaml = require('js-yaml');
      const data = yaml.load(fs.readFileSync(configPath, 'utf8'));
      if (!data || typeof data !== 'object') return undefined;
      const config = this.parseConfig(data);

      // Override ambiente (stessa logica di loadWithEnv)
      this.applyProcessingEnvOverrides(config);

      return config;
    } catch (err) {
      return undefined;
    }
  }

  static loadWithEnv(configPath: string): Config {
    const config = this.load(configPath);
    
    // Environment overrides (module sections are overridden by their modules).
    if (process.env.AI_PROVIDER) config.ai.provider = process.env.AI_PROVIDER;
    if (process.env.OPENAI_API_KEY) config.ai.apiKey = process.env.OPENAI_API_KEY;
    if (process.env.AI_API_KEY) config.ai.apiKey = process.env.AI_API_KEY;
    
    this.applyProcessingEnvOverrides(config);

    return config;
  }

  // POLL_INTERVAL_SECONDS overrides processing.poll_interval_seconds.
  private static applyProcessingEnvOverrides(config: Config): void {
    if (process.env.POLL_INTERVAL_SECONDS && config.processing) config.processing.pollIntervalSeconds = parseInt(process.env.POLL_INTERVAL_SECONDS, 10);
  }

  private static parseConfig(data: any): Config {
    // Tolerates missing sections (loadLenient)
    const ai = data.ai || {};
    const processingRaw = data.processing || null;
    const openaiBaseUrl = String(ai.openai_base_url || '').trim();
    const openaiModelId = String(ai.openai_model_id || '').trim();
    // The harness provider id and the model reference follow the engine and the model id; the owner never sets them.
    const openaiProviderId = engineOf(ai) === 'malleus' ? MALLEUS_PROVIDER_ID : 'openai';
    const modelName = openaiBaseUrl && openaiModelId ? `${openaiProviderId}/${openaiModelId}` : String(ai.model_name || '');

    return {
      ai: {
        provider: ai.provider || 'pi',
        apiKey: ai.api_key || '',
        modelName,
        thinkingLevel: ai.openai_thinking_level || 'medium',
        defaultSystemPrompt: ai.default_system_prompt || '',
        language: ai.language || 'italiano',
        timeoutSeconds: ai.timeout_seconds || 1800,
        embeddingBaseUrl: ai.embedding_base_url || '',
        embeddingModel: ai.embedding_model || '',
        embeddingApiKey: ai.embedding_api_key || '',
        embeddingDimensions: ai.embedding_dimensions || 1024,
        openaiBaseUrl,
        openaiModelId,
        openaiProviderId,
        openaiModelDisplayName: String(ai.openai_model_display_name || '').trim(),
        openaiContextWindow: Number(ai.openai_context_window) || undefined,
        openaiMaxTokens: Number(ai.openai_max_tokens) || undefined,
        openaiSupportsImages: typeof ai.openai_supports_images === 'boolean' ? ai.openai_supports_images : undefined,
        openaiReasoning: typeof ai.openai_reasoning === 'boolean' ? ai.openai_reasoning : undefined,
        openaiThinkingFormat: ai.openai_thinking_format || undefined,
        openaiThinkingLevelMap: ai.openai_thinking_level_map || undefined,
        cloud: parseCloudConfig(ai.cloud),
      },
      log: {
        level: data.log?.level || 'info'
      },
      // Always present: there is always a database, and tasks with requiredConfig ['processing'] count on it.
      processing: {
        pollIntervalSeconds: processingRaw?.poll_interval_seconds || 300,
      },
      extra: Object.keys(data).filter(key => 
        !['ai', 'processing', 'log'].includes(key)
      ).reduce((acc, key) => {
        acc[key] = data[key];
        return acc;
      }, {} as Record<string, any>)
    };
  }

  private static validate(config: Config): void {
    if (!config.ai.defaultSystemPrompt) {
      throw new Error('ai.default_system_prompt cannot be empty');
    }
  }
}

export default ConfigLoader;
