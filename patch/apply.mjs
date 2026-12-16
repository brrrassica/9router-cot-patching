import fs from "node:fs";
import path from "node:path";

// CoT-lifting gate patch. Runs at container boot (before custom-server.js).
// v0.6.3 shape: chunk 8895.js `function r(a={}){... W=b===p&&!!f.xq[t]?.quirks?.reasoningAliasFields ...}`
//   t = provider (string|null), b = mode, p = "passthrough".
// (v0.5.116 used the same gate with different minified names: U / s.)
const ROOT = process.env.COT_PATCH_ROOT || "/app/.next/server";
const ORIG = "W=b===p&&!!f.xq[t]?.quirks?.reasoningAliasFields";
const PATCHED =
  'W=b===p&&(!!f.xq[t]?.quirks?.reasoningAliasFields||"string"==typeof t&&t.startsWith("openai-compatible-"))';
const KNOWN_MD5 = "2ffb857eab3fbf598ce1194a1c72e803"; // v0.6.3 original 8895.js

const walk = (d, out = []) => {
  // One unreadable directory must not abort the whole sweep; skip it and keep
  // going so the per-file error handling below still sees the rest.
  let entries;
  try {
    entries = fs.readdirSync(d, { withFileTypes: true });
  } catch (e) {
    console.warn(
      `[cot-patch] WARNING: cannot read directory ${d}: ${e && e.message ? e.message : e}`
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

let patched = 0,
  already = 0,
  ambiguous = 0,
  failed = 0;

try {
  for (const f of walk(ROOT)) {
    try {
      const s = fs.readFileSync(f, "utf8");
      const hasPatched = s.includes(PATCHED);
      if (!s.includes(ORIG)) {
        if (hasPatched) already++;
        continue;
      }
      const n = s.split(ORIG).length - 1;
      if (n !== 1) {
        console.warn(`[cot-patch] ${f}: ${n} occurrences of ORIG, skipping (ambiguous)`);
        ambiguous++;
        continue;
      }
      writeAtomic(f, s.replace(ORIG, PATCHED));
      console.log(`[cot-patch] patched ${f}`);
      patched++;
    } catch (e) {
      failed++;
      console.warn(
        `[cot-patch] ERROR: ${f}: ${e && e.message ? e.message : e} ` +
          `(progress: ${patched} patched, ${already} already, ${ambiguous} ambiguous, ${failed} failed)`
      );
    }
  }

  if (failed > 0) {
    console.warn(
      `[cot-patch] WARNING: done with ${failed} failed file(s): ${patched} patched, ${already} already patched, ${ambiguous} ambiguous (skipped). CoT lifting may be OFF for failed files.`
    );
  } else if (patched === 0 && already === 0 && ambiguous === 0) {
    // Fail-open: image upgraded and the chunk changed. Router still boots.
    console.warn(
      `[cot-patch] WARNING: gate not found. Expected md5 ${KNOWN_MD5}. CoT lifting is OFF.`
    );
  } else if (ambiguous > 0) {
    console.warn(
      `[cot-patch] WARNING: done: ${patched} patched, ${already} already patched, ${ambiguous} ambiguous (skipped). CoT lifting may be OFF for skipped files.`
    );
  } else {
    console.log(`[cot-patch] done: ${patched} patched, ${already} already patched`);
  }
} catch (e) {
  // Never block boot on a patch failure.
  console.warn(`[cot-patch] ERROR: ${e && e.message ? e.message : e}`);
  // Report whatever progress was made before the abort, so an operator can
  // tell whether lifting is off rather than seeing a lone ERROR line.
  console.warn(
    `[cot-patch] progress before abort: ${patched} patched, ${already} already, ${ambiguous} ambiguous, ${failed} failed. CoT lifting may be OFF.`
  );
}

// Optional companion patch: strips non-standard "rtN.N." reasoning prefixes
// (e.g. Subquadratic). Loaded only when it sits next to this script, so a
// plain install of apply.mjs alone stays warning-free.
try {
  const subq = new URL("./apply-subq-reasoning.mjs", import.meta.url);
  if (fs.existsSync(subq)) await import(subq.href);
} catch (e) {
  console.warn("[cot-patch] subq patch load failed:", e?.message || e);
}
