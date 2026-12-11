export const catalogAppUri = 'ui://lulu/catalog/colors.html';
export const catalogAppMime = 'text/html;profile=mcp-app';

// The isolated view receives only the public result of selection_options.
// Use DOM text/value setters for every catalog field.
export const catalogAppHtml = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<title>Available colors</title>
<style>:root{color-scheme:dark;font:1rem system-ui}body{margin:0}label,select{display:block}select{font:inherit;margin:.4rem 0;max-width:100%;padding:.4rem}select:focus-visible{outline:2px solid currentColor;outline-offset:2px}</style>
<label for="color">Available colors</label><select id="color" disabled></select><span role="status"></span>
<script>
const select = document.querySelector('select');
const status = document.querySelector('[role=status]');
const send = message => parent.postMessage({jsonrpc:'2.0', ...message}, '*');
let productId;
let nextId = 2;
addEventListener('message', event => {
  if (event.source !== parent || event.data?.jsonrpc !== '2.0') return;
  const message = event.data;
  if (message.id === 1 && message.result) send({method:'ui/notifications/initialized'});
  if (message.method !== 'ui/notifications/tool-result') return;
  const view = message.params.structuredContent;
  productId = view.productId;
  select.replaceChildren(new Option('Choose a color', ''));
  for (const option of view.colors) select.add(new Option(option.color, option.filamentId));
  select.disabled = !view.colors.length;
  status.textContent = view.colors.length ? view.material : 'No available colors for ' + view.material;
});
select.addEventListener('change', () => send({
  id:nextId++, method:'ui/update-model-context',
  params:{structuredContent:{productId,filamentId:select.value}}
}));
send({id:1,method:'ui/initialize',params:{appInfo:{name:'Lulu catalog',version:'1.0.0'},appCapabilities:{},protocolVersion:'2026-01-26'}});
</script></html>`;
