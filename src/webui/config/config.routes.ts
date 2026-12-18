// Rotte pagina Configurazione (portato da webui/app.py /config, /config/raw): dopo il salvataggio, redirect PRG e riavvio del processo dopo 2s, come nella versione Python.
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '../auth/auth.middleware';
import { logger } from '../../utils/logger';
import { resolvePiAgentDir } from '../../ai/agent-dir';
import { discoverModuleInstances } from '../../utils/module-registry';
import type { ConfigTab } from '../../types/module';
import { engineOf, fetchModelInfo, MALLEUS_DEFAULT_URL, MALLEUS_PROVIDER_ID } from '../../ai/malleus';

const yaml = require('js-yaml');

export interface ConfigRoutesOptions {
  configPath: string | undefined;
}

/** Riavvia il processo (stesso comando) dopo delayMs. */
function scheduleRestart(delayMs: number = 2000): void {
  setTimeout(() => {
    logger.info('Riavvio del processo per applicare la nuova configurazione...');
    try {
      const child = spawn(process.execPath, process.argv.slice(1), {
        stdio: 'inherit',
        detached: true,
      });
      child.unref();
      // Il processo corrente esce: in container Restart=always riparte, in dev il figlio eredita lo stdio e continua al suo posto.
      process.exit(0);
    } catch (err) {
      logger.error(`Errore nel riavvio del processo: ${err}`);
      process.exit(1);
    }
  }, delayMs);
}

function getInt(v: any, dflt: number): number {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? dflt : n;
}

// Nested keys ("telegram.chat_id") in a section.
function getPath(obj: any, key: string): any {
  return key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}
function setPath(obj: any, key: string, value: any): void {
  const parts = key.split('.');
  let o = obj;
  for (const k of parts.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[parts[parts.length - 1]] = value;
}
// Form field name for a tab field: dots are not safe in names.
function fieldName(section: string, key: string): string {
  return `${section}_${key.replace(/\./g, '__')}`;
}

// Tabs declared by modules (BaseModule.configTabs); the loader caches the instances per module list.
function getModuleConfigTabs(rawConfig?: any): ConfigTab[] {
  const byId = new Map<string, ConfigTab>();
  for (const mod of discoverModuleInstances(rawConfig)) {
    for (const tab of mod.configTabs || []) {
      if (!byId.has(tab.id)) byId.set(tab.id, tab);
    }
  }
  return Array.from(byId.values());
}

// Aggiorna agentDir/models.json per il provider OpenAI-compatible.
export function writePiModelsJson(ai: any): void {
  const baseUrl = (ai && ai.openai_base_url || '').trim();
  const modelId = (ai && ai.openai_model_id || '').trim();
  const providerId = (ai && ai.openai_provider_id || '').trim() || (engineOf(ai) === 'malleus' ? MALLEUS_PROVIDER_ID : 'openai');
  if (!baseUrl || !modelId) return;

  const agentDir = resolvePiAgentDir(ai && ai.agent_dir);
  const modelsPath = path.join(agentDir, 'models.json');

  let doc: any = { providers: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
    if (parsed && typeof parsed === 'object') doc = parsed;
  } catch {
    // file assente/invalido: si parte da una struttura pulita
  }
  if (!doc.providers || typeof doc.providers !== 'object') doc.providers = {};

  const model: any = { id: modelId };
  if (ai.openai_model_display_name) model.name = ai.openai_model_display_name;
  if (ai.openai_context_window) model.contextWindow = ai.openai_context_window;
  if (ai.openai_max_tokens) model.maxTokens = ai.openai_max_tokens;
  // solo se il server ha l'mmproj caricato
  if (ai.openai_supports_images) model.input = ['text', 'image'];
  if (ai.openai_reasoning) {
    model.reasoning = true;
    if (ai.openai_thinking_format) model.thinkingFormat = ai.openai_thinking_format;
    if (ai.openai_thinking_level_map) model.thinkingLevelMap = ai.openai_thinking_level_map;
  }

  // apiKey e' richiesto dai provider non built-in: senza auth reale si usa un placeholder (i server locali lo ignorano).
  doc.providers[providerId] = {
    baseUrl,
    api: 'openai-completions',
    apiKey: (ai.api_key || '').trim() || 'none',
    models: [model],
  };

  fs.mkdirSync(agentDir, { recursive: true });
  const tmp = modelsPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, modelsPath);
  logger.info(`PI models.json aggiornato: ${providerId}/${modelId} @ ${baseUrl}`);
}

