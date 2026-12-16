// Rotte pagina Knowledge Base (portato da webui/app.py): se il modulo KB non e' disponibile, gli endpoint restituiscono lo stesso contratto JSON della versione Python (kb_available=false / 503).
import { FastifyPluginAsync } from 'fastify';
import FastifyMultipart from '@fastify/multipart';
import { requireAuth } from '../auth/auth.middleware';
import { logger } from '../../utils/logger';

export interface KbModuleLike {
  listDocuments(): Promise<any[]>;
  addDocument(filename: string, data: Buffer, source?: string): Promise<[number, boolean]>;
  deleteDocument(docId: number): Promise<boolean>;
  retryDocument(docId: number): Promise<boolean>;
  readonly embedding_enabled: boolean;
}

export interface KbRoutesOptions {
  /** Fornito da createWebUiServer: modulo KB dell'agente, se disponibile */
  kb: () => KbModuleLike | null;
}

export const kbRoutes: FastifyPluginAsync<KbRoutesOptions> = async function (
  fastify,
  opts
) {
  // Multipart per gli upload: registrarlo su questa sottoscope non influisce sulle altre route.
  await fastify.register(FastifyMultipart, {
    limits: { fileSize: 50 * 1024 * 1024 },
  });

  fastify.get(
    '/kb',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const kb = opts.kb();
      let documents: any[] = [];
      if (kb) {
        try {
          documents = await kb.listDocuments();
        } catch {
          documents = [];
        }
      }
      return reply.view('kb.view.html', {
        authenticated: true,
        active: 'kb',
        documents,
        kbAvailable: !!kb,
        embeddingEnabled: kb ? kb.embedding_enabled : false,
      });
    }
  );

  fastify.get('/kb/list', { preHandler: [requireAuth] }, async () => {
    const kb = opts.kb();
    if (!kb) {
      return { documents: [], kb_available: false, embedding_enabled: false };
    }
    let documents: any[] = [];
    try {
      documents = await kb.listDocuments();
    } catch (err) {
      logger.warning(`KB listDocuments fallita: ${err}`);
    }
    for (const d of documents) {
      if (d.created_at instanceof Date) d.created_at = d.created_at.toISOString();
    }
    return { documents, kb_available: true, embedding_enabled: kb.embedding_enabled };
  });

  fastify.post('/kb/upload', { preHandler: [requireAuth] }, async (request, reply) => {
    const kb = opts.kb();
    if (!kb) {
      return reply
        .code(503)
        .send({ detail: 'Knowledge Base non disponibile: serve il modulo KB' });
    }
    try {
      const file = await request.file();
      if (!file) {
        return reply.code(400).send({ detail: 'Nessun file ricevuto (campo "file")' });
      }
      const data = await file.toBuffer();
      const [docId, existed] = await kb.addDocument(file.filename || 'documento', data, 'manual');
      return { ok: true, id: docId, existed };
    } catch (err: any) {
      // ValueError in Python → 400 con il messaggio (es. tipo file non supportato)
      return reply.code(400).send({ detail: String(err?.message || err) });
    }
  });

  fastify.post(
    '/kb/:docId/delete',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const kb = opts.kb();
      if (!kb) {
        return reply.code(503).send({ detail: 'Knowledge Base non disponibile' });
      }
      const docId = parseInt((request.params as any).docId, 10);
      const deleted = await kb.deleteDocument(docId);
      if (!deleted) return reply.code(404).send({ detail: 'Documento non trovato' });
      return { ok: true };
    }
  );

  fastify.post(
    '/kb/:docId/retry',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const kb = opts.kb();
      if (!kb) {
        return reply.code(503).send({ detail: 'Knowledge Base non disponibile' });
      }
      const docId = parseInt((request.params as any).docId, 10);
      const ok = await kb.retryDocument(docId);
      if (!ok) return reply.code(404).send({ detail: 'Documento non trovato' });
      return { ok: true };
    }
  );
};

export default kbRoutes;
