// Supporto alle PI Skills (standard Agent Skills, https://agentskills.io): l'agente le carica "on demand" leggendo SKILL.md, permettendo ai fork di estendere i prompt senza toccare la libreria.
import * as fs from 'fs';
import * as path from 'path';
import { logger } from './logger';

export interface SkillInfo {
  /** name dal frontmatter (fallback: nome cartella) */
  name: string;
  /** description dal frontmatter (obbligatoria per essere caricata) */
  description: string;
  /** directory sorgente della skill (assoluta) */
  dir: string;
  /** nome della cartella sotto .pi/skills/ a destinazione */
  folderName: string;
}

// Parsing minimale del frontmatter YAML di SKILL.md: supporta solo coppie 'key: value' scalari, sufficiente per i campi dello standard.
export function parseSkillFrontmatter(text: string): Record<string, string> | null {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') return null;
  const fields: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === '---') {
      return Object.keys(fields).length ? fields : null;
    }
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) continue; // saltiamo righe non 'key: value' (es. continuazioni)
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    fields[m[1]] = value;
  }
  return null; // mai chiuso
}

function readSkillFromDir(dir: string, folderName: string): SkillInfo | null {
  const skillFile = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(skillFile)) return null;
  const fm = parseSkillFrontmatter(fs.readFileSync(skillFile, 'utf8'));
  if (!fm || !fm.description) {
    logger.warning(`Skill ignorata (${folderName}): frontmatter senza description valida`);
    return null;
  }
  const name = (fm.name || folderName).trim();
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
    logger.warning(`Skill ignorata (${folderName}): nome non conforme '${name}' (a-z 0-9 '-')`);
    return null;
  }
  return { name, description: fm.description, dir, folderName };
}

// Scandisce una directory di skill: <skillsDir>/<cartella>/SKILL.md (forma standard) o <skillsDir>/<nome>.md (mono-file con frontmatter).
export function loadSkillsFromDir(skillsDir: string): SkillInfo[] {
  const skills: SkillInfo[] = [];
  if (!skillsDir || !fs.existsSync(skillsDir)) return skills;
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    const full = path.join(skillsDir, entry.name);
    if (entry.isDirectory()) {
      const s = readSkillFromDir(full, entry.name);
      if (s) skills.push(s);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      try {
        const fm = parseSkillFrontmatter(fs.readFileSync(full, 'utf8'));
        if (fm && fm.description) {
          const name = (fm.name || entry.name.replace(/\.md$/i, '')).trim();
          if (/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
            skills.push({ name, description: fm.description, dir: full, folderName: name });
          }
        }
      } catch (exc: any) {
        logger.warning(`Skill mono-file non leggibile (${entry.name}): ${exc?.message}`);
      }
    }
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return skills;
}

// Skill directories contributed by modules; the directory passed by the caller (the user's, editable) wins on a name clash.
const moduleSkillDirs: string[] = [];

export function registerSkillsDir(dir: string): void {
  if (dir && !moduleSkillDirs.includes(dir)) moduleSkillDirs.push(dir);
}

export function registeredSkillsDirs(): string[] {
  return [...moduleSkillDirs];
}

/** The owner's skills, editable through the API: SKILLS_DIR. */
export function userSkillsDir(): string {
  return process.env.SKILLS_DIR || '/app/skills';
}

/** Every skills directory that exists, the modules' first and the owner's last (the later wins on a name clash). */
export function allSkillsDirs(): string[] {
  return [...moduleSkillDirs, userSkillsDir()].filter((dir, i, all) => all.indexOf(dir) === i && fs.existsSync(dir));
}

/** Skills from every module plus `skillsDir`; on a name clash the later directory wins. */
export function loadAllSkills(skillsDir?: string): SkillInfo[] {
  const byName = new Map<string, SkillInfo>();
  for (const dir of [...moduleSkillDirs, ...(skillsDir ? [skillsDir] : [])]) {
    for (const s of loadSkillsFromDir(dir)) byName.set(s.name, s);
  }
  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function copyRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyRecursive(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

// Copia le skill di `skillsDir` dentro `.pi/skills/` del progetto PI generato; idempotente, una seconda chiamata sovrascrive i contenuti.
export function scaffoldSkillsToProject(skillsDir: string, projectDir: string): SkillInfo[] {
  const skills = loadAllSkills(skillsDir);
  if (!skills.length) return skills;
  const destRoot = path.join(projectDir, '.pi', 'skills');
  for (const s of skills) {
    const dest = path.join(destRoot, s.folderName);
    if (fs.statSync(s.dir).isDirectory()) {
      copyRecursive(s.dir, dest);
    } else {
      fs.mkdirSync(dest, { recursive: true });
      fs.copyFileSync(s.dir, path.join(dest, 'SKILL.md'));
    }
  }
  logger.info(`Skill scaffold in progetto: ${skills.map((s) => s.name).join(', ')}`);
  return skills;
}

// Sezione markdown per AGENTS.md (mappa skill -> quando usarle): il workflow le cita esplicitamente perche' il modello non le carica sempre da solo.
export function renderSkillMap(skills: SkillInfo[], intro?: string): string {
  if (!skills.length) return '';
  const lines = ['## Skill disponibili', ''];
  lines.push(
    intro ||
      "Le cartelle in `.pi/skills/` contengono istruzioni dettagliate per i task " +
        "specifici (skill PI). Quando un passo del workflow corrisponde a una skill, " +
        "leggi il suo SKILL.md (strumento read) e segui le istruzioni al suo interno.",
  );
  lines.push('');
  for (const s of skills) {
    lines.push(`- **\`${s.name}\`** — ${s.description}`);
  }
  return lines.join('\n') + '\n';
}

// Rimuove il blocco frontmatter iniziale da un SKILL.md.
export function stripSkillFrontmatter(text: string): string {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') return text;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      return lines.slice(i + 1).join('\n').replace(/^\s+/, '');
    }
  }
  return text; // frontmatter mai chiuso: restituisco il testo come sta
}

// Legge il corpo di una skill (senza frontmatter): serve perche' le sessioni PI in-memoria con system prompt custom non sempre scoprono le skill di progetto.
export function loadSkillBody(skillsRoot: string, skillName: string): string | null {
  if (!skillName) return null;
  const roots = [...(skillsRoot ? [skillsRoot] : []), ...[...moduleSkillDirs].reverse()];
  const candidates = roots.flatMap((root) => [
    path.join(root, skillName, 'SKILL.md'),
    path.join(root, `${skillName}.md`),
  ]);
  for (const f of candidates) {
    if (!fs.existsSync(f)) continue;
    try {
      const body = stripSkillFrontmatter(fs.readFileSync(f, 'utf8')).trim();
      return body.length ? body : null;
    } catch (exc: any) {
      logger.warning(`Skill '${skillName}' non leggibile (${f}): ${exc?.message}`);
      return null;
    }
  }
  return null;
}
