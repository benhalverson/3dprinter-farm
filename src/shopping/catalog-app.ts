import picker, { pickerCss } from './color-picker.generated';
export const catalogAppUri = 'ui://lulu/catalog/colors.html';
export const catalogAppMime = 'text/html;profile=mcp-app';
export const catalogAppHtml = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'">
<title>Available colors</title><style>${pickerCss}</style><main id="picker"></main><script>${picker}</script></html>`;
