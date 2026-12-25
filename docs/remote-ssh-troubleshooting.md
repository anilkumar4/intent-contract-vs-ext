# Remote-SSH & Offline VSIX Installation Troubleshooting

If installing **Intent Contract** onto a Remote-SSH Linux host fails inside `~/.vscode-server` with an error like:

```text
SignatureVerificationInternal: Signature verification failed with 'UnhandledException' error.
Extension signature verification result for anilkumar4.intent-contract: UnhandledException.
Internal Code: 6. Executed: true. Duration: 202ms.
```

This failure occurs inside **VS Code Server's `@vscode/vsce-sign` native verifier** on the remote Linux machine—not inside the Intent Contract extension package.

## Recommended Fixes (In Order)

### 1. Install Missing Native OpenSSL / ICU Libraries on Minimal Linux VMs
Minimal Debian/Ubuntu/Amazon Linux images often lack libraries needed by `@vscode/vsce-sign`:

- **Debian / Ubuntu:**
  ```bash
  sudo apt-get update && sudo apt-get install -y ca-certificates libstdc++6 libssl3 libicu-dev
  ```
- **Amazon Linux / RHEL:**
  ```bash
  sudo dnf install -y ca-certificates openssl-libs libicu libstdc++
  ```

### 2. Check Corporate Proxy / SSL Inspection
If your office laptop or remote VM uses a corporate MITM proxy, verify `NODE_EXTRA_CA_CERTS` points to your corporate root CA bundle on the remote host before restarting VS Code Server.

### 3. Install Directly from a Verified Offline `.vsix`
1. Download the `.vsix` and its `.sha256` checksum from the repository's GitHub Releases page.
2. Verify the checksum locally or on the remote host:
   ```bash
   sha256sum -c intent-contract-vX.Y.Z.vsix.sha256
   ```
3. Copy the `.vsix` to the remote host and install via CLI:
   ```bash
   code --install-extension /path/to/intent-contract-vX.Y.Z.vsix
   ```

### 4. Temporarily Bypass Remote Signature Verification (Enterprise-Approved Only)
If your environment blocks marketplace signature verification endpoints, set the following in VS Code User Settings (only when approved by your security team):

```json
{
  "extensions.verifySignature": false
}
```

Then retry installing **Intent Contract** on the remote host.
