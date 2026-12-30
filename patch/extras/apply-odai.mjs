// Boot-time patch: first-class OpenDesign.ai ("odai") provider for 9router.
//
// Runs before `node custom-server.js` (see docker-compose.yml entrypoint) and
// edits the compiled Next.js chunks in place. It never throws: a failed patch
// only disables the feature, it must not block the router from booting.
//
// What it adds:
//   1. Registry entry `odai` (apikey/OpenAI-chat transport + curated models)
//      to every bundled copy of the provider registry.
//   2. <option value="odai"> to the static "new provider" page.
//   3. `odai` usage handler in the usage service. OpenDesign does not expose a
//      gateway quota endpoint, so the handler reports local 9router usage
//      (today + last 30d) from getUsageStats and links to the cloud console.
//   4. `odai` to the provider model-list route (fetch models with the key).
//   5. `odai` to the provider connection test switch.
//
// Image: decolua/9router v0.6.3 (chunk hashes/sizes may drift on upgrades).
// Note: v0.6.3 ships a built-in `opendesign-go` provider (separate id/alias,
// priority 118). This patch adds the custom `odai` provider used by existing
// providerConnections rows, so both coexist.
// The patch is idempotent and fails open.

import fs from "node:fs";
import path from "node:path";

const ROOT = process.env.ODAI_PATCH_ROOT || "/app/.next";
const TAG = "[odai-patch]";
const ODAI_BASE_URL = "https://amr-link.open-design.ai";
const ODAI_CONSOLE =
  "https://open-design.ai/cloud/dashboard?source=open_design";

// ---------------------------------------------------------------------------
// 1. Provider registry entry
// ---------------------------------------------------------------------------
const REGISTRY_ANCHOR = '[{id:"alicode-intl"';
const REGISTRY_MARKER = 'id:"odai"';
const REGISTRY_ENTRY =
  '{id:"odai",priority:215,alias:"odai",display:{name:"OpenDesign.ai",icon:"cloud",color:"#0EA5E9",textIcon:"OD",website:"https://open-design.ai",notice:{text:"OpenDesign.ai Cloud subscription. Uses your account model allowance. Create and manage keys in the OpenDesign cloud console.",apiKeyUrl:"' +
  ODAI_CONSOLE +
  '"}},category:"apikey",transport:{baseUrl:"' +
  ODAI_BASE_URL +
  '/v1/chat/completions",headers:{},quirks:{reasoningAliasFields:!0}},models:[' +
  [
    ["claude-haiku-5.5", "Claude Haiku 5.5"],
    ["deepseek-v4-flash", "DeepSeek V4 Flash"],
    ["deepseek-v4-flash-vision-exp", "DeepSeek V4 Flash Vision (Exp)"],
    ["deepseek-v4-pro", "DeepSeek V4 Pro"],
    ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash"],
    ["deepseek-v4.1-flash-eco", "DeepSeek V4.1 Flash Eco"],
    ["glm-5.3-flash", "GLM 5.3 Flash"],
    ["glm-5.3-flashx", "GLM 5.3 FlashX"],
    ["gpt-6-luna", "GPT-6 Luna"],
    ["hy4-preview", "Hy4 Preview"],
    ["kimi-k2.7-code", "Kimi K2.7 Code"],
    ["mimo-v2.6-flash", "MiMo V2.6 Flash"],
    ["mimo-v2.6-pro", "MiMo V2.6 Pro"],
    ["minimax-m3.1-flash", "MiniMax M3.1 Flash"],
  ]
    .map(([id, name]) => `{id:"${id}",name:"${name}"}`)
    .join(",") +
  "],passthroughModels:true,features:{usage:true,usageApikey:true}}";

const REGISTRY_REPLACEMENT = "[" + REGISTRY_ENTRY + ',{id:"alicode-intl"';

// ---------------------------------------------------------------------------
// 2. Static new-provider page
// ---------------------------------------------------------------------------
const HTML_ANCHOR = '<option value="opencode-go">OpenCode Go</option>';
const HTML_MARKER = 'value="odai"';
const HTML_REPLACEMENT = '<option value="odai">OpenDesign.ai</option>' + HTML_ANCHOR;

