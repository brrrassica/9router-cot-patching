import fs from "node:fs";
import path from "node:path";

const ROOT = process.env.SUBQ_PATCH_ROOT || "/app/.next/server";

const H_ORIG = String.raw`function h(a){if(!a||"object"!=typeof a)return"";if("string"==typeof a.reasoning_content&&a.reasoning_content)return a.reasoning_content;if("string"==typeof a.reasoning&&a.reasoning)return a.reasoning;let b=a.reasoning_details;return Array.isArray(b)?b.map(a=>"string"==typeof a?a:a?.text||a?.content||"").join(""):Array.isArray(a.content)?a.content.filter(a=>a?.type==="thinking").map(a=>(0,e.kU)(a.thinking)).join(""):""}`;
const H_V1 = String.raw`function h(a){if(!a||"object"!=typeof a)return"";let O=x=>typeof x=="string"&&/^rt\d+\.\d+\./.test(x)?"":x;if("string"==typeof a.reasoning_content&&a.reasoning_content)return O(a.reasoning_content);if("string"==typeof a.reasoning&&a.reasoning)return O(a.reasoning);let b=a.reasoning_details;return Array.isArray(b)?b.map(a=>O("string"==typeof a?a:a?.text||a?.content||"")).join(""):Array.isArray(a.content)?a.content.filter(a=>a?.type==="thinking").map(a=>O((0,e.kU)(a.thinking))).join(""):""}`;
const H_V2 = String.raw`function h(a){if(!a||"object"!=typeof a)return"";let O=x=>typeof x=="string"&&/^rt\d+\.\d+\./.test(x)?"":x;if("string"==typeof a.reasoning_content&&a.reasoning_content)return O(a.reasoning_content);if("string"==typeof a.reasoning&&a.reasoning)return O(a.reasoning);let b=a.reasoning_details;return Array.isArray(b)?b.map(a=>O("string"==typeof a?a:a?.text||a?.content||"")).join(""):Array.isArray(a.content)?a.content.filter(a=>a?.type==="thinking").map(a=>O((0,e.kU)(a.thinking))).join(""):""}`;

const W_ORIG = String.raw`function g(a){if(!a||"object"!=typeof a||"string"==typeof a.reasoning_content&&a.reasoning_content)return a;let b=h(a);return b?{...a,reasoning_content:b}:a}`;
const W_V2 = String.raw`function g(a){if(!a||"object"!=typeof a)return a;let R=x=>typeof x=="string"&&/^rt\d+\.\d+\./.test(x);if(R(a.reasoning_content)||R(a.reasoning)){let{reasoning_content:_,reasoning:__,...r}=a;return r}if("string"==typeof a.reasoning_content&&a.reasoning_content)return a;let b=h(a);return b?{...a,reasoning_content:b}:a}`;

const walk = (d, out = []) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (p.endsWith(".js")) out.push(p);
  }
  return out;
};

let patched = 0, already = 0;
try {
  for (const f of walk(ROOT)) {
    let s = fs.readFileSync(f, "utf8");
    let changed = false;
    if (s.includes(H_V2)) { /* already */ }
    else if (s.includes(H_V1)) { s = s.replace(H_V1, H_V2); changed = true; }
    else if (s.includes(H_ORIG)) { s = s.replace(H_ORIG, H_V2); changed = true; }

    if (s.includes(W_V2)) { /* already */ }
    else if (s.includes(W_ORIG)) { s = s.replace(W_ORIG, W_V2); changed = true; }

    if (changed) { fs.writeFileSync(f, s); console.log(`[subq-reasoning-patch] patched ${f}`); patched++; }
    else if (s.includes(H_V2) && s.includes(W_V2)) { already++; }
  }
  if (patched === 0 && already === 0) {
    console.warn("[subq-reasoning-patch] WARNING: target not found. Patch is OFF.");
  } else {
    console.log(`[subq-reasoning-patch] done: ${patched} patched, ${already} already patched`);
  }
} catch (e) {
  console.warn(`[subq-reasoning-patch] ERROR: ${e && e.message ? e.message : e}`);
}
