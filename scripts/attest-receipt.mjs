#!/usr/bin/env node
/**
 * Zero-dependency PR / Merge-Queue attestation helper.
 * Verifies a v2 Ed25519 signed Intent Contract receipt, enforces commit SHA
 * binding, and emits a GitHub Check-Run summary or GitLab note JSON payload.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

function parseArgs(argv) {
  const opts = { provider: "github", allowSelfSigned: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--receipt") opts.receipt = argv[++i];
    else if (a === "--public-key") opts.publicKey = argv[++i];
    else if (a === "--expected-sha") opts.expectedSha = argv[++i];
    else if (a === "--provider") opts.provider = argv[++i];
    else if (a === "--out") opts.out = argv[++i];
    else if (a === "--allow-self-signed") opts.allowSelfSigned = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node scripts/attest-receipt.mjs --receipt <receipt.json> --public-key <pub.pem> [--expected-sha <sha>] [--provider github|gitlab] [--out <summary.json>]"
      );
      process.exit(0);
    }
  }
  return opts;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.receipt) throw new Error("--receipt is required.");
  const receipt = JSON.parse(await fs.readFile(path.resolve(opts.receipt), "utf8"));
  if (!receipt || !receipt.payload || !receipt.signatureBase64) {
    throw new Error("Invalid signed receipt structure.");
  }

  let pubPem;
  if (opts.publicKey) {
    pubPem = await fs.readFile(path.resolve(opts.publicKey), "utf8");
  } else if (opts.allowSelfSigned && receipt.publicKeyPem) {
    pubPem = receipt.publicKeyPem;
  } else {
    throw new Error("--public-key is required (refusing untrusted self-signed receipt).");
  }

  const canonical = stableStringify(receipt.payload);
  const ok = crypto.verify(
    null,
    Buffer.from(canonical, "utf8"),
    crypto.createPublicKey(pubPem),
    Buffer.from(receipt.signatureBase64, "base64")
  );
  if (!ok) throw new Error("Ed25519 signature verification failed.");

  const sha = receipt.payload.headSha ?? "";
  if (opts.expectedSha && sha !== opts.expectedSha) {
    throw new Error(`Receipt SHA mismatch: expected ${opts.expectedSha}, got ${sha || "<missing>"}.`);
  }

  const passed = Boolean(receipt.payload.passed);
  const markdown = [
    `## Intent Contract Attestation: ${passed ? "PASSED" : "FAILED"}`,
    `- **Contract**: \`${receipt.payload.contractName}\``,
    `- **Commit SHA**: \`${sha || "unknown"}\``,
    `- **Errors / Warnings / Waivers**: ${receipt.payload.errorCount} / ${receipt.payload.warningCount} / ${receipt.payload.waiverCount}`,
    `- **Payload SHA-256**: \`${crypto.createHash("sha256").update(canonical).digest("hex")}\``
  ].join("\n");

  const output = opts.provider === "gitlab"
    ? { body: markdown }
    : {
        name: "Intent Contract Attestation",
        head_sha: sha || opts.expectedSha || "",
        status: "completed",
        conclusion: passed ? "success" : "failure",
        output: {
          title: passed ? "Contract verified" : "Contract violations detected",
          summary: markdown
        }
      };

  if (opts.out) {
    await fs.mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
    await fs.writeFile(path.resolve(opts.out), JSON.stringify(output, null, 2) + "\n", "utf8");
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, "utf8");
  }
  console.log(JSON.stringify(output, null, 2));
  process.exit(passed ? 0 : 1);
}

main().catch((err) => {
  console.error(`attest-receipt: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
