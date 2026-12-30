// Preview seguro de arquivos HTML autocontidos (como diagramas interativos gerados pelo Archify):
// injeta uma Content-Security-Policy que bloqueia rede, frames e navegação externa, mantendo
// scripts e estilos inline funcionando dentro de um iframe com `sandbox="allow-scripts"` (origem opaca).

export const HTML_PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;";

/** Arquivos HTML/HTM abrem no preview isolado do explorador (com botão "Editar"). */
export function isHtmlFile(filePath: string): boolean {
  return /\.html?$/i.test(filePath.trim());
}

/**
 * Prepara o documento HTML para rodar em `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">`:
 * - remove tags `<base>` (evita sequestro de URLs relativas);
 * - remove metas CSP pré-existentes que poderiam tentar afrouxar a política;
 * - injeta nossa CSP estrita no topo do `<head>` (ou cria `<head>` se não existir).
 */
export function sandboxHtmlDocument(raw: string): string {
  const cleaned = raw
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '');
  const meta = `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}" />`;
  if (/<head\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<head\b[^>]*>/i, (m) => `${m}\n${meta}`);
  }
  if (/<html\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${meta}</head>`);
  }
  return `<!doctype html><html><head><meta charset="UTF-8" />${meta}</head><body>${cleaned}</body></html>`;
}
