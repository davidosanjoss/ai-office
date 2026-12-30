import { describe, expect, it } from 'vitest';
import { HTML_PREVIEW_CSP, isHtmlFile, sandboxHtmlDocument } from '../shared/html-preview.ts';

describe('preview seguro de HTML (Archify)', () => {
  it('reconhece .html e .htm sem diferenciar maiúsculas', () => {
    expect(isHtmlFile('docs/arquitetura.html')).toBe(true);
    expect(isHtmlFile('DIAGRAMA.HTM')).toBe(true);
    expect(isHtmlFile('README.md')).toBe(false);
    expect(isHtmlFile('server/app.ts')).toBe(false);
  });

  it('injeta CSP estrita no <head> e remove <base> e CSP anterior permissiva', () => {
    const raw =
      '<!doctype html><html><head><base href="https://evil.example/"><meta http-equiv="Content-Security-Policy" content="default-src *"><style>body{color:red}</style></head><body><script>window.x=1</script></body></html>';
    const safe = sandboxHtmlDocument(raw);
    expect(safe).toContain(`<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}" />`);
    expect(safe).not.toContain('evil.example');
    expect(safe).not.toContain('default-src *');
    expect(safe).toContain('<style>body{color:red}</style>');
    expect(safe).toContain('<script>window.x=1</script>');
  });

  it('envolve fragmentos sem <html>/<head> com CSP estrita', () => {
    const safe = sandboxHtmlDocument('<svg><rect width="10" height="10"/></svg>');
    expect(safe).toContain('<!doctype html>');
    expect(safe).toContain(HTML_PREVIEW_CSP);
    expect(safe).toContain('<svg><rect width="10" height="10"/></svg>');
  });
});