// Costruisce i dati YAML da salvare: salvando da un tab vengono aggiornati SOLO i campi di quel tab, le altre sezioni restano intatte dal file su disco.
function buildDataFromForm(existing: any, form: Record<string, string>) {
  const data: any = { ...(existing && typeof existing === 'object' ? existing : {}) };
  const tab = form.active_tab;

  if (tab === 'ai') {
    // Solo provider PI SDK: il server OpenAI-compatible viene registrato nel catalogo modelli PI al momento del salvataggio.
    const providerId = (form.ai_openai_provider_id || '').trim() || (form.ai_engine === 'openai' ? 'openai' : MALLEUS_PROVIDER_ID);
    const modelId = (form.ai_openai_model_id || '').trim();
    const ctx = getInt(form.ai_context_window, 0);
    const maxTok = getInt(form.ai_max_tokens, 0);
    data.ai = {
      provider: 'pi',
      engine: form.ai_engine === 'openai' ? 'openai' : 'malleus',
      api_key: form.ai_api_key || '',
      agent_dir: data.ai?.agent_dir || '',
      // Riferimento usato dall'harness pi: "<Provider ID>/<Model ID>"
      model_name: modelId ? `${providerId}/${modelId}` : '',
      openai_base_url: (form.ai_openai_base_url || '').trim(),
      openai_provider_id: providerId,
      openai_model_id: modelId,
      openai_model_display_name: (form.ai_openai_model_display_name || '').trim(),
      openai_supports_images: form.ai_openai_supports_images === '1',
      openai_reasoning: form.ai_openai_reasoning === '1',
      openai_thinking_format: form.ai_openai_thinking_format || 'openai',
      openai_thinking_level: form.ai_openai_thinking_level || 'medium',
      openai_thinking_level_map: {
        xhigh: form.ai_openai_thinking_max_value || 'xhigh',
        max: form.ai_openai_thinking_max_value || 'xhigh',
      },
      ...(ctx ? { openai_context_window: ctx } : {}),
      ...(maxTok ? { openai_max_tokens: maxTok } : {}),
      default_system_prompt: form.ai_default_system_prompt || '',
      language: form.ai_language || 'italiano',
      timeout_seconds: getInt(form.ai_timeout_seconds, 1800),
      embedding_base_url: form.ai_embedding_base_url || '',
      embedding_model: form.ai_embedding_model || '',
      embedding_api_key: form.ai_embedding_api_key || '',
      embedding_dimensions: getInt(form.ai_embedding_dimensions, 1024),
    };
  }

  if (tab === 'processing') {
    // Without an external server the section keeps only the poll interval: the agent uses the embedded database.
    data.processing = { poll_interval_seconds: getInt(form.processing_poll_interval_seconds, 300) };
    if (form.has_processing === '1' && String(form.processing_db_host || '').trim()) {
      Object.assign(data.processing, {
        db_host: String(form.processing_db_host).trim(),
        db_port: getInt(form.processing_db_port, 5432),
        db_name: form.processing_db_name || 'famulus',
        db_user: form.processing_db_user || 'famulus',
        db_password: form.processing_db_password || '',
      });
    }
  }

  if (tab === 'webui') {
    data.webui = {
      enabled: true,
      port: getInt(form.webui_port, 3000),
      host: form.webui_host || '0.0.0.0',
      session_secret: form.webui_session_secret || '',
    };
  }

  if (tab === 'varie') {
    data.log = { level: form.log_level || 'info' };
  }

  // Tab dichiarati dai moduli (BaseModule.configTabs): merge sui campi esistenti della sezione, non replace totale, per non perdere chiavi non esposte nel form (es. issue_prompt_template di Gitea).
  const moduleTab = getModuleConfigTabs(existing).find((t) => t.id === tab);
  if (moduleTab) {
    const enabled = !moduleTab.optional || form[`has_${moduleTab.section}`] === '1';
    if (!enabled) {
      delete data[moduleTab.section];
    } else {
      if (typeof moduleTab.save === 'function') {
        data[moduleTab.section] = moduleTab.save(JSON.parse(JSON.stringify(data[moduleTab.section] || {})), form);
        return data;
      }
      const section: Record<string, any> = JSON.parse(JSON.stringify(data[moduleTab.section] || {}));
      for (const field of moduleTab.fields) {
        const raw = form[fieldName(moduleTab.section, field.key)];
        let value: any;
        if (field.type === 'checkbox') value = raw === '1';
        else if (field.type === 'number') value = getInt(raw, Number(field.default) || 0);
        else if (field.type === 'list') value = String(raw || '').split(',').map((v) => v.trim()).filter(Boolean);
        else value = raw ?? field.default ?? '';
        setPath(section, field.key, value);
      }
      data[moduleTab.section] = section;
    }
  }

  return data;
}

