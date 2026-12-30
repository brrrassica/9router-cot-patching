import fs from "node:fs";
import path from "node:path";

const ROOT = process.env.SUBQ_PATCH_ROOT || "/app/.next/server";

const H_ORIG = String.raw`function h(a){if(!a||"object"!=typeof a)return"";if("string"==typeof a.reasoning_content&&a.reasoning_content)return a.reasoning_content;if("string"==typeof a.reasoning&&a.reasoning)return a.reasoning;let b=a.reasoning_details;return Array.isArray(b)?b.map(a=>"string"==typeof a?a:a?.text||a?.content||"").join(""):Array.isArray(a.content)?a.content.filter(a=>a?.type==="thinking").map(a=>(0,e.kU)(a.thinking)).join(""):""}`;
const H_V2 = String.raw`function h(a){if(!a||"object"!=typeof a)return"";let O=x=>typeof x=="string"&&/^rt\d+\.\d+\./.test(x)?"":x;if("string"==typeof a.reasoning_content&&a.reasoning_content)return O(a.reasoning_content);if("string"==typeof a.reasoning&&a.reasoning)return O(a.reasoning);let b=a.reasoning_details;return Array.isArray(b)?b.map(a=>O("string"==typeof a?a:a?.text||a?.content||"")).join(""):Array.isArray(a.content)?a.content.filter(a=>a?.type==="thinking").map(a=>O((0,e.kU)(a.thinking))).join(""):""}`;

const W_ORIG = String.raw`function g(a){if(!a||"object"!=typeof a||"string"==typeof a.reasoning_content&&a.reasoning_content)return a;let b=h(a);return b?{...a,reasoning_content:b}:a}`;
const W_V2 = String.raw`function g(a){if(!a||"object"!=typeof a)return a;let R=x=>typeof x=="string"&&/^rt\d+\.\d+\./.test(x);if(R(a.reasoning_content)||R(a.reasoning)){let{reasoning_content:_,reasoning:__,...r}=a;return r}if("string"==typeof a.reasoning_content&&a.reasoning_content)return a;let b=h(a);return b?{...a,reasoning_content:b}:a}`;

const walk = (d, out = []) => {
  // One unreadable directory must not abort the whole sweep; skip it and keep
  // going so the per-file error handling below still sees the rest.
  let entries;
  try {
    entries = fs.readdirSync(d, { withFileTypes: true });
  } catch (e) {
    console.warn(
      `[subq-reasoning-patch] WARNING: cannot read directory ${d}: ${e && e.message ? e.message : e}`
    );
    return out;
  }
  for (const e of entries) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (p.endsWith(".js")) out.push(p);
  }
  return out;
};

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

let patched = 0, already = 0, ambiguous = 0, partial = 0, failed = 0;
try {
  for (const f of walk(ROOT)) {
    // One unreadable or otherwise broken file must not abort the whole sweep;
    // warn and move on so the rest of the files still get patched.
    try {
      let s = fs.readFileSync(f, "utf8");
      let changed = false;
      let ambiguousHere = false;
      // String.replace with a string pattern rewrites only the first
      // occurrence, so count each anchor first (as apply.mjs does): the gate
      // code is duplicated across server and client chunks, and a duplicated
      // h/g copy would otherwise get a silent partial patch with rt-prefix
      // stripping still OFF for the second copy.
      const once = (anchor, replacement) => {
        const n = s.split(anchor).length - 1;
        if (n !== 1) {
          console.warn(
            `[subq-reasoning-patch] ${f}: ${n} occurrences of anchor, skipping (ambiguous)`
          );
          ambiguousHere = true;
          return;
        }
        s = s.replace(anchor, replacement);
        changed = true;
      };

      if (s.includes(H_V2)) { /* already */ }
      else if (s.includes(H_ORIG)) once(H_ORIG, H_V2);

      if (s.includes(W_V2)) { /* already */ }
      else if (s.includes(W_ORIG)) once(W_ORIG, W_V2);

      // Never write a half-patched file: if either anchor was ambiguous the
      // chunk shape is unexpected, so leave it untouched for the next boot.
      if (ambiguousHere) { ambiguous++; continue; }

      if (changed) { writeAtomic(f, s); console.log(`[subq-reasoning-patch] patched ${f}`); patched++; }
      else if (s.includes(H_V2) && s.includes(W_V2)) { already++; }
      else if (s.includes(H_V2) || s.includes(W_V2)) {
        // One gate is already in V2 form but the other is neither V2 nor
        // ORIG: the patch is at least partially present, so count it instead
        // of letting the run fall through to a false "target not found".
        partial++;
        console.warn(
          `[subq-reasoning-patch] ${f}: partially recognized (one gate already V2, the other anchor not found). Prefix stripping may be OFF for this file.`
        );
      }
    } catch (e) {
      failed++;
      console.warn(
        `[subq-reasoning-patch] ERROR: ${f}: ${e && e.message ? e.message : e} ` +
          `(progress: ${patched} patched, ${already} already${partial ? `, ${partial} partial` : ""}, ${ambiguous} ambiguous, ${failed} failed)`
      );
    }
  }
  // Check failures before "target not found": when reads/writes fail, patched
  // and already both stay 0, and the failure (not a missing anchor) is the
  // real reason the patch is off.
  if (failed > 0) {
    console.warn(
      `[subq-reasoning-patch] WARNING: done with ${failed} failed file(s): ${patched} patched, ${already} already patched${partial ? `, ${partial} partial` : ""}, ${ambiguous} ambiguous (skipped). Prefix stripping may be OFF for failed files.`
    );
  } else if (patched === 0 && already === 0 && ambiguous === 0 && partial === 0) {
    // Fail-open: image upgraded and the gate changed. Router still boots.
    console.warn("[subq-reasoning-patch] WARNING: target not found. Patch is OFF.");
  } else if (ambiguous > 0) {
    console.warn(
      `[subq-reasoning-patch] WARNING: done: ${patched} patched, ${already} already patched${partial ? `, ${partial} partial` : ""}, ${ambiguous} ambiguous (skipped). Prefix stripping may be OFF for skipped files.`
    );
  } else {
    console.log(`[subq-reasoning-patch] done: ${patched} patched, ${already} already patched${partial ? `, ${partial} partial` : ""}`);
  }
} catch (e) {
  console.warn(`[subq-reasoning-patch] ERROR: ${e && e.message ? e.message : e}`);
  // Report whatever progress was made before the abort, so an operator can
  // tell whether stripping is off rather than seeing a lone ERROR line.
  console.warn(
    `[subq-reasoning-patch] progress before abort: ${patched} patched, ${already} already${partial ? `, ${partial} partial` : ""}, ${ambiguous} ambiguous, ${failed} failed. Prefix stripping may be OFF.`
  );
}
