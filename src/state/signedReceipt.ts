import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export interface SignedReceiptPayload {
  schemaVersion: 1 | 2;
  generatedAt: string;
  contractName: string;
  policyTreeHash: string;
  baselineTreeHash: string;
  currentTreeHash?: string;
  contractSha256?: string;
  headSha?: string | null;
  activeTiers?: Array<"policy" | "qa" | "task">;
  keyId?: string;
  activeFindingIdsSha256?: string;
  errorCount: number;
  warningCount: number;
  waiverCount: number;
  passed: boolean;
  reportMarkdownSha256: string;
}

export interface SignedAuditReceipt {
  algorithm: "ed25519";
  payload: SignedReceiptPayload;
  payloadSha256: string;
  signatureBase64: string;
  publicKeyPem: string;
}

export interface VerifyReceiptOptions {
  allowSelfSigned?: boolean;
  allowMissingCompanion?: boolean;
}

export interface VerifyReceiptResult {
  valid: boolean;
  reason?: string;
  payloadSha256?: string;
  untrustedSelfSigned?: boolean;
}

export function computePublicKeyId(publicKeyPem: string): string {
  return crypto.createHash("sha256").update(normalizePem(publicKeyPem), "utf8").digest("hex").slice(0, 16);
}

export function generateEd25519KeyPair(): { privateKeyPem: string; publicKeyPem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString()
  };
}

export function signAuditReceipt(
  payload: SignedReceiptPayload,
  privateKeyPem: string
): SignedAuditReceipt {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const publicKeyPem = crypto.createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  const finalPayload: SignedReceiptPayload = payload.schemaVersion === 2 && !payload.keyId
    ? { ...payload, keyId: computePublicKeyId(publicKeyPem) }
    : payload;
  const canonical = canonicalJson(finalPayload);
  const payloadSha256 = crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
  const signature = crypto.sign(null, Buffer.from(canonical, "utf8"), privateKey);

  return {
    algorithm: "ed25519",
    payload: finalPayload,
    payloadSha256,
    signatureBase64: signature.toString("base64"),
    publicKeyPem
  };
}

export function verifyAuditReceiptObject(
  receipt: SignedAuditReceipt,
  expectedPublicKeyPem?: string,
  options: VerifyReceiptOptions = {}
): VerifyReceiptResult {
  if (!receipt || receipt.algorithm !== "ed25519" || !receipt.payload || !receipt.signatureBase64 || !receipt.publicKeyPem) {
    return { valid: false, reason: "Receipt is missing required Ed25519 fields." };
  }
  const canonical = canonicalJson(receipt.payload);
  const actualSha = crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
  if (actualSha !== receipt.payloadSha256) {
    return { valid: false, reason: "Payload SHA-256 mismatch (receipt payload was modified).", payloadSha256: actualSha };
  }
  if (!expectedPublicKeyPem && !options.allowSelfSigned) {
    return {
      valid: false,
      reason: "Missing trusted public key (--public-key). Pass --allow-self-signed only to inspect untrusted self-signed receipts.",
      payloadSha256: actualSha
    };
  }
  const keyPem = expectedPublicKeyPem ?? receipt.publicKeyPem;
  if (expectedPublicKeyPem && normalizePem(expectedPublicKeyPem) !== normalizePem(receipt.publicKeyPem)) {
    return { valid: false, reason: "Receipt public key does not match the provided trusted public key.", payloadSha256: actualSha };
  }
  if (receipt.payload.keyId && receipt.payload.keyId !== computePublicKeyId(keyPem)) {
    return { valid: false, reason: "Receipt keyId does not match the public key fingerprint.", payloadSha256: actualSha };
  }
  try {
    const publicKey = crypto.createPublicKey(keyPem);
    const ok = crypto.verify(
      null,
      Buffer.from(canonical, "utf8"),
      publicKey,
      Buffer.from(receipt.signatureBase64, "base64")
    );
    if (!ok) {
      return { valid: false, reason: "Ed25519 signature verification failed.", payloadSha256: actualSha };
    }
    return {
      valid: true,
      payloadSha256: actualSha,
      ...(!expectedPublicKeyPem && options.allowSelfSigned ? { untrustedSelfSigned: true } : {})
    };
  } catch (error) {
    return { valid: false, reason: `Invalid public key or signature: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export async function writeSignedReceipt(
  reportMarkdownPath: string,
  payload: Omit<SignedReceiptPayload, "reportMarkdownSha256">,
  privateKeyPath: string
): Promise<string> {
  const mdBytes = await fs.readFile(reportMarkdownPath);
  const reportMarkdownSha256 = crypto.createHash("sha256").update(mdBytes).digest("hex");
  const privateKeyPem = await fs.readFile(privateKeyPath, "utf8");
  const receipt = signAuditReceipt({ ...payload, reportMarkdownSha256 }, privateKeyPem);
  const receiptPath = /\.md$/i.test(reportMarkdownPath)
    ? reportMarkdownPath.replace(/\.md$/i, ".json")
    : `${reportMarkdownPath}.receipt.json`;
  await fs.mkdir(path.dirname(receiptPath), { recursive: true });
  await fs.writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  return receiptPath;
}

export async function verifySignedReceiptFile(
  receiptPath: string,
  publicKeyPath?: string,
  options: VerifyReceiptOptions = {}
): Promise<VerifyReceiptResult> {
  const receipt = JSON.parse(await fs.readFile(receiptPath, "utf8")) as SignedAuditReceipt;
  const trustedKey = publicKeyPath ? await fs.readFile(publicKeyPath, "utf8") : undefined;
  const result = verifyAuditReceiptObject(receipt, trustedKey, options);
  if (!result.valid) return result;

  const companionMd = /\.receipt\.json$/i.test(receiptPath)
    ? receiptPath.replace(/\.receipt\.json$/i, "")
    : /\.json$/i.test(receiptPath)
      ? receiptPath.replace(/\.json$/i, ".md")
      : undefined;

  if (!companionMd) {
    return options.allowMissingCompanion
      ? result
      : { valid: false, reason: "Receipt filename does not end in .json or .receipt.json; cannot locate companion Markdown report." };
  }

  try {
    const mdBytes = await fs.readFile(companionMd);
    const mdSha = crypto.createHash("sha256").update(mdBytes).digest("hex");
    if (mdSha !== receipt.payload.reportMarkdownSha256) {
      return { valid: false, reason: "Companion Markdown compliance report SHA-256 mismatch (report was modified)." };
    }
  } catch (error) {
    if (options.allowMissingCompanion) return result;
    return {
      valid: false,
      reason: `Companion Markdown compliance report is missing or unreadable (${path.basename(companionMd)}): ${error instanceof Error ? error.message : String(error)}`
    };
  }
  return result;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function normalizePem(pem: string): string {
  return pem.replace(/\r\n/g, "\n").trim();
}