export const configRoutes: FastifyPluginAsync<ConfigRoutesOptions> = async function (
  fastify,
  opts
) {
  const readConfigFile = (): { raw: string; data: any; parseError: string | null } => {
    if (!opts.configPath || !fs.existsSync(opts.configPath)) {
      return { raw: '', data: null, parseError: 'File di configurazione non trovato' };
    }
    const raw = fs.readFileSync(opts.configPath, 'utf8');
    try {
      return { raw, data: yaml.load(raw) || null, parseError: null };
    } catch (err: any) {
      return { raw, data: null, parseError: String(err?.message || err) };
    }
  };

  const writeConfigFile = (data: any) => {
    if (!opts.configPath) throw new Error('configPath non impostato');
    const text = yaml.dump(data, { lineWidth: 100, noRefs: true });
    const tmp = opts.configPath + '.tmp';
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, opts.configPath);
  };

  // --- GET /config/ai-models (fetch server-side per evitare CORS verso host interni) ---
  fastify.get('/config/ai-models', { preHandler: [requireAuth] }, async (request, reply) => {
    const baseUrl = ((request.query as any)?.base_url || '').trim().replace(/\/+$/, '');
    if (!baseUrl) return reply.send({ ids: [] });
    try {
      const res = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return reply.send({ ids: [], error: `HTTP ${res.status}` });
      const body: any = await res.json();
      const ids = Array.isArray(body?.data) ? body.data.map((m: any) => m.id).filter(Boolean) : [];
      return reply.send({ ids });
    } catch (err: any) {
      return reply.send({ ids: [], error: String(err?.message || err) });
    }
  });

  // --- GET /config/ai-model-info: context, vision and reasoning from the server (Malleus or the llama.cpp router) ---
  fastify.get('/config/ai-model-info', { preHandler: [requireAuth] }, async (request, reply) => {
    const q = request.query as any;
    const baseUrl = String(q?.base_url || '').trim();
    const model = String(q?.model || '').trim();
    if (!baseUrl || !model) return reply.send({ ok: false, error: 'server URL and model id are required' });
    try {
      const apiKey = readConfigFile().data?.ai?.api_key || '';
      const info = await fetchModelInfo(baseUrl, model, apiKey);
      if (!info) return reply.send({ ok: false, error: `the server does not list ${model}` });
      return reply.send({ ok: true, info });
    } catch (err: any) {
      return reply.send({ ok: false, error: String(err?.message || err) });
    }
  });

  // --- GET /config ---
  fastify.get(
    '/config',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { raw, data, parseError } = readConfigFile();
      const q = request.query as any;
      const activeTab = q.tab || (parseError ? 'avanzato' : 'ai');

      // Pre-fill dei campi server/model: se openai_* non sono ancora nel YAML, si derivano da model_name "<provider>/<model>".
      const aiData = (data && data.ai) || {};
      const modelRef: string = aiData.model_name || '';
      const slash = modelRef.indexOf('/');
      // A new config defaults to Malleus.
      const aiEngine = data && data.ai ? engineOf(aiData) : 'malleus';
      const aiProviderId =
        aiData.openai_provider_id || (slash > 0 ? modelRef.slice(0, slash) : '') ||
        (aiEngine === 'malleus' ? MALLEUS_PROVIDER_ID : 'openai');
      const aiModelId =
        aiData.openai_model_id || (slash >= 0 ? modelRef.slice(slash + 1) : modelRef);

      return reply.view('config.view.html', {
        authenticated: true,
        active: 'config',
        form: data || {},
        raw_config: raw,
        parse_error: parseError,
        saved: q.saved === '1',
        active_tab: activeTab,
        ai_provider_id: aiProviderId,
        ai_engine: aiEngine,
        ai_base_url: aiData.openai_base_url || (aiEngine === 'malleus' ? MALLEUS_DEFAULT_URL : ''),
        malleus_default_url: MALLEUS_DEFAULT_URL,
        ai_model_id: aiModelId,
        module_tabs: getModuleConfigTabs(data).map((tab) => ({
          ...tab,
          fields: tab.fields.map((f) => {
            const v = getPath((data || {})[tab.section], f.key);
            return { ...f, name: fieldName(tab.section, f.key), value: Array.isArray(v) ? v.join(', ') : v };
          }),
        })),
      });
    }
  );

  // --- POST /config (tab strutturati) ---
  fastify.post('/config', { preHandler: [requireAuth] }, async (request, reply) => {
    const form = request.body as Record<string, string>;
    const activeTab = form.active_tab || 'ai';

    if (!opts.configPath) {
      return reply
        .code(500)
        .send('Percorso configurazione non impostato (avvia la webui con -c config/config.yaml)');
    }

    try {
      const { data: existing } = readConfigFile();
      const newData = buildDataFromForm(existing, form);
      // Validazione minimale prima di salvare
      yaml.dump(newData, { noRefs: true });
      writeConfigFile(newData);
      if (activeTab === 'ai') {
        writePiModelsJson(newData.ai);
      }
      logger.info(`Configurazione salvata da /config (tab ${activeTab})`);
    } catch (err) {
      logger.error(`Errore nel salvataggio configurazione: ${err}`);
      return reply.code(500).send(`Errore nel salvataggio: ${err}`);
    }

    scheduleRestart();
    return reply.code(303).redirect(`/config?saved=1&tab=${encodeURIComponent(activeTab)}`);
  });

  // --- POST /config/raw (tab avanzato) ---
  fastify.post('/config/raw', { preHandler: [requireAuth] }, async (request, reply) => {
    const form = request.body as Record<string, string>;
    const text = form.raw_config || '';

    try {
      const parsed = yaml.load(text);
      if (parsed === null || typeof parsed !== 'object') {
        throw new Error('Il YAML deve contenere un dizionario di sezioni');
      }
    } catch (err) {
      logger.error(`YAML non valido nel salvataggio raw: ${err}`);
      return reply.code(400).send(`YAML non valido: ${err}`);
    }

    if (!opts.configPath) {
      return reply.code(500).send('Percorso configurazione non impostato');
    }

    try {
      const tmp = opts.configPath + '.tmp';
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, opts.configPath);
      logger.info('Configurazione salvata da /config/raw');
    } catch (err) {
      return reply.code(500).send(`Errore nel salvataggio: ${err}`);
    }

    scheduleRestart();
    return reply.code(303).redirect('/config?saved=1&tab=avanzato');
  });
};

export default configRoutes;
