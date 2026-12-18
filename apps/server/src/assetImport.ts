import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { foreignProjectFiles, replaceFilePaths } from "@vision/recipe";
import { fromRecipePath, projectDir, projectsDir, toRecipePath } from "./paths";

/**
 * Copia para o projeto os arquivos de OUTROS projetos (`media/projects/<outro>/…`)
 * que chegaram nele — colar entre projetos, "aplicar nos outros vídeos" — e
 * devolve { caminho antigo → novo }. Cópia em `assets/imp-<hash>-<nome>`
 * (mesmo arquivo de novo = mesma cópia). Arquivo que não existe fica de fora.
 */
export function importForeignFiles(projectId: string, files: string[]): Record<string, string> {
  const map: Record<string, string> = {};
  const root = path.resolve(projectsDir) + path.sep;
  for (const file of files) {
    if (!file.startsWith("media/projects/") || file.includes("..") || file.startsWith(`media/projects/${projectId}/`)) continue;
    const abs = path.resolve(fromRecipePath(file));
    if (!abs.startsWith(root) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const hash = crypto.createHash("sha1").update(file).digest("hex").slice(0, 8);
    const dest = path.join(projectDir(projectId), "assets", `imp-${hash}-${path.basename(abs)}`);
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(abs, dest);
    }
    map[file] = toRecipePath(dest);
  }
  return map;
}

/** Valor (receita, itens colados) com os arquivos de outros projetos já copiados para este */
export function withImportedFiles<T>(projectId: string, value: T): T {
  const files = foreignProjectFiles(value, projectId);
  if (files.length === 0) return value;
  return replaceFilePaths(value, importForeignFiles(projectId, files));
}
