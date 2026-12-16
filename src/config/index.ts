import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { CloudConfig, parseCloudConfig } from '../consult/consult';

// Carica variabili ambiente da .env solo se non sono già impostate, senza sovrascrivere quelle esistenti.
if (!process.env.OPENAI_API_KEY && !process.env.AI_API_KEY && fs.existsSync('.env')) {
  dotenv.config({ override: false });
}

export interface AiConfig {
  provider: string;
  apiKey: string;
  modelName: string;
  agentDir?: string;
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
  /** The cloud model the local one may consult; undefined = off. */
  cloud?: CloudConfig;
}

export interface ProcessingConfig {
  pollIntervalSeconds: number;
  /** Empty: the embedded database (PGlite) under DATA_DIR/db. */
  dbHost: string;
  dbPort: number;
  dbName: string;
  dbUser: string;
  dbPassword: string;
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

  // Carica la configurazione per la Web UI senza validazioni "da runtime" ne' eccezioni: deve poter partire anche con una configurazione minima.
  static loadForWebUi(configPath: string): Config | undefined {
    try {
      if (!fs.existsSync(configPath)) return undefined;
      const yaml = require('js-yaml');
      const data = yaml.load(fs.readFileSync(configPath, 'utf8'));
      if (!data || typeof data !== 'object') return undefined;
      const config = this.parseConfig(data);

      // Override ambiente (stessa logica di loadWithEnv)
      this.applyDbEnvOverrides(config);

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
    
    this.applyDbEnvOverrides(config);

    return config;
  }

  // Override delle variabili d'ambiente per la sezione processing: DB_HOST abilita l'override (creando la sezione se assente).
  private static applyDbEnvOverrides(config: Config): void {
    if (!process.env.DB_HOST) return;

    if (!config.processing) {
      config.processing = {
        pollIntervalSeconds: parseInt(process.env.POLL_INTERVAL_SECONDS || '300', 10),
        dbHost: process.env.DB_HOST,
        dbPort: parseInt(process.env.DB_PORT || '5432', 10),
        dbName: process.env.DB_NAME || 'famulus',
        dbUser: process.env.DB_USER || 'famulus',
        dbPassword: process.env.DB_PASSWORD || ''
      };
      return;
    }

    const p = config.processing;
    p.dbHost = process.env.DB_HOST;
    p.dbPort = parseInt(process.env.DB_PORT || p.dbPort.toString(), 10);
    if (process.env.DB_NAME) p.dbName = process.env.DB_NAME;
    if (process.env.DB_USER) p.dbUser = process.env.DB_USER;
    if (process.env.DB_PASSWORD !== undefined) p.dbPassword = process.env.DB_PASSWORD;
    if (process.env.POLL_INTERVAL_SECONDS) p.pollIntervalSeconds = parseInt(process.env.POLL_INTERVAL_SECONDS, 10);
  }

  private static parseConfig(data: any): Config {
    // Tollerante a sezioni mancanti (usato anche da loadForWebUi)
    const ai = data.ai || {};
    const processingRaw = data.processing || null;

    return {
      ai: {
        provider: ai.provider || 'pi',
        apiKey: ai.api_key || '',
        modelName: ai.model_name || '',
        thinkingLevel: ai.openai_thinking_level || 'medium',
        agentDir: ai.agent_dir || '',
        defaultSystemPrompt: ai.default_system_prompt || '',
        language: ai.language || 'italiano',
        timeoutSeconds: ai.timeout_seconds || 1800,
        embeddingBaseUrl: ai.embedding_base_url || '',
        embeddingModel: ai.embedding_model || '',
        embeddingApiKey: ai.embedding_api_key || '',
        embeddingDimensions: ai.embedding_dimensions || 1024,
        openaiBaseUrl: String(ai.openai_base_url || '').trim(),
        openaiModelId: String(ai.openai_model_id || '').trim(),
        cloud: parseCloudConfig(ai.cloud),
      },
      log: {
        level: data.log?.level || 'info'
      },
      // Always present: there is always a database, and tasks with requiredConfig ['processing'] count on it.
      processing: {
        pollIntervalSeconds: processingRaw?.poll_interval_seconds || 300,
        dbHost: String(processingRaw?.db_host || '').trim(),
        dbPort: processingRaw?.db_port || 5432,
        dbName: processingRaw?.db_name || 'famulus',
        dbUser: processingRaw?.db_user || 'famulus',
        dbPassword: processingRaw?.db_password || ''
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