// ---------------------------------------------------------------------------
// 3. Usage service (chunk 8271.js, module 88153): handler map + dispatch + impl
// ---------------------------------------------------------------------------
const USAGE_MAP_ANCHOR = '"opencode-go":a=>(async function(';
const USAGE_MAP_MARKER = '"odai":a=>odaiUsage(';
const USAGE_MAP_REPLACEMENT =
  '"odai":a=>odaiUsage(a.apiKey,a.connectionId,a.proxyOptions),' +
  USAGE_MAP_ANCHOR;

const DISPATCH_ANCHOR =
  "providerDataWithProjectId:i,proxyOptions:b,force:!0===c.force";
const DISPATCH_PATCHED =
  "providerDataWithProjectId:i,proxyOptions:b,connectionId:a.id,force:!0===c.force";

const USAGE_FN_ANCHOR = "async function aV(a,b=null,c={}){";
const USAGE_FN_MARKER = "async function odaiUsage(";
// Read the router's own SQLite usage stats (module 83192 exports getUsageStats
// as `BY`). This avoids the authenticated /api/usage endpoint and works for
// every odai connection. byAccount entries carry connectionId + token/cost
// totals for "today" (usageHistory) and "30d" (usageDaily).
const USAGE_FN =
  "async function odaiUsage(apiKey,connectionId,proxyOptions){try{" +
  'const getStats=c(83192).BY,today=await getStats("today"),month=await getStats("30d"),' +
  "sumStats=(s)=>{let r=0,p=0,q=0,k=0,z=0;for(const v of Object.values((s&&s.byAccount)||{})){if(!v||v.connectionId!==connectionId)continue;r+=v.requests||0;p+=v.promptTokens||0;q+=v.completionTokens||0;k+=v.cachedTokens||0;z+=v.cost||0}return{requests:r,tokens:p+q,cached:k,cost:z}}," +
  'fmt=(n)=>n>=1e6?(n/1e6).toFixed(2)+"M":n>=1e3?(n/1e3).toFixed(1)+"K":String(n),' +
  "t=sumStats(today),m=sumStats(month),parts=[];" +
  '0===t.requests&&0===m.requests?parts.push("No local usage recorded yet for this connection"):' +
  '(parts.push("Today: "+t.requests+" req, "+fmt(t.tokens)+" tokens, $"+t.cost.toFixed(4)),' +
  'parts.push("Last 30d: "+m.requests+" req, "+fmt(m.tokens)+" tokens, $"+m.cost.toFixed(4)));' +
  'return{plan:"Cloud",message:"OpenDesign.ai router usage. "+parts.join(" · ")+". Live plan quota is not exposed by the OpenDesign gateway API; view billing at ' +
  ODAI_CONSOLE +
  '."}' +
  '}catch(e){return{plan:"Cloud",message:"OpenDesign.ai connected. Local usage unavailable: "+(e&&e.message?e.message:e)}}}';

// ---------------------------------------------------------------------------
// 4. Provider model-list route (/api/providers/[id]/models)
// ---------------------------------------------------------------------------
const MODELS_ANCHOR = 'let G={muse:{url:"https://api.meta.ai/v1/models"';
const MODELS_MARKER = 'odai:{url:"';
const MODELS_REPLACEMENT =
  'let G={odai:{url:"' +
  ODAI_BASE_URL +
  '/v1/models",method:"GET",headers:{"Content-Type":"application/json"},authHeader:"Authorization",authPrefix:"Bearer ",parseResponse:a=>a.data||[]},muse:{url:"https://api.meta.ai/v1/models"';

// ---------------------------------------------------------------------------
// 5. Connection test switch (/api/providers/[id]/test, test-batch)
// ---------------------------------------------------------------------------
const TEST_ANCHOR =
  'default:return{valid:!1,error:"Provider test not supported"';
