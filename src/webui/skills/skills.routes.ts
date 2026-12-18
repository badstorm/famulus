// Rotte pagina Skill (editor delle PI Skills, vedi src/utils/skills.ts): le skill vivono come file SKILL.md sotto SKILLS_DIR, editabili da webui senza accesso al container.
import * as fs from 'fs';
import * as path from 'path';
import { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '../auth/auth.middleware';
import { logger } from '../../utils/logger';
import { loadSkillsFromDir, parseSkillFrontmatter, stripSkillFrontmatter, userSkillsDir } from '../../utils/skills';

export interface SkillsRoutesOptions {
  /** Directory contenente <nome-skill>/SKILL.md (default: env SKILLS_DIR o /app/skills) */
  skillsDir?: string;
}

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function resolveSkillsDir(opts: SkillsRoutesOptions): string {
  return opts.skillsDir || userSkillsDir();
}

function skillFile(skillsDir: string, name: string): string {
  return path.join(skillsDir, name, 'SKILL.md');
}

function writeSkillFile(skillsDir: string, name: string, description: string, body: string): void {
  const dir = path.join(skillsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const content = `---\nname: ${name}\ndescription: ${description}\n---\n\n${body.trim()}\n`;
  const target = skillFile(skillsDir, name);
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, target);
}

export const skillsRoutes: FastifyPluginAsync<SkillsRoutesOptions> = async function (
  fastify,
  opts
) {
  fastify.get(
    '/skills',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      return reply.view('skills.view.html', {
        authenticated: true,
        active: 'skills',
      });
    }
  );

  fastify.get('/skills/list', { preHandler: [requireAuth] }, async () => {
    const skillsDir = resolveSkillsDir(opts);
    const skills = loadSkillsFromDir(skillsDir).map((s) => {
      let body = '';
      try {
        const raw = fs.readFileSync(skillFile(skillsDir, s.folderName), 'utf8');
        body = stripSkillFrontmatter(raw).trim();
      } catch {
        // skill mono-file o illeggibile: corpo vuoto, resta modificabile solo da form
      }
      return { name: s.name, description: s.description, body };
    });
    return { skills };
  });

  fastify.post('/skills/save', { preHandler: [requireAuth] }, async (request) => {
    const skillsDir = resolveSkillsDir(opts);
    const form = request.body as Record<string, string>;
    const originalName = (form.original_name || '').trim();
    const name = (form.name || '').trim();
    const description = (form.description || '').trim();
    const body = form.body || '';

    if (!NAME_RE.test(name)) {
      return { ok: false, error: "Nome non valido: solo minuscole/numeri separati da '-' (es. mia-skill)" };
    }
    if (!description) {
      return { ok: false, error: 'La descrizione e\' obbligatoria (usata dall\'agente per scegliere quando caricare la skill)' };
    }

    try {
      writeSkillFile(skillsDir, name, description, body);
      if (originalName && originalName !== name) {
        fs.rmSync(path.join(skillsDir, originalName), { recursive: true, force: true });
      }
      logger.info(`Skill salvata: ${name}`);
      return { ok: true };
    } catch (err: any) {
      logger.error(`Errore nel salvataggio della skill '${name}': ${err}`);
      return { ok: false, error: String(err?.message || err) };
    }
  });

  fastify.post('/skills/:name/delete', { preHandler: [requireAuth] }, async (request) => {
    const skillsDir = resolveSkillsDir(opts);
    const name = (request.params as any).name as string;
    try {
      fs.rmSync(path.join(skillsDir, name), { recursive: true, force: true });
      logger.info(`Skill eliminata: ${name}`);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: String(err?.message || err) };
    }
  });
};

export default skillsRoutes;
