// Inline visualizations (GH-690): the GET /visualize shell page of the sandboxed frame the app draws a ```visualize fence in
// (see docs/architecture/overview.md and plugins/visualize). The shell waits for the host's render message, then replaces its
// document with the fence HTML (theme plumbing + the component kit of packages/protocol/src/visualize-kit.ts).
import { VISUALIZE_KIT_CSS, VISUALIZE_KIT_JS } from "@agent-deck/protocol/visualize-kit";

/** The CSP of the shell page, one directive per entry with its reason; it stays in force after the shell's document.write. Relax here only */
export const VISUALIZE_CSP = [
  "sandbox allow-scripts", // opaque origin: no cookies, storage, parent DOM; no popups, forms, top navigation
  "default-src 'none'", // no fetch/XHR/image/frame/navigation requests (WebRTC is not governed by CSP: not blocked)
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com", // the model's inline scripts plus the common chart/diagram CDNs; no eval
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  "font-src data: https://fonts.gstatic.com",
  "img-src data: blob:",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'", // only the app frames it
].join("; ");

export const VISUALIZE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": VISUALIZE_CSP,
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-dns-prefetch-control": "off",
} as const;

// Height = the root box (content height); scrollHeight would never fall below the frame height, so a narrower viewport could not shrink it.
// Runs inside the written document (document.open drops the shell's listeners): reports its height, applies theme updates and fires `themechange` so JS-drawn visuals recolour.
const INNER = `(function(){var p=parent,H=function(){p.postMessage({v:1,type:"height",height:Math.ceil(document.documentElement.getBoundingClientRect().height)},"*")};new ResizeObserver(H).observe(document.documentElement);addEventListener("load",H);addEventListener("message",function(e){var d=e.data;if(e.source===p&&d&&d.v===1&&d.type==="theme"&&d.vars){for(var k in d.vars)if(OK(k,d.vars[k]))document.documentElement.style.setProperty(k,d.vars[k]);dispatchEvent(new Event("themechange"))}})})();`;

// Narrow-frame fallbacks (a phone is ~360px wide): flex and grid items may shrink, long words wrap, monospace blocks scroll in their own box, media never exceeds the frame.
// :where() keeps them at specificity 0, so any rule of the fence HTML wins.
export const VISUALIZE_FIT = ":where(*,*::before,*::after){box-sizing:border-box;min-width:0}body{overflow-wrap:break-word}:where(pre){overflow-x:auto;max-width:100%}:where(img,svg,canvas,video,table){max-width:100%}:where(img,canvas,video){height:auto}";

/** The shell: waits for the host's render message, then replaces its document with the fence HTML after a style and two script prefixes: the theme plumbing (INNER), then the component kit (GH-1146, packages/protocol/src/visualize-kit.ts). */
export const VISUALIZE_SHELL = `<!doctype html><meta charset="utf-8"><title>visualization</title><script>
var FIT=${JSON.stringify(VISUALIZE_FIT)},KC=${JSON.stringify(VISUALIZE_KIT_CSS)},KJ=${JSON.stringify(VISUALIZE_KIT_JS)};
var OK=function(k,v){return /^--[a-z0-9-]+$/.test(k)&&typeof v==="string"&&v.length<200&&!/[<;{}]/.test(v)};
var done=false;
addEventListener("message",function(e){
var d=e.data;
if(done||e.source!==parent||!d||d.v!==1||d.type!=="render"||typeof d.html!=="string")return;
done=true;
var vars="";for(var k in (d.vars||{}))if(OK(k,d.vars[k]))vars+=k+":"+d.vars[k]+";";
var ok="var OK="+OK.toString()+";";
document.open();
document.write("<!doctype html><meta charset=utf-8><style>:root{"+vars+"}html{color-scheme:var(--scheme,light)}html,body{margin:0;background:var(--background);color:var(--foreground);font:13px var(--font-sans,ui-sans-serif,system-ui,sans-serif)}body{padding:12px}"+FIT+KC+"</style><scr"+"ipt>"+ok+${JSON.stringify(INNER)}+"</scr"+"ipt><scr"+"ipt>"+KJ+"</scr"+"ipt>"+d.html);
document.close();
});
parent.postMessage({v:1,type:"ready"},"*");
</script>`;