const TEST_MARKER = 'case"odai":';
const TEST_REPLACEMENT =
  'case"odai":{let c=await C("' +
  ODAI_BASE_URL +
  '/v1/models",{headers:{Authorization:"Bearer "+a.apiKey,Accept:"application/json"}},b);return{valid:c.ok,error:c.ok?null:"Invalid API key"}}' +
  TEST_ANCHOR;

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------
function walk(dir, out = []) {
  // One unreadable directory must not abort the whole sweep; skip it and keep
  // going so the per-file error handling below still sees the rest.
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    console.warn(
      `${TAG} WARNING: cannot read directory ${dir}: ${e && e.message ? e.message : e}`
    );
    return out;
  }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (p.endsWith(".js") || p.endsWith(".html")) out.push(p);
  }
  return out;
}

const writeAtomic = (f, contents) => {
  const tmp = `${f}.cotpatch-tmp`;
  // The rename replaces the original inode, so carry its mode over explicitly
  // instead of letting the temp file get the process-default 0666 & ~umask.
  const mode = fs.statSync(f).mode & 0o7777;
  // Clear a temp file left behind by a boot interrupted mid-write.
  try {
    fs.unlinkSync(tmp);
  } catch {
    // Nothing to clean up; any real problem surfaces in the write below.
  }
  try {
    fs.writeFileSync(tmp, contents);
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, f);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Keep the original write/rename error.
    }
    throw e;
  }
};

const counts = {
  registry: 0,
  registryAlready: 0,
  html: 0,
  usage: 0,
  usageAlready: 0,
  models: 0,
  test: 0,
};
let failed = 0;
// Ambiguous anchors (a known anchor present more than once) are counted at
// detection time, not staged in `pending`: the skip is real even when a later
// write for the same file fails, and the count feeds the false-alarm guard.
let ambiguous = 0;
// Changes staged for the file currently being patched. Buckets and
// already-detections are counted only after the atomic write actually
// succeeds (or the file needed no change), so a failed write never leaves a
// landed change or a phantom already-counter behind.
let pending = [];

// Apply `replacement` for the single occurrence of `anchor`. Idempotent via
// `marker`; bails out when the anchor is missing or ambiguous.
function patchOnce(src, anchor, replacement, marker, bucket, file) {
  if (marker && src.includes(marker)) {
    pending.push({ bucket, already: true });
    return src;
  }
  const n = src.split(anchor).length - 1;
  if (n === 0) return src;
  if (n !== 1) {
    console.warn(`${TAG} ${file}: ${n} occurrences of ${bucket} anchor, skipping`);
    ambiguous++;
    return src;
  }
  pending.push({ bucket, file });
  return src.replace(anchor, replacement);
}

