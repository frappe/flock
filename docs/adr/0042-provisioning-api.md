# Suite Cloud provisions site projects over an API

Suite Cloud, not each Suite site, creates and rotates site projects. It calls `/v1/provisioning/*` with a provisioner token that is separate from backend credentials and the fleet secret, and control keeps only the token's hash. The API reuses the operator implementation from ADR 0014. The new secret is returned in the response that commits it instead of written to a file, so a lost response is recovered by compare-and-rotate, as with a lost file. A provisioner can reach every site project but cannot issue grants or act as one.