try {
  const files = walk(ROOT);
  // Labeled so an ambiguous dispatch/usage-function anchor can abandon the
  // whole file (nothing written, nothing counted) from inside the patch block.
  fileLoop: for (const file of files) {
    let src;
    try {
      src = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    // One unreadable or otherwise broken file must not abort the whole sweep;
    // warn and move on so the rest of the files still get patched.
    try {
      const before = src;

      if (file.endsWith(".html")) {
        src = patchOnce(
          src,
          HTML_ANCHOR,
          HTML_REPLACEMENT,
          HTML_MARKER,
          "html",
          file
        );
      } else {
        // Registry copies live in several server + client chunks.
        src = patchOnce(
          src,
          REGISTRY_ANCHOR,
          REGISTRY_REPLACEMENT,
          REGISTRY_MARKER,
          "registry",
          file
        );

        // Usage handler map + connectionId in the dispatch object.
        if (src.includes(USAGE_MAP_ANCHOR) || src.includes(USAGE_MAP_MARKER)) {
          src = patchOnce(
            src,
            USAGE_MAP_ANCHOR,
            USAGE_MAP_REPLACEMENT,
            USAGE_MAP_MARKER,
            "usage",
            file
          );
          // The dispatch and usage-function edits replace string anchors after
          // only a presence check, and String.replace rewrites just the first
          // occurrence: count the anchor first (as patchOnce does) so chunk
          // drift that duplicates it cannot yield a silently half-patched
          // file. On ambiguity the whole file is abandoned unwritten (as
          // apply-subq-reasoning.mjs does), discarding anything staged above;
          // successes and already-patched state are counted via the "usage"
          // bucket so the summary matches what was actually written.
          if (src.includes(DISPATCH_PATCHED)) {
            pending.push({ bucket: "usage", already: true });
          } else {
            const n = src.split(DISPATCH_ANCHOR).length - 1;
            if (n > 1) {
              console.warn(
                `${TAG} ${file}: ${n} occurrences of dispatch anchor, skipping (ambiguous)`
              );
              ambiguous++;
              pending = [];
              continue fileLoop;
            }
            if (n === 1) {
              src = src.replace(DISPATCH_ANCHOR, DISPATCH_PATCHED);
              pending.push({ bucket: "usage", label: "dispatch connectionId", file });
            }
          }
          if (src.includes(USAGE_FN_MARKER)) {
            pending.push({ bucket: "usage", already: true });
          } else {
            const n = src.split(USAGE_FN_ANCHOR).length - 1;
            if (n > 1) {
              console.warn(
                `${TAG} ${file}: ${n} occurrences of usage-function anchor, skipping (ambiguous)`
              );
              ambiguous++;
              pending = [];
              continue fileLoop;
            }
            if (n === 1) {
              src = src.replace(USAGE_FN_ANCHOR, USAGE_FN + "\n" + USAGE_FN_ANCHOR);
              pending.push({ bucket: "usage", label: "usage function", file });
            }
          }
        }

        // Provider model listing.
        if (src.includes(MODELS_ANCHOR) || src.includes(MODELS_MARKER)) {
          src = patchOnce(
            src,
            MODELS_ANCHOR,
            MODELS_REPLACEMENT,
            MODELS_MARKER,
            "models",
            file
          );
        }

        // Connection test.
        if (src.includes(TEST_ANCHOR) || src.includes(TEST_MARKER)) {
          src = patchOnce(
            src,
            TEST_ANCHOR,
            TEST_REPLACEMENT,
            TEST_MARKER,
            "test",
            file
          );
        }
      }

      if (src !== before) {
        try {
          writeAtomic(file, src);
        } catch (e) {
          pending = [];
          failed++;
          console.warn(`${TAG} ${file}: write failed: ${e.message}`);
          continue;
        }
      }
      // The write landed (or the file needed no change), so it is now safe to
      // count and report the staged results.
      for (const p of pending) {
        if (p.already) {
          counts[p.bucket + "Already"] = (counts[p.bucket + "Already"] || 0) + 1;
        } else if (p.bucket) {
          counts[p.bucket]++;
          console.log(`${TAG} ${file}: ${p.label || p.bucket}`);
        }
      }
      pending = [];
    } catch (e) {
      pending = [];
      console.warn(`${TAG} ${file}: ${e && e.message ? e.message : e}`);
    }
  }

  if (failed > 0) {
    console.warn(
      `${TAG} WARNING: done with ${failed} failed file(s); their patches are NOT applied.`
    );
  }

  const applied =
    counts.registry + counts.html + counts.usage + counts.models + counts.test;
  // patchOnce records already-detections in dynamic "<bucket>Already" keys;
  // sum them all so already-patched html/models/test copies stay visible to
  // the false-alarm guard below.
  const already = Object.entries(counts)
    .filter(([k]) => k.endsWith("Already"))
    .reduce((sum, [, v]) => sum + v, 0);
  const alreadyDetail = Object.entries(counts)
    .filter(([k, v]) => k.endsWith("Already") && v > 0)
    .map(([k, v]) => `${k.replace(/Already$/, "")}=${v}`)
    .join(", ");

  // An ambiguous skip still saw a known anchor, so the false-alarm "nothing
  // found" verdict must stay off while ambiguous > 0.
  if (applied === 0 && already === 0 && failed === 0 && ambiguous === 0) {
    console.warn(
      `${TAG} WARNING: no known anchors found. OpenDesign.ai provider is OFF (image may have changed).`
    );
  } else {
    console.log(
      `${TAG} done: ${applied} changed (registry=${counts.registry}, html=${counts.html}, usage=${counts.usage}, models=${counts.models}, test=${counts.test}), already=${already}${alreadyDetail ? ` (${alreadyDetail})` : ""}, ambiguous=${ambiguous}`
    );
  }
} catch (e) {
  // Never block boot.
  console.warn(`${TAG} ERROR: ${e && e.message ? e.message : e}`);
}
